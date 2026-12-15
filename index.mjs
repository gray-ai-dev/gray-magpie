// Gray (gray.ai) provider plugin for Magpie and OpenCode.
//
// Two ways to sign in: a Gray API key (gray_key_...), checked at Gray's API (https://api.gray.ai),
// or the Gray client on this machine (Gray Client, ~/.gray-client or legacy ~/.gray-local), which holds the key itself: the
// plugin then sends every request through the client's local proxy with the client's local token,
// and keeps no Gray key at all. The plugin discovers per-key scoped models and live pricing from
// GET /v1/models; reads prepaid USD credit balance and spend limits from GET /v1/key; relays Chat
// Completions, Responses, Anthropic Messages, Gemini (/v1beta/models/...) and System One natively,
// without modifying request bodies. Routing is not set here: the Gray client sets it per session
// when it runs on this machine, and requests go through its local proxy; without it, the key's own
// defaults at Gray apply. A request's own x-gray-routing header goes on as it came.

import { abortable, createLocalFinder, isLoopbackHost, loopbackFetch, postLocalHeartbeat, readLocalGrayState, rewriteLocalUrl, underOrigin } from "./local.mjs"
import { DEFAULT_MODEL_PANEL_PORT, startModelPanelService } from "./src/model-panel-service.mjs"
import { createModelCoordinator } from "./src/model-privacy.mjs"
import { executeRevealRequest } from "./src/reveal-client.mjs"
import pkg from "./package.json" with { type: "json" }

const MAGPIE_PLACEHOLDER_RE = /\{\{[A-Z][A-Z0-9_]{1,24}_[2-7a-z]{8}\}\}/
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
let modelPanelService = null
let currentModelCoordinator = null
let activeHeartbeat = null

const ID = "gray"
const DEFAULT_ORIGIN = "https://api.gray.ai"
const DEFAULT_CONSOLE_ORIGIN = "https://gray.ai"
const USER_AGENT = `gray-magpie/${pkg.version}`
const TIMEOUT_MS = 20_000

const KEY_PREFIX = "gray_key_"
// What a Local Client account holds in place of a key: never a Gray key, never sent anywhere. Its
// requests go to the Gray client only, with the client's own local token (createLocalOnlyFetch).
const LOCAL_SENTINEL_KEY = "gray-local-client"

const WIRE = {
  anthropic_messages: "@ai-sdk/anthropic",
  open_ai_responses: "@ai-sdk/openai",
  gemini: "@ai-sdk/google",
  open_ai_chat: "@ai-sdk/openai-compatible",
}

const TEXT_GENERATION_PROTOCOLS = Object.keys(WIRE)

// Native protocol order per model vendor family.
// When a model advertises multiple native protocols, this sets primary vs m.also;
// when an older catalog expands every text model to all four text protocols without
// `translated` flags on `endpoints[]`, VENDOR_NATIVE_PROTOCOLS narrows it back to
// native protocols so Magpie translates cross-protocol requests locally.
const VENDOR_PROTOCOL_PRIORITY = {
  anthropic: ["anthropic_messages", "open_ai_responses", "gemini", "open_ai_chat"],
  openai: ["open_ai_responses", "open_ai_chat", "anthropic_messages", "gemini"],
  google: ["gemini", "open_ai_chat", "open_ai_responses", "anthropic_messages"],
  default: ["open_ai_chat", "open_ai_responses", "anthropic_messages", "gemini"],
}

const VENDOR_NATIVE_PROTOCOLS = {
  anthropic: ["anthropic_messages"],
  openai: ["open_ai_responses", "open_ai_chat"],
  google: ["gemini"],
  default: ["open_ai_chat"],
}

const MESSAGES_PATH = /\/messages(\/count_tokens)?\/?$/
const GEMINI_PATH = /\/models\/.+:(streamGenerateContent|generateContent|countTokens)$/
const V1_GEMINI_PATH = /^(.*)\/v1(\/models\/.+:(?:streamGenerateContent|generateContent|countTokens))$/
const V1BETA_V1_PATH = /^(.*)\/v1beta(\/(?:chat\/completions|responses|messages(?:\/count_tokens)?|systemone)\/?)$/
const KINDS = ["text", "image", "audio", "video", "pdf"]

const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : "")
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v)

function normalizeOrigin(raw, fallback) {
  const candidate = text(raw)
  if (!candidate) return fallback
  try {
    const u = new URL(candidate)
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) return fallback
    let pathname = u.pathname.replace(/\/+$/, "")
    pathname = pathname.replace(/\/(v1beta|v1)$/i, "")
    return `${u.origin}${pathname}`
  } catch {
    return fallback
  }
}

// The addresses set for an account, first one first. When `config()` itself supplied Gray's
// default `provider.api` (no address was set by the user), that auto-filled default is omitted so
// a Local Client account still follows whichever gateway the Gray app forwards to.
function originsSet(pluginOptions, auth, provider, autoDefaultApi = "") {
  const providerApi =
    provider?.api && autoDefaultApi && normalizeOrigin(provider.api, "") === autoDefaultApi
      ? undefined
      : provider?.api
  return [
    auth?.metadata?.origin,
    auth?.metadata?.baseURL,
    pluginOptions?.origin,
    pluginOptions?.baseURL,
    provider?.options?.baseURL,
    providerApi,
    process.env.GRAY_BASE_URL,
  ].filter((v) => v !== undefined && v !== null)
}

function resolveOrigin(pluginOptions, auth, provider) {
  return normalizeOrigin(originsSet(pluginOptions, auth, provider)[0], DEFAULT_ORIGIN)
}

/**
 * The account's address at Gray, the only one its key goes to: its origin, unless that is one of
 * Gray Client's own addresses (as a client's wiring writes into a provider's baseURL); then the
 * next one set that is not, else Gray's. `pinned`: whether that address was set (Gray's default
 * included), rather than taken as Gray's for want of one.
 */
function remoteOf(pluginOptions, auth, provider, local, autoDefaultApi = "") {
  for (const raw of originsSet(pluginOptions, auth, provider, autoDefaultApi)) {
    const origin = normalizeOrigin(raw, "")
    if (!origin) return { origin: DEFAULT_ORIGIN, pinned: false }
    if (!local?.owns(origin)) return { origin, pinned: true }
  }
  return { origin: DEFAULT_ORIGIN, pinned: false }
}

function resolveRemoteOrigin(pluginOptions, auth, provider, local, autoDefaultApi = "") {
  return remoteOf(pluginOptions, auth, provider, local, autoDefaultApi).origin
}

function resolveConsoleOrigin(pluginOptions) {
  const origin = normalizeOrigin(pluginOptions?.consoleOrigin, DEFAULT_CONSOLE_ORIGIN)
  return origin.startsWith("https://") ? origin : DEFAULT_CONSOLE_ORIGIN
}

function validateApiKey(raw) {
  const k = text(raw)
  if (!k) return "Enter your Gray API key."
  if (/\s/.test(k)) return "Gray API keys cannot contain whitespace."
  if (!k.startsWith(KEY_PREFIX) || k.length <= KEY_PREFIX.length) {
    return `Gray API keys start with ${KEY_PREFIX}.`
  }
  return undefined
}

function maskKey(key) {
  const k = text(key)
  if (k.length <= 16) return k || "Gray key"
  return `${k.slice(0, 12)}…${k.slice(-4)}`
}

function extractApiKeys(textInput) {
  const matches = String(textInput ?? "").match(/\bgray_key_[A-Za-z0-9_-]{8,}\b/g) ?? []
  return [...new Set(matches)]
}

function isValidKey(raw) {
  const k = text(raw)
  return k.startsWith(KEY_PREFIX) && k.length > KEY_PREFIX.length && !/\s/.test(k) ? k : ""
}

function keyOf(auth) {
  return isValidKey(auth?.key) || isValidKey(auth?.access)
}

function envKey() {
  return isValidKey(process.env.GRAY_API_KEY)
}

/** Whether an account signed in through the Gray client (Local Client), and so holds no Gray key. */
function isLocalAccount(auth) {
  return auth?.metadata?.mode === "local" || text(auth?.key) === LOCAL_SENTINEL_KEY || text(auth?.access) === LOCAL_SENTINEL_KEY
}

function resolveKey(auth) {
  // a Local Client account has no Gray key: neither its stand-in nor GRAY_API_KEY is one for it
  if (isLocalAccount(auth)) return ""
  const fromAuth = keyOf(auth)
  if (fromAuth) return fromAuth
  // If an explicit credential object was stored (any type, key, or access field), do not silently substitute GRAY_API_KEY.
  if (auth && (text(auth.type) || text(auth.key) || text(auth.access))) return ""
  return envKey()
}

function compactObject(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== "") out[k] = v
  }
  return out
}

// ---- HTTP helpers ------------------------------------------------------------

async function readJSON(res) {
  const raw = await res.text().catch(() => "")
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return { __text: raw }
  }
}

