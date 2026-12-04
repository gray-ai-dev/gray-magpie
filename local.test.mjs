// Gray Local (~/.gray-local): finding the client, and the account's requests going through its
// local proxy when it runs. A fake client listens on 127.0.0.1 in a folder of its own; nothing
// here reads the user's ~/.gray-local.

import { after, beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import zlib, { gzipSync } from "node:zlib"

import { GrayAuthPlugin, _internal } from "./index.mjs"
import { createLocalFinder, discoverLocalGray, isLoopbackHost, readLocalGrayState, readTomlTopLevelScalars, rewriteLocalUrl } from "./local.mjs"
import { setup as setupOpencode2 } from "./opencode2.mjs"
import * as opencodeEntry from "./opencode.mjs"

const REAL_FETCH = globalThis.fetch
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "gray-local-test-")))
after(() => rmSync(ROOT, { recursive: true, force: true }))
// the account's address at Gray is the default one here, and a key only the account's, whatever the shell says
delete process.env.GRAY_BASE_URL
delete process.env.GRAY_API_KEY
// the plugin's record of the client's ports: a new one for each test, never the user's
beforeEach(() => {
  process.env.XDG_STATE_HOME = mkdtempSync(join(ROOT, "state-"))
})
const portsRecord = () => join(process.env.XDG_STATE_HOME, "gray-magpie", "local-ports")

const ORIGIN = "https://api.gray.ai"
const KEY = "gray_key_live_12345678"
const ACCOUNT = { type: "api", key: KEY, metadata: { mode: "interactive" } }

const bodyText = async (body) => (body === undefined || body === null ? undefined : new Response(body).text())

// Every request the plugin sends through globalThis.fetch, answered with `{}`. Nothing for Gray Local
// goes this way: the client's proxy records its own.
function stubFetch(t, handler = () => new Response("{}", { headers: { "content-type": "application/json" } })) {
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const req = input instanceof Request ? input : null
    const body = init.body !== undefined ? await bodyText(init.body) : req && req.method !== "GET" ? await req.clone().text() : undefined
    calls.push({ url: req ? req.url : String(input), method: init.method ?? req?.method ?? "GET", headers: new Headers(init.headers ?? req?.headers), body })
    return handler(req ? req.url : String(input))
  }
  t.after(() => {
    globalThis.fetch = REAL_FETCH
  })
  return calls
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => resolve(server.address().port))
  })
}

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

// A server on 127.0.0.1 (on `port`, else any) that records each request it gets, and answers with
// `handler` (else `{}`).
async function startServer(t, handler, port = 0) {
  const received = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") }
    received.push(record)
    if (handler) return handler(req, res, record)
    res.writeHead(200, { "content-type": "application/json" })
    res.end("{}")
  })
  const bound = await listen(server, port)
  t.after(() => close(server))
  return { port: bound, url: `http://127.0.0.1:${bound}`, received, close: () => close(server) }
}

// The console page as Gray Local serves it (core/ui/page.ts): its token in a script at its start.
const consolePage = (uiToken) =>
  `<!doctype html><html><head><title>Gray</title>\n  <script nonce="bm9uY2Utbm9uY2Utbm9uY2U=">window.__GRAY_UI_TOKEN__=${JSON.stringify(uiToken)};</script>\n  </head><body></body></html>`

// A Gray Local as the client lays itself out: tokens.json, config.toml and daemon.pid in its data
// directory; its console serving its page with no credential (or `page`), and with its token
// /api/overview as Gray Local's does (or `overview`) and, with `routing` (a client with routing,
// `{ enabled }`), /api/routing/state; its proxy recording what it gets and answering with `proxy`
// (else `{}`). `consoleRequests` holds every request the console got. `portsInConfig: false`: a
// client started with its ports on the command line, so that only daemon.pid names them.
async function startFakeLocal(t, { configured = true, overview, page, proxy, tokens, routing = { enabled: true }, upstreamBaseUrl = ORIGIN, portsInConfig = true } = {}) {
  const dataDir = mkdtempSync(join(ROOT, "data-"))
  const uiToken = "ui-token-test-123"
  const proxyToken = "local-proxy-token-456"
  const consoleRequests = []
  let overviews = 0
  let connections = 0

  const proxyServer = await startServer(t, proxy)
  const proxyPort = proxyServer.port
  const json = (res, body, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const uiServer = http.createServer((req, res) => {
    consoleRequests.push({ method: req.method, url: req.url, headers: req.headers })
    if (req.method === "GET" && req.url === "/") {
      if (page) return page(req, res)
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(consolePage(uiToken))
      return
    }
    if (req.headers["x-gray-ui-token"] !== uiToken) return json(res, { error: "Invalid UI token" }, 401)
    if (req.url === "/api/overview") {
      overviews += 1
      if (overview) return overview(req, res, { proxyPort, proxyToken })
      return json(res, {
        proxy: { listening: true, host: "127.0.0.1", port: proxyPort },
        upstreamBaseUrl,
        connection: { configured, upstreamBaseUrl },
        genericSetup: { baseUrl: `http://127.0.0.1:${proxyPort}`, localProxyToken: proxyToken },
      })
    }
    if (req.url === "/api/routing/state" && routing) return json(res, { rev: 1, settings: { enabled: routing.enabled, auto: true }, storeOk: true, agents: [], sessions: [] })
    json(res, { error: "Route not found" }, 404)
  })
  uiServer.on("connection", () => {
    connections += 1
  })
  const uiPort = await listen(uiServer)

  writeFileSync(join(dataDir, "tokens.json"), JSON.stringify(tokens ?? { localProxyToken: proxyToken, uiAuthToken: uiToken }), { mode: 0o600 })
  const ports = portsInConfig ? [`proxy_port = ${proxyPort}`, `ui_port = ${uiPort}`, ""] : []
  writeFileSync(join(dataDir, "config.toml"), [...ports, "[privacy]", "enabled = true"].join("\n"))
  const writePid = (extra = {}) =>
    writeFileSync(join(dataDir, "daemon.pid"), JSON.stringify({ pid: process.pid, proxyPort, uiPort, ...extra }))
  writePid()

  let stopped = false
  // as the client exits: its servers closed, its daemon.pid removed
  const stop = async () => {
    if (stopped) return
    stopped = true
    rmSync(join(dataDir, "daemon.pid"), { force: true })
    await Promise.all([proxyServer.close(), close(uiServer)])
  }
  t.after(stop)
  return { dataDir, proxyPort, uiPort, proxyToken, uiToken, received: proxyServer.received, consoleRequests, overviews: () => overviews, connections: () => connections, writePid, stop }
}

// A client's proxy that forwards each request to `upstream` with its own key, as Gray Local's does:
// the host and the local token replaced, and Magpie's `x-magpie-*` headers taken off when
// `dropsMagpie` (routing on) and sent on as they came when not (a released 0.1.0).
const relayTo = (upstream, { dropsMagpie }) => (req, res, record) => {
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (["host", "connection", "content-length", "authorization", "x-api-key", "x-goog-api-key"].includes(name)) continue
    if (dropsMagpie && name.startsWith("x-magpie-")) continue
    headers[name] = value
  }
  headers.authorization = "Bearer gray_key_of_the_client_1234"
  const out = http.request({ hostname: "127.0.0.1", port: upstream.port, path: req.url, method: req.method, headers }, (reply) => {
    res.writeHead(reply.statusCode ?? 502, reply.headers)
    reply.pipe(res)
  })
  out.on("error", () => res.destroy())
  out.end(record.body)
}

// The plugin as Magpie loads it, with its switches, and the fetch of a signed-in account.
async function accountFetch(local, { live = {}, options = {}, account = ACCOUNT, provider } = {}) {
  const hooks = await GrayAuthPlugin({ magpie: { options: () => ({ ...live }) } }, { localDataDir: local.dataDir, ...options })
  const loaded = await hooks.auth.loader(async () => account, provider)
  return { hooks, fetch: loaded.fetch }
}

const post = (body = "{}", headers = {}) => ({ method: "POST", headers, body })

async function refusal(res) {
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.equal(body.error.code, "gray_local_unavailable")
  return body.error.message
}

function noKeyIn(received) {
  for (const r of received) {
    for (const value of Object.values(r.headers)) assert.equal(String(value).includes(KEY), false)
    assert.equal(r.url.includes(KEY), false)
  }
}

// ---- finding the client ------------------------------------------------------

test("readTomlTopLevelScalars parses top-level scalars and stops at [table]", () => {
  const file = join(ROOT, "sample.toml")
  writeFileSync(
    file,
    [
      "# comment",
      "upstream_base_url = 'https://api.gray.ai'",
      'note = "say \\"hi\\""',
      "proxy_port = 18784 # inline comment",
      "ui_port = 18785",
      "enabled = true",
      "",
      "[privacy]",
      "proxy_port = 9999",
    ].join("\n"),
  )
  assert.deepEqual(readTomlTopLevelScalars(file), {
    upstream_base_url: "https://api.gray.ai",
    note: 'say "hi"',
    proxy_port: 18784,
    ui_port: 18785,
    enabled: true,
  })
  assert.equal(readTomlTopLevelScalars(join(ROOT, "absent.toml")), undefined)
})

test("readLocalGrayState: no folder is no client; without a live daemon.pid the ports come from config.toml", () => {
  assert.equal(readLocalGrayState(join(ROOT, "does-not-exist")).installed, false)

  const dir = mkdtempSync(join(ROOT, "state-"))
  writeFileSync(join(dir, "tokens.json"), JSON.stringify({ localProxyToken: "tok1", uiAuthToken: "ui1" }))
  writeFileSync(join(dir, "config.toml"), "proxy_port = 9784\nui_port = 9785\n")
  // a daemon.pid of a process that is gone says nothing of the ports
  writeFileSync(join(dir, "daemon.pid"), JSON.stringify({ pid: 2 ** 22 + 1, proxyPort: 1111, uiPort: 2222 }))
  const state = readLocalGrayState(dir)
  assert.equal(state.installed, true)
  assert.equal(state.proxyPort, 9784)
  assert.equal(state.uiPort, 9785)
  assert.equal(state.proxyBaseUrl, "http://127.0.0.1:9784")
  assert.equal(state.localProxyToken, "tok1")
})

test("rewriteLocalUrl takes off the origin's path, keeps /v1beta and the query, and drops a key in the query whatever its case", () => {
  assert.equal(
    rewriteLocalUrl("https://api.gray.ai/v1/messages?beta=true", "http://127.0.0.1:8784", "https://api.gray.ai"),
    "http://127.0.0.1:8784/v1/messages?beta=true",
  )
  assert.equal(
    rewriteLocalUrl("https://example.test/svc/v1/chat/completions", "http://127.0.0.1:18784", "https://example.test/svc"),
    "http://127.0.0.1:18784/v1/chat/completions",
  )
  assert.equal(
    rewriteLocalUrl("https://host/team/v1beta/models/m:streamGenerateContent?alt=sse&KEY=k1&Api_Key=k2", "http://127.0.0.1:8784", "https://host/team"),
    "http://127.0.0.1:8784/v1beta/models/m:streamGenerateContent?alt=sse",
  )
})

test("discoverLocalGray finds a running client over loopback without globalThis.fetch, and a stopped one as not running", async (t) => {
  const calls = stubFetch(t, () => {
    throw new Error("globalThis.fetch is not for the probe")
  })
  const local = await startFakeLocal(t)
  const found = await discoverLocalGray({ dataDir: local.dataDir })
  assert.equal(found.running, true)
  assert.equal(found.configured, true)
  assert.equal(found.proxyBaseUrl, `http://127.0.0.1:${local.proxyPort}`)
  assert.equal(found.localProxyToken, local.proxyToken)
  assert.equal(calls.length, 0)

  await local.stop()
  const stopped = await discoverLocalGray({ dataDir: local.dataDir })
  assert.equal(stopped.running, false)
  assert.equal(stopped.installed, true)
})

