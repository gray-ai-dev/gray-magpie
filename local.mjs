// Gray Client (~/.gray-client, with legacy ~/.gray-local fallback): whether it runs on this machine, the
// address and token of its local proxy, and a request's address on it. Node built-ins only.
// Everything sent to the client, the probes and the requests it forwards, goes over node:http to
// 127.0.0.1 with an agent of its own: never through globalThis.fetch (Magpie's per-account proxy
// wraps that one), nor through an environment proxy (Node's NODE_USE_ENV_PROXY applies to its
// global agents only).

import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { Readable, pipeline } from "node:stream"
import zlib from "node:zlib"

const DEFAULT_PROXY_PORT = 8784
const DEFAULT_UI_PORT = 8785
// the whole of a probe, from connecting to its last answer's last byte
const PROBE_TIMEOUT_MS = 1500
const MAX_PROBE_BODY_BYTES = 2 * 1024 * 1024
// how long a probe's answer stands while daemon.pid stays the same
const FOUND_TTL_MS = 3000

// A direct connection for each request: no proxy, whatever the environment says.
const DIRECT = new http.Agent()

const abortReason = (signal) => signal.reason ?? new DOMException("This operation was aborted", "AbortError")

/** `promise`, or the signal's reason as soon as it is aborted; the work behind `promise` goes on. */
export function abortable(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/**
 * Whether a URL's hostname (as `new URL()` writes it, which already turns 2130706433, 0x7f.1 and
 * 127.1 into 127.0.0.1) is this machine: localhost, 127.0.0.0/8, ::1, an IPv4-mapped 127 address
 * (::ffff:127.0.0.1, written ::ffff:7f00:1), and the unspecified 0.0.0.0 and ::, which connect here.
 */
export function isLoopbackHost(hostname) {
  const host = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "")
  return (
    host === "localhost" ||
    host === "localhost." ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.\d+\.\d+\.\d+)$/.test(host)
  )
}

/** The client's data directory: the one given, else GRAY_CLIENT_DATA_DIR/GRAY_LOCAL_DATA_DIR, else ~/.gray-client (falling back to existing ~/.gray-local). */
export function resolveDataDir(overrideDir, { env = process.env, home = os.homedir() } = {}) {
  const raw =
    [overrideDir, env.GRAY_CLIENT_DATA_DIR, env.GRAY_LOCAL_DATA_DIR]
      .map((value) => String(value ?? "").trim())
      .find(Boolean) || ""
  if (raw) {
    if (raw === "~") return home
    if (raw.startsWith("~/")) return path.join(home, raw.slice(2))
    return path.resolve(raw)
  }
  const clientDir = path.join(home, ".gray-client")
  if (fs.existsSync(clientDir)) return clientDir
  const legacyDir = path.join(home, ".gray-local")
  if (fs.existsSync(legacyDir)) return legacyDir
  return clientDir
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function parseDoubleQuotedToml(val) {
  let i = 1
  while (i < val.length) {
    if (val[i] === "\\") {
      i += 2
      continue
    }
    if (val[i] === '"') {
      const slice = val.slice(0, i + 1)
      try {
        return JSON.parse(slice)
      } catch {
        return slice.slice(1, -1)
      }
    }
    i += 1
  }
  return undefined
}

/** The top-level scalars of a TOML file (config.toml's ports), up to its first [table]; undefined when unreadable. */
export function readTomlTopLevelScalars(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8")
    const out = {}
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      if (trimmed.startsWith("[")) break
      const m = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(trimmed)
      if (!m) continue
      const [, key, rest] = m
      const val = rest.trim()
      if (val.startsWith("'") && val.includes("'", 1)) {
        out[key] = val.slice(1, val.indexOf("'", 1))
      } else if (val.startsWith('"')) {
        const parsed = parseDoubleQuotedToml(val)
        if (parsed !== undefined) out[key] = parsed
      } else {
        const bare = val.split("#")[0].trim()
        if (/^\d+$/.test(bare)) out[key] = Number(bare)
        else if (bare === "true") out[key] = true
        else if (bare === "false") out[key] = false
      }
    }
    return out
  } catch {
    return undefined
  }
}