function errorMessageOf(body, fallback) {
  const raw = body?.error?.message ?? body?.message ?? (typeof body?.error === "string" ? body.error : "") ?? body?.__text
  const s = text(raw)
  if (!s || s.startsWith("<")) return fallback
  return s.length > 300 ? `${s.slice(0, 300)}…` : s
}

async function grayGet(origin, path, { key, signal } = {}) {
  const headers = { accept: "application/json", "user-agent": USER_AGENT }
  if (key) headers.authorization = `Bearer ${key}`
  // never followed: the key would go wherever the redirect says
  const res = await globalThis.fetch(`${origin}${path}`, {
    method: "GET",
    headers,
    redirect: "manual",
    signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
  })
  if (isRedirect(res)) {
    res.body?.cancel().catch(() => {})
    return { status: 502, ok: false, body: { error: { message: `Gray API answered with a redirect (${res.status}), which the plugin does not follow.` } } }
  }
  return { status: res.status, ok: res.ok, body: await readJSON(res) }
}

async function verifyKey(origin, key, { signal } = {}) {
  try {
    const r = await grayGet(origin, "/v1/key", { key, signal })
    if (r.status === 401 || r.status === 403) {
      return { ok: false, authFailed: true, status: r.status, error: errorMessageOf(r.body, "Gray refused this API key.") }
    }
    if (!r.ok || !isPlainObject(r.body?.data)) {
      return { ok: false, authFailed: false, status: r.status, error: errorMessageOf(r.body, `Gray key check answered ${r.status}.`) }
    }
    return { ok: true, data: r.body.data }
  } catch (e) {
    return { ok: false, authFailed: false, status: 0, error: `Could not reach Gray: ${e?.message ?? e}` }
  }
}

/**
 * A GET to the Gray client's proxy, found running (`found`), with its token: over a direct loopback
 * connection (loopbackFetch), never following a redirect, ended by the caller's signal or after
 * TIMEOUT_MS. The client forwards it to Gray with its own key.
 */
async function localGet(found, path, { signal } = {}) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const res = await loopbackFetch(`${found.proxyBaseUrl}${path}`, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": USER_AGENT, authorization: `Bearer ${found.localProxyToken}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (isRedirect(res)) {
    res.body?.cancel().catch(() => {})
    return { status: 502, ok: false, body: null }
  }
  return { status: res.status, ok: res.ok, body: await readJSON(res) }
}

/** Why the Gray client cannot sign an account in, or take its requests, in words that say what to do. */
function localSignInProblem(found) {
  if (!found?.installed) return "The Gray app is not installed on this machine. Install it, add your Gray API key there, then try again."
  if (!found.running || !found.localProxyToken) return "The Gray app is installed but not running. Start it, then try again."
  if (found.configured === false) return "The Gray app is running but has no Gray API key yet. Add your key in the Gray app, then try again."
  return ""
}

function readLiveOptions(magpie) {
  if (!magpie) return {}
  if (typeof magpie.options === "function") {
    const all = magpie.options(ID)
    if (isPlainObject(all)) return all
  }
  if (typeof magpie.option === "function") {
    return {
      // left as Magpie says, undefined included, for their defaults (localSwitches)
      prefer_local: magpie.option(ID, "prefer_local"),
      strict_local: magpie.option(ID, "strict_local"),
    }
  }
  return {}
}

// ---- Gray Client (the local client's proxy takes the account's requests) ------

// Whether requests go through Gray Client: the plugin's options first, then Magpie's two switches.
// Used when it runs, by default; required only when asked.
function localSwitches(pluginOptions, liveOptions) {
  const flag = (...values) => values.find((v) => typeof v === "boolean")
  return {
    preferLocal: flag(pluginOptions?.preferLocal, pluginOptions?.prefer_local, liveOptions?.prefer_local) ?? true,
    strictLocal: flag(pluginOptions?.strictLocal, pluginOptions?.strict_local, liveOptions?.strict_local) ?? false,
  }
}

/** Whether the client was found running with a Gray key and the token its proxy takes. */
function localUsable(found) {
  return Boolean(found?.running && found.localProxyToken && found.configured !== false)
}

function localUnavailableReason(found) {
  if (!found) return "The Gray app is not installed."
  if (found.running && found.configured === false) return `The Gray app (${found.proxyBaseUrl}) has no Gray API key configured.`
  return found.installed ? `The Gray app (${found.proxyBaseUrl}) is not running.` : "The Gray app is not installed."
}

// An address in a message: its origin, which holds no path, query or credentials; never the text
// of one that cannot be parsed, which may.
const originOf = (url) => {
  try {
    return new URL(url).origin
  } catch {
    return "an address that cannot be parsed"
  }
}

/**
 * The root Gray Client sends a request under, as its proxy joins them (gray-client
 * core/proxy/server.ts): its upstream's path, less one trailing slash, with the request's own
 * path (/v1/... or /v1beta/...) after it. It reaches the account's gateway when it equals the
 * account's origin, as normalizeOrigin writes one. "" when it cannot be parsed.
 */
function upstreamRootOf(upstreamBaseUrl) {
  try {
    const u = new URL(upstreamBaseUrl)
    return `${u.origin}${u.pathname.replace(/\/$/, "")}`
  } catch {
    return ""
  }
}

/** Whether the client forwards somewhere other than the gateway an account is set to (`pinned`). */
function forwardsElsewhere(found, remote, pinned) {
  return Boolean(pinned && upstreamRootOf(found.upstreamBaseUrl) !== remote)
}

/** Why the client's upstream is not the account's gateway, naming origins only: a path may hold a credential. */
function elsewhereOf(upstream, remote) {
  const theirs = originOf(upstream || "")
  const ours = originOf(remote)
  if (upstream && theirs === ours) return `The Gray app forwards to another path on ${ours} than this account is set to`
  return `The Gray app forwards to ${upstream ? theirs : "another Gray address"}, while this account is set to ${ours}`
}

/**
 * Where a request goes, decided from its address before any credential is chosen:
 *
 *   - one of Gray Client's own addresses: through the client, with its token, or refused; a Gray key
 *     never goes there, whatever the switches say
 *   - the account's address at Gray (`remote`): through the client when it is used and takes it,
 *     else straight to Gray, or refused when Gray Client is required. An account set to a gateway
 *     (`pinned`, Gray's default included) goes through the client only when the client forwards
 *     there too, its paths compared as the client's proxy joins them (`notify` says once why it
 *     does not)
 *   - any other address (a model's own): straight there as before, or refused when Gray Client is
 *     required, as the client forwards to Gray only
 *
 * `{ through, base }`: the client found running with a Gray key, and the origin whose path the
 * client's address replaces; `{ through: null }`: straight to the address; `{ refused }`: nothing
 * is sent. `signal` ends the wait for the client.
 */
async function localRouteOf(url, { local, origin, remote, pinned, switches, signal, notify }) {
  const toClient = local.owns(url)
  if (!toClient && !underOrigin(url, remote)) {
    if (!switches.strictLocal) return { through: null }
    return { refused: `The Gray app is required, and it forwards to ${originOf(remote)} only; this request is aimed at ${originOf(url)}.` }
  }
  if (!toClient && !switches.preferLocal && !switches.strictLocal) return { through: null }
  const found = await abortable(local.find(), signal)
  if (localUsable(found)) {
    if (!toClient && forwardsElsewhere(found, remote, pinned)) {
      const elsewhere = elsewhereOf(found.upstreamBaseUrl, remote)
      if (switches.strictLocal) return { refused: `The Gray app is required, and ${elsewhere.replace(/^The /, "the ")}.` }
      notify?.(`${elsewhere}: its requests go straight to ${originOf(remote)}, not through the Gray app.`)
      return { through: null }
    }
    const base = !toClient ? remote : underOrigin(url, origin) ? origin : originOf(url)
    return { through: found, base }
  }
  if (toClient || switches.strictLocal) return { refused: localUnavailableReason(found) }
  return { through: null }
}

/** A request refused before anything of it left, in the error shape the APIs share. */
function localUnavailable(reason) {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "api_error", code: "gray_local_unavailable", message: `Nothing was sent. ${reason}` } }),
    { status: 503, headers: { "content-type": "application/json" } },
  )
}

// What a request gets when Gray Client, or Gray with the account's key, answered it with a redirect,
// which is never followed: its body and the token or key would go wherever the redirect says. Only what Fetch would follow, a redirect
// status with a Location; any other 3xx, such as a 304 and its ETag, goes to the caller as it came.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const isRedirect = (res) => REDIRECT_STATUSES.has(res.status) && res.headers.has("location")
function redirected(status, who = "The Gray app") {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "api_error", code: "gray_api_redirected", message: `${who} answered with a redirect (${status}), and the plugin follows none: the request stops here.` } }),
    { status: 502, headers: { "content-type": "application/json" } },
  )
}