test("the probe takes only Gray Local's own answer: HTML, another token, a proxy not listening, or another service's 404 is a client not running", async (t) => {
  const json = (res, body, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const impostors = {
    html: (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" })
      res.end("<!doctype html><title>Some app</title>")
    },
    "another token": (_req, res, { proxyPort }) =>
      json(res, { proxy: { listening: true, port: proxyPort }, connection: { configured: true }, genericSetup: { localProxyToken: "someone-elses" } }),
    "not listening": (_req, res, { proxyPort, proxyToken }) =>
      json(res, { proxy: { listening: false, port: proxyPort }, connection: { configured: true }, genericSetup: { localProxyToken: proxyToken } }),
    "no port": (_req, res, { proxyToken }) =>
      json(res, { proxy: { listening: true }, connection: { configured: true }, genericSetup: { localProxyToken: proxyToken } }),
    "a 404": (_req, res) => json(res, { error: "not found" }, 404),
  }
  const calls = stubFetch(t)
  for (const [name, overview] of Object.entries(impostors)) {
    // whatever answers on the proxy's port answers like another service
    const local = await startFakeLocal(t, { overview, proxy: (_req, res) => json(res, { error: "not found" }, 404) })
    assert.equal((await discoverLocalGray({ dataDir: local.dataDir })).running, false, name)

    // Gray Local used when it runs: straight to Gray, as when it does not run
    const used = await accountFetch(local)
    await used.fetch(`${ORIGIN}/v1/chat/completions`, post())
    // Gray Local required: refused, nothing sent
    const required = await accountFetch(local, { live: { strict_local: true } })
    assert.match(await refusal(await required.fetch(`${ORIGIN}/v1/chat/completions`, post())), /is not running\.$/)
    assert.equal(local.received.length, 0, name)
  }
  assert.equal(calls.length, Object.keys(impostors).length)
  for (const call of calls) assert.equal(call.url, `${ORIGIN}/v1/chat/completions`)
})

test("the console token goes only to a console whose page, asked with no credential, carries the token on disk; another app on its port gets none", async (t) => {
  const pages = {
    "another app": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" })
      res.end("<!doctype html><title>Some app</title>")
    },
    "another token": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" })
      res.end(consolePage("someone-elses-token"))
    },
    "a 404": (_req, res) => {
      res.writeHead(404)
      res.end()
    },
  }
  const calls = stubFetch(t)
  for (const [name, page] of Object.entries(pages)) {
    const local = await startFakeLocal(t, { page })
    assert.equal((await discoverLocalGray({ dataDir: local.dataDir })).running, false, name)
    const required = await accountFetch(local, { live: { strict_local: true } })
    assert.match(await refusal(await required.fetch(`${ORIGIN}/v1/chat/completions`, post())), /is not running\.$/)
    assert.deepEqual(local.consoleRequests.map((r) => r.url), ["/", "/"], name)
    for (const r of local.consoleRequests) assert.equal(r.headers["x-gray-ui-token"], undefined, name)
    assert.equal(local.received.length, 0, name)
  }
  assert.equal(calls.length, 0)

  // Gray Local's own page: then, and only then, the token reads its status
  const local = await startFakeLocal(t)
  assert.equal((await discoverLocalGray({ dataDir: local.dataDir })).running, true)
  assert.deepEqual(local.consoleRequests.map((r) => [r.url, r.headers["x-gray-ui-token"] ?? null]), [
    ["/", null],
    ["/api/overview", local.uiToken],
    ["/api/routing/state", local.uiToken],
  ])
})

test("the console token goes only on the connection the page was read on: one connection a probe, and none after the console closes it", async (t) => {
  const local = await startFakeLocal(t)
  assert.equal((await discoverLocalGray({ dataDir: local.dataDir })).running, true)
  assert.equal(local.connections(), 1)
  assert.equal(local.consoleRequests.length, 3)

  // a console that closes the page's connection: whatever answers next may not be Gray Local
  const closing = await startFakeLocal(t, {
    page: (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" })
      res.end(consolePage(closing.uiToken))
    },
  })
  assert.equal((await discoverLocalGray({ dataDir: closing.dataDir })).running, false)
  assert.deepEqual(closing.consoleRequests.map((r) => [r.url, r.headers["x-gray-ui-token"] ?? null]), [["/", null]])
  assert.equal(closing.connections(), 1)
})

test("the probe ends at its time limit however slowly the answer comes, and at an answer over its size cap", async (t) => {
  const trickle = await startFakeLocal(t, {
    overview: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      const timer = setInterval(() => res.write(" "), 50)
      res.on("close", () => clearInterval(timer))
    },
  })
  let started = Date.now()
  assert.equal((await discoverLocalGray({ dataDir: trickle.dataDir, timeoutMs: 400 })).running, false)
  assert.ok(Date.now() - started < 1500, `trickle ended after ${Date.now() - started} ms`)

  const huge = await startFakeLocal(t, {
    overview: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      const chunk = Buffer.alloc(256 * 1024, 0x20)
      const pump = () => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once("drain", pump)
      }
      pump()
    },
  })
  started = Date.now()
  assert.equal((await discoverLocalGray({ dataDir: huge.dataDir, timeoutMs: 10_000 })).running, false)
  assert.ok(Date.now() - started < 5000, `oversized answer ended after ${Date.now() - started} ms`)
})

test("the finder asks the client once while daemon.pid stays the same, again once it changes or is forgotten", async (t) => {
  const local = await startFakeLocal(t)
  const finder = createLocalFinder({ dataDir: local.dataDir, ttlMs: 60_000 })
  const [a, b] = await Promise.all([finder.find(), finder.find()])
  assert.equal(a.running && b.running, true)
  await finder.find()
  assert.equal(local.overviews(), 1)

  local.writePid({ startedAtMs: Date.now() })
  await finder.find()
  assert.equal(local.overviews(), 2)

  finder.forget()
  await finder.find()
  assert.equal(local.overviews(), 3)
})

test("each caller's abort ends its own wait for the client; the probe it shares goes on for the others", async (t) => {
  const hung = []
  const local = await startFakeLocal(t, { overview: (req) => hung.push(req) })
  const calls = stubFetch(t)
  const { fetch } = await accountFetch(local)

  const controller = new AbortController()
  const started = Date.now()
  const aborted = fetch(`${ORIGIN}/v1/chat/completions`, { ...post(), signal: controller.signal })
  const other = fetch(`${ORIGIN}/v1/chat/completions`, post())
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(aborted, { name: "AbortError" })
  assert.ok(Date.now() - started < 1000, `aborted after ${Date.now() - started} ms`)
  assert.equal(calls.length, 0)

  // the other caller waits for the probe's time limit, then goes straight to Gray
  assert.equal((await other).status, 200)
  assert.equal(local.overviews(), 1)
  assert.deepEqual(calls.map((c) => c.url), [`${ORIGIN}/v1/chat/completions`])

  // a signal aborted already: nothing is sent
  await assert.rejects(fetch(`${ORIGIN}/v1/chat/completions`, { ...post(), signal: AbortSignal.abort() }), { name: "AbortError" })
  assert.equal(calls.length, 1)
  assert.equal(local.received.length, 0)
})

// ---- the account's requests ---------------------------------------------------

test("a running client takes the account's requests over loopback, not globalThis.fetch: its address, its token in the header each path takes, Magpie's session headers, the body as it was; the key goes nowhere", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t, () => {
    throw new Error("globalThis.fetch is not for Gray Local")
  })
  const { fetch } = await accountFetch(local)

  await fetch(`${ORIGIN}/v1/messages`, post('{"model":"anthropic/claude-sonnet-5"}', { authorization: "Bearer wrong", "x-magpie-session": "s-1", "x-magpie-subagent": "a-1" }))
  await fetch(`${ORIGIN}/v1/chat/completions`, post("{}", { "x-magpie-session": "s-1" }))
  await fetch(new Request(`${ORIGIN}/v1/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse&key=${KEY}`, post('{"contents":[]}', { "content-type": "application/json" })))

  const [messages, chat, gemini] = local.received
  assert.equal(messages.method, "POST")
  assert.equal(messages.url, "/v1/messages")
  assert.equal(messages.headers["x-api-key"], local.proxyToken)
  assert.equal(messages.headers.authorization, undefined)
  assert.equal(messages.headers["anthropic-version"], "2023-06-01")
  assert.equal(messages.headers["x-magpie-session"], "s-1")
  assert.equal(messages.headers["x-magpie-subagent"], "a-1")
  assert.equal(messages.body, '{"model":"anthropic/claude-sonnet-5"}')

  assert.equal(chat.url, "/v1/chat/completions")
  assert.equal(chat.headers.authorization, `Bearer ${local.proxyToken}`)

  assert.equal(gemini.url, "/v1beta/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse")
  assert.equal(gemini.headers["x-goog-api-key"], local.proxyToken)
  assert.equal(gemini.headers["content-type"], "application/json")
  assert.equal(gemini.body, '{"contents":[]}')

  assert.equal(calls.length, 0)
  noKeyIn(local.received)
})

test("through the client a reply streams as it comes and the caller's abort ends it; a gzip reply is decoded as fetch does", async (t) => {
  let ended
  const closed = new Promise((resolve) => (ended = resolve))
  const local = await startFakeLocal(t, {
    proxy: (req, res) => {
      if (req.url === "/v1/responses") {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" })
        res.end(gzipSync('{"ok":true}'))
        return
      }
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: one\n\n")
      res.on("close", () => ended())
    },
  })
  stubFetch(t)
  const { fetch } = await accountFetch(local)

  const controller = new AbortController()
  const res = await fetch(`${ORIGIN}/v1/chat/completions`, { ...post(), signal: controller.signal })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "text/event-stream")
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.equal(new TextDecoder().decode(first.value), "data: one\n\n")
  controller.abort()
  await assert.rejects(reader.read(), { name: "AbortError" })
  await closed

  assert.deepEqual(await (await fetch(`${ORIGIN}/v1/responses`, post())).json(), { ok: true })
})

test("a redirect from the client is never followed: the request ends with 502 and nothing goes where it points", async (t) => {
  const elsewhere = await startServer(t)
  const local = await startFakeLocal(t, {
    proxy: (_req, res) => {
      res.writeHead(307, { location: `${elsewhere.url}/v1/messages` })
      res.end()
    },
  })
  const calls = stubFetch(t)
  const { fetch } = await accountFetch(local)
  const res = await fetch(`${ORIGIN}/v1/messages`, post('{"model":"m"}'))
  assert.equal(res.status, 502)
  assert.equal((await res.json()).error.code, "gray_api_redirected")
  assert.equal(local.received.length, 1)
  assert.equal(elsewhere.received.length, 0)
  assert.equal(calls.length, 0)
})

test("only the redirects Fetch would follow end a request; a 304 and its ETag come back as the client sent them", async (t) => {
  const local = await startFakeLocal(t, {
    proxy: (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(304, { etag: '"v7"' })
        return res.end()
      }
      // a 3xx with nowhere to go is no redirect either
      res.writeHead(302)
      res.end()
    },
  })
  stubFetch(t)
  const { fetch } = await accountFetch(local)
  const notModified = await fetch(`${ORIGIN}/v1/models`, { headers: { "if-none-match": '"v7"' } })
  assert.equal(notModified.status, 304)
  assert.equal(notModified.headers.get("etag"), '"v7"')
  assert.equal(local.received[0].headers["if-none-match"], '"v7"')
  assert.equal((await fetch(`${ORIGIN}/v1/chat/completions`, post())).status, 302)
})

test("Magpie's own headers never reach Gray through either client: a released one is sent none, one that takes them off is sent the session's two", async (t) => {
  // the nine Magpie's host takes off every fetch it carries, and one more of its kind
  const magpie = {
    "x-magpie-work-dir": "/Users/someone/project",
    "x-magpie-work-git": "git@example.test:team/repo.git",
    "x-magpie-fallback": "1",
    "x-magpie-session": "s-1",
    "x-magpie-subagent": "a-1",
    "x-magpie-effort": "high",
    "x-magpie-caller-agent": "build",
    "x-magpie-caller-name": "Build",
    "x-magpie-caller-via": "magpie",
    "x-magpie-trace": "t-1",
  }
  const magpieOf = (headers) => Object.keys(headers).filter((name) => name.startsWith("x-magpie-")).sort()
  const calls = stubFetch(t)
  for (const [name, routing, toClient] of [
    ["released 0.1.0, no routing", null, []],
    ["routing off: sends them on", { enabled: false }, []],
    ["routing on: takes them off", { enabled: true }, ["x-magpie-session", "x-magpie-subagent"]],
  ]) {
    const upstream = await startServer(t)
    const local = await startFakeLocal(t, { routing, proxy: relayTo(upstream, { dropsMagpie: routing?.enabled === true }) })
    const { fetch } = await accountFetch(local)
    assert.equal((await fetch(`${ORIGIN}/v1/messages`, post('{"model":"m"}', magpie))).status, 200)
    assert.equal((await fetch(new Request(`${ORIGIN}/v1/chat/completions`, post('{"model":"m"}', { ...magpie, "content-type": "application/json" })))).status, 200)
    assert.equal(upstream.received.length, 2, name)
    for (const r of upstream.received) assert.deepEqual(magpieOf(r.headers), [], name)
    for (const r of local.received) assert.deepEqual(magpieOf(r.headers), toClient, name)
  }
  assert.equal(calls.length, 0)
})