function validPort(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

/** A fingerprint of daemon.pid (one stat, no network); null when there is none. */
export function daemonPidSignature(overrideDir) {
  try {
    const st = fs.statSync(path.join(resolveDataDir(overrideDir), "daemon.pid"))
    return `${st.ino}:${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

/**
 * An HTTP request to 127.0.0.1 over node:http, direct: no redirect followed, ended at `timeoutMs`
 * after it starts however the answer trickles in, and at an answer larger than the cap.
 */
function loopbackRequest(port, reqPath, { method = "GET", headers = {}, body } = {}, timeoutMs = PROBE_TIMEOUT_MS, agent = DIRECT, timers) {
  const schedule = timers?.setTimeout ?? setTimeout
  const cancel = timers?.clearTimeout ?? clearTimeout
  const payload = body === undefined ? null : Buffer.from(body, "utf8")
  const reqHeaders = payload ? { ...headers, "content-length": String(payload.length) } : headers
  return new Promise((resolve, reject) => {
    const req = http.request({ agent, hostname: "127.0.0.1", port, path: reqPath, method, headers: reqHeaders }, (res) => {
      const chunks = []
      let size = 0
      res.on("data", (chunk) => {
        size += chunk.length
        if (size > MAX_PROBE_BODY_BYTES) req.destroy(new Error("Gray app loopback answer too large"))
        else chunks.push(chunk)
      })
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }))
      res.once("error", reject)
    })
    const timer = schedule(() => req.destroy(new Error("Gray app loopback request timed out")), timeoutMs)
    timer?.unref?.()
    req.once("close", () => cancel(timer))
    req.on("error", reject)
    if (payload) req.end(payload)
    else req.end()
  })
}

function loopbackGet(port, reqPath, headers, timeoutMs = PROBE_TIMEOUT_MS, agent = DIRECT, timers) {
  return loopbackRequest(port, reqPath, { method: "GET", headers }, timeoutMs, agent, timers)
}

/**
 * What the client's files say, with no network: its tokens (tokens.json), and its ports, from
 * daemon.pid while that process lives, else config.toml, else the defaults.
 */
export function readLocalGrayState(overrideDir) {
  const dataDir = resolveDataDir(overrideDir)
  if (!fs.existsSync(dataDir)) return { installed: false, dataDir }

  const tokens = readJsonSafe(path.join(dataDir, "tokens.json"))
  const config = readTomlTopLevelScalars(path.join(dataDir, "config.toml"))
  const daemon = readJsonSafe(path.join(dataDir, "daemon.pid"))
  const localProxyToken = typeof tokens?.localProxyToken === "string" ? tokens.localProxyToken : ""
  const uiAuthToken = typeof tokens?.uiAuthToken === "string" ? tokens.uiAuthToken : ""
  const daemonAlive = Boolean(daemon && isPidAlive(daemon.pid))
  const portOf = (live, configured, fallback) =>
    (daemonAlive && validPort(live) ? live : undefined) ?? (validPort(configured) ? configured : undefined) ?? fallback
  const proxyPort = portOf(daemon?.proxyPort, config?.proxy_port, DEFAULT_PROXY_PORT)
  const uiPort = portOf(daemon?.uiPort, config?.ui_port, DEFAULT_UI_PORT)

  const revealSocketPath = path.join(dataDir, ".ipc", "reveal.sock")
  const hasRevealSocket = fs.existsSync(revealSocketPath)
  const uninstalledMarker = fs.existsSync(path.join(dataDir, ".uninstalled"))
  return {
    installed: Boolean((localProxyToken || config || daemon) && !uninstalledMarker),
    dataDir,
    proxyPort,
    uiPort,
    proxyBaseUrl: `http://127.0.0.1:${proxyPort}`,
    localProxyToken,
    uiAuthToken,
    revealSocketPath,
    hasRevealSocket,
  }
}

/**
 * An agent of one connection, for one probe: the console's proof is read on it first, and the
 * console token goes on that connection only. Should the console close it, the agent opens no
 * other, and the next request fails: the token never goes to a process that took the port since.
 */
function oneConnection() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  let opened = false
  agent.createConnection = (options, callback) => {
    if (opened) {
      callback(new Error("The Gray app's console closed the connection its proof was read on"))
      return undefined
    }
    opened = true
    return net.createConnection(options)
  }
  return agent
}