/**
 * The RequestInit a Request is sent with to an address of its own (its path on another prefix, or
 * the client's), as Fetch takes input and init: the Request's fields under init's, where a member
 * of init that is undefined is not there (a POST Request with `method: undefined` stays a POST, and
 * keeps its signal with `signal: undefined`), and its body as Fetch would take it. Never
 * new Request(url, req), which takes the Request's body as a stream before init applies and so
 * fails on a keepalive Request.
 */
async function requestInit(req, given, headers, { replayable = false } = {}) {
  const init = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined))
  const sent = {
    method: req.method,
    cache: req.cache,
    credentials: req.credentials,
    integrity: req.integrity,
    keepalive: req.keepalive,
    mode: req.mode,
    redirect: req.redirect,
    referrer: req.referrer,
    referrerPolicy: req.referrerPolicy,
    signal: req.signal,
    ...init,
    headers,
  }
  if (init.body !== undefined && init.body !== null) sent.duplex = init.duplex ?? "half"
  else if (req.body === null) delete sent.body
  else if (sent.keepalive || replayable) sent.body = new Blob([await req.arrayBuffer()])
  else {
    sent.body = req.body
    sent.duplex = "half"
  }
  return sent
}

/**
 * A request sent on by globalThis.fetch (so Magpie's per-account proxy wrapper applies) to `url`,
 * with the headers `h`, and `extra` over its init: a Request as it is when `url` is its own,
 * else rebuilt there (requestInit, buffering the body when redirects may be followed so a 307/308
 * can replay it).
 */
async function sendOn(url, req, init, h, extra = {}) {
  if (!req) return globalThis.fetch(url, { ...init, headers: h, ...extra })
  if (url === req.url) return globalThis.fetch(req, { ...init, headers: h, ...extra })
  const merged = { ...init, ...extra }
  return globalThis.fetch(url, await requestInit(req, merged, h, { replayable: (merged.redirect ?? req.redirect) !== "manual" }))
}

/** A request sent on to Gray's address (sendOn), which follows no redirect: one ends it with 502. */
async function sendToGray(url, req, init, h) {
  const res = await sendOn(url, req, init, h, { redirect: "manual" })
  if (!isRedirect(res)) return res
  res.body?.cancel().catch(() => {})
  return redirected(res.status, "Gray")
}

// ---- Model catalog mapping (GET /v1/models -> OpenCode/Magpie models) --------

function finiteNumber(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean") return null
  if (typeof raw === "string" && !raw.trim()) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function perMillion(raw) {
  const n = finiteNumber(raw)
  if (n === null || n < 0) return 0
  return Math.round(n * 1_000_000 * 1e6) / 1e6
}

function perMillionDirect(raw) {
  const n = finiteNumber(raw)
  if (n === null || n < 0) return null
  return Math.round(n * 1e6) / 1e6
}

function resolvePricePerMillion(pricingPerMillion, pricing, keys) {
  for (const key of keys) {
    const direct = perMillionDirect(pricingPerMillion[key])
    if (direct !== null) return direct
  }
  for (const key of keys) {
    const n = finiteNumber(pricing[key])
    if (n !== null && n >= 0) return perMillion(n)
  }
  return 0
}

function positiveInt(raw) {
  const n = finiteNumber(raw)
  return n !== null && n > 0 ? Math.trunc(n) : 0
}

function mapModalities(list) {
  const normalized = new Set()
  for (const item of Array.isArray(list) ? list : []) {
    const m = text(item).toLowerCase()
    if (!m) continue
    normalized.add(m === "file" ? "pdf" : m)
  }
  if (normalized.size === 0) normalized.add("text")
  return Object.fromEntries(KINDS.map((k) => [k, normalized.has(k)]))
}

function dateFromUnix(seconds) {
  const n = finiteNumber(seconds)
  if (n === null || n <= 0) return ""
  const d = new Date(n * 1000)
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10)
}

function vendorFamily(id) {
  const lower = text(id).toLowerCase()
  if (lower.startsWith("anthropic/") || /^claude(?:-|$)/.test(lower)) {
    return "anthropic"
  }
  if (lower.startsWith("openai/") && !lower.startsWith("openai/gpt-oss")) {
    return "openai"
  }
  if (lower.startsWith("google/") || /^(?:[^/]+\/)?gemini(?:-|$)/.test(lower)) {
    return "google"
  }
  return "default"
}

function preferredProtocols(id) {
  return VENDOR_PROTOCOL_PRIORITY[vendorFamily(id)]
}

function protocolsOfModel(m) {
  const all = new Set()
  const native = new Set()
  const endpoints = Array.isArray(m?.endpoints) ? m.endpoints : null
  const declared =
    endpoints !== null ||
    Array.isArray(m?.supported_protocols) ||
    Array.isArray(m?.protocols)
  let hasTranslatedFlag = false

  if (endpoints) {
    for (const ep of endpoints) {
      if (typeof ep?.translated === "boolean") hasTranslatedFlag = true
      const p = text(ep?.protocol)
      if (!p) continue
      all.add(p)
      if (ep?.translated !== true) native.add(p)
    }
  }
  for (const list of [m?.supported_protocols, m?.protocols]) {
    for (const item of Array.isArray(list) ? list : []) {
      const p = text(item)
      if (!p) continue
      all.add(p)
      if (!hasTranslatedFlag) native.add(p)
    }
  }
  return { declared, all, native, hasTranslatedFlag }
}

function selectGenerationProtocols(id, { declared, all, native, hasTranslatedFlag }) {
  const family = vendorFamily(id)
  const order = VENDOR_PROTOCOL_PRIORITY[family]
  if (!declared) return [order[0]]

  const allGen = order.filter((p) => all.has(p))
  if (hasTranslatedFlag) {
    const nativeGen = order.filter((p) => native.has(p))
    if (nativeGen.length > 0) return nativeGen
    return all.has("system_one") ? [] : allGen
  }

  // Compatibility with older catalogs without `translated` flags on `endpoints[]`:
  // when the catalog expands every text model to all four text generation protocols
  // without marking translated entries, expose only the vendor family's native
  // protocol(s) so Magpie translates cross-protocol clients locally.
  if (TEXT_GENERATION_PROTOCOLS.every((p) => all.has(p))) {
    return VENDOR_NATIVE_PROTOCOLS[family]
  }

  return allGen
}

function slugOfModelId(id) {
  const slash = id.indexOf("/")
  return slash > 0 && slash < id.length - 1 ? id.slice(slash + 1) : id
}

function displayNameOfModel(m, id) {
  const explicit = text(m?.display_name)
  if (explicit) return explicit
  const raw = text(m?.name)
  if (!raw || raw === id) return slugOfModelId(id)
  const prefixed = /^[^:\s][^:]{0,39}:\s+(.+)$/.exec(raw)
  return prefixed ? prefixed[1].trim() : raw
}

function mapModel(m, origin) {
  const id = text(m?.id)
  if (!id) return null
  const proto = protocolsOfModel(m)
  const decides = proto.all.has("system_one")
  const genProtocols = selectGenerationProtocols(id, proto)
  if (genProtocols.length === 0 && !decides) return null

  const primaryProtocol = genProtocols[0] ?? "open_ai_chat"
  const primaryNpm = WIRE[primaryProtocol]
  const apiUrl = primaryProtocol === "gemini" ? `${origin}/v1beta` : `${origin}/v1`
  const also = genProtocols.slice(1).map((p) => WIRE[p])
  const supported = new Set(Array.isArray(m?.supported_parameters) ? m.supported_parameters.map((s) => text(s)) : [])
  const inputModalities = mapModalities(m?.architecture?.input_modalities ?? m?.modalities?.input)
  const outputModalities = mapModalities(m?.architecture?.output_modalities ?? m?.modalities?.output)
  const context = positiveInt(m?.top_provider?.context_length ?? m?.context_length)
  const output = positiveInt(
    m?.top_provider?.max_completion_tokens ?? m?.max_completion_tokens ?? m?.max_output_tokens,
  )
  const pricing = isPlainObject(m?.pricing) ? m.pricing : {}
  const pricingPerMillion = isPlainObject(m?.pricing_per_million) ? m.pricing_per_million : {}

  return {
    id,
    name: displayNameOfModel(m, id),
    api: { id, url: apiUrl, npm: primaryNpm },
    ...(also.length > 0 ? { also } : {}),
    ...(decides ? { decides: true } : {}),
    status: "active",
    headers: {},
    options: {},
    cost: {
      input: resolvePricePerMillion(pricingPerMillion, pricing, ["prompt"]),
      output: resolvePricePerMillion(pricingPerMillion, pricing, ["completion"]),
      cache: {
        read: resolvePricePerMillion(pricingPerMillion, pricing, ["input_cache_read", "cache_read"]),
        write: resolvePricePerMillion(pricingPerMillion, pricing, ["input_cache_write", "cache_write"]),
      },
    },
    limit: {
      context,
      output,
    },
    capabilities: {
      temperature: true,
      reasoning:
        supported.has("reasoning") ||
        supported.has("include_reasoning") ||
        m?.reasoning === true ||
        m?.capabilities?.reasoning === true,
      attachment: Boolean(inputModalities.image || inputModalities.pdf || inputModalities.audio || inputModalities.video),
      toolcall:
        supported.has("tools") ||
        supported.has("tool_choice") ||
        m?.tool_call === true ||
        m?.capabilities?.toolcall === true,
      input: inputModalities,
      output: outputModalities,
      interleaved: false,
    },
    release_date: dateFromUnix(m?.created),
    variants: {},
  }
}