test("a stored sign-in the plugin cannot read: with Gray Local required nothing leaves, whichever transport the host would pick; else the request goes as the host made it", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  for (const account of [{ type: "api", key: "sk-not-gray" }, { type: "api", key: "gray_key_ with space" }, { type: "oauth", access: "" }, null]) {
    const hooks = await GrayAuthPlugin({ magpie: { options: () => ({ strict_local: true }) } }, { localDataDir: local.dataDir })
    const options = await hooks.auth.loader(async () => account)
    assert.equal(options.apiKey, undefined)
    // Magpie's host: the loader's fetch when it gives one, else its own
    const send = typeof options.fetch === "function" ? options.fetch : globalThis.fetch
    assert.match(await refusal(await send(`${ORIGIN}/v1/chat/completions`, post())), /stored sign-in cannot be read/)
    assert.match(await refusal(await send(new Request(`${ORIGIN}/v1/messages`, post()))), /stored sign-in cannot be read/)
  }
  assert.equal(calls.length, 0)

  // not required: as before, the request as the host made it; never to the client's own address
  const hooks = await GrayAuthPlugin({ magpie: { options: () => ({}) } }, { localDataDir: local.dataDir })
  const { fetch } = await hooks.auth.loader(async () => ({ type: "api", key: "sk-not-gray" }))
  await fetch(`${ORIGIN}/v1/chat/completions`, post("{}", { authorization: "Bearer sk-not-gray" }))
  assert.deepEqual(calls.map((c) => [c.url, c.headers.get("authorization")]), [[`${ORIGIN}/v1/chat/completions`, "Bearer sk-not-gray"]])
  assert.match(await refusal(await fetch(`http://127.0.0.1:${local.proxyPort}/v1/chat/completions`, post())), /no key the plugin can read/)
  assert.equal(local.received.length, 0)
  assert.equal(calls.length, 1)
})

test("OpenCode 2's adapter sends an account whose stored sign-in the plugin cannot read through the plugin's fetch, not its own transport", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  let sdkHook = null
  const ctx = {
    location: { directory: ROOT },
    integration: {
      async transform(fn) {
        fn({ update() {}, method: { update() {} } })
      },
      connection: {
        async active(id) {
          return id === "gray" ? { type: "credential", id: "cred-1" } : undefined
        },
        async resolve() {
          return { type: "key", key: "sk-not-gray" }
        },
      },
    },
    provider: { async transform() {}, async reload() {} },
    aisdk: {
      async hook(_name, fn) {
        sdkHook = fn
      },
    },
  }
  const saved = { GRAY_LOCAL_DATA_DIR: process.env.GRAY_LOCAL_DATA_DIR, GRAY_BASE_URL: process.env.GRAY_BASE_URL }
  // the adapter hands the plugin no options: the client's folder, and a provider aimed at its proxy, come from the environment
  process.env.GRAY_LOCAL_DATA_DIR = local.dataDir
  process.env.GRAY_BASE_URL = `http://127.0.0.1:${local.proxyPort}/v1`
  try {
    const teardown = await setupOpencode2(ctx, opencodeEntry)
    const opts = { baseURL: `http://127.0.0.1:${local.proxyPort}/v1` }
    let transport = 0
    opts.fetch = async () => {
      transport += 1
      return new Response("{}")
    }
    await sdkHook({ options: opts })
    const res = await opts.fetch(`http://127.0.0.1:${local.proxyPort}/v1/chat/completions`, post("{}", { authorization: "Bearer opencode2-v1-key" }))
    assert.match(await refusal(res), /no key the plugin can read/)
    assert.equal(transport, 0)
    teardown?.()
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  assert.equal(local.received.length, 0)
  assert.equal(calls.filter((c) => c.url.includes("/chat/completions")).length, 0)
})

test("a Request's overrides apply as Fetch applies them: one that is undefined leaves the Request's method and signal in force, through the client and straight to Gray", async (t) => {
  const local = await startFakeLocal(t, {
    proxy: (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: one\n\n")
      if (req.url !== "/v1/chat/completions") res.end()
    },
  })
  const calls = stubFetch(t)
  const { fetch } = await accountFetch(local)
  const controller = new AbortController()
  const request = new Request(`${ORIGIN}/v1/chat/completions`, { ...post('{"model":"m"}'), signal: controller.signal })
  const res = await fetch(request, { method: undefined, signal: undefined, headers: undefined })
  assert.equal(local.received[0].method, "POST")
  assert.equal(local.received[0].body, '{"model":"m"}')
  const reader = res.body.getReader()
  await reader.read()
  controller.abort()
  await assert.rejects(reader.read(), { name: "AbortError" })

  // straight to Gray, on the prefix Gray serves it under
  const direct = await accountFetch(local, { live: { prefer_local: false } })
  await direct.fetch(new Request(`${ORIGIN}/v1/models/google/gemini-3.8-flash:generateContent`, post('{"contents":[]}')), { method: undefined, signal: undefined })
  assert.equal(calls[0].url, `${ORIGIN}/v1beta/models/google/gemini-3.8-flash:generateContent`)
  assert.equal(calls[0].method, "POST")
  assert.equal(calls[0].body, '{"contents":[]}')
})

test("through the client a reply is decoded as fetch decodes one: zstd, and layered codings last first", async (t) => {
  const json = Buffer.from('{"ok":true}')
  const bodies = {
    "/v1/responses": ["gzip", gzipSync(json)],
    "/v1/messages": ["gzip, br", zlib.brotliCompressSync(gzipSync(json))],
    "/v1/chat/completions": ["deflate, gzip", gzipSync(zlib.deflateSync(json))],
  }
  if (typeof zlib.zstdCompressSync === "function") bodies["/v1/messages/count_tokens"] = ["zstd", zlib.zstdCompressSync(json)]
  const local = await startFakeLocal(t, {
    proxy: (req, res) => {
      const [encoding, body] = bodies[req.url]
      res.writeHead(200, { "content-type": "application/json", "content-encoding": encoding })
      res.end(body)
    },
  })
  stubFetch(t)
  const { fetch } = await accountFetch(local)
  for (const path of Object.keys(bodies)) {
    assert.deepEqual(await (await fetch(`${ORIGIN}${path}`, post())).json(), { ok: true }, path)
  }
})

test("an account set to a gateway goes through the client only when the client forwards there too; else straight to it, or refused when required, and says why once", async (t) => {
  const staging = "https://staging.gray.example"
  const local = await startFakeLocal(t, { upstreamBaseUrl: ORIGIN })
  const calls = stubFetch(t)
  const notices = []
  const client = {
    app: { log: async ({ body }) => notices.push(["log", body.level, body.message]) },
    tui: { showToast: async ({ body }) => notices.push(["toast", body.variant, body.message]) },
  }
  const load = async (live, dataDir = local.dataDir, origin = staging) => {
    const hooks = await GrayAuthPlugin({ client, magpie: { options: () => live } }, { localDataDir: dataDir })
    return (await hooks.auth.loader(async () => ({ ...ACCOUNT, metadata: { ...ACCOUNT.metadata, origin } }))).fetch
  }

  const used = await load({})
  await used(`${staging}/v1/chat/completions`, post())
  await used(`${staging}/v1/messages`, post())
  assert.deepEqual(calls.map((c) => [c.url, c.headers.get("authorization")]), [
    [`${staging}/v1/chat/completions`, `Bearer ${KEY}`],
    [`${staging}/v1/messages`, null],
  ])
  assert.equal(calls[1].headers.get("x-api-key"), KEY)
  const why = `Gray Local forwards to ${ORIGIN}, while this account is set to ${staging}: its requests go straight to ${staging}, not through Gray Local.`
  assert.deepEqual(notices, [["log", "warn", why], ["toast", "warning", why]])

  const required = await load({ strict_local: true })
  assert.equal(await refusal(await required(`${staging}/v1/chat/completions`, post())), `Nothing was sent. Gray Local is required, and Gray Local forwards to ${ORIGIN}, while this account is set to ${staging}.`)
  assert.equal(calls.length, 2)
  assert.equal(local.received.length, 0)

  // Gray's default address, set on the account, is a gateway like any other: the client forwarding
  // elsewhere does not get its requests
  const elsewhere = await startFakeLocal(t, { upstreamBaseUrl: staging })
  await (await load({}, elsewhere.dataDir, ORIGIN))(`${ORIGIN}/v1/chat/completions`, post())
  assert.equal(calls.at(-1).url, `${ORIGIN}/v1/chat/completions`)
  assert.equal(elsewhere.received.length, 0)
  // and with no address set at all, the client takes them wherever it forwards
  const { fetch: unpinned } = await accountFetch(elsewhere)
  await unpinned(`${ORIGIN}/v1/chat/completions`, post())
  assert.equal(elsewhere.received.length, 1)

  // the same gateway on both sides, its path compared as the client's proxy joins it: through the client
  for (const upstreamBaseUrl of [staging, `${staging}/`]) {
    const same = await startFakeLocal(t, { upstreamBaseUrl })
    await (await load({}, same.dataDir))(`${staging}/v1/chat/completions`, post())
    assert.equal(same.received.length, 1, upstreamBaseUrl)
  }
  // a client forwarding to /team/v1 sends /team/v1/v1/...: not the account's /team
  const before = calls.length
  const team = await startFakeLocal(t, { upstreamBaseUrl: "https://gw.example/team/v1" })
  await (await load({}, team.dataDir, "https://gw.example/team"))("https://gw.example/team/v1/chat/completions", post())
  assert.equal(team.received.length, 0)
  assert.equal(calls.length, before + 1)

  // a path on the gateway is never named: it may hold a credential
  notices.length = 0
  const secret = "https://gw.example/tok-SECRET-123"
  const pathed = await startFakeLocal(t, { upstreamBaseUrl: "https://gw.example/other" })
  await (await load({}, pathed.dataDir, secret))(`${secret}/v1/chat/completions`, post())
  const refused = await refusal(await (await load({ strict_local: true }, pathed.dataDir, secret))(`${secret}/v1/chat/completions`, post()))
  // nor in a refusal of a request aimed elsewhere
  const aimedElsewhere = await refusal(await (await load({ strict_local: true }, pathed.dataDir, secret))("https://other.example/v1/chat/completions", post()))
  assert.equal(aimedElsewhere, "Nothing was sent. Gray Local is required, and it forwards to https://gw.example only; this request is aimed at https://other.example.")
  for (const message of [...notices.map((n) => n[2]), refused]) {
    assert.equal(message.includes("tok-SECRET"), false, message)
    assert.match(message, /another path on https:\/\/gw\.example/)
  }
})

test("with Gray Local required, an address that cannot be parsed is named by a fixed text, never echoed", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  const { fetch } = await accountFetch(local, { live: { strict_local: true } })
  const message = await refusal(await fetch("/v1/chat/completions?api_key=secret-in-query", post()))
  assert.equal(message, `Nothing was sent. Gray Local is required, and it forwards to ${ORIGIN} only; this request is aimed at an address that cannot be parsed.`)
  assert.equal(calls.length, 0)
})

test("the plugin adds no routing header of its own, through the client or straight to Gray; a request's own header stays as it came", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  // the routing options and switches of older versions set nothing now
  const live = { verifiable_only: true, exclude_relay_changes: true }
  const options = { mode: "flex", routing: { allow_fallbacks: true }, routingParams: { max_price_multiple: 1.5 } }
  const { hooks, fetch } = await accountFetch(local, { live, options })
  assert.equal(hooks["chat.headers"], undefined)

  const own = { "x-gray-routing": '{"allow_fallbacks":true,"verifiable":true}', "x-gray-routing-params": '{"max_price_multiple":1.5,"mode":"interactive"}' }
  await fetch(`${ORIGIN}/v1/messages`, post("{}"))
  await fetch(`${ORIGIN}/v1/messages`, post("{}", own))

  assert.equal(local.received[0].headers["x-gray-routing"], undefined)
  assert.equal(local.received[0].headers["x-gray-routing-params"], undefined)
  assert.equal(local.received[1].headers["x-gray-routing"], own["x-gray-routing"])
  assert.equal(local.received[1].headers["x-gray-routing-params"], own["x-gray-routing-params"])

  // straight to Gray, the key's own defaults apply, or the request's own header
  const off = await accountFetch(local, { live, options: { ...options, preferLocal: false } })
  await off.fetch(`${ORIGIN}/v1/messages`, post("{}"))
  await off.fetch(`${ORIGIN}/v1/messages`, post("{}", own))
  assert.equal(calls[0].headers.get("x-gray-routing"), null)
  assert.equal(calls[0].headers.get("x-gray-routing-params"), null)
  assert.equal(calls[1].headers.get("x-gray-routing"), own["x-gray-routing"])
  assert.equal(calls[1].headers.get("x-gray-routing-params"), own["x-gray-routing-params"])
})