/**
 * The proof Gray Client's console gives that it holds the UI token, as Gray Client computes it
 * (gray-client core/ui/server.ts uiListenerProof): HMAC-SHA256 under the token of the port the
 * asker dialled and a nonce it chose. Gray Client's page no longer carries the token to a caller with no credential
 * (2026-12-15), so the page cannot serve as this check any more.
 */
export function uiListenerProof(uiAuthToken, port, nonce) {
  return crypto.createHmac("sha256", uiAuthToken).update(`gray-ui-listener-proof\0${port}\0${nonce}`).digest("base64url")
}

/**
 * Whether the listener `get` reaches on `port` answers a fresh nonce with the proof for `uiAuthToken`. The proof
 * names the port this probe dialled, so a process on that port cannot pass off the real console's answer.
 */
async function provesToken(get, uiAuthToken, port) {
  const nonce = crypto.randomBytes(24).toString("base64url")
  const res = await get(`/api/ui/proof?nonce=${nonce}`)
  if (res.status !== 200) return false
  let proof
  try {
    proof = JSON.parse(res.body)?.proof
  } catch {
    return false
  }
  if (typeof proof !== "string") return false
  const got = Buffer.from(proof)
  const expected = Buffer.from(uiListenerProof(uiAuthToken, port, nonce))
  return got.length === expected.length && crypto.timingSafeEqual(got, expected)
}

const jsonOf = (res) => (res.status >= 200 && res.status < 300 ? JSON.parse(res.body) : undefined)

/**
 * Whether the client runs now, and only when the answers are Gray Client's own. Its console is asked
 * first with no credential: it must prove it holds the console token tokens.json holds
 * (`uiListenerProof` of a fresh nonce), so a token goes only to the console it belongs to, and only
 * on the connection that proof came on. Then, with
 * that token, /api/overview must name the proxy, listening on a port it names, and the proxy token
 * in tokens.json. Any other answer, or none, is a client that is not running; `timeoutMs` bounds
 * the whole probe.
 *
 * `configured`: whether a Gray key is set up. `upstreamBaseUrl`: where the client forwards to.
 * `dropsMagpieHeaders`: whether the client takes Magpie's `x-magpie-*` headers off before it
 * forwards, as one with routing on does. Its overview says whether its routing is on (`routing`);
 * a client from before that field says so in its routing state, which is asked for only then, and
 * a released 0.1.0 has no routing and sends them on. `dropsLocalIds`: whether the client takes
 * Gray's local-only ids off before it forwards, as one whose overview says whether its routing is on
 * does.
 */
export async function discoverLocalGray({ dataDir, timeoutMs = PROBE_TIMEOUT_MS, now = Date.now, timers } = {}) {
  const state = readLocalGrayState(dataDir)
  const notRunning = { ...state, running: false }
  if (!state.installed || !state.localProxyToken || !state.uiAuthToken) return notRunning

  const deadline = now() + timeoutMs
  const agent = oneConnection()
  const get = (reqPath, headers = {}) => loopbackGet(state.uiPort, reqPath, headers, Math.max(0, deadline - now()), agent, timers)
  const withToken = { "X-Gray-UI-Token": state.uiAuthToken }
  let overview
  let routing
  try {
    try {
      if (!(await provesToken((reqPath) => get(reqPath, { accept: "application/json" }), state.uiAuthToken, state.uiPort))) return notRunning
      overview = jsonOf(await get("/api/overview", withToken))
    } catch {
      // not listening, too slow, too large, not JSON, or the proof's connection closed
    }
    if (overview?.proxy?.listening !== true || !validPort(overview?.proxy?.port) || overview?.genericSetup?.localProxyToken !== state.localProxyToken) {
      return notRunning
    }
    if (!saysRouting(overview)) {
      try {
        routing = jsonOf(await get("/api/routing/state", withToken))
      } catch {
        // a client with no routing, or one that did not say in time: it is taken to send them on
      }
    }
  } finally {
    agent.destroy()
  }
  const proxyPort = overview.proxy.port
  const configured = overview?.connection?.configured
  const upstream = overview?.upstreamBaseUrl ?? overview?.connection?.upstreamBaseUrl
  const privacyEnabled = overview?.privacy?.enabled
  return {
    ...state,
    proxyPort,
    proxyBaseUrl: `http://127.0.0.1:${proxyPort}`,
    running: true,
    configured: typeof configured === "boolean" ? configured : undefined,
    privacyEnabled: typeof privacyEnabled === "boolean" ? privacyEnabled : undefined,
    upstreamBaseUrl: typeof upstream === "string" ? upstream : "",
    dropsMagpieHeaders: saysRouting(overview) ? overview.routing.enabled === true : routing?.settings?.enabled === true,
    dropsLocalIds: saysRouting(overview),
  }
}