function modelsFromCatalog(catalog, origin) {
  const out = {}
  for (const m of Array.isArray(catalog?.data) ? catalog.data : []) {
    const mapped = mapModel(m, origin)
    if (mapped) out[mapped.id] = mapped
  }
  return out
}

// ---- Usage formatting (GET /v1/key -> Magpie quota card) ---------------------

function usd(value) {
  const n = finiteNumber(value)
  if (n === null) return ""
  return n < 0 ? `-$${Math.abs(n).toFixed(2)}` : `$${n.toFixed(2)}`
}

function periodLabel(period) {
  switch (text(period).toLowerCase()) {
    case "daily":
      return "Daily limit"
    case "weekly":
      return "Weekly limit"
    case "monthly":
      return "Monthly limit"
    default:
      return "Spend limit"
  }
}

function formatUsage(data, { auth, cardActions } = {}) {
  const balanceNum = finiteNumber(data?.balance)
  const hasBalance = balanceNum !== null
  const limitNum = finiteNumber(data?.limit)
  const usageNum = finiteNumber(data?.usage)
  const usage30dNum = finiteNumber(data?.usage_30d)
  const windows = []

  if (hasBalance) {
    windows.push({
      name: "Credits",
      balance: Math.max(0, balanceNum),
      unit: "USD",
      display: `${usd(balanceNum)} left`,
    })
  }
  if (limitNum !== null && limitNum > 0 && usageNum !== null) {
    windows.push({
      name: periodLabel(data?.limit_period),
      amount: Math.max(0, usageNum),
      limit: limitNum,
      unit: "USD",
      ...(text(data?.limit_reset) ? { resetsAt: text(data.limit_reset) } : {}),
      display: `${usd(usageNum)} / ${usd(limitNum)}`,
    })
  } else if (usage30dNum !== null && usage30dNum > 0) {
    windows.push({
      name: "30d spend",
      aside: true,
      display: usd(usage30dNum),
    })
  }

  return {
    plan: "Gray",
    user: text(data?.name) || text(data?.label) || text(auth?.accountId),
    ...(text(data?.expires_at) ? { until: text(data.expires_at) } : {}),
    ...(hasBalance ? { balance: usd(balanceNum) } : {}),
    windows,
    signIn: "kept",
    ...(cardActions
      ? {
          actions: [
            { id: "top-up", label: "Add credits" },
            { id: "activity", label: "View activity" },
          ],
        }
      : {}),
  }
}

// ---- Request fetch wrapper (protocol auth + Gemini /v1beta + routing headers) -

// ---- What a request carries out, by where it goes ----------------------------
//
// Where a request goes decides what it loses on the way out (outgoing), whichever transport sends
// it: an account's Gray key (createGrayFetch), an account with no key the plugin can read
// (createUnsignedFetch), or a Local Client account (createLocalOnlyFetch, through the client only).
//
//   Gray, directly
//     headers   every x-magpie-*; Gray's local-only ids; every foreign credential
//     query     every credential parameter
//     redirect  never followed: the request ends with 502
//   Gray, through the local client
//     headers   every x-magpie-* but the four the client reads, which go to a client that takes
//               Magpie's headers off; every foreign credential; Gray's local-only ids but for a
//               client that takes them off itself
//     query     every credential parameter
//     redirect  never followed: the request ends with 502
//   A model's own address
//     headers   every x-magpie-*; Gray's local-only ids; the names that are never the host's; any
//               auth or credential header that holds Gray's key
//     query     a credential parameter that holds Gray's key
//     redirect  followed as the host asked
//
// - x-magpie-*: Magpie's own headers, for the plugin to read (Magpie's host takes them off every
//   fetch it carries; Gray Client's transport is not one). The client names a session from four of
//   them: the session's two, the subagent's parent (Magpie 0.1.5823 on, for a nested subagent) and
//   the agent that sent the request (MAGPIE_SESSION_HEADERS).
// - Gray's local-only ids (LOCAL_ONLY_HEADERS): what gray dsh's DeepSeek Harness plugin and Gray's
//   Pi package put on an agent's requests for the client. A client whose overview says whether its
//   routing is on takes them off before it forwards (dropsLocalIds); an older one would send them
//   on, and gets none.
// - A foreign credential: a name that is never the host's (NEVER_THE_HOSTS: other vendors' account,
//   organisation and workspace selectors and tokens, and the assertion Cloudflare Access adds on the
//   way into Magpie), or a header named as a credential (credentialName). The protocol's own auth
//   header (AUTH_HEADERS) is not one: on Gray's exits the plugin puts Gray's key or the client's
//   token there, and without a key it goes as the host set it.
// - A credential parameter (CREDENTIAL_PARAMS): key, api_key or access_token, in any case.
//
// At a model's own address the host may have set that address's own credential, in a header or in
// the query, and nothing tells it from one the agent's request carried: only the names that are
// never the host's, and Gray's own key, are taken off there. The filter is a list by name: a
// credential under a name it does not know passes. A parameter is cut out of the query as written,
// and every other byte of the query stays as it was sent.
const TO_GRAY = "gray"
const TO_CLIENT = "client"
const TO_MODEL = "model"

const MAGPIE_PREFIX = "x-magpie-"
const MAGPIE_SESSION_HEADERS = new Set(["x-magpie-session", "x-magpie-subagent", "x-magpie-parent-subagent", "x-magpie-caller-agent"])
const LOCAL_ONLY_HEADERS = new Set(["x-pi-agent-id", "x-pi-parent-id", "x-dsh-agent-id", "x-dsh-parent-id", "x-dsh-fork"])
const NEVER_THE_HOSTS = new Set([
  "chatgpt-account-id",
  "x-oai-attestation",
  "openai-organization",
  "openai-project",
  "anthropic-organization-id",
  "x-goog-user-project",
  "x-opencode-org-id",
  "x-dashscope-workspace",
  "ocp-apim-subscription-key",
  "x-auth-token",
  "x-amz-security-token",
  "x-github-token",
  "copilot-session-token",
  "x-xai-token-auth",
  "cf-access-jwt-assertion",
])
const credentialName = (name) =>
  name === "cookie" || name === "api-key" || name === "apikey" || name.startsWith("cf-access-") || name.includes("authorization") || /-(?:api-key|token|secret)$/.test(name)
const CREDENTIAL_PARAMS = new Set(["key", "api_key", "access_token"])

/**
 * Takes off `h` what a request may not carry to `to` (TO_GRAY, TO_CLIENT or TO_MODEL, as the table
 * above says), and gives `url` without the query parameters it may not carry there. `key`: the
 * account's Gray key, when it has one. `keepSession`: the client takes Magpie's headers off before
 * it forwards, so the four it reads go to it. `keepLocalIds`: the client takes Gray's local-only
 * ids off before it forwards, so they go to it.
 */
function outgoing(to, url, h, { key = "", keepSession = false, keepLocalIds = false } = {}) {
  const holdsKey = (value) => key !== "" && value.includes(key)
  const removed = (name) => {
    if (name.startsWith(MAGPIE_PREFIX)) return !(to === TO_CLIENT && keepSession && MAGPIE_SESSION_HEADERS.has(name))
    if (LOCAL_ONLY_HEADERS.has(name)) return !(to === TO_CLIENT && keepLocalIds)
    if (NEVER_THE_HOSTS.has(name)) return true
    if (AUTH_HEADERS.includes(name)) return to === TO_MODEL && holdsKey(h.get(name))
    return credentialName(name) && (to !== TO_MODEL || holdsKey(h.get(name)))
  }
  for (const name of [...h.keys()]) if (removed(name)) h.delete(name)
  return withoutParams(url, (name, value) => CREDENTIAL_PARAMS.has(name) && (to !== TO_MODEL || holdsKey(value)))
}

/**
 * `url` with the query parameters `cut(name, value)` picks cut out of its query as written: every
 * other byte of the query stays as it came. When any parameter is cut, the origin and path are
 * serialized through URL so removing the last parameter cannot expose trailing path whitespace
 * that changes what Fetch parses. A name is read decoded and in lower case, a value decoded.
 */