test("a Request sent to another address keeps working as Fetch takes it: keepalive with a text body, and init's fields over the Request's", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  const keepalive = (url) => new Request(url, { method: "POST", body: '{"contents":[]}', keepalive: true, headers: { "x-magpie-session": "s-1" } })

  // straight to Gray, on the prefix Gray serves it under
  const direct = await accountFetch(local, { live: { prefer_local: false } })
  await direct.fetch(keepalive(`${ORIGIN}/v1/models/google/gemini-3.8-flash:generateContent`))
  assert.equal(calls[0].url, `${ORIGIN}/v1beta/models/google/gemini-3.8-flash:generateContent`)
  assert.equal(calls[0].body, '{"contents":[]}')
  assert.equal(calls[0].headers.get("x-goog-api-key"), KEY)

  // through the client
  const { fetch } = await accountFetch(local)
  await fetch(keepalive(`${ORIGIN}/v1/models/google/gemini-3.8-flash:generateContent`))
  await fetch(keepalive(`${ORIGIN}/v1/chat/completions`), { body: '{"model":"m"}' })
  assert.equal(local.received[0].url, "/v1beta/models/google/gemini-3.8-flash:generateContent")
  assert.equal(local.received[0].method, "POST")
  assert.equal(local.received[0].body, '{"contents":[]}')
  assert.equal(local.received[0].headers["x-magpie-session"], "s-1")
  assert.equal(local.received[1].body, '{"model":"m"}')
  noKeyIn(local.received)
})

test("a Request given as init overrides the input as Fetch takes it: its method and body, through the client and straight to Gray", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  const input = () => new Request(`${ORIGIN}/v1/chat/completions`, post('{"old":true}'))
  const override = () => new Request("https://ignored.example/", { method: "PUT", body: '{"new":true}' })

  const { fetch } = await accountFetch(local)
  await fetch(input(), override())
  await fetch(`${ORIGIN}/v1/chat/completions`, override())
  for (const r of local.received) {
    assert.equal(r.method, "PUT")
    assert.equal(r.body, '{"new":true}')
  }

  const direct = await accountFetch(local, { live: { prefer_local: false } })
  await direct.fetch(input(), override())
  await direct.fetch(`${ORIGIN}/v1/chat/completions`, override())
  for (const call of calls) {
    assert.equal(call.url, `${ORIGIN}/v1/chat/completions`)
    assert.equal(call.method, "PUT")
    assert.equal(call.body, '{"new":true}')
    assert.equal(call.headers.get("authorization"), `Bearer ${KEY}`)
  }
  assert.equal(local.received.length, 2)
  assert.equal(calls.length, 2)
})

test("a client that is not running, or has no Gray key, leaves the plugin as before: straight to Gray with the key", async (t) => {
  const stopped = await startFakeLocal(t)
  await stopped.stop()
  const keyless = await startFakeLocal(t, { configured: false })
  const calls = stubFetch(t)

  for (const local of [stopped, keyless]) {
    const { fetch } = await accountFetch(local, { live: { verifiable_only: true } })
    await fetch(`${ORIGIN}/v1/chat/completions`, post("{}", { "x-magpie-session": "s-1" }))
  }
  for (const call of calls) {
    assert.equal(call.url, `${ORIGIN}/v1/chat/completions`)
    assert.equal(call.headers.get("authorization"), `Bearer ${KEY}`)
    assert.equal(call.headers.get("x-gray-routing"), null)
  }
  assert.equal(calls.length, 2)
  assert.equal(keyless.received.length, 0)
})

test("with Gray Local required, a client that can't take the request refuses it and sends nothing; the reason names no token", async (t) => {
  const stopped = await startFakeLocal(t)
  await stopped.stop()
  const keyless = await startFakeLocal(t, { configured: false })
  const calls = stubFetch(t)

  for (const [local, reason] of [[stopped, "is not running"], [keyless, "has no Gray API key configured"]]) {
    const { fetch } = await accountFetch(local, { live: { strict_local: true } })
    const message = await refusal(await fetch(`${ORIGIN}/v1/messages`, post("{}")))
    assert.match(message, new RegExp(`^Nothing was sent\\. Gray Local \\(http://127\\.0\\.0\\.1:\\d+\\) ${reason}\\.$`))
  }
  const { fetch } = await accountFetch({ dataDir: join(ROOT, "never-installed") }, { options: { strictLocal: true } })
  assert.equal(await refusal(await fetch(`${ORIGIN}/v1/messages`, post("{}"))), "Nothing was sent. Gray Local is not installed.")
  assert.equal(calls.length, 0)
  assert.equal(keyless.received.length, 0)
})

test("with Gray Local required, a request a model aims at any other address is refused and nothing is sent, the client running or not", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  const { fetch } = await accountFetch(local, { live: { strict_local: true } })
  for (const url of [
    "https://proxy.example/gray/v1/chat/completions",
    "https://api.gray.ai.evil.test/v1/chat/completions",
    "http://127.0.0.1:8787/v1/chat/completions",
  ]) {
    const message = await refusal(await fetch(url, post()))
    assert.equal(message, `Nothing was sent. Gray Local is required, and it forwards to ${ORIGIN} only; this request is aimed at ${new URL(url).origin}.`)
    await refusal(await fetch(new Request(url, post())))
  }
  assert.equal(calls.length, 0)
  assert.equal(local.received.length, 0)
  assert.equal(local.overviews(), 0)
})

test("Gray Local switched off goes straight to Gray without asking it; when it is not required, a request to another address goes there as before", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)

  const off = await accountFetch(local, { live: { prefer_local: false } })
  await off.fetch(`${ORIGIN}/v1/chat/completions`, post())
  const offByOption = await accountFetch(local, { live: { prefer_local: true }, options: { preferLocal: false } })
  await offByOption.fetch(`${ORIGIN}/v1/chat/completions`, post())
  assert.equal(local.overviews(), 0)

  const on = await accountFetch(local)
  await on.fetch("https://proxy.example/gray/v1/chat/completions", post())
  await on.fetch("https://api.gray.ai.evil.test/v1/chat/completions", post())
  assert.equal(local.overviews(), 0)

  assert.deepEqual(calls.map((c) => c.url), [
    `${ORIGIN}/v1/chat/completions`,
    `${ORIGIN}/v1/chat/completions`,
    "https://proxy.example/gray/v1/chat/completions",
    "https://api.gray.ai.evil.test/v1/chat/completions",
  ])
  assert.equal(local.received.length, 0)
})

test("an account aimed at Gray Local's own address never sends it the key: through the client with its token, else refused; the key is checked and the models read at Gray", async (t) => {
  const running = await startFakeLocal(t)
  const keyless = await startFakeLocal(t, { configured: false })
  const tokenless = await startFakeLocal(t, { tokens: { uiAuthToken: "ui-token-test-123" } })
  const stopped = await startFakeLocal(t)
  await stopped.stop()
  const calls = stubFetch(t)
  // as Gray Local's wiring writes a provider's baseURL
  const providerOf = (local) => ({ options: { baseURL: `http://127.0.0.1:${local.proxyPort}/v1` } })

  for (const live of [{}, { prefer_local: false }]) {
    const { fetch } = await accountFetch(running, { live, provider: providerOf(running) })
    assert.equal((await fetch(`http://127.0.0.1:${running.proxyPort}/v1/chat/completions`, post())).status, 200)
  }
  assert.equal(running.received.length, 2)
  for (const r of running.received) assert.equal(r.headers.authorization, `Bearer ${running.proxyToken}`)

  for (const [local, reason] of [[keyless, /has no Gray API key configured\.$/], [tokenless, /is not running\.$/], [stopped, /is not running\.$/]]) {
    const { fetch } = await accountFetch(local, { provider: providerOf(local) })
    assert.match(await refusal(await fetch(`http://127.0.0.1:${local.proxyPort}/v1/messages`, post())), reason)
    // its console's address is the client's too
    assert.match(await refusal(await fetch(`http://localhost:${local.uiPort}/v1/messages`, post())), reason)
  }
  assert.equal(calls.length, 0)

  for (const local of [running, keyless]) {
    const { hooks } = await accountFetch(local, { provider: providerOf(local) })
    await hooks.provider.models(providerOf(local), { auth: ACCOUNT })
    await hooks.auth.usage(async () => ACCOUNT, providerOf(local))
  }
  assert.deepEqual(calls.map((c) => c.url), [`${ORIGIN}/v1/models`, `${ORIGIN}/v1/key`, `${ORIGIN}/v1/models`, `${ORIGIN}/v1/key`])
  for (const call of calls) assert.equal(call.headers.get("authorization"), `Bearer ${KEY}`)
  for (const local of [running, keyless, tokenless]) noKeyIn(local.received)
  assert.equal(keyless.received.length + tokenless.received.length, 0)
})

test("resolveRemoteOrigin: the account's origin unless it is one of Gray Local's addresses, then the next one set that is not, else Gray's", async (t) => {
  const local = await startFakeLocal(t)
  const finder = createLocalFinder({ dataDir: local.dataDir })
  const { resolveRemoteOrigin } = _internal
  const client = `http://127.0.0.1:${local.proxyPort}/v1`
  assert.equal(resolveRemoteOrigin({}, { metadata: { origin: "https://staging.gray.example" } }, undefined, finder), "https://staging.gray.example")
  assert.equal(resolveRemoteOrigin({ origin: "https://staging.gray.example" }, undefined, { options: { baseURL: client } }, finder), "https://staging.gray.example")
  assert.equal(resolveRemoteOrigin({}, undefined, { options: { baseURL: client }, api: "https://team.example/gray/v1" }, finder), "https://team.example/gray")
  assert.equal(resolveRemoteOrigin({}, undefined, { options: { baseURL: client } }, finder), ORIGIN)
  assert.equal(resolveRemoteOrigin({}, undefined, { options: { baseURL: "http://127.0.0.1:8784/v1" } }, finder), ORIGIN)
  // a loopback address that is not the client's (a Gray gateway run locally) stays the account's
  assert.equal(resolveRemoteOrigin({ origin: "http://127.0.0.1:8787" }, undefined, undefined, finder), "http://127.0.0.1:8787")
})

test("isLoopbackHost: this machine in every form a URL writes it, IPv4-mapped IPv6 included; no other host", () => {
  const hostOf = (url) => new URL(url).hostname
  for (const url of [
    "http://localhost:1/",
    "http://LOCALHOST.:1/",
    "http://127.0.0.1:1/",
    "http://127.8.9.10:1/",
    "http://2130706433:1/",
    "http://0x7f.1:1/",
    "http://127.1:1/",
    "http://0.0.0.0:1/",
    "http://[::1]:1/",
    "http://[0:0:0:0:0:0:0:1]:1/",
    "http://[::]:1/",
    "http://[::ffff:127.0.0.1]:1/",
    "http://[0:0:0:0:0:ffff:7f00:1]:1/",
    "http://[::ffff:127.255.0.9]:1/",
  ]) {
    assert.equal(isLoopbackHost(hostOf(url)), true, url)
  }
  for (const url of ["http://128.0.0.1:1/", "http://[::ffff:10.0.0.1]:1/", "http://[::2]:1/", "http://localhost.example:1/", "http://api.gray.ai/"]) {
    assert.equal(isLoopbackHost(hostOf(url)), false, url)
  }
})

test("a port the client was found on stays its own after it exits, after a reload too: the key never goes there, in any loopback form, while a local gateway of one's own stays direct", async (t) => {
  // started with its ports on the command line: only daemon.pid names them, and it goes when the client exits
  const local = await startFakeLocal(t, { portsInConfig: false })
  const calls = stubFetch(t)
  // as Gray Local's wiring writes a provider's baseURL
  const provider = { options: { baseURL: `http://127.0.0.1:${local.proxyPort}/v1` } }
  const first = await accountFetch(local, { provider })
  assert.equal((await first.fetch(`http://[::ffff:127.0.0.1]:${local.proxyPort}/v1/chat/completions`, post())).status, 200)
  assert.equal((await first.fetch(`http://0.0.0.0:${local.proxyPort}/v1/chat/completions`, post())).status, 200)
  assert.equal(local.received.length, 2)
  for (const r of local.received) assert.equal(r.headers.authorization, `Bearer ${local.proxyToken}`)

  await local.stop()
  // another service takes the port the client had
  let impostor = null
  try {
    impostor = await startServer(t, undefined, local.proxyPort)
  } catch {
    // the port went to someone else in between: the requests below still send nothing
  }
  const reloaded = await accountFetch(local, { provider })
  for (const { hooks, fetch } of [first, reloaded]) {
    for (const url of [`http://127.0.0.1:${local.proxyPort}/v1/messages`, `http://[::ffff:7f00:1]:${local.proxyPort}/v1/messages`, `http://localhost:${local.proxyPort}/v1/messages`]) {
      assert.match(await refusal(await fetch(url, post())), /is not running\.$/)
    }
    await hooks.provider.models(provider, { auth: ACCOUNT })
    await hooks.auth.usage(async () => ACCOUNT, provider)
  }
  assert.deepEqual(calls.map((c) => c.url), [`${ORIGIN}/v1/models`, `${ORIGIN}/v1/key`, `${ORIGIN}/v1/models`, `${ORIGIN}/v1/key`])
  assert.equal(impostor?.received.length ?? 0, 0)

  // kept by the plugin, not in the client's folder: another data directory keeps it too
  assert.deepEqual(readFileSync(portsRecord(), "utf8").trim().split("\n").map(Number).sort(), [local.proxyPort, local.uiPort].sort())
  const moved = { dataDir: mkdtempSync(join(ROOT, "moved-")) }
  const { fetch: movedFetch } = await accountFetch(moved, { provider })
  assert.match(await refusal(await movedFetch(`http://127.0.0.1:${local.proxyPort}/v1/messages`, post())), /not installed\.$/)
  assert.equal(impostor?.received.length ?? 0, 0)

  // a gateway one runs locally, never the client's, keeps its own address and the key
  const dev = await accountFetch(local, { options: { origin: "http://127.0.0.1:8787" } })
  await dev.fetch("http://127.0.0.1:8787/v1/chat/completions", post())
  assert.equal(calls.at(-1).url, "http://127.0.0.1:8787/v1/chat/completions")
  assert.equal(calls.at(-1).headers.get("authorization"), `Bearer ${KEY}`)
})