/**
 * Pushes the plugin's live status to Gray Client's control API over loopback, preserving the exact
 * verify-before-credential invariant of `discoverLocalGray`: the console's proof is read first with no
 * credential on a single keep-alive connection (`oneConnection`), and `X-Gray-UI-Token` is sent on
 * that connection only when the proof matches `uiListenerProof(uiAuthToken, nonce)`. Never throws; returns
 * true when Gray Client accepted the heartbeat.
 */
export async function postLocalHeartbeat(payload, { dataDir, timeoutMs = PROBE_TIMEOUT_MS, now = Date.now, timers } = {}) {
  const state = readLocalGrayState(dataDir)
  if (!state.installed || !state.uiAuthToken) return false

  const deadline = now() + timeoutMs
  const agent = oneConnection()
  try {
    const proven = await provesToken(
      (reqPath) => loopbackRequest(
        state.uiPort,
        reqPath,
        { method: "GET", headers: { accept: "application/json" } },
        Math.max(0, deadline - now()),
        agent,
        timers,
      ),
      state.uiAuthToken,
      state.uiPort,
    )
    if (!proven) return false
    const remaining = deadline - now()
    if (remaining <= 0) return false
    const res = await loopbackRequest(
      state.uiPort,
      "/api/integrations/magpie/heartbeat",
      {
        method: "POST",
        headers: {
          "X-Gray-UI-Token": state.uiAuthToken,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      remaining,
      agent,
      timers,
    )
    return res.status >= 200 && res.status < 300
  } catch {
    return false
  } finally {
    agent.destroy()
  }
}

/** Whether a client's overview says whether its routing is on (`routing: { enabled }`). */
const saysRouting = (overview) => typeof overview?.routing?.enabled === "boolean"

/**
 * The plugin's own record of the ports the client was confirmed on (by a probe), one a line, only
 * ever appended to: under $XDG_STATE_HOME (else ~/.local/state), so that it outlives the client's
 * exit, its daemon.pid and a change of its data directory, and needs no write in the client's folder.
 */
function portsFile() {
  const base = String(process.env.XDG_STATE_HOME || "").trim() || path.join(os.homedir(), ".local", "state")
  return path.join(base, "gray-magpie", "local-ports")
}

// The ports a probe confirmed that the record does not hold yet, by record: written at the next
// read, and until then every port of this machine is the client's.
const unsaved = new Map()

const readRecord = (file) => fs.readFileSync(file, "utf8").split("\n").map(Number).filter(validPort)

/**
 * The ports in the record, after writing those it does not hold yet; null when it cannot be
 * written, or does not hold them after, as a port confirmed before may then be missing from it.
 */
function confirmedPorts(file) {
  const pending = [...(unsaved.get(file) ?? [])]
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    // a newline first: a line a failed write left torn never runs into the first port
    fs.appendFileSync(file, pending.length > 0 ? `\n${pending.join("\n")}\n` : "", { mode: 0o600 })
    const ports = readRecord(file)
    if (!pending.every((port) => ports.includes(port))) return null
    unsaved.delete(file)
    return ports
  } catch {
    return null
  }
}

/** Adds the ports a probe confirmed to the record; one it cannot write fails closed (ownedBy) until it can. */
function confirm(file, ports) {
  let known = []
  try {
    known = readRecord(file)
  } catch {
    // no record yet, or none readable
  }
  const pending = unsaved.get(file) ?? new Set()
  for (const port of ports) if (validPort(port) && !known.includes(port)) pending.add(port)
  if (pending.size === 0) return
  unsaved.set(file, pending)
  confirmedPorts(file)
}

/**
 * Whether an address is one of the client's own: this machine, in any of its forms, on one of the
 * client's ports. Those are the defaults, config.toml's and daemon.pid's as they are now (stale or
 * not), and every port the client was confirmed on before. When the record of those cannot be
 * written, every port of this machine is taken as the client's. No network.
 */
function ownedBy(dataDir, url) {
  let u
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (!isLoopbackHost(u.hostname)) return false
  const confirmed = confirmedPorts(portsFile())
  if (confirmed === null) return true
  const config = readTomlTopLevelScalars(path.join(dataDir, "config.toml"))
  const daemon = readJsonSafe(path.join(dataDir, "daemon.pid"))
  const ports = new Set([DEFAULT_PROXY_PORT, DEFAULT_UI_PORT, config?.proxy_port, config?.ui_port, daemon?.proxyPort, daemon?.uiPort, ...confirmed])
  return ports.has(Number(u.port || (u.protocol === "https:" ? 443 : 80)))
}

/**
 * The client for each request, asked at most once while daemon.pid stays the same and the last
 * answer is younger than `ttlMs`; requests at the same time share one probe. A client that starts
 * or stops changes daemon.pid, so it is seen at the next request. `forget()` drops the answer,
 * after a request the client did not take. `owns(url)`: whether an address is one of the client's
 * own (ownedBy), which no Gray key is ever sent to.
 */
export function createLocalFinder({ dataDir, ttlMs = FOUND_TTL_MS, now = Date.now, timers } = {}) {
  let last = null
  return {
    owns(url) {
      return ownedBy(resolveDataDir(dataDir), url)
    },
    find() {
      const dir = resolveDataDir(dataDir)
      const sig = `${dir}\n${daemonPidSignature(dir)}`
      const at = now()
      if (last && last.sig === sig && at - last.at < ttlMs) return last.found
      const found = discoverLocalGray({ dataDir: dir, now, timers })
        .then((client) => {
          if (client.running) confirm(portsFile(), [client.proxyPort, client.uiPort])
          return client
        })
        .catch(() => ({ installed: false, running: false }))
      last = { sig, at, found }
      return found
    },
    forget() {
      last = null
    },
  }
}

/**
 * Whether a request's URL is under an origin as the plugin resolves one (index.mjs normalizeOrigin):
 * the same scheme, host and port, and its path the origin's or below it.
 */
export function underOrigin(url, origin) {
  try {
    const u = new URL(url)
    const base = new URL(origin)
    if (u.origin !== base.origin || u.username || u.password) return false
    const root = base.pathname.replace(/\/+$/, "")
    return root === "" || u.pathname === root || u.pathname.startsWith(`${root}/`)
  } catch {
    return false
  }
}

/**
 * A request's URL on the client's proxy: the origin's own path taken off, the rest (`/v1/...` or
 * `/v1beta/...`) put after the proxy's address, with its query string as it came (what a request
 * may carry to the client is decided before: index.mjs's outgoing).
 *
 *   https://host/team/v1beta/models/M:streamGenerateContent?alt=sse, origin https://host/team
 *   -> http://127.0.0.1:8784/v1beta/models/M:streamGenerateContent?alt=sse
 *
 * A rest under neither `/v1` nor `/v1beta` gets `/v1` in front of it.
 */
export function rewriteLocalUrl(requestUrl, proxyBaseUrl, origin) {
  const incoming = new URL(String(requestUrl))
  const proxy = new URL(proxyBaseUrl)
  let suffix = incoming.pathname
  if (origin) {
    try {
      const originPath = new URL(origin).pathname.replace(/\/+$/, "")
      if (originPath && (suffix === originPath || suffix.startsWith(`${originPath}/`))) {
        suffix = suffix.slice(originPath.length)
      }
    } catch {}
  }
  const versioned = /^\/v1(?:beta)?(?:\/|$)/.test(suffix)
  const normalizedPath = versioned ? suffix : `/v1${suffix.startsWith("/") ? suffix : `/${suffix}`}`
  return `${proxy.origin}${normalizedPath}${incoming.search}`
}

const DECODERS = {
  gzip: () => zlib.createGunzip(),
  "x-gzip": () => zlib.createGunzip(),
  deflate: () => zlib.createInflate(),
  br: () => zlib.createBrotliDecompress(),
  ...(typeof zlib.createZstdDecompress === "function" ? { zstd: () => zlib.createZstdDecompress() } : {}),
}

/**
 * The decoders a Content-Encoding takes, last coding first, as fetch and Gray Client's proxy undo
 * them (`gzip, br` was gzipped, then compressed with Brotli). A coding none of them knows leaves the
 * body as it came, as fetch does.
 */
function decodersOf(contentEncoding) {
  const codings = String(contentEncoding ?? "").toLowerCase().split(",").map((coding) => coding.trim()).filter((coding) => coding && coding !== "identity")
  const decoders = []
  for (const coding of codings.reverse()) {
    if (!Object.hasOwn(DECODERS, coding)) return []
    decoders.push(DECODERS[coding]())
  }
  return decoders
}

const NULL_BODY = new Set([204, 205, 304])
// the connection's own, which node:http sets for this one
const HOP_HEADERS = ["host", "connection", "keep-alive", "transfer-encoding", "content-length"]

/**
 * `fetch(url, init)` to the client's proxy, over node:http with a direct connection: neither
 * Magpie's per-account proxy nor an environment proxy sees it. `init` is taken as fetch takes it
 * (its method, headers, body and signal). No redirect is followed: a 3xx comes back as it is, for
 * the caller to refuse. The reply streams as it comes, its body decoded as fetch decodes one, and
 * the signal ends the request, or its reply, at any point.
 */
export async function loopbackFetch(url, init = {}) {
  // the caller's own signal: one a Request derives from it may stop following once it is collected
  const signal = init.signal ?? null
  if (signal?.aborted) throw abortReason(signal)
  const request = new Request(url, { ...init, signal: null })
  const body = request.body ? Buffer.from(await abortable(request.arrayBuffer(), signal)) : null
  if (signal?.aborted) throw abortReason(signal)
  const u = new URL(request.url)
  const headers = Object.fromEntries(request.headers)
  for (const name of HOP_HEADERS) delete headers[name]
  if (body) headers["content-length"] = String(body.length)

  return new Promise((resolve, reject) => {
    let res = null
    const onAbort = () => (res ?? req).destroy(abortReason(signal))
    const done = () => signal?.removeEventListener("abort", onAbort)
    const hostname = u.hostname.replace(/^\[|\]$/g, "")
    const req = http.request({ agent: DIRECT, hostname, port: u.port, path: `${u.pathname}${u.search}`, method: request.method, headers })
    signal?.addEventListener("abort", onAbort, { once: true })
    req.on("error", (error) => {
      if (res) return
      done()
      reject(signal?.aborted ? abortReason(signal) : error)
    })
    req.once("response", (message) => {
      res = message
      res.once("close", done)
      try {
        const status = res.statusCode ?? 0
        const out = new Headers()
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i], res.rawHeaders[i + 1])
        let stream = null
        if (NULL_BODY.has(status) || request.method === "HEAD") res.resume()
        else {
          const decoders = decodersOf(res.headers["content-encoding"])
          stream = Readable.toWeb(decoders.length > 0 ? pipeline(res, ...decoders, () => {}) : res)
        }
        resolve(new Response(stream, { status, statusText: res.statusMessage ?? "", headers: out }))
      } catch (error) {
        res.destroy()
        reject(error)
      }
    })
    req.end(body ?? undefined)
  })
}