function withoutParams(given, cut) {
  let parsed = null
  try {
    parsed = new URL(given)
  } catch {
    // Unparseable URL: fall back to raw string slicing below.
  }
  let query, head, tail
  if (parsed) {
    if (!parsed.search) return given
    query = parsed.search.slice(1)
    tail = parsed.hash
    parsed.search = ""
    parsed.hash = ""
    head = parsed.toString()
  } else {
    const url = given.replace(/[\t\n\r]/g, "")
    const hash = url.indexOf("#")
    const start = url.indexOf("?")
    if (start < 0 || (hash >= 0 && hash < start)) return url
    const end = hash < 0 ? url.length : hash
    query = url.slice(start + 1, end)
    head = url.slice(0, start)
    tail = url.slice(end)
  }
  const pairs = query.split("&")
  const kept = pairs.filter((pair) => {
    const eq = pair.indexOf("=")
    return !cut(decoded(eq < 0 ? pair : pair.slice(0, eq)).toLowerCase(), eq < 0 ? "" : decoded(pair.slice(eq + 1)))
  })
  if (kept.length === pairs.length) return given
  return `${head}${kept.length > 0 ? `?${kept.join("&")}` : ""}${tail}`
}

function decoded(part) {
  return new URLSearchParams(`k=${part}`).get("k") ?? part
}

// The members of a RequestInit, which Fetch reads alike whether an init holds them as its own,
// inherits them, or (a Request given as init) holds them as getters.
const REQUEST_INIT_MEMBERS = ["method", "headers", "body", "referrer", "referrerPolicy", "mode", "credentials", "cache", "redirect", "integrity", "keepalive", "signal", "duplex"]

/**
 * A fetch's init as Fetch reads it: its own members, and each member of a RequestInit it holds,
 * own, inherited or a Request's getter, each read once.
 */
function initOf(init) {
  if (init === null || typeof init !== "object") return { ...init }
  const out = {}
  for (const name of Object.keys(init)) if (!REQUEST_INIT_MEMBERS.includes(name)) out[name] = init[name]
  for (const name of REQUEST_INIT_MEMBERS) {
    const value = init[name]
    if (value !== undefined) out[name] = value
  }
  if (init instanceof Request && out.body) out.duplex ??= "half"
  return out
}

/**
 * A request's address with the prefix its path takes: Gray serves Gemini under /v1beta/models/...
 * while Chat/Responses/Messages/SystemOne live under /v1/... Normalized in both directions so primary
 * and m.also protocols always land on the matching prefix (including custom subpath origins).
 */
function normalizeRequestUrl(url) {
  try {
    const u = new URL(url)
    const pathname = u.pathname
    if (V1_GEMINI_PATH.test(pathname)) {
      u.pathname = pathname.replace(V1_GEMINI_PATH, "$1/v1beta$2")
      return { url: u.toString(), pathname: u.pathname }
    }
    if (V1BETA_V1_PATH.test(pathname)) {
      u.pathname = pathname.replace(V1BETA_V1_PATH, "$1/v1$2")
      return { url: u.toString(), pathname: u.pathname }
    }
    return { url, pathname }
  } catch {
    // Leave unparseable URL untouched for fetch to report.
    return { url, pathname: "" }
  }
}

/**
 * The credential in the header the request's path takes, whatever the caller set: x-api-key for
 * Anthropic Messages, x-goog-api-key for Gemini, Authorization: Bearer for the rest. So m.also
 * protocols always send the expected header regardless of the model's primary api.npm.
 */
const AUTH_HEADERS = ["authorization", "x-api-key", "x-goog-api-key"]

function setCredential(h, pathname, credential) {
  for (const name of AUTH_HEADERS) h.delete(name)
  if (MESSAGES_PATH.test(pathname)) {
    h.set("x-api-key", credential)
    if (!h.has("anthropic-version")) h.set("anthropic-version", "2023-06-01")
  } else if (GEMINI_PATH.test(pathname)) {
    h.set("x-goog-api-key", credential)
  } else {
    h.set("authorization", `Bearer ${credential}`)
  }
}

/**
 * A request sent through the client found running (`through`), its address on the client's proxy
 * with `base`'s path taken off. The client's token stands in for any key, which the client swaps for
 * its own; it sets routing per session. A request's own routing header goes as it came; what else
 * it carries is outgoing's (TO_CLIENT). Sent over a direct loopback connection (loopbackFetch),
 * never following a redirect.
 */
async function decodeBodyForInspection(req, init, signal) {
  if (typeof init.body === "string") return { text: init.body, nextInit: init }
  if (ArrayBuffer.isView(init.body)) {
    return {
      text: Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString("utf8"),
      nextInit: init,
    }
  }
  if (init.body instanceof ArrayBuffer) {
    return { text: Buffer.from(init.body).toString("utf8"), nextInit: init }
  }
  if (req && init.body === undefined && req.body !== null) {
    const buf = Buffer.from(await abortable(req.arrayBuffer(), signal))
    return { text: buf.toString("utf8"), nextInit: { ...init, body: buf } }
  }
  return { text: "", nextInit: init }
}

async function sendThroughLocal({ url, pathname, req, init, h, through, base, local, notify, heartbeat, heartbeatSlot, heartbeatAuthMode }) {
  const { text: bodyText, nextInit } = await decodeBodyForInspection(req, init, init.signal !== undefined ? init.signal : req?.signal)
  const hasMagpiePlaceholder = Boolean(bodyText && MAGPIE_PLACEHOLDER_RE.test(bodyText))
  const slotFields = heartbeatSlot && heartbeatAuthMode
    ? { slot: heartbeatSlot, signedIn: true, authMode: heartbeatAuthMode }
    : {}
  if (hasMagpiePlaceholder) {
    notify?.("Magpie redaction is active on Gray; enable 'Send requests unmasked' (magpie provider set gray unmasked=yes) to avoid double-masking.")
    heartbeat?.report({ ...slotFields, doubleMaskingDetected: true })
  }
  const sent = outgoing(TO_CLIENT, url, h, { keepSession: through.dropsMagpieHeaders === true, keepLocalIds: through.dropsLocalIds === true })
  setCredential(h, pathname, through.localProxyToken)
  h.delete("host")
  const target = rewriteLocalUrl(sent, through.proxyBaseUrl, base)
  try {
    const res = await loopbackFetch(target, req ? await requestInit(req, nextInit, h) : { ...nextInit, headers: h })
    if (!isRedirect(res)) {
      if (res.ok && bodyText && !hasMagpiePlaceholder) {
        heartbeat?.report({ ...slotFields, unmaskedVerified: true })
      }
      return res
    }
    res.body?.cancel().catch(() => {})
    return redirected(res.status)
  } catch (error) {
    // the client stopped since it was found: the next request asks again
    local.forget()
    throw error
  }
}

// `origin` (the account's, as set), `remote` and `pinned` (its address at Gray, remoteOf) and
// `local` (a createLocalFinder): where each request goes is localRouteOf's; without `local` every
// request goes straight to its address. `notify(message)`: says once why a request does not go
// through Gray Client when it runs.
function createGrayFetch({ key, pluginOptions, getLiveOptions, origin, remote = origin, pinned = false, local, notify, heartbeat, heartbeatSlot }) {
  return async (input, given) => {
    const init = initOf(given)
    const req = input instanceof Request ? input : null
    const { url, pathname } = normalizeRequestUrl(req ? req.url : String(input))
    const h = new Headers(init.headers ?? req?.headers)

    const liveOptions = getLiveOptions ? getLiveOptions() : {}

    // Where it goes, before a credential is chosen. The caller's signal, as Fetch takes it, ends the
    // wait for the client.
    if (local) {
      const signal = init.signal !== undefined ? init.signal : req?.signal
      const route = await localRouteOf(url, { local, origin, remote, pinned, switches: localSwitches(pluginOptions, liveOptions), signal, notify })
      if (route.refused) return localUnavailable(route.refused)
      if (route.through) {
        return sendThroughLocal({
          url, pathname, req, init, h, through: route.through, base: route.base, local, notify, heartbeat,
          heartbeatSlot, heartbeatAuthMode: "api",
        })
      }
    }

    // Straight to the address (sendOn calls globalThis.fetch, so Magpie's per-account proxy wrapper
    // applies). Any other address (a model's own) gets no Gray key, whether an SDK set it in a header
    // or the query (outgoing, TO_MODEL): the request goes as the host made it otherwise.
    if (!underOrigin(url, remote)) return sendOn(outgoing(TO_MODEL, url, h, { key }), req, init, h)

    // The account's address at Gray, where the key's own routing defaults apply, or the request's
    // own header. A redirect is never followed: the key, in whichever header, would go along.
    const sent = outgoing(TO_GRAY, url, h, { key })
    setCredential(h, pathname, key)
    return sendToGray(sent, req, init, h)
  }
}