test("only a port the client was confirmed on is kept: one config.toml names is the client's while it says so, and no longer once it does not", async (t) => {
  const calls = stubFetch(t)
  const dataDir = mkdtempSync(join(ROOT, "data-"))
  writeFileSync(join(dataDir, "config.toml"), "proxy_port = 9400\n")
  const gateway = { options: { origin: "http://127.0.0.1:9400" } }
  const named = await accountFetch({ dataDir }, gateway)
  assert.match(await refusal(await named.fetch("http://127.0.0.1:9400/v1/chat/completions", post())), /is not running\.$/)

  // corrected: 9400 was never confirmed, so a gateway of one's own may use it
  writeFileSync(join(dataDir, "config.toml"), "proxy_port = 9500\n")
  const corrected = await accountFetch({ dataDir }, gateway)
  await corrected.fetch("http://127.0.0.1:9400/v1/chat/completions", post())
  assert.deepEqual(calls.map((c) => [c.url, c.headers.get("authorization")]), [["http://127.0.0.1:9400/v1/chat/completions", `Bearer ${KEY}`]])
})

test("a port confirmed while the record cannot be written keeps every port of this machine the client's, until the record holds it", { skip: process.getuid?.() === 0 && "root writes a read-only file" }, async (t) => {
  // started with its ports on the command line: only daemon.pid names them, and it goes when the client exits
  const local = await startFakeLocal(t, { portsInConfig: false })
  const calls = stubFetch(t)
  const dev = { options: { origin: "http://127.0.0.1:8787" } }
  // the record exists, readable, but cannot be written to when the probe confirms the client's ports
  const { fetch: through } = await accountFetch(local)
  createLocalFinder({ dataDir: local.dataDir }).owns("http://127.0.0.1:1/")
  chmodSync(portsRecord(), 0o400)
  t.after(() => chmodSync(portsRecord(), 0o600))
  assert.equal((await through(`${ORIGIN}/v1/chat/completions`, post())).status, 200)
  assert.equal(readFileSync(portsRecord(), "utf8"), "")
  await local.stop()

  const blocked = await accountFetch(local, dev)
  assert.match(await refusal(await blocked.fetch("http://127.0.0.1:8787/v1/chat/completions", post())), /is not running\.$/)
  assert.equal(calls.length, 0)

  // writable again: the ports it could not write are written first, and stay the client's
  chmodSync(portsRecord(), 0o600)
  const { fetch } = await accountFetch(local, { provider: { options: { baseURL: `http://127.0.0.1:${local.proxyPort}/v1` } } })
  assert.match(await refusal(await fetch(`http://127.0.0.1:${local.proxyPort}/v1/messages`, post())), /is not running\.$/)
  assert.deepEqual(readFileSync(portsRecord(), "utf8").trim().split("\n").map(Number).sort(), [local.proxyPort, local.uiPort].sort())
  const reopened = await accountFetch(local, dev)
  await reopened.fetch("http://127.0.0.1:8787/v1/chat/completions", post())
  assert.deepEqual(calls.map((c) => [c.url, c.headers.get("authorization")]), [["http://127.0.0.1:8787/v1/chat/completions", `Bearer ${KEY}`]])
  noKeyIn(local.received)
})

test("a write that failed partway leaves a torn line that the next write never runs into: every port it held back is recorded", { skip: process.getuid?.() === 0 && "root writes a read-only file" }, async (t) => {
  const local = await startFakeLocal(t, { portsInConfig: false })
  stubFetch(t)
  const { fetch } = await accountFetch(local)
  createLocalFinder({ dataDir: local.dataDir }).owns("http://127.0.0.1:1/")
  chmodSync(portsRecord(), 0o400)
  t.after(() => chmodSync(portsRecord(), 0o600))
  assert.equal((await fetch(`${ORIGIN}/v1/chat/completions`, post())).status, 200)
  await local.stop()

  // what a write that failed after its first byte leaves: part of a port, with no newline
  chmodSync(portsRecord(), 0o600)
  writeFileSync(portsRecord(), String(local.proxyPort)[0])
  const finder = createLocalFinder({ dataDir: local.dataDir })
  assert.equal(finder.owns(`http://127.0.0.1:${local.proxyPort}/`), true)
  assert.equal(finder.owns(`http://127.0.0.1:${local.uiPort}/`), true)
  const recorded = readFileSync(portsRecord(), "utf8").split("\n").map(Number)
  assert.ok(recorded.includes(local.proxyPort) && recorded.includes(local.uiPort), recorded.join(","))
  // and the rest of this machine is no longer taken as the client's
  assert.equal(finder.owns("http://127.0.0.1:8787/"), false)
})

test("when the plugin cannot keep its record of the client's ports, every port of this machine is the client's: the key goes to none", async (t) => {
  const calls = stubFetch(t)
  // a file where the record's folder would be: it cannot be written
  const blocked = join(ROOT, `blocked-${process.pid}`)
  writeFileSync(blocked, "")
  process.env.XDG_STATE_HOME = blocked
  const dataDir = mkdtempSync(join(ROOT, "data-"))
  const dev = await accountFetch({ dataDir }, { options: { origin: "http://127.0.0.1:8787" } })
  assert.match(await refusal(await dev.fetch("http://127.0.0.1:8787/v1/chat/completions", post())), /not installed\.$/)
  // the key is checked at Gray's address instead
  await dev.hooks.auth.usage(async () => ACCOUNT)
  assert.deepEqual(calls.map((c) => c.url), [`${ORIGIN}/v1/key`])
})

test("the probe and the requests through the client take a direct connection even when Node sends HTTP through an environment proxy", async (t) => {
  const envProxy = await startServer(t, (_req, res) => {
    res.writeHead(502)
    res.end()
  })
  const local = await startFakeLocal(t)
  const script = `
    import http from "node:http"
    const { GrayAuthPlugin } = await import(${JSON.stringify(new URL("./index.mjs", import.meta.url).href)})
    const { discoverLocalGray } = await import(${JSON.stringify(new URL("./local.mjs", import.meta.url).href)})
    const dataDir = process.env.TEST_DATA_DIR
    // the control: Node's own agent does go through the environment proxy
    await new Promise((resolve) => http.get("http://127.0.0.1:${local.proxyPort}/control", (res) => res.resume().on("end", resolve)).on("error", resolve))
    const found = await discoverLocalGray({ dataDir })
    globalThis.fetch = async () => { throw new Error("globalThis.fetch is not for Gray Local") }
    const hooks = await GrayAuthPlugin({}, { localDataDir: dataDir })
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: ${JSON.stringify(KEY)} }))
    const res = await loaded.fetch("${ORIGIN}/v1/chat/completions", { method: "POST", body: "{}", headers: { "x-magpie-session": "s-1" } })
    console.log(JSON.stringify({ running: found.running, status: res.status }))
  `
  const env = {
    ...process.env,
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: envProxy.url,
    http_proxy: envProxy.url,
    NO_PROXY: "example.invalid",
    no_proxy: "example.invalid",
    TEST_DATA_DIR: local.dataDir,
  }
  delete env.NODE_TEST_CONTEXT
  const stdout = await new Promise((resolve, reject) =>
    execFile(process.execPath, ["--input-type=module", "-e", script], { env, timeout: 20_000 }, (error, out, err) => (error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out))),
  )
  if (!envProxy.received.some((r) => r.url.endsWith("/control"))) {
    t.skip(`Node ${process.version} sends no HTTP through an environment proxy`)
    return
  }
  assert.deepEqual(JSON.parse(stdout.trim()), { running: true, status: 200 })
  assert.equal(envProxy.received.length, 1)
  assert.equal(local.received.at(-1).url, "/v1/chat/completions")
  assert.equal(local.received.at(-1).headers["x-magpie-session"], "s-1")
})

test("a request the client did not take makes the next one ask it again", async (t) => {
  let drop = true
  const local = await startFakeLocal(t, {
    proxy: (req, res) => {
      if (drop) return req.socket.destroy()
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{}")
    },
  })
  stubFetch(t)
  const { fetch } = await accountFetch(local)
  await assert.rejects(fetch(`${ORIGIN}/v1/chat/completions`, post()))
  drop = false
  await fetch(`${ORIGIN}/v1/chat/completions`, post())
  await fetch(`${ORIGIN}/v1/chat/completions`, post())
  assert.equal(local.overviews(), 2)
})

test("localSwitches: the plugin's options first, then Magpie's switches; Gray Local used by default and required only when asked", () => {
  assert.deepEqual(_internal.localSwitches({}, {}), { preferLocal: true, strictLocal: false })
  assert.deepEqual(_internal.localSwitches({}, { prefer_local: false, strict_local: true }), { preferLocal: false, strictLocal: true })
  assert.deepEqual(_internal.localSwitches({ preferLocal: true, strict_local: false }, { prefer_local: false, strict_local: true }), { preferLocal: true, strictLocal: false })
  assert.deepEqual(_internal.localSwitches({}, { prefer_local: undefined }), { preferLocal: true, strictLocal: false })
})

// ---- Local Client accounts: signed in through the Gray client, with no Gray key ---------------

const SENTINEL = _internal.LOCAL_SENTINEL_KEY
const LOCAL_ACCOUNT = { type: "api", key: SENTINEL, accountId: "Gray app", metadata: { mode: "local" } }

function nothingOf(received, ...secrets) {
  for (const r of received) {
    for (const secret of secrets) {
      for (const value of Object.values(r.headers)) assert.equal(String(value).includes(secret), false)
      assert.equal(r.url.includes(secret), false)
      assert.equal(r.body.includes(secret), false)
    }
  }
}