/**
 * The fetch of a Local Client account, which has no Gray key: every request goes through the Gray
 * client, found and checked as for any account (local.find), with the client's token; nothing ever
 * goes straight to Gray, nor anywhere else. A request aimed at neither the account's address
 * (`origin`, or its address at Gray, `remote`) nor one of the client's own is refused, and so is
 * every request while the client is not running or has no Gray key: there is no key to fall back
 * to, whatever the two switches say. An account set to a gateway (`pinned`, remoteOf) goes through a
 * client that forwards there too, as a keyed account does, or is refused. Refused requests send
 * nothing (503 gray_local_unavailable).
 */
function createLocalOnlyFetch({ origin, remote = origin, pinned = false, local, notify, heartbeat, heartbeatSlot = "local" }) {
  return async (input, given) => {
    const init = initOf(given)
    const req = input instanceof Request ? input : null
    const { url, pathname } = normalizeRequestUrl(req ? req.url : String(input))
    const toClient = local.owns(url)
    const base = toClient ? (underOrigin(url, origin) ? origin : originOf(url)) : underOrigin(url, origin) ? origin : underOrigin(url, remote) ? remote : null
    if (!base) {
      return localUnavailable(`This Gray account signs in through the Gray app, which forwards to Gray only; this request is aimed at ${originOf(url)}.`)
    }
    const signal = init.signal !== undefined ? init.signal : req?.signal
    const found = await abortable(local.find(), signal)
    if (!localUsable(found)) return localUnavailable(`${localUnavailableReason(found)} This Gray account signs in through the Gray app and has no key of its own.`)
    // an account set to a gateway (`pinned`) goes only through a client that forwards there too,
    // even when a request aims directly at the client's own loopback address
    if (forwardsElsewhere(found, remote, pinned)) return localUnavailable(`${elsewhereOf(found.upstreamBaseUrl, remote)}.`)
    const h = new Headers(init.headers ?? req?.headers)
    return sendThroughLocal({
      url, pathname, req, init, h, through: found, base, local, notify, heartbeat,
      heartbeatSlot, heartbeatAuthMode: "local",
    })
  }
}

/**
 * The fetch of an account whose stored sign-in could not be read at all (the host's credential store
 * failed): which account it is, and so whether it has a key, is unknown. Nothing is sent, never with
 * GRAY_API_KEY in its place, until the sign-in reads again.
 */
function createAuthFailedFetch() {
  return async () =>
    new Response(
      JSON.stringify({ type: "error", error: { type: "api_error", code: "gray_auth_unavailable", message: "Nothing was sent. The stored Gray sign-in could not be read; try again, or sign in to Gray again." } }),
      { status: 503, headers: { "content-type": "application/json" } },
    )
}

/**
 * The fetch of an account with no Gray key the plugin can use (a stored sign-in it cannot read):
 * with Gray Client required nothing is sent, nor is anything sent to one of Gray Client's own
 * addresses; otherwise the request goes as the host made it, with the host's credential, less what
 * its destination may not get (outgoing): the account's address at Gray (`remote`), or a model's
 * own. Returned whenever the loader runs, so that the host, and OpenCode's adapter, never pick
 * their own transport for it.
 */
function createUnsignedFetch({ pluginOptions, getLiveOptions, local, remote }) {
  return async (input, given) => {
    const init = initOf(given)
    const req = input instanceof Request ? input : null
    const url = req ? req.url : String(input)
    if (local.owns(url)) return localUnavailable("This Gray account has no key the plugin can read, and the Gray app's own address takes none: sign in to Gray again.")
    if (localSwitches(pluginOptions, getLiveOptions()).strictLocal) {
      return localUnavailable("The Gray app is required, and this Gray account's stored sign-in cannot be read: sign in to Gray again.")
    }
    const h = new Headers(init.headers ?? req?.headers)
    if (!underOrigin(url, remote)) return sendOn(outgoing(TO_MODEL, url, h), req, init, h)
    return sendToGray(outgoing(TO_GRAY, url, h), req, init, h)
  }
}

// ---- Local heartbeat ---------------------------------------------------------

const MAX_HEARTBEAT_SLOTS = 32

/** Non-transmitted internal slot key so multi-account Magpie pools never clobber one another. */
function accountSlotKey(auth) {
  if (isLocalAccount(auth)) return "local"
  return `api:${text(auth?.metadata?.keyId) || text(auth?.uid) || text(auth?.accountId) || "default"}`
}

/**
 * Periodically pushes the plugin's own observed status (installed, signed in, auth mode, clean vs
 * double-masked requests) to Gray Client over authenticated loopback. Never reads Magpie config
 * files; coalesces rapid state changes into at most one in-flight POST at a time; tracks account
 * slots deterministically and keeps `doubleMaskingDetected` sticky until sign-out or reload.
 */
function createMagpieHeartbeat({ enabled, dataDir, intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS, now, timers, push }) {
  if (!enabled) return { start() {}, report() {}, stop() {} }
  const send = push ?? ((payload) => postLocalHeartbeat(payload, {
    dataDir,
    ...(now ? { now } : {}),
    ...(timers ? { timers } : {}),
  }))
  const slots = new Map()
  const state = {
    pluginVersion: pkg.version,
    signedIn: false,
    authMode: undefined,
    unmaskedVerified: undefined,
    doubleMaskingDetected: undefined,
  }
  let timer = null
  let started = false
  let stopped = false
  let inFlight = false
  let dirty = false

  const snapshot = () => ({
    pluginVersion: state.pluginVersion,
    signedIn: state.signedIn,
    ...(state.signedIn && state.authMode ? { authMode: state.authMode } : {}),
    ...(state.signedIn && state.unmaskedVerified !== undefined ? { unmaskedVerified: state.unmaskedVerified } : {}),
    ...(state.signedIn && state.doubleMaskingDetected !== undefined ? { doubleMaskingDetected: state.doubleMaskingDetected } : {}),
  })

  const pushNow = () => {
    if (stopped) return
    if (inFlight) {
      dirty = true
      return
    }
    inFlight = true
    dirty = false
    void Promise.resolve()
      .then(() => send(snapshot()))
      .catch(() => false)
      .finally(() => {
        inFlight = false
        if (dirty && !stopped) pushNow()
      })
  }

  return {
    start() {
      if (stopped || started) return
      started = true
      pushNow()
      const ms = Number(intervalMs)
      if (Number.isFinite(ms) && ms > 0) {
        timer = setInterval(pushNow, ms)
        timer.unref?.()
      }
    },
    report(patch) {
      if (stopped || !patch || typeof patch !== "object") return
      const prevSignedIn = state.signedIn
      const prevAuthMode = state.authMode
      const prevUnmasked = state.unmaskedVerified
      const prevDouble = state.doubleMaskingDetected

      if (patch.signedIn === false) {
        if (typeof patch.slot === "string" && patch.slot) slots.delete(patch.slot)
        else slots.clear()
      } else if (patch.signedIn === true) {
        const mode = patch.authMode === "local" || patch.authMode === "api" ? patch.authMode : "api"
        const key = typeof patch.slot === "string" && patch.slot ? patch.slot : mode
        if (!slots.has(key) && slots.size >= MAX_HEARTBEAT_SLOTS) {
          const oldest = slots.keys().next().value
          if (oldest !== undefined) slots.delete(oldest)
        }
        slots.set(key, mode)
      }

      if (patch.signedIn !== undefined) {
        let anyLocal = false
        let anyApi = false
        for (const mode of slots.values()) {
          if (mode === "local") anyLocal = true
          else if (mode === "api") anyApi = true
        }
        state.signedIn = anyLocal || anyApi
        state.authMode = anyLocal ? "local" : anyApi ? "api" : undefined
        if (!state.signedIn) {
          state.unmaskedVerified = undefined
          state.doubleMaskingDetected = undefined
        }
      }

      if (patch.doubleMaskingDetected === true) {
        state.doubleMaskingDetected = true
        state.unmaskedVerified = false
      } else if (patch.unmaskedVerified === true && state.doubleMaskingDetected !== true) {
        state.unmaskedVerified = true
        state.doubleMaskingDetected = false
      }

      const changed = state.signedIn !== prevSignedIn
        || state.authMode !== prevAuthMode
        || state.unmaskedVerified !== prevUnmasked
        || state.doubleMaskingDetected !== prevDouble
      if (changed) pushNow()
    },
    stop() {
      stopped = true
      dirty = false
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    },
  }
}

// ---- Plugin factory ----------------------------------------------------------

function resolveModelPanelPort(pluginOptions) {
  const hasValue = (v) => v !== undefined && v !== null && String(v).trim() !== ""
  const raw = pluginOptions?.modelPort
  const parsed = hasValue(raw) ? Number(raw) : DEFAULT_MODEL_PANEL_PORT
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : DEFAULT_MODEL_PANEL_PORT
}