async function withEnvVars(patch, fn) {
  const saved = Object.fromEntries(Object.keys(patch).map((name) => [name, process.env[name]]))
  for (const [name, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    return await fn()
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test("Local Client sign-in: the client found running with a Gray key signs in with no key; not installed, not running, or with no key, it says what to do", async (t) => {
  const running = await startFakeLocal(t)
  const keyless = await startFakeLocal(t, { configured: false })
  const stopped = await startFakeLocal(t)
  await stopped.stop()
  const calls = stubFetch(t)
  const signIn = async (dataDir) => {
    const hooks = await GrayAuthPlugin({}, { localDataDir: dataDir })
    return hooks.auth.methods.find((m) => m.label === "Local Client").authorize({})
  }

  assert.deepEqual(await signIn(running.dataDir), { type: "success", key: SENTINEL, accountId: "Gray app", metadata: { mode: "local" } })
  for (const [dataDir, reason] of [
    [join(ROOT, "never-installed"), /^The Gray app is not installed on this machine\./],
    [stopped.dataDir, /^The Gray app is installed but not running\. Start it/],
    [keyless.dataDir, /^The Gray app is running but has no Gray API key yet\. Add your key in the Gray app/],
  ]) {
    const res = await signIn(dataDir)
    assert.equal(res.type, "failed")
    assert.match(res.error, reason)
  }
  // checked afresh for each sign-in, never a probe's answer from before
  const hooks = await GrayAuthPlugin({}, { localDataDir: running.dataDir })
  const method = hooks.auth.methods[1]
  await method.authorize({})
  await method.authorize({})
  assert.ok(running.overviews() >= 3)
  assert.equal(calls.length, 0)
  nothingOf(running.received, SENTINEL)
})

test("a Local Client account's requests go only through the client, with its token: never the stand-in, never GRAY_API_KEY, never globalThis.fetch", async (t) => {
  const local = await startFakeLocal(t, { routing: { enabled: true } })
  const calls = stubFetch(t, () => {
    throw new Error("globalThis.fetch is not for a Local Client account")
  })
  await withEnvVars({ GRAY_API_KEY: KEY }, async () => {
    // the switches decide nothing for an account with no key: Gray Local off still goes through it
    for (const live of [{}, { prefer_local: false }, { strict_local: true }]) {
      const hooks = await GrayAuthPlugin({ magpie: { options: () => live } }, { localDataDir: local.dataDir })
      const loaded = await hooks.auth.loader(async () => LOCAL_ACCOUNT)
      assert.equal(loaded.baseURL, `${ORIGIN}/v1`)
      assert.equal(loaded.apiKey, SENTINEL)
      const magpie = { "x-magpie-session": "s-1", "x-magpie-subagent": "a-1", "x-magpie-work-dir": "/srv/work/project" }
      await loaded.fetch(`${ORIGIN}/v1/messages`, post('{"model":"anthropic/claude-sonnet-5"}', { "x-api-key": SENTINEL, ...magpie }))
      await loaded.fetch(`${ORIGIN}/v1beta/chat/completions`, post("{}", { authorization: `Bearer ${SENTINEL}` }))
      await loaded.fetch(new Request(`${ORIGIN}/v1/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse&key=${SENTINEL}`, post('{"contents":[]}', { "x-goog-api-key": SENTINEL })))
    }
  })
  assert.equal(local.received.length, 9)
  for (let i = 0; i < 9; i += 3) {
    const [messages, chat, gemini] = local.received.slice(i, i + 3)
    assert.equal(messages.url, "/v1/messages")
    assert.equal(messages.headers["x-api-key"], local.proxyToken)
    assert.equal(messages.headers["anthropic-version"], "2023-06-01")
    assert.equal(messages.headers["x-magpie-session"], "s-1")
    assert.equal(messages.headers["x-magpie-subagent"], "a-1")
    assert.equal(messages.headers["x-magpie-work-dir"], undefined)
    assert.equal(messages.body, '{"model":"anthropic/claude-sonnet-5"}')
    assert.equal(chat.url, "/v1/chat/completions")
    assert.equal(chat.headers.authorization, `Bearer ${local.proxyToken}`)
    assert.equal(gemini.url, "/v1beta/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse")
    assert.equal(gemini.headers["x-goog-api-key"], local.proxyToken)
    assert.equal(gemini.body, '{"contents":[]}')
  }
  nothingOf(local.received, SENTINEL, KEY)
  assert.equal(calls.length, 0)
})

test("a Local Client account through a released client (no routing) sends none of Magpie's headers, and a redirect from the client ends the request", async (t) => {
  const elsewhere = await startServer(t)
  const local = await startFakeLocal(t, {
    routing: null,
    proxy: (req, res) => {
      if (req.url === "/v1/responses") {
        res.writeHead(307, { location: `${elsewhere.url}/v1/responses` })
        return res.end()
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{}")
    },
  })
  const calls = stubFetch(t)
  const hooks = await GrayAuthPlugin({}, { localDataDir: local.dataDir })
  const { fetch } = await hooks.auth.loader(async () => LOCAL_ACCOUNT)
  await fetch(`${ORIGIN}/v1/chat/completions`, post("{}", { "x-magpie-session": "s-1", "x-magpie-subagent": "a-1" }))
  assert.deepEqual(Object.keys(local.received[0].headers).filter((name) => name.startsWith("x-magpie-")), [])
  const res = await fetch(`${ORIGIN}/v1/responses`, post())
  assert.equal(res.status, 502)
  assert.equal((await res.json()).error.code, "gray_api_redirected")
  assert.equal(elsewhere.received.length, 0)
  assert.equal(calls.length, 0)
})

test("a Local Client account fails closed: the client not running, with no key, or a request aimed elsewhere is refused with 503 and nothing is sent", async (t) => {
  const stopped = await startFakeLocal(t)
  await stopped.stop()
  const keyless = await startFakeLocal(t, { configured: false })
  const running = await startFakeLocal(t)
  const calls = stubFetch(t)
  await withEnvVars({ GRAY_API_KEY: KEY }, async () => {
    for (const [local, reason] of [[stopped, /is not running\./], [keyless, /has no Gray API key configured\./], [{ dataDir: join(ROOT, "never-installed") }, /is not installed\./]]) {
      const hooks = await GrayAuthPlugin({ magpie: { options: () => ({ prefer_local: true, strict_local: false }) } }, { localDataDir: local.dataDir })
      const { fetch } = await hooks.auth.loader(async () => LOCAL_ACCOUNT)
      const message = await refusal(await fetch(`${ORIGIN}/v1/chat/completions`, post()))
      assert.match(message, reason)
      assert.match(message, /signs in through the Gray app and has no key of its own/)
      await refusal(await fetch(new Request(`${ORIGIN}/v1/messages`, post())))
    }
    const hooks = await GrayAuthPlugin({}, { localDataDir: running.dataDir })
    const { fetch } = await hooks.auth.loader(async () => LOCAL_ACCOUNT)
    for (const url of ["https://proxy.example/gray/v1/chat/completions", "https://api.gray.ai.evil.test/v1/chat/completions"]) {
      assert.match(await refusal(await fetch(url, post())), /forwards to Gray only; this request is aimed at https:\/\/(proxy\.example|api\.gray\.ai\.evil\.test)\.$/)
    }
  })
  assert.equal(calls.length, 0)
  assert.equal(keyless.received.length + running.received.length, 0)
})

test("a Local Client account set to the client's own address, or to another Gray origin, still goes through the client only", async (t) => {
  // a client that forwards to the gateway the account is set to
  const local = await startFakeLocal(t, { upstreamBaseUrl: "https://staging.gray.example" })
  const calls = stubFetch(t)
  // as Gray Local's wiring writes a provider's baseURL
  const plain = await GrayAuthPlugin({}, { localDataDir: local.dataDir })
  const viaProvider = await plain.auth.loader(async () => LOCAL_ACCOUNT, { options: { baseURL: `http://127.0.0.1:${local.proxyPort}/v1` } })
  assert.equal(viaProvider.baseURL, `http://127.0.0.1:${local.proxyPort}/v1`)
  await viaProvider.fetch(`http://127.0.0.1:${local.proxyPort}/v1/chat/completions`, post())
  // an origin saved in the plugin's options
  const hooks = await GrayAuthPlugin({}, { localDataDir: local.dataDir, origin: "https://staging.gray.example" })
  const saved = await hooks.auth.loader(async () => LOCAL_ACCOUNT)
  assert.equal(saved.baseURL, "https://staging.gray.example/v1")
  await saved.fetch("https://staging.gray.example/v1/responses", post())
  assert.deepEqual(local.received.map((r) => [r.url, r.headers.authorization]), [
    ["/v1/chat/completions", `Bearer ${local.proxyToken}`],
    ["/v1/responses", `Bearer ${local.proxyToken}`],
  ])
  assert.equal(calls.length, 0)
})

test("a Local Client account's model list is read through the client with its token, and the last list stays when it cannot be", async (t) => {
  const catalog = {
    data: [
      { id: "anthropic/claude-sonnet-5", endpoints: [{ protocol: "anthropic_messages" }, { protocol: "open_ai_chat" }], pricing: { prompt: "0.000003", completion: "0.000015" } },
      { id: "google/gemini-3.8-flash", endpoints: [{ protocol: "gemini" }] },
      { id: "gray/system-one", endpoints: [{ protocol: "system_one" }] },
    ],
  }
  let status = 200
  const local = await startFakeLocal(t, {
    proxy: (req, res) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(status === 200 ? catalog : { error: { message: "no" } }))
    },
  })
  const stopped = await startFakeLocal(t)
  await stopped.stop()
  const calls = stubFetch(t)
  const cached = { "cached/model": { id: "cached/model" } }
  await withEnvVars({ GRAY_API_KEY: KEY }, async () => {
    const hooks = await GrayAuthPlugin({}, { localDataDir: local.dataDir })
    const models = await hooks.provider.models({ models: cached }, { auth: LOCAL_ACCOUNT })
    assert.deepEqual(Object.keys(models), ["anthropic/claude-sonnet-5", "google/gemini-3.8-flash", "gray/system-one"])
    assert.deepEqual(models["anthropic/claude-sonnet-5"].api, { id: "anthropic/claude-sonnet-5", url: `${ORIGIN}/v1`, npm: "@ai-sdk/anthropic" })
    assert.deepEqual(models["anthropic/claude-sonnet-5"].also, ["@ai-sdk/openai-compatible"])
    assert.equal(models["anthropic/claude-sonnet-5"].cost.input, 3)
    assert.equal(models["google/gemini-3.8-flash"].api.url, `${ORIGIN}/v1beta`)
    assert.equal(models["gray/system-one"].decides, true)
    assert.equal(local.received[0].url, "/v1/models")
    assert.equal(local.received[0].method, "GET")
    assert.equal(local.received[0].headers.authorization, `Bearer ${local.proxyToken}`)
    assert.equal(local.received[0].headers.accept, "application/json")

    // an answer that is not the list, a 401 included, keeps the list and never signs the account out
    for (const code of [401, 503]) {
      status = code
      assert.deepEqual(await hooks.provider.models({ models: cached }, { auth: LOCAL_ACCOUNT }), cached)
    }
    const offline = await GrayAuthPlugin({}, { localDataDir: stopped.dataDir })
    assert.deepEqual(await offline.provider.models({ models: cached }, { auth: LOCAL_ACCOUNT }), cached)
    assert.deepEqual(await offline.provider.models(undefined, { auth: LOCAL_ACCOUNT }), {})
  })
  assert.equal(calls.length, 0)
  nothingOf(local.received, SENTINEL, KEY)
})

test("a Local Client account's balance card is read through the client; offline, or with the client's key refused, it says so and keeps the account", async (t) => {
  let answer = { status: 200, body: { data: { id: "key_1", name: "laptop", balance: 12.4, limit: 50, limit_period: "monthly", usage: 11.8 } } }
  const local = await startFakeLocal(t, {
    proxy: (req, res) => {
      res.writeHead(answer.status, { "content-type": "application/json" })
      res.end(JSON.stringify(answer.body))
    },
  })
  const keyless = await startFakeLocal(t, { configured: false })
  const calls = stubFetch(t)
  const hooks = await GrayAuthPlugin({ magpie: { cardActions: true } }, { localDataDir: local.dataDir })
  const usage = await hooks.auth.usage(async () => LOCAL_ACCOUNT)
  assert.equal(usage.plan, "Gray")
  assert.equal(usage.user, "laptop")
  assert.equal(usage.balance, "$12.40")
  assert.equal(usage.signIn, "kept")
  assert.deepEqual(usage.windows.map((w) => w.display), ["$12.40 left", "$11.80 / $50.00"])
  assert.deepEqual(usage.actions.map((a) => a.id), ["top-up", "activity"])
  assert.deepEqual(local.received.map((r) => [r.method, r.url, r.headers.authorization]), [["GET", "/v1/key", `Bearer ${local.proxyToken}`]])

  answer = { status: 401, body: { error: { message: "Key revoked" } } }
  const refused = await hooks.auth.usage(async () => LOCAL_ACCOUNT)
  assert.deepEqual(refused, { windows: [], error: "Gray refused the Gray app's API key (Key revoked). Update the key in the Gray app.", signIn: "kept" })

  answer = { status: 503, body: { error: { message: "Down" } } }
  assert.deepEqual(await hooks.auth.usage(async () => LOCAL_ACCOUNT), { windows: [], error: "Down", signIn: "kept" })

  const noKey = await GrayAuthPlugin({}, { localDataDir: keyless.dataDir })
  const unconfigured = await noKey.auth.usage(async () => LOCAL_ACCOUNT)
  assert.equal(unconfigured.signIn, "kept")
  assert.match(unconfigured.error, /has no Gray API key yet/)
  const absent = await GrayAuthPlugin({}, { localDataDir: join(ROOT, "never-installed") })
  const notInstalled = await absent.auth.usage(async () => LOCAL_ACCOUNT)
  assert.equal(notInstalled.signIn, "kept")
  assert.match(notInstalled.error, /not installed/)
  assert.equal(calls.length, 0)
  assert.equal(keyless.received.length, 0)
})

test("OpenCode 2's adapter signs in with the keyless Local Client and sends its requests through the client, never its stand-in", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  const methods = []
  let credential = null
  let sdkHook = null
  const ctx = {
    location: { directory: ROOT },
    integration: {
      async transform(fn) {
        fn({ update() {}, method: { update: (entry) => methods.push(entry) } })
      },
      connection: {
        async active(id) {
          return id === "gray" && credential ? { type: "credential", id: "cred-local" } : undefined
        },
        async resolve() {
          return credential
        },
      },
    },
    provider: { async transform() {}, async reload() {} },
    aisdk: {
      async hook(_name, fn) {
        sdkHook = fn
      },
    },
  }
  await withEnvVars({ GRAY_LOCAL_DATA_DIR: local.dataDir, GRAY_API_KEY: KEY }, async () => {
    const teardown = await setupOpencode2(ctx, opencodeEntry)
    assert.deepEqual(methods.map((m) => m.method.label), ["API Key", "Local Client"])
    const started = await methods[1].authorize({})
    credential = await started.callback
    assert.equal(credential.type, "oauth")
    assert.equal(credential.access, SENTINEL)
    assert.deepEqual(credential.metadata.v1.metadata, { mode: "local" })

    const opts = { baseURL: `${ORIGIN}/v1` }
    let transport = 0
    opts.fetch = async () => {
      transport += 1
      return new Response("{}")
    }
    await sdkHook({ options: opts })
    const res = await opts.fetch(`${ORIGIN}/v1/chat/completions`, post("{}", { authorization: `Bearer ${opts.apiKey}` }))
    assert.equal(res.status, 200)
    assert.equal(transport, 0)
    teardown?.()
  })
  assert.deepEqual(local.received.filter((r) => r.url === "/v1/chat/completions").map((r) => r.headers.authorization), [`Bearer ${local.proxyToken}`])
  nothingOf(local.received, SENTINEL, KEY)
  assert.equal(calls.length, 0)
})

// ---- Local Client accounts: a gateway set, a key the client cannot show, a token rotated ----------

const STAGING = "https://staging.gray.example"

test("a Local Client account set to a gateway the client does not forward to is refused everywhere: requests, models, balance and sign-in; with none set any client serves", async (t) => {
  const local = await startFakeLocal(t, { upstreamBaseUrl: ORIGIN })
  const calls = stubFetch(t)
  const elsewhere = `Gray Local forwards to ${ORIGIN}, while this account is set to ${STAGING}.`
  const hooks = await GrayAuthPlugin({}, { localDataDir: local.dataDir, origin: STAGING })
  const { fetch } = await hooks.auth.loader(async () => LOCAL_ACCOUNT)
  assert.equal(await refusal(await fetch(`${STAGING}/v1/chat/completions`, post())), `Nothing was sent. ${elsewhere}`)
  await refusal(await fetch(new Request(`${STAGING}/v1/messages`, post())))
  const cached = { "cached/model": { id: "cached/model" } }
  assert.deepEqual(await hooks.provider.models({ models: cached }, { auth: LOCAL_ACCOUNT }), cached)
  assert.deepEqual(await hooks.auth.usage(async () => LOCAL_ACCOUNT), { windows: [], error: elsewhere, signIn: "kept" })
  assert.deepEqual(await hooks.auth.methods[1].authorize({}), { type: "failed", error: elsewhere })
  assert.equal(local.received.length, 0)

  // no gateway set: the account goes wherever the client forwards
  const other = await startFakeLocal(t, { upstreamBaseUrl: STAGING })
  const plain = await GrayAuthPlugin({}, { localDataDir: other.dataDir })
  assert.equal((await plain.auth.methods[1].authorize({})).type, "success")
  assert.equal((await (await plain.auth.loader(async () => LOCAL_ACCOUNT)).fetch(`${ORIGIN}/v1/chat/completions`, post())).status, 200)
  assert.equal(other.received.length, 1)
  assert.equal(calls.length, 0)
})

// a client whose overview does not say whether it has a Gray key, as an older one may not
const overviewWithoutConfigured = (_req, res, { proxyPort, proxyToken }) => {
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({ proxy: { listening: true, port: proxyPort }, upstreamBaseUrl: ORIGIN, genericSetup: { localProxyToken: proxyToken } }))
}

test("Local Client sign-in with a client that does not say it has a key asks it for the key's details, and signs in only when they come", async (t) => {
  const answering = await startFakeLocal(t, {
    overview: overviewWithoutConfigured,
    proxy: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { id: "key_1", balance: 3 } }))
    },
  })
  const refusing = await startFakeLocal(t, {
    overview: overviewWithoutConfigured,
    proxy: (_req, res) => {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "No API key configured" } }))
    },
  })
  const calls = stubFetch(t)
  const ok = await (await GrayAuthPlugin({}, { localDataDir: answering.dataDir })).auth.methods[1].authorize({})
  assert.deepEqual(ok, { type: "success", key: SENTINEL, accountId: "Gray app", metadata: { mode: "local" } })
  assert.deepEqual(answering.received.map((r) => [r.method, r.url, r.headers.authorization]), [["GET", "/v1/key", `Bearer ${answering.proxyToken}`]])

  const failed = await (await GrayAuthPlugin({}, { localDataDir: refusing.dataDir })).auth.methods[1].authorize({})
  assert.equal(failed.type, "failed")
  assert.match(failed.error, /^The Gray app could not confirm a working Gray API key \(No API key configured\)\. Check the key in the Gray app/)
  // a client that says it has a key is not asked
  const configured = await startFakeLocal(t)
  await (await GrayAuthPlugin({}, { localDataDir: configured.dataDir })).auth.methods[1].authorize({})
  assert.equal(configured.received.length, 0)
  assert.equal(calls.length, 0)
})

test("a Local Client balance read refused after the client restarted with another token is asked again with the new one, not blamed on the key", async (t) => {
  let token = "local-proxy-token-456"
  const data = { data: { id: "key_1", name: "laptop", balance: 12.4 } }
  const local = await startFakeLocal(t, {
    overview: (_req, res, { proxyPort }) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ proxy: { listening: true, port: proxyPort }, upstreamBaseUrl: ORIGIN, connection: { configured: true }, genericSetup: { localProxyToken: token } }))
    },
    proxy: (req, res) => {
      const ok = req.headers.authorization === `Bearer ${token}`
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" })
      res.end(JSON.stringify(ok ? data : { error: { message: "Invalid local proxy token" } }))
    },
  })
  const calls = stubFetch(t)
  const hooks = await GrayAuthPlugin({}, { localDataDir: local.dataDir })
  assert.equal((await hooks.auth.usage(async () => LOCAL_ACCOUNT)).balance, "$12.40")

  // the client restarts with a new token while the plugin still holds the old one
  token = "rotated-token-789"
  writeFileSync(join(local.dataDir, "tokens.json"), JSON.stringify({ localProxyToken: token, uiAuthToken: local.uiToken }))
  const usage = await hooks.auth.usage(async () => LOCAL_ACCOUNT)
  assert.equal(usage.balance, "$12.40")
  assert.equal(usage.error, undefined)
  assert.deepEqual(local.received.map((r) => r.headers.authorization), ["Bearer local-proxy-token-456", "Bearer local-proxy-token-456", "Bearer rotated-token-789"])
  assert.equal(calls.length, 0)
})

// OpenCode 2's context for the plugin, its Gray account given by `credential()` (which may throw),
// its events sent with `emit`.
function opencode2Context({ credential }) {
  const methods = []
  const added = []
  const queue = []
  let wake = null
  let transform = null
  let reloads = 0
  const ctx = {
    location: { directory: ROOT },
    integration: {
      async transform(fn) {
        fn({ update() {}, method: { update: (entry) => methods.push(entry) } })
      },
      connection: {
        async active(id) {
          return id === "gray" ? { type: "credential", id: "cred-local" } : undefined
        },
        async resolve() {
          return credential()
        },
      },
    },
    provider: {
      async transform(fn) {
        transform = fn
        fn({ add: (entry) => added.push(entry) })
      },
      async reload() {
        reloads += 1
        transform?.({ add: (entry) => added.push(entry) })
      },
    },
    aisdk: {
      async hook(_name, fn) {
        ctx.sdkHook = fn
      },
    },
    event: {
      async *subscribe() {
        while (true) {
          while (queue.length) yield queue.shift()
          await new Promise((resolve) => (wake = resolve))
        }
      },
    },
  }
  const emit = (event) => {
    queue.push(event)
    wake?.()
  }
  return { ctx, methods, added, emit, reloads: () => reloads }
}

async function until(check, what) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const LOCAL_CREDENTIAL = { type: "oauth", methodID: "v1-1", access: SENTINEL, refresh: "", expires: 0, metadata: { v1: LOCAL_ACCOUNT } }

test("OpenCode 2 with a Local Client account whose stored sign-in cannot be read sends nothing, neither through the plugin nor the SDK's transport", async (t) => {
  const local = await startFakeLocal(t)
  const calls = stubFetch(t)
  let broken = false
  const { ctx } = opencode2Context({
    credential: () => {
      if (broken) throw new Error("credential store unavailable")
      return LOCAL_CREDENTIAL
    },
  })
  await withEnvVars({ GRAY_LOCAL_DATA_DIR: local.dataDir, GRAY_API_KEY: KEY }, async () => {
    const teardown = await setupOpencode2(ctx, opencodeEntry)
    const opts = { baseURL: `${ORIGIN}/v1` }
    let transport = 0
    opts.fetch = async () => {
      transport += 1
      return new Response("{}")
    }
    await ctx.sdkHook({ options: opts })
    broken = true
    await assert.rejects(opts.fetch(`${ORIGIN}/v1/chat/completions`, post("{}", { authorization: `Bearer ${opts.apiKey}` })), /credential store unavailable/)
    // an active account that reads as nothing, unknown type, empty key, or empty metadata.v1 fails closed (no transport, no GRAY_API_KEY)
    for (const bad of [
      null,
      { type: "mystery" },
      { type: "key", key: "" },
      { type: "oauth" },
      { type: "oauth", access: SENTINEL, metadata: { v1: {} } },
      { type: "oauth", access: SENTINEL, metadata: { v1: { type: "api", key: "" } } },
      { type: "oauth", access: SENTINEL, metadata: { v1: { type: "mystery", key: "non-empty" } } },
      { type: "oauth", access: SENTINEL, metadata: { v1: { type: "oauth", access: "" } } },
    ]) {
      const brokenAcct = opencode2Context({ credential: () => bad })
      const stopBroken = await setupOpencode2(brokenAcct.ctx, opencodeEntry)
      const brokenOpts = { baseURL: `${ORIGIN}/v1`, fetch: opts.fetch }
      await brokenAcct.ctx.sdkHook({ options: brokenOpts })
      await assert.rejects(brokenOpts.fetch(`${ORIGIN}/v1/chat/completions`, post()), /could not be read/)
      stopBroken()
    }
    assert.equal(transport, 0)
    teardown()
  })
  assert.equal(local.received.filter((r) => r.url !== "/v1/models").length, 0)
  assert.equal(calls.length, 0)
})

test("a pinned Local Client account refuses even a loopback request to the Gray app port when the app forwards elsewhere", async (t) => {
  const staging = "https://staging.gray.example"
  const prodLocal = await startFakeLocal(t, { upstreamBaseUrl: ORIGIN })
  const calls = stubFetch(t)
  const hooks = await GrayAuthPlugin({}, { localDataDir: prodLocal.dataDir, origin: staging })
  const { fetch } = await hooks.auth.loader(async () => LOCAL_ACCOUNT)
  const message = await refusal(await fetch(`http://127.0.0.1:${prodLocal.proxyPort}/v1/chat/completions`, post()))
  assert.equal(message, `Nothing was sent. Gray Local forwards to ${ORIGIN}, while this account is set to ${staging}.`)
  assert.equal(prodLocal.received.length, 0)
  assert.equal(calls.length, 0)
})

test("a Local Client account with no configured gateway follows the Gray app's custom upstream even after config() fills Gray's default api", async (t) => {
  const staging = "https://staging.gray.example"
  const stagingLocal = await startFakeLocal(t, {
    upstreamBaseUrl: staging,
    proxy: (req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      if (req.url === "/v1/models") {
        res.end(JSON.stringify({ data: [{ id: "anthropic/claude-sonnet-5", endpoints: [{ protocol: "anthropic_messages" }] }] }))
      } else if (req.url === "/v1/key") {
        res.end(JSON.stringify({ data: { balance_usd: 12.5 } }))
      } else {
        res.end(JSON.stringify({ ok: true }))
      }
    },
  })
  const calls = stubFetch(t)
  const hooks = await GrayAuthPlugin({}, { localDataDir: stagingLocal.dataDir })
  const cfg = { provider: {} }
  await hooks.config(cfg)
  // calling config() again on the same cfg keeps the auto-filled default unpinned
  await hooks.config(cfg)
  const provider = cfg.provider.gray
  assert.equal(provider.api, `${ORIGIN}/v1`)

  assert.equal((await hooks.auth.methods[1].authorize()).type, "success")
  const models = await hooks.provider.models(provider, { auth: LOCAL_ACCOUNT })
  assert.deepEqual(Object.keys(models), ["anthropic/claude-sonnet-5"])
  const usage = await hooks.auth.usage(async () => LOCAL_ACCOUNT, provider)
  assert.equal(usage.error, undefined)
  const { fetch } = await hooks.auth.loader(async () => LOCAL_ACCOUNT, provider)
  assert.equal((await (await fetch(`${ORIGIN}/v1/chat/completions`, post())).json()).ok, true)

  // replacing cfg.provider.gray with a fresh object that explicitly sets api pins that gateway
  // across both sign-in and requests on the same plugin instance
  cfg.provider.gray = { api: `${ORIGIN}/v1` }
  await hooks.config(cfg)
  const replacedSignIn = await hooks.auth.methods[1].authorize()
  assert.equal(replacedSignIn.type, "failed")
  assert.equal(replacedSignIn.error, `Gray Local forwards to ${staging}, while this account is set to ${ORIGIN}.`)
  const { fetch: replacedFetch } = await hooks.auth.loader(async () => LOCAL_ACCOUNT, cfg.provider.gray)
  const replacedDenied = await refusal(await replacedFetch(`${ORIGIN}/v1/chat/completions`, post()))
  assert.equal(replacedDenied, `Nothing was sent. Gray Local forwards to ${staging}, while this account is set to ${ORIGIN}.`)

  // whereas if the user already configured provider.api before config(), that explicit gateway IS pinned
  // across sign-in as well as loader/models/usage
  const explicitHooks = await GrayAuthPlugin({}, { localDataDir: stagingLocal.dataDir })
  const explicitCfg = { provider: { gray: { api: `${ORIGIN}/v1` } } }
  await explicitHooks.config(explicitCfg)
  const signInDenied = await explicitHooks.auth.methods[1].authorize()
  assert.equal(signInDenied.type, "failed")
  assert.equal(signInDenied.error, `Gray Local forwards to ${staging}, while this account is set to ${ORIGIN}.`)
  const { fetch: pinnedFetch } = await explicitHooks.auth.loader(async () => LOCAL_ACCOUNT, explicitCfg.provider.gray)
  const denied = await refusal(await pinnedFetch(`${ORIGIN}/v1/chat/completions`, post()))
  assert.equal(denied, `Nothing was sent. Gray Local forwards to ${staging}, while this account is set to ${ORIGIN}.`)
  assert.equal(calls.length, 0)
})