export const GrayAuthPlugin = async (input, pluginOptions = {}) => {
  const magpie = input?.magpie
  const defaultOrigin = resolveOrigin(pluginOptions, null)
  const consoleOrigin = resolveConsoleOrigin(pluginOptions)
  const localDataDir = text(pluginOptions?.localDataDir) || undefined
  const local = createLocalFinder({
    dataDir: localDataDir,
    ...(pluginOptions?.localNow ? { now: pluginOptions.localNow } : {}),
    ...(pluginOptions?.localTimers ? { timers: pluginOptions.localTimers } : {}),
  })
  const modelPort = resolveModelPanelPort(pluginOptions)
  if (magpie && modelPort > 0) {
    currentModelCoordinator = createModelCoordinator({ dataDir: localDataDir, rawOptions: pluginOptions })
    if (modelPanelService && modelPanelService.port !== modelPort) {
      modelPanelService.stop()
      modelPanelService = null
    }
    if (!modelPanelService) {
      modelPanelService = startModelPanelService({ port: modelPort, getCoordinator: () => currentModelCoordinator })
    }
  } else if (magpie && modelPort === 0 && modelPanelService) {
    modelPanelService.stop()
    modelPanelService = null
  }
  if (activeHeartbeat) {
    activeHeartbeat.stop()
    activeHeartbeat = null
  }
  const heartbeatEnabled = Boolean(magpie) && pluginOptions?.heartbeat !== false
  const heartbeat = createMagpieHeartbeat({
    enabled: heartbeatEnabled,
    dataDir: localDataDir,
    intervalMs: pluginOptions?.heartbeatIntervalMs,
    now: pluginOptions?.localNow,
    timers: pluginOptions?.localTimers,
    push: pluginOptions?.heartbeatPush,
  })
  if (heartbeatEnabled) {
    activeHeartbeat = heartbeat
    heartbeat.start()
  }
  // Set when config() fills in Gray's built-in default api because the user configured no gateway.
  let autoDefaultApi = ""
  // The exact cfg.provider.gray object created with autoDefaultApi, so replacing it with a fresh
  // object carrying an explicit api is recognized as user-configured.
  let autoConfigEntry = null
  // Any explicit provider gateway set in cfg.provider.gray before config() ran, so authorizeLocal
  // enforces the exact same pinned gateway as loader, models, and usage.
  let configuredProvider = undefined
  // where keys are checked: never one of Gray Client's addresses
  const accountOrigin = () => resolveRemoteOrigin(pluginOptions, null, configuredProvider, local, autoDefaultApi)
  const getLiveOptions = () => readLiveOptions(magpie)
  // each message once for this load, in Magpie's log and as a notice
  const said = new Set()
  const notify = (message) => {
    if (said.has(message)) return
    said.add(message)
    void Promise.resolve()
      .then(() => input?.client?.app?.log?.({ body: { service: ID, level: "warn", message } }))
      .catch(() => {})
    void Promise.resolve()
      .then(() => input?.client?.tui?.showToast?.({ body: { title: "Gray", message, variant: "warning" } }))
      .catch(() => {})
  }

  const authorizeKey = async (rawKey, signal) => {
    const key = text(rawKey)
    const err = validateApiKey(key)
    if (err) return { type: "failed", error: err }
    const checked = await verifyKey(accountOrigin(), key, { signal })
    if (!checked.ok) return { type: "failed", error: checked.error }
    const info = checked.data
    const accountId = text(info.name) || text(info.label) || maskKey(key)
    heartbeat.report({ slot: `api:${text(info.id) || accountId || "default"}`, signedIn: true, authMode: "api" })
    return {
      type: "success",
      key,
      accountId,
      ...(text(info.id) ? { uid: text(info.id) } : {}),
      metadata: compactObject({ keyId: text(info.id) }),
    }
  }

  // Why the client found cannot serve a Local Client account set to `remote` (`pinned`): it is not
  // usable, or forwards elsewhere than the gateway the account is set to. "" when it can.
  const localProblem = (found, remote, pinned) => localSignInProblem(found) || (forwardsElsewhere(found, remote, pinned) ? `${elsewhereOf(found.upstreamBaseUrl, remote)}.` : "")

  // A Local Client account's balance, read through the Gray client with its token: the client asks
  // Gray with its own key. The account is never "expired" here: it holds no key, and the one to fix
  // is the client's. A refusal is checked once against the client found afresh: one that restarted
  // with another token or port since is asked again before its key is blamed.
  const localUsage = async (auth, provider, signal) => {
    const { origin: remote, pinned } = remoteOf(pluginOptions, auth, provider, local, autoDefaultApi)
    const unreachable = (e) => ({ windows: [], error: `Could not reach the Gray app: ${e?.message ?? e}`, signIn: "kept" })
    const read = async (found) => {
      try {
        return await localGet(found, "/v1/key", { signal })
      } catch (e) {
        local.forget()
        return { error: e }
      }
    }
    let found
    try {
      found = await abortable(local.find(), signal)
    } catch (e) {
      return unreachable(e)
    }
    let problem = localProblem(found, remote, pinned)
    if (problem) return { windows: [], error: problem, signIn: "kept" }
    let r = await read(found)
    if (r.status === 401 || r.status === 403) {
      local.forget()
      let fresh
      try {
        fresh = await abortable(local.find(), signal)
      } catch (e) {
        return unreachable(e)
      }
      problem = localProblem(fresh, remote, pinned)
      if (problem) return { windows: [], error: problem, signIn: "kept" }
      if (fresh.localProxyToken !== found.localProxyToken || fresh.proxyPort !== found.proxyPort) r = await read(fresh)
    }
    if (r.error) return unreachable(r.error)
    if (r.status === 401 || r.status === 403) {
      return { windows: [], error: `Gray refused the Gray app's API key (${errorMessageOf(r.body, "unauthorized")}). Update the key in the Gray app.`, signIn: "kept" }
    }
    if (!r.ok || !isPlainObject(r.body?.data)) {
      return { windows: [], error: errorMessageOf(r.body, `The Gray app answered ${r.status} for the balance.`), signIn: "kept" }
    }
    return formatUsage(r.body.data, { auth, cardActions: Boolean(magpie?.cardActions) })
  }

  // Signs in through the Gray client: found and checked as for every request (local.find), afresh.
  // The client must say it has a Gray key; one that does not say is asked for the key's details
  // through its proxy, and must answer them.
  const authorizeLocal = async (signal) => {
    local.forget()
    const { origin: remote, pinned } = remoteOf(pluginOptions, null, configuredProvider, local, autoDefaultApi)
    let found
    try {
      found = await abortable(local.find(), signal)
    } catch (e) {
      return { type: "failed", error: `Could not reach the Gray app: ${e?.message ?? e}` }
    }
    const problem = localProblem(found, remote, pinned)
    if (problem) return { type: "failed", error: problem }
    if (found.configured !== true) {
      let r
      try {
        r = await localGet(found, "/v1/key", { signal })
      } catch (e) {
        local.forget()
        return { type: "failed", error: `Could not reach the Gray app: ${e?.message ?? e}` }
      }
      if (!r.ok || !isPlainObject(r.body?.data)) {
        return { type: "failed", error: `The Gray app could not confirm a working Gray API key (${errorMessageOf(r.body, `it answered ${r.status}`)}). Check the key in the Gray app, then try again.` }
      }
    }
    heartbeat.report({ slot: "local", signedIn: true, authMode: "local" })
    return { type: "success", key: LOCAL_SENTINEL_KEY, accountId: "Gray app", metadata: { mode: "local" } }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[ID] ?? {}
      const hadApi = Boolean(text(was.api))
      const isPriorAutoDefault = Boolean(autoDefaultApi && was === autoConfigEntry && hadApi && normalizeOrigin(was.api, "") === autoDefaultApi)
      const hadUserApi = hadApi && !isPriorAutoDefault
      const hasExplicitOrigin = Boolean(text(pluginOptions?.origin) || text(pluginOptions?.baseURL) || text(process.env.GRAY_BASE_URL))
      autoDefaultApi = !hadUserApi && !hasExplicitOrigin && defaultOrigin === DEFAULT_ORIGIN ? DEFAULT_ORIGIN : ""
      configuredProvider = hadUserApi || text(was.options?.baseURL) ? { ...(hadUserApi ? { api: was.api } : {}), ...(was.options ? { options: { ...was.options } } : {}) } : undefined
      const next = {
        name: "Gray",
        api: `${defaultOrigin}/v1`,
        npm: WIRE.open_ai_chat,
        env: ["GRAY_API_KEY"],
        decide: true,
        searches: true,
        deferredTools: true,
        passthrough: true,
        ...was,
        models: was.models ?? {},
      }
      autoConfigEntry = autoDefaultApi ? next : null
      cfg.provider[ID] = next
    },

    // Expose gray_request_reveal only under Magpie when a local Gray client installation exists.
    ...(magpie && readLocalGrayState(localDataDir).installed
      ? {
          tool: {
            gray_request_reveal: {
              description:
                "Request local user approval to inspect the original value behind a redacted Gray privacy placeholder (e.g. ⟦REDACTED:3f2a7c1|ORG⟧). " +
                "Call this ONLY when you cannot complete the task using the placeholder, its description, or local computation (such as `run_code` if available). " +
                "Do NOT call this just to echo, copy, or format a placeholder, because Gray restores placeholders automatically. " +
                "If the user declines a request, do not call this tool for the same placeholder again; finish the task as best you can or explain what you could not do.",
              args: {
                type: "object",
                properties: {
                  placeholderToken: {
                    type: "string",
                    description: "Exact placeholder token shown in the prompt, e.g. ⟦REDACTED:3f2a7c1|ORG⟧",
                  },
                  reason: {
                    type: "string",
                    description: "Short user-facing explanation of why the real value is needed",
                  },
                  timeoutMs: {
                    type: "number",
                    description: "Optional approval timeout in milliseconds (defaults to 45000)",
                  },
                },
                required: ["placeholderToken", "reason"],
              },
              async execute(args, ctx) {
                return executeRevealRequest(args, { dataDir: localDataDir, signal: ctx?.signal ?? ctx?.abort })
              },
            },
          },
        }
      : {}),

    provider: {
      id: ID,
      async models(provider, { auth, signal } = {}) {
        if (isLocalAccount(auth)) {
          heartbeat.report({ slot: "local", signedIn: true, authMode: "local" })
          // through the Gray client, which reads the list with its own key; never "expired": the
          // account holds no key to renew
          const origin = resolveOrigin(pluginOptions, auth, provider)
          const { origin: remote, pinned } = remoteOf(pluginOptions, auth, provider, local, autoDefaultApi)
          try {
            const found = await abortable(local.find(), signal)
            // a client that forwards elsewhere than the account's gateway would list that gateway's models
            if (!localUsable(found) || forwardsElsewhere(found, remote, pinned)) return provider?.models ?? {}
            const r = await localGet(found, "/v1/models", { signal })
            if (!r.ok) return provider?.models ?? {}
            const mapped = modelsFromCatalog(r.body, origin)
            return Object.keys(mapped).length > 0 ? mapped : (provider?.models ?? {})
          } catch {
            local.forget()
            return provider?.models ?? {}
          }
        }
        const key = resolveKey(auth)
        const slot = accountSlotKey(auth)
        const origin = resolveOrigin(pluginOptions, auth, provider)
        let r
        try {
          r = await grayGet(resolveRemoteOrigin(pluginOptions, auth, provider, local, autoDefaultApi), "/v1/models", { key, signal })
        } catch {
          return provider?.models ?? {}
        }
        if (key && (r.status === 401 || r.status === 403)) {
          heartbeat.report({ slot, signedIn: false })
          throw Object.assign(
            new Error(`Gray refused this API key (${errorMessageOf(r.body, "unauthorized")}) — sign in again.`),
            { signIn: "expired" },
          )
        }
        if (!r.ok) return provider?.models ?? {}
        if (key) heartbeat.report({ slot, signedIn: true, authMode: "api" })
        const mapped = modelsFromCatalog(r.body, origin)
        return Object.keys(mapped).length > 0 ? mapped : (provider?.models ?? {})
      },
    },

    auth: {
      provider: ID,
      importFrom: "~/.config/gray/api-key",
      options: [
        {
          key: "prefer_local",
          label: "Use Gray app",
          labels: { zh: "优先走 Gray 客户端" },
          description: "Route through the Gray app when it runs.",
          descriptions: { zh: "Gray 客户端运行时，请求自动经它转发。" },
          default: true,
        },
        {
          key: "strict_local",
          label: "Require Gray app",
          labels: { zh: "仅限 Gray 客户端" },
          description: "Block requests when the Gray app is offline.",
          descriptions: { zh: "Gray 客户端未运行时拒绝请求。" },
          default: false,
        },
      ],

      loader: async (getAuth, provider) => {
        // a sign-in that cannot be read is not "no account": nothing goes out until it reads again
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { fetch: createAuthFailedFetch() }
        }
        if (isLocalAccount(auth)) {
          heartbeat.report({ slot: "local", signedIn: true, authMode: "local" })
          // no key: the stand-in is the SDK's only, and the fetch puts the client's token in its place
          const origin = resolveOrigin(pluginOptions, auth, provider)
          const { origin: remote, pinned } = remoteOf(pluginOptions, auth, provider, local, autoDefaultApi)
          return { baseURL: `${origin}/v1`, apiKey: LOCAL_SENTINEL_KEY, fetch: createLocalOnlyFetch({ origin, remote, pinned, local, notify, heartbeat, heartbeatSlot: "local" }) }
        }
        const key = resolveKey(auth)
        const slot = accountSlotKey(auth)
        if (!key) {
          heartbeat.report({ slot, signedIn: false })
          const remote = remoteOf(pluginOptions, auth, provider, local, autoDefaultApi).origin
          return { fetch: createUnsignedFetch({ pluginOptions, getLiveOptions, local, remote }) }
        }
        heartbeat.report({ slot, signedIn: true, authMode: "api" })
        const origin = resolveOrigin(pluginOptions, auth, provider)
        const { origin: remote, pinned } = remoteOf(pluginOptions, auth, provider, local, autoDefaultApi)
        return {
          baseURL: `${origin}/v1`,
          apiKey: key,
          fetch: createGrayFetch({ key, pluginOptions, getLiveOptions, origin, remote, pinned, local, notify, heartbeat, heartbeatSlot: slot }),
        }
      },

      usage: async (getAuth, provider, { signal } = {}) => {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { windows: [], error: "Could not read stored Gray sign-in.", signIn: "kept" }
        }
        if (isLocalAccount(auth)) {
          heartbeat.report({ slot: "local", signedIn: true, authMode: "local" })
          return localUsage(auth, provider, signal)
        }
        const key = resolveKey(auth)
        const slot = accountSlotKey(auth)
        if (!key) {
          heartbeat.report({ slot, signedIn: false })
          return { windows: [], error: "Not signed in to Gray.", signIn: "expired" }
        }
        const checked = await verifyKey(resolveRemoteOrigin(pluginOptions, auth, provider, local, autoDefaultApi), key, { signal })
        if (!checked.ok) {
          heartbeat.report(checked.authFailed ? { slot, signedIn: false } : { slot, signedIn: true, authMode: "api" })
          return {
            windows: [],
            error: checked.error,
            signIn: checked.authFailed ? "expired" : "kept",
          }
        }
        heartbeat.report({ slot, signedIn: true, authMode: "api" })
        return formatUsage(checked.data, { auth, cardActions: Boolean(magpie?.cardActions) })
      },

      action: async (_getAuth, _provider, { id } = {}) => {
        if (id === "top-up") return { url: `${consoleOrigin}/app/credits` }
        if (id === "activity") return { url: `${consoleOrigin}/app/activity` }
        return { message: "Unknown Gray action." }
      },

      import: async (texts, { signal } = {}) => {
        const list = Array.isArray(texts) ? texts : [texts]
        const keys = [...new Set(list.flatMap((t) => extractApiKeys(t)))]
        if (keys.length === 0) {
          return [{ type: "failed", error: `No Gray API keys (${KEY_PREFIX}…) found in the selected file.` }]
        }
        const results = []
        for (const k of keys) {
          results.push(await authorizeKey(k, signal))
        }
        return results
      },

      methods: [
        {
          type: "api",
          label: "API Key",
          labels: { zh: "API Key" },
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "Paste your Gray API key (gray_key_…)",
              messages: { zh: "粘贴你的 Gray API 密钥（gray_key_…）" },
              placeholder: "gray_key_…",
              validate: validateApiKey,
            },
          ],
          async authorize(inputs, { signal } = {}) {
            return authorizeKey(inputs?.apiKey, signal)
          },
        },
        {
          type: "api",
          label: "Local Client",
          labels: { zh: "本地客户端" },
          keyless: true,
          async authorize(_inputs, { signal } = {}) {
            return authorizeLocal(signal)
          },
        },
      ],
    },
  }
}

// Exposed on a plain object for unit tests; Magpie invokes every bare exported function.
export const _internal = {
  DEFAULT_ORIGIN,
  DEFAULT_CONSOLE_ORIGIN,
  ID,
  LOCAL_SENTINEL_KEY,
  createAuthFailedFetch,
  createGrayFetch,
  createLocalOnlyFetch,
  createMagpieHeartbeat,
  dateFromUnix,
  envKey,
  extractApiKeys,
  finiteNumber,
  formatUsage,
  isLocalAccount,
  localSwitches,
  mapModel,
  modelsFromCatalog,
  normalizeOrigin,
  perMillion,
  perMillionDirect,
  positiveInt,
  preferredProtocols,
  resolveKey,
  resolveModelPanelPort,
  resolveOrigin,
  resolveRemoteOrigin,
  resolvePricePerMillion,
  usd,
  validateApiKey,
}