test("OpenCode 2 refresh resolves the exact connection it read and never leaves account A's models shown after switching to an unreadable account B", async (t) => {
  const local = await startFakeLocal(t, {
    proxy: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "anthropic/claude-sonnet-5", endpoints: [{ protocol: "anthropic_messages" }] }] }))
    },
  })
  let activeConn = { type: "credential", id: "acct-a" }
  let activeCalls = 0
  const resolved = []
  const added = []
  let transform = null
  let reloads = 0
  const queue = []
  let wake = null
  const ctx = {
    location: { directory: ROOT },
    integration: {
      async transform() {},
      connection: {
        async active(id) {
          if (id !== "gray") return undefined
          activeCalls += 1
          return activeConn
        },
        async resolve(conn) {
          resolved.push(conn.id)
          if (conn.id === "acct-b") throw new Error("acct-b unreadable")
          return LOCAL_CREDENTIAL
        },
      },
    },
    provider: {
      async transform(fn) {
        transform = fn
        fn({ add: (p) => added.push(p) })
      },
      async reload() {
        reloads += 1
        transform?.({ add: (p) => added.push(p) })
      },
    },
    model: { async reload() {} },
    aisdk: { async hook() {} },
    event: {
      async *subscribe() {
        while (true) {
          while (queue.length) yield queue.shift()
          await new Promise((resolve) => (wake = resolve))
        }
      },
    },
  }
  const emit = (event) => {
    queue.push(event)
    wake?.()
  }
  await withEnvVars({ GRAY_LOCAL_DATA_DIR: local.dataDir }, async () => {
    const teardown = await setupOpencode2(ctx, opencodeEntry)
    await until(() => added.at(-1)?.models?.length === 1, "account A models loaded")
    // initial refresh reads active() once before resolve() and once after models() to verify no switch occurred
    assert.equal(activeCalls, 2)
    assert.deepEqual(resolved, ["acct-a"])
    activeConn = { type: "credential", id: "acct-b" }
    const before = reloads
    const activeBefore = activeCalls
    emit({ type: "credential.switched", data: { integrationID: "gray" } })
    await until(() => reloads > before, "switch reload")
    // switch refresh reads active() once and resolves that exact connection without re-reading active()
    assert.equal(activeCalls - activeBefore, 1)
    assert.deepEqual(resolved, ["acct-a", "acct-b"])
    // account A's model list is cleared rather than left displayed under account B
    assert.deepEqual(added.at(-1).models, [])
    teardown()
  })
})

test("OpenCode 2 keeps a Local Client account's model list when the client goes offline and the account is read again", async (t) => {
  const local = await startFakeLocal(t, {
    proxy: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "anthropic/claude-sonnet-5", endpoints: [{ protocol: "anthropic_messages" }] }, { id: "google/gemini-3.8-flash", endpoints: [{ protocol: "gemini" }] }] }))
    },
  })
  const calls = stubFetch(t)
  const { ctx, added, emit, reloads } = opencode2Context({ credential: () => LOCAL_CREDENTIAL })
  await withEnvVars({ GRAY_LOCAL_DATA_DIR: local.dataDir }, async () => {
    const teardown = await setupOpencode2(ctx, opencodeEntry)
    await until(() => added.at(-1)?.models?.length === 2, "the first list")
    await local.stop()
    const before = reloads()
    emit({ type: "credential.switched", data: { integrationID: "gray" } })
    await until(() => reloads() > before, "the list read again")
    assert.deepEqual(added.at(-1).models.map((m) => m.id), ["anthropic/claude-sonnet-5", "google/gemini-3.8-flash"])
    teardown()
  })
  assert.equal(local.received.length, 1)
  assert.equal(calls.length, 0)
})

// ---- Passthrough fidelity & foreign vendor credential stripping through Gray Local ----------

const PASSTHROUGH_AGENT_HEADERS = {
  "user-agent": "claude-cli/2.1.336 (external, sdk-cli)",
  "x-app": "cli",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14",
  "anthropic-dangerous-direct-browser-access": "true",
  "x-stainless-lang": "js",
  "x-stainless-package-version": "0.70.0",
  "x-stainless-retry-count": "0",
  "x-claude-code-session-id": "cc-session-123",
  accept: "application/json",
  "content-type": "application/json",
}

const PASSTHROUGH_MAGPIE_HEADERS = {
  "x-magpie-caller-agent": "claude",
  "x-magpie-session": "s-1",
  "x-magpie-work-dir": "/tmp/project",
}

const PASSTHROUGH_FOREIGN_HEADERS = {
  "chatgpt-account-id": "acct-other-vendor",
  "x-oai-attestation": "attest-other-vendor",
  "x-openai-actor-authorization": "Bearer actor-other-vendor",
  "openai-organization": "org-other-vendor",
  "openai-project": "proj-other-vendor",
  "anthropic-organization-id": "anth-org-other",
  "x-goog-user-project": "gcp-proj-other",
  "x-openai-api-key": "sk-other-openai",
  "x-anthropic-api-key": "sk-ant-other",
  "api-key": "azure-other-key",
  "proxy-authorization": "Basic proxy-cred",
  cookie: "session=other-cookie",
  "x-auth-token": "other-auth-token",
  "ocp-apim-subscription-key": "azure-sub-key",
  "x-amz-security-token": "aws-sec-token",
  "x-github-token": "gh-other-token",
  "copilot-session-token": "cop-sess-token",
}

const PASSTHROUGH_RAW_BODY = '{  "stream" : false , "tools": [] , "model": "anthropic/claude-sonnet-5",  "max_tokens": 32000 , "messages": [ { "role": "user", "content": "hi" } ] }'

function assertPassthroughRecord(rec, { expectedCredentialHeader, expectedCredentialValue, expectedMagpieKeys, forbiddenSecret }) {
  assert.equal(rec.url, "/v1/messages?beta=true")
  assert.equal(rec.body, PASSTHROUGH_RAW_BODY)
  for (const [k, v] of Object.entries(PASSTHROUGH_AGENT_HEADERS)) {
    assert.equal(rec.headers[k], v, k)
  }
  if (expectedCredentialHeader) {
    assert.equal(rec.headers[expectedCredentialHeader], expectedCredentialValue)
  }
  for (const k of Object.keys(PASSTHROUGH_FOREIGN_HEADERS)) {
    assert.equal(rec.headers[k], undefined, k)
  }
  for (const value of Object.values(rec.headers)) {
    assert.equal(String(value).includes(forbiddenSecret), false)
  }
  assert.deepEqual(Object.keys(rec.headers).filter((k) => k.startsWith("x-magpie-")).sort(), expectedMagpieKeys)
}

test("passthrough for an API key account through Gray Local keeps agent headers, query, and raw body bytes, and drops foreign vendor credentials", async (t) => {
  const calls = stubFetch(t, () => {
    throw new Error("globalThis.fetch is not for Gray Local requests")
  })
  const incomingHeaders = {
    ...PASSTHROUGH_AGENT_HEADERS,
    ...PASSTHROUGH_MAGPIE_HEADERS,
    ...PASSTHROUGH_FOREIGN_HEADERS,
    authorization: "Bearer agent-magpie-key",
    "x-api-key": "agent-magpie-key",
  }

  for (const [name, routing, toClientMagpie] of [
    ["routing on", { enabled: true }, ["x-magpie-session"]],
    ["released client without routing", null, []],
  ]) {
    const upstream = await startServer(t)
    const local = await startFakeLocal(t, { routing, proxy: relayTo(upstream, { dropsMagpie: routing?.enabled === true }) })
    const { fetch } = await accountFetch(local)

    assert.equal((await fetch(`${ORIGIN}/v1/messages?beta=true`, post(PASSTHROUGH_RAW_BODY, incomingHeaders))).status, 200, name)
    assert.equal((await fetch(new Request(`${ORIGIN}/v1/messages?beta=true`, post(PASSTHROUGH_RAW_BODY, incomingHeaders)))).status, 200, name)
    assert.equal((await fetch(`${ORIGIN}/v1beta/messages?beta=true`, post(PASSTHROUGH_RAW_BODY, incomingHeaders))).status, 200, name)

    assert.equal(local.received.length, 3, name)
    assert.equal(upstream.received.length, 3, name)
    for (const r of local.received) {
      assertPassthroughRecord(r, {
        expectedCredentialHeader: "x-api-key",
        expectedCredentialValue: local.proxyToken,
        expectedMagpieKeys: toClientMagpie,
        forbiddenSecret: "agent-magpie-key",
      })
      assert.equal(r.headers.authorization, undefined, name)
    }
    for (const r of upstream.received) {
      assertPassthroughRecord(r, {
        expectedMagpieKeys: [],
        forbiddenSecret: "agent-magpie-key",
      })
    }
    noKeyIn(local.received)
  }
  assert.equal(calls.length, 0)
})

test("passthrough for a Local Client account keeps agent headers, query, and raw body bytes, and drops foreign vendor credentials", async (t) => {
  const calls = stubFetch(t, () => {
    throw new Error("globalThis.fetch is not for a Local Client account")
  })
  const incomingHeaders = {
    ...PASSTHROUGH_AGENT_HEADERS,
    ...PASSTHROUGH_MAGPIE_HEADERS,
    ...PASSTHROUGH_FOREIGN_HEADERS,
    authorization: "Bearer agent-magpie-key",
    "x-api-key": SENTINEL,
  }

  for (const [name, routing, toClientMagpie] of [
    ["routing on", { enabled: true }, ["x-magpie-session"]],
    ["released client without routing", null, []],
  ]) {
    const upstream = await startServer(t)
    const local = await startFakeLocal(t, { routing, proxy: relayTo(upstream, { dropsMagpie: routing?.enabled === true }) })
    const hooks = await GrayAuthPlugin({}, { localDataDir: local.dataDir })
    const { fetch } = await hooks.auth.loader(async () => LOCAL_ACCOUNT)

    assert.equal((await fetch(`${ORIGIN}/v1/messages?beta=true`, post(PASSTHROUGH_RAW_BODY, incomingHeaders))).status, 200, name)
    assert.equal((await fetch(new Request(`${ORIGIN}/v1/messages?beta=true`, post(PASSTHROUGH_RAW_BODY, incomingHeaders)))).status, 200, name)
    assert.equal((await fetch(`${ORIGIN}/v1beta/messages?beta=true`, post(PASSTHROUGH_RAW_BODY, incomingHeaders))).status, 200, name)

    assert.equal(local.received.length, 3, name)
    assert.equal(upstream.received.length, 3, name)
    for (const r of local.received) {
      assertPassthroughRecord(r, {
        expectedCredentialHeader: "x-api-key",
        expectedCredentialValue: local.proxyToken,
        expectedMagpieKeys: toClientMagpie,
        forbiddenSecret: "agent-magpie-key",
      })
      assert.equal(r.headers.authorization, undefined, name)
    }
    for (const r of upstream.received) {
      assertPassthroughRecord(r, {
        expectedMagpieKeys: [],
        forbiddenSecret: "agent-magpie-key",
      })
    }
    nothingOf(local.received, SENTINEL, KEY)
    nothingOf(upstream.received, SENTINEL, local.proxyToken)
  }
  assert.equal(calls.length, 0)
})
