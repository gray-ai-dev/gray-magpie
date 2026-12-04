import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GrayAuthPlugin, _internal } from "./index.mjs"
import * as opencodeEntry from "./opencode.mjs"
import opencode2Adapter, { setup as setupOpencode2, wrapFetch } from "./opencode2.mjs"

// No test here reaches a Gray Local running on this machine: the plugin looks for one in a folder
// that does not exist (local.test.mjs covers the client).
process.env.GRAY_LOCAL_DATA_DIR = join(tmpdir(), `gray-local-absent-${process.pid}`)
// nor the plugin's record of the client's ports in the user's own state folder
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "gray-magpie-state-"))
test.after(() => rmSync(process.env.XDG_STATE_HOME, { recursive: true, force: true }))

function withMockFetch(handler, fn) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original
    })
}

async function withEnv(patch, fn) {
  const saved = {}
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

const ALL_FOUR_ENDPOINTS = [
  { protocol: "open_ai_chat", path: "/v1/chat/completions" },
  { protocol: "open_ai_responses", path: "/v1/responses" },
  { protocol: "anthropic_messages", path: "/v1/messages" },
  { protocol: "gemini", path: "/v1beta/models/m:generateContent" },
]

// ---- Packaging & entrypoints -------------------------------------------------

test("packaging: opencode.mjs exports only plugin factory and opencode2.mjs exports {id, setup}", () => {
  const entries = Object.entries(opencodeEntry)
  assert.equal(entries.length, 1)
  assert.equal(entries[0][0], "GrayAuthPlugin")
  assert.equal(typeof entries[0][1], "function")
  assert.equal(opencode2Adapter?.id, "@gray/magpie")
  assert.equal(typeof opencode2Adapter?.setup, "function")
})

test("packaging: the manifest is the public @gray/magpie package, found by Magpie, with Gray's own icon embedded", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
  assert.equal(pkg.name, "@gray/magpie")
  assert.equal(pkg.private, undefined)
  assert.equal(pkg.license, "MIT")
  assert.deepEqual(pkg.engines, { node: ">=22" })
  assert.deepEqual(pkg.repository, { type: "git", url: "https://github.com/gray-ai-dev/gray-magpie.git" })
  assert.ok(pkg.keywords.includes("magpie-plugin"))
  assert.ok(pkg.keywords.includes("opencode-plugin"))
  assert.equal(pkg.main, "./opencode.mjs")
  assert.deepEqual(pkg.exports, { ".": "./opencode2.mjs" })
  // the core files ship; a package may add more (a panel, its sources)
  for (const file of ["index.mjs", "local.mjs", "opencode.mjs", "opencode2.mjs", "README.md", "LICENSE"]) assert.ok(pkg.files.includes(file), file)
  assert.equal(pkg.magpie.name, "Gray")
  // the icon is the console's favicon, whole, with no address to fetch
  const prefix = "data:image/svg+xml;base64,"
  assert.ok(pkg.magpie.icon.startsWith(prefix))
  const svg = Buffer.from(pkg.magpie.icon.slice(prefix.length), "base64").toString("utf8")
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.match(svg, /prefers-color-scheme:dark/)
  assert.doesNotMatch(svg, /href|url\(/)
  for (const textOf of [pkg.description, pkg.magpie.summary.en, pkg.magpie.summary.zh]) {
    assert.match(textOf, /gray\.ai/)
    assert.doesNotMatch(textOf, /use-?fallback/) // the retired domain
  }
})

// ---- Pricing & numeric conversion --------------------------------------------

test("perMillion converts USD/token to USD/1M tokens across strings, scientific notation, zero, and invalid inputs", () => {
  // Standard decimals and real Gray high-precision strings
  assert.equal(_internal.perMillion("0.000003"), 3)
  assert.equal(_internal.perMillion("0.000015"), 15)
  assert.equal(_internal.perMillion("0.0000003"), 0.3)
  assert.equal(_internal.perMillion("0.00000375"), 3.75)
  assert.equal(_internal.perMillion("0.00001246875"), 12.46875)
  assert.equal(_internal.perMillion("0.0000000462"), 0.0462)
  assert.equal(_internal.perMillion(0.0000025), 2.5)

  // Scientific notation (string and numeric)
  assert.equal(_internal.perMillion("2.5e-7"), 0.25)
  assert.equal(_internal.perMillion("1.25E-6"), 1.25)
  assert.equal(_internal.perMillion(5e-8), 0.05)

  // Zero
  assert.equal(_internal.perMillion(0), 0)
  assert.equal(_internal.perMillion("0"), 0)
  assert.equal(_internal.perMillion("0.0000"), 0)

  // Missing, null, blank, boolean, NaN, Infinity, negative
  for (const bad of [null, undefined, "", "   ", true, false, NaN, Infinity, -Infinity, "NaN", "free", -0.000001, "-0.000005", {}]) {
    assert.equal(_internal.perMillion(bad), 0, `expected 0 for ${String(bad)}`)
  }
})

test("mapModel maps input_cache_read/write and cache_read/write pricing fallbacks", () => {
  const canonical = _internal.mapModel(
    {
      id: "anthropic/claude-sonnet-5",
      pricing: {
        prompt: "0.000003",
        completion: "0.000015",
        input_cache_read: "0.0000003",
        input_cache_write: "0.00000375",
        cache_read: "0.000009",
        cache_write: "0.000009",
      },
      endpoints: [{ protocol: "anthropic_messages" }],
    },
    _internal.DEFAULT_ORIGIN,
  )
  assert.deepEqual(canonical.cost, {
    input: 3,
    output: 15,
    cache: { read: 0.3, write: 3.75 },
  })

  // Explicit "0" on input_cache_read takes precedence over cache_read fallback
  const explicitZero = _internal.mapModel(
    {
      id: "openai/gpt-6-luna",
      pricing: {
        prompt: "2.5e-7",
        completion: "1e-6",
        input_cache_read: "0",
        cache_read: "0.000005",
        cache_write: "5e-7",
      },
      endpoints: [{ protocol: "open_ai_responses" }],
    },
    _internal.DEFAULT_ORIGIN,
  )
  assert.deepEqual(explicitZero.cost, {
    input: 0.25,
    output: 1,
    cache: { read: 0, write: 0.5 },
  })

  // Fallback cache_read / cache_write when input_cache_* are absent
  const fallbackCache = _internal.mapModel(
    {
      id: "deepseek/deepseek-v4",
      pricing: {
        prompt: "0.000001",
        completion: "0.000002",
        cache_read: "2.5e-7",
        cache_write: "7.5e-7",
      },
      endpoints: [{ protocol: "open_ai_chat" }],
    },
    _internal.DEFAULT_ORIGIN,
  )
  assert.deepEqual(fallbackCache.cost, {
    input: 1,
    output: 2,
    cache: { read: 0.25, write: 0.75 },
  })

  // Missing pricing object defaults to zeros
  const unpriced = _internal.mapModel(
    {
      id: "qwen/qwen-3",
      endpoints: [{ protocol: "open_ai_chat" }],
    },
    _internal.DEFAULT_ORIGIN,
  )
  assert.deepEqual(unpriced.cost, {
    input: 0,
    output: 0,
    cache: { read: 0, write: 0 },
  })
})

test("mapModel prefers pricing_per_million directly when present and falls back to pricing x 1_000_000 when absent or empty", () => {
  // Direct pricing_per_million wins over per-token pricing without multiplying by 1_000_000
  const direct = _internal.mapModel(
    {
      id: "anthropic/claude-fable-5",
      pricing_per_million: {
        prompt: "2.49375",
        completion: "12.46875",
        input_cache_read: "0.249375",
        input_cache_write: "3.117188",
      },
      pricing: {
        prompt: "0.000009",
        completion: "0.000099",
        input_cache_read: "0.000009",
        input_cache_write: "0.000009",
      },
      endpoints: [{ protocol: "anthropic_messages" }],
    },
    _internal.DEFAULT_ORIGIN,
  )
  assert.deepEqual(direct.cost, {
    input: 2.49375,
    output: 12.46875,
    cache: { read: 0.249375, write: 3.117188 },
  })

  // Explicit "0" in pricing_per_million stays 0 instead of falling back to pricing
  const directZero = _internal.mapModel(
    {
      id: "openai/gpt-free",
      pricing_per_million: {
        prompt: "0",
        completion: "0.00294",
        input_cache_read: "0",
        input_cache_write: "0.03675",
      },
      pricing: {
        prompt: "0.000005",
        completion: "0.000015",
        input_cache_read: "0.000001",
        input_cache_write: "0.000002",
      },
      endpoints: [{ protocol: "open_ai_responses" }],
    },
    _internal.DEFAULT_ORIGIN,
  )
  assert.deepEqual(directZero.cost, {
    input: 0,
    output: 0.00294,
    cache: { read: 0, write: 0.03675 },
  })

  // Empty pricing_per_million falls back cleanly to per-token pricing x 1_000_000
  const emptyDirect = _internal.mapModel(
    {
      id: "deepseek/deepseek-v4",
      pricing_per_million: {},
      pricing: {
        prompt: "0.000001386",
        completion: "0.000004158",
        input_cache_read: "0.0000000462",
        input_cache_write: "0.000001386",
      },
      endpoints: [{ protocol: "open_ai_chat" }],
    },
    _internal.DEFAULT_ORIGIN,
  )
  assert.deepEqual(emptyDirect.cost, {
    input: 1.386,
    output: 4.158,
    cache: { read: 0.0462, write: 1.386 },
  })

  // Partial or invalid fields in pricing_per_million fall back per field to pricing x 1_000_000
  const partialDirect = _internal.mapModel(
    {
      id: "google/gemini-3.8-flash",
      pricing_per_million: {
        prompt: "0.5",
        completion: "",
        input_cache_read: "-1",
      },
      pricing: {
        prompt: "0.000009",
        completion: "0.000003",
        input_cache_read: "0.000000125",
        input_cache_write: "0.0000005",
      },
      endpoints: [{ protocol: "gemini" }],
    },
    _internal.DEFAULT_ORIGIN,
  )
  assert.deepEqual(partialDirect.cost, {
    input: 0.5,
    output: 3,
    cache: { read: 0.125, write: 0.5 },
  })
})

// ---- Protocol / NPM routing --------------------------------------------------

test("protocol routing prefers each vendor family's native protocol even when all 4 translated endpoints are advertised", () => {
  const origin = "https://api.gray.ai"

  const claude = _internal.mapModel({ id: "anthropic/claude-sonnet-5", endpoints: ALL_FOUR_ENDPOINTS }, origin)
  assert.equal(claude.api.npm, "@ai-sdk/anthropic")
  assert.equal(claude.api.url, "https://api.gray.ai/v1")
  assert.deepEqual(claude.also, ["@ai-sdk/openai", "@ai-sdk/google", "@ai-sdk/openai-compatible"])

  const openai = _internal.mapModel({ id: "openai/gpt-6-luna", endpoints: ALL_FOUR_ENDPOINTS }, origin)
  assert.equal(openai.api.npm, "@ai-sdk/openai")
  assert.equal(openai.api.url, "https://api.gray.ai/v1")
  assert.deepEqual(openai.also, ["@ai-sdk/openai-compatible", "@ai-sdk/anthropic", "@ai-sdk/google"])

  const gemini = _internal.mapModel({ id: "google/gemini-3.8-flash", endpoints: ALL_FOUR_ENDPOINTS }, origin)
  assert.equal(gemini.api.npm, "@ai-sdk/google")
  assert.equal(gemini.api.url, "https://api.gray.ai/v1beta")
  assert.deepEqual(gemini.also, ["@ai-sdk/openai-compatible", "@ai-sdk/openai", "@ai-sdk/anthropic"])

  const bareGemini = _internal.mapModel({ id: "gemini-2.5-pro", endpoints: ALL_FOUR_ENDPOINTS }, origin)
  assert.equal(bareGemini.api.npm, "@ai-sdk/google")
  assert.equal(bareGemini.api.url, "https://api.gray.ai/v1beta")

  for (const id of [
    "deepseek/deepseek-v4-pro-0813",
    "x-ai/grok-4",
    "meta-llama/llama-4-maverick",
    "qwen/qwen3-coder-480b",
    "moonshotai/kimi-k3",
    "z-ai/glm-5.3",
    "xiaomi/mimo-v2.6-pro",
  ]) {
    const mapped = _internal.mapModel({ id, endpoints: ALL_FOUR_ENDPOINTS }, origin)
    assert.equal(mapped.api.npm, "@ai-sdk/openai-compatible", `${id} should default to openai-compatible`)
    assert.equal(mapped.api.url, "https://api.gray.ai/v1")
    assert.deepEqual(mapped.also, ["@ai-sdk/openai", "@ai-sdk/anthropic", "@ai-sdk/google"])
  }
})

test("declared supported_protocols / protocols / endpoints constrain prefix routing and exclude non-chat models", () => {
  const origin = "https://api.gray.ai"

  // Vendor default is open_ai_chat, but model only declares open_ai_responses via supported_protocols
  const responsesOnly = _internal.mapModel(
    { id: "deepseek/deepseek-responses-only", supported_protocols: ["open_ai_responses"] },
    origin,
  )
  assert.equal(responsesOnly.api.npm, "@ai-sdk/openai")
  assert.equal(responsesOnly.api.url, "https://api.gray.ai/v1")
  assert.equal(responsesOnly.also, undefined)

  // Vendor default is open_ai_responses, but model only declares open_ai_chat via protocols
  const chatOnly = _internal.mapModel(
    { id: "openai/gpt-chat-only", protocols: ["open_ai_chat"] },
    origin,
  )
  assert.equal(chatOnly.api.npm, "@ai-sdk/openai-compatible")
  assert.equal(chatOnly.api.url, "https://api.gray.ai/v1")
  assert.equal(chatOnly.also, undefined)

  // Gemini advertised via protocols only
  const geminiViaProtocols = _internal.mapModel(
    { id: "google/gemini-pro", protocols: ["gemini", "open_ai_chat"] },
    origin,
  )
  assert.equal(geminiViaProtocols.api.npm, "@ai-sdk/google")
  assert.equal(geminiViaProtocols.api.url, "https://api.gray.ai/v1beta")
  assert.deepEqual(geminiViaProtocols.also, ["@ai-sdk/openai-compatible"])

  // When no endpoints/supported_protocols/protocols fields exist, fall back to vendor-prefix default
  assert.equal(_internal.mapModel({ id: "anthropic/claude-haiku-5.5" }, origin).api.npm, "@ai-sdk/anthropic")
  assert.equal(_internal.mapModel({ id: "openai/gpt-6-luna" }, origin).api.npm, "@ai-sdk/openai")
  const bareGoogle = _internal.mapModel({ id: "google/gemini-3.8-flash" }, origin)
  assert.equal(bareGoogle.api.npm, "@ai-sdk/google")
  assert.equal(bareGoogle.api.url, "https://api.gray.ai/v1beta")
  assert.equal(_internal.mapModel({ id: "deepseek/deepseek-v4" }, origin).api.npm, "@ai-sdk/openai-compatible")

  // Explicit empty or non-generation endpoints are filtered out
  assert.equal(_internal.mapModel({ id: "openai/empty", endpoints: [] }, origin), null)
  assert.equal(
    _internal.mapModel({ id: "openai/text-embedding-3-large", endpoints: [{ protocol: "open_ai_embeddings" }] }, origin),
    null,
  )
  assert.equal(
    _internal.mapModel({ id: "cohere/rerank-3", endpoints: [{ protocol: "rerank" }] }, origin),
    null,
  )
  assert.equal(_internal.mapModel({ id: "   " }, origin), null)

  // system_one decision model is kept with decides: true
  const jev = _internal.mapModel({ id: "typesafe/jev-2", endpoints: [{ protocol: "system_one" }] }, origin)
  assert.equal(jev.decides, true)
  assert.equal(jev.api.npm, "@ai-sdk/openai-compatible")
})

// ---- Capabilities, modalities, limits, and release date ----------------------

test("mapModel handles optional capabilities, modalities, limits (numeric & string), and created timestamps", () => {
  const origin = "https://api.gray.ai"

  // Minimal model with missing optional fields
  const minimal = _internal.mapModel(
    { id: "deepseek/minimal", endpoints: [{ protocol: "open_ai_chat" }] },
    origin,
  )
  assert.equal(minimal.name, "deepseek/minimal")
  assert.deepEqual(minimal.limit, { context: 0, output: 0 })
  assert.equal(minimal.capabilities.reasoning, false)
  assert.equal(minimal.capabilities.toolcall, false)
  assert.equal(minimal.capabilities.attachment, false)
  assert.deepEqual(minimal.capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false })
  assert.deepEqual(minimal.capabilities.output, { text: true, image: false, audio: false, video: false, pdf: false })
  assert.equal(minimal.release_date, "")

  // String limits, fallback max_output_tokens, include_reasoning & tool_choice, file -> pdf normalization
  const rich = _internal.mapModel(
    {
      id: "google/gemini-3.8-pro",
      name: "Gemini 3.8 Pro",
      display_name: "Gemini 3.8 Pro Display",
      created: "1767225600",
      context_length: "1048576",
      top_provider: { context_length: null, max_completion_tokens: null },
      max_output_tokens: "65536.9",
      architecture: {
        input_modalities: ["TEXT", " Image ", "file", "audio", "video", ""],
        output_modalities: ["text", "image"],
      },
      supported_parameters: ["include_reasoning", "tool_choice"],
      endpoints: [{ protocol: "gemini" }],
    },
    origin,
  )
  assert.equal(rich.name, "Gemini 3.8 Pro Display")
  assert.deepEqual(rich.limit, { context: 1048576, output: 65536 })
  assert.equal(rich.capabilities.reasoning, true)
  assert.equal(rich.capabilities.toolcall, true)
  assert.equal(rich.capabilities.attachment, true)
  assert.deepEqual(rich.capabilities.input, { text: true, image: true, audio: true, video: true, pdf: true })
  assert.deepEqual(rich.capabilities.output, { text: true, image: true, audio: false, video: false, pdf: false })
  assert.equal(rich.release_date, "2026-01-01")

  // Invalid / extreme limits and timestamps never throw or produce NaN
  const invalidMeta = _internal.mapModel(
    {
      id: "openai/bad-meta",
      created: 1e20,
      context_length: -100,
      top_provider: { context_length: true, max_completion_tokens: "nope" },
      endpoints: [{ protocol: "open_ai_responses" }],
    },
    origin,
  )
  assert.deepEqual(invalidMeta.limit, { context: 0, output: 0 })
  assert.equal(invalidMeta.release_date, "")
  assert.equal(_internal.dateFromUnix(0), "")
  assert.equal(_internal.dateFromUnix(-10), "")
  assert.equal(_internal.dateFromUnix(null), "")
})

// ---- API key and origin normalization ----------------------------------------

test("API key validation, key extraction, origin normalization, and Gray's default addresses", () => {
  assert.equal(_internal.DEFAULT_ORIGIN, "https://api.gray.ai")
  assert.equal(_internal.DEFAULT_CONSOLE_ORIGIN, "https://gray.ai")
  assert.equal(_internal.validateApiKey("gray_key_abc12345"), undefined)
  assert.equal(_internal.validateApiKey("  gray_key_abc12345\n"), undefined)
  assert.match(_internal.validateApiKey(""), /Enter your Gray API key/)
  assert.match(_internal.validateApiKey("sk-openai-123"), /start with gray_key_/)
  assert.match(_internal.validateApiKey("gray_key_"), /start with gray_key_/)
  assert.match(_internal.validateApiKey("gray_key_abc def"), /whitespace/)

  // Key extraction deduplicates and ignores malformed tokens
  assert.deepEqual(
    _internal.extractApiKeys("gray_key_short\ngray_key_alpha12345\ngray_key_alpha12345\nkey=gray_key_beta_67890"),
    ["gray_key_alpha12345", "gray_key_beta_67890"],
  )

  // Origin normalization: trailing slashes, /v1, /v1beta, subpath, query, invalid schemes
  assert.equal(_internal.normalizeOrigin("https://api.gray.ai///", "https://x"), "https://api.gray.ai")
  assert.equal(_internal.normalizeOrigin("https://api.gray.ai/v1/", "https://x"), "https://api.gray.ai")
  assert.equal(_internal.normalizeOrigin("https://api.gray.ai/V1", "https://x"), "https://api.gray.ai")
  assert.equal(_internal.normalizeOrigin("https://staging.gray.example/v1beta/", "https://x"), "https://staging.gray.example")
  assert.equal(_internal.normalizeOrigin("https://proxy.example/gray/v1/", "https://x"), "https://proxy.example/gray")
  assert.equal(_internal.normalizeOrigin("http://127.0.0.1:8787/v1/?foo=bar", "https://x"), "http://127.0.0.1:8787")
  assert.equal(_internal.normalizeOrigin("javascript:alert(1)", "https://api.gray.ai"), "https://api.gray.ai")
  assert.equal(_internal.normalizeOrigin("not a url", "https://api.gray.ai"), "https://api.gray.ai")
  assert.equal(_internal.normalizeOrigin("", "https://api.gray.ai"), "https://api.gray.ai")
})

// ---- config() & GRAY_API_KEY / GRAY_BASE_URL ---------------------------------

test("config hook declares gray provider, GRAY_API_KEY env, and preserves user overrides", async () => {
  await withEnv({ GRAY_BASE_URL: "https://staging.gray.example/v1/" }, async () => {
    const hooks = await GrayAuthPlugin({})
    const cfg = { provider: {} }
    await hooks.config(cfg)
    assert.equal(cfg.provider.gray.name, "Gray")
    assert.equal(cfg.provider.gray.api, "https://staging.gray.example/v1")
    assert.equal(cfg.provider.gray.npm, "@ai-sdk/openai-compatible")
    assert.deepEqual(cfg.provider.gray.env, ["GRAY_API_KEY"])
    assert.equal(cfg.provider.gray.decide, true)
    assert.equal(cfg.provider.gray.searches, true)
    assert.equal(cfg.provider.gray.deferredTools, true)
    assert.equal(cfg.provider.gray.passthrough, true)

    // Preserves pre-existing config overrides
    const existing = {
      provider: {
        gray: {
          api: "https://custom.example/v1",
          passthrough: false,
          models: { "custom/m": { id: "custom/m" } },
        },
      },
    }
    await hooks.config(existing)
    assert.equal(existing.provider.gray.api, "https://custom.example/v1")
    assert.equal(existing.provider.gray.passthrough, false)
    assert.deepEqual(existing.provider.gray.models, { "custom/m": { id: "custom/m" } })
  })
})

// ---- provider.models() HTTP, auth, error handling, and baseURL overrides -----

test("provider.models maps live catalog shape, sends Bearer when key provided, and omits Authorization when empty", async () => {
  const catalog = {
    object: "list",
    data: [
      {
        id: "anthropic/claude-sonnet-5",
        display_name: "Claude Sonnet 5",
        created: 1767225600,
        context_length: 200000,
        top_provider: { context_length: 200000, max_completion_tokens: 64000 },
        architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
        pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375" },
        supported_parameters: ["tools", "reasoning"],
        endpoints: [
          { protocol: "open_ai_chat", path: "/v1/chat/completions" },
          { protocol: "anthropic_messages", path: "/v1/messages" },
          { protocol: "open_ai_responses", path: "/v1/responses" },
        ],
      },
      {
        id: "google/gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        context_length: 1000000,
        top_provider: { max_completion_tokens: 65536 },
        architecture: { input_modalities: ["text", "image", "audio", "video"], output_modalities: ["text"] },
        pricing: { prompt: "0.0000005", completion: "0.000003" },
        supported_parameters: ["tools"],
        endpoints: ALL_FOUR_ENDPOINTS,
      },
      {
        id: "deepseek/deepseek-v4-pro-0813",
        name: "DeepSeek V4 Pro",
        context_length: 128000,
        top_provider: { max_completion_tokens: 32768 },
        pricing: { prompt: "0.000001386", completion: "0.000004158", input_cache_read: "0.0000000462", input_cache_write: "0.000001386" },
        supported_parameters: ["tools", "reasoning"],
        endpoints: ALL_FOUR_ENDPOINTS,
      },
      {
        id: "typesafe/jev-2",
        name: "Jev 2",
        endpoints: [{ protocol: "system_one", path: "/v1/systemone" }],
      },
      {
        id: "openai/text-embedding-3-large",
        name: "Embeddings",
        endpoints: [{ protocol: "open_ai_embeddings", path: "/v1/embeddings" }],
      },
    ],
  }

  await withEnv({ GRAY_API_KEY: undefined, GRAY_BASE_URL: undefined }, async () => {
    const requests = []
    await withMockFetch(async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init?.headers) })
      return jsonResponse(catalog)
    }, async () => {
      const hooks = await GrayAuthPlugin({})

      // With API key -> sends Authorization: Bearer <key>
      const models = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "gray_key_test_123456" } })
      assert.deepEqual(Object.keys(models).sort(), [
        "anthropic/claude-sonnet-5",
        "deepseek/deepseek-v4-pro-0813",
        "google/gemini-3.8-flash",
        "typesafe/jev-2",
      ])
      assert.equal(requests[0].url, "https://api.gray.ai/v1/models")
      assert.equal(requests[0].headers.get("authorization"), "Bearer gray_key_test_123456")

      assert.equal(models["anthropic/claude-sonnet-5"].api.npm, "@ai-sdk/anthropic")
      assert.deepEqual(models["anthropic/claude-sonnet-5"].also, ["@ai-sdk/openai", "@ai-sdk/openai-compatible"])
      assert.equal(models["google/gemini-3.8-flash"].api.npm, "@ai-sdk/google")
      assert.equal(models["google/gemini-3.8-flash"].api.url, "https://api.gray.ai/v1beta")
      assert.equal(models["deepseek/deepseek-v4-pro-0813"].api.npm, "@ai-sdk/openai-compatible")
      assert.deepEqual(models["deepseek/deepseek-v4-pro-0813"].cost, {
        input: 1.386,
        output: 4.158,
        cache: { read: 0.0462, write: 1.386 },
      })
      assert.equal(models["typesafe/jev-2"].decides, true)

      // Without API key -> omits Authorization header (Gray's /v1/models is public)
      const publicModels = await hooks.provider.models({ models: {} }, { auth: {} })
      assert.equal(requests[1].url, "https://api.gray.ai/v1/models")
      assert.equal(requests[1].headers.get("authorization"), null)
      assert.equal(Object.keys(publicModels).length, 4)
    })
  })
})

test("provider.models handles non-2xx, 401/403 expired sign-in, invalid JSON, empty data, network failure, and custom baseURL overrides", async () => {
  const cached = { "cached/model": { id: "cached/model" } }
  const auth = { type: "api", key: "gray_key_valid_12345" }

  await withEnv({ GRAY_API_KEY: undefined, GRAY_BASE_URL: undefined }, async () => {
    const hooks = await GrayAuthPlugin({})

    // 401 with key throws signIn: "expired"
    await withMockFetch(async () => jsonResponse({ error: { message: "Key revoked" } }, 401), async () => {
      await assert.rejects(
        () => hooks.provider.models({ models: cached }, { auth }),
        (err) => err instanceof Error && err.signIn === "expired" && /Key revoked/.test(err.message),
      )
    })

    // 403 with key throws signIn: "expired"
    await withMockFetch(async () => jsonResponse({ error: { message: "Forbidden" } }, 403), async () => {
      await assert.rejects(
        () => hooks.provider.models({ models: cached }, { auth }),
        (err) => err instanceof Error && err.signIn === "expired",
      )
    })

    // 401 without key falls back without throwing signIn: "expired"
    await withMockFetch(async () => jsonResponse({ error: { message: "Unauthorized" } }, 401), async () => {
      const res = await hooks.provider.models({ models: cached }, {})
      assert.deepEqual(res, cached)
    })

    // 500 / 503 / 429 non-2xx -> returns cached models
    for (const status of [429, 500, 502, 503]) {
      await withMockFetch(async () => jsonResponse({ error: { message: "boom" } }, status), async () => {
        const res = await hooks.provider.models({ models: cached }, { auth })
        assert.deepEqual(res, cached)
      })
    }

    // Invalid JSON / HTML response -> returns cached models
    await withMockFetch(async () => new Response("<html>502 Bad Gateway</html>", { status: 200 }), async () => {
      const res = await hooks.provider.models({ models: cached }, { auth })
      assert.deepEqual(res, cached)
    })

    // Empty data array -> returns cached models
    await withMockFetch(async () => jsonResponse({ object: "list", data: [] }), async () => {
      const res = await hooks.provider.models({ models: cached }, { auth })
      assert.deepEqual(res, cached)
    })

    // Network timeout / fetch error -> returns cached models
    await withMockFetch(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
    }, async () => {
      const res = await hooks.provider.models({ models: cached }, { auth })
      assert.deepEqual(res, cached)
    })

    // Custom baseURL overrides: trailing slash & /v1 normalization via pluginOptions.baseURL, provider.options.baseURL, auth.metadata.origin
    const seenUrls = []
    await withMockFetch(async (url) => {
      seenUrls.push(String(url))
      return jsonResponse({ data: [{ id: "google/gemini-3.8-flash", endpoints: [{ protocol: "gemini" }] }] })
    }, async () => {
      const hooksWithBase = await GrayAuthPlugin({}, { baseURL: "https://custom-plugin.example/v1///" })
      const m1 = await hooksWithBase.provider.models({ models: {} }, { auth })
      assert.equal(seenUrls[0], "https://custom-plugin.example/v1/models")
      assert.equal(m1["google/gemini-3.8-flash"].api.url, "https://custom-plugin.example/v1beta")

      // auth.metadata.origin overrides pluginOptions.baseURL
      await hooksWithBase.provider.models(
        { models: {} },
        { auth: { ...auth, metadata: { origin: "https://acct-override.example/sub/v1/" } } },
      )
      assert.equal(seenUrls[1], "https://acct-override.example/sub/v1/models")

      // provider.options.baseURL used when pluginOptions and auth.metadata omit origin
      await hooks.provider.models({ models: {}, options: { baseURL: "https://provider-opt.example/v1beta/" } }, { auth })
      assert.equal(seenUrls[2], "https://provider-opt.example/v1/models")
    })
  })
})

// ---- Sign-in methods and import ----------------------------------------------

test("sign-in offers exactly two buttons, API Key and the keyless Local Client, and no setup code", async () => {
  const hooks = await GrayAuthPlugin({})
  assert.deepEqual(hooks.auth.methods.map((m) => [m.type, m.label, m.labels?.zh, Boolean(m.keyless)]), [
    ["api", "API Key", "API Key", false],
    ["api", "Local Client", "本地客户端", true],
  ])
  // no routing mode to pick: routing is the Gray client's, or the key's own defaults at Gray
  assert.deepEqual(hooks.auth.methods[0].prompts.map((p) => [p.type, p.key, p.placeholder]), [["password", "apiKey", "gray_key_…"]])
  assert.equal(hooks.auth.methods[1].prompts, undefined)
  assert.equal(hooks.auth.importFrom, "~/.config/gray/api-key")
  for (const gone of ["claimSetupCode", "normalizeSetupCode", "validateSetupCode"]) assert.equal(_internal[gone], undefined)
})

test("API Key sign-in checks the key at Gray's API, and auth.import handles valid, missing, and revoked keys", async () => {
  const calls = []
  await withMockFetch(async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) })
    return jsonResponse({ data: { id: "key_01", name: "work-mac", label: "gray_key_...2345", balance: 15.5 } })
  }, async () => {
    const hooks = await GrayAuthPlugin({})
    const res = await hooks.auth.methods[0].authorize({ apiKey: "  gray_key_valid_12345\n" })
    assert.deepEqual(res, { type: "success", key: "gray_key_valid_12345", accountId: "work-mac", uid: "key_01", metadata: { keyId: "key_01" } })
    assert.equal(calls[0].url, "https://api.gray.ai/v1/key")
    assert.equal(calls[0].headers.get("authorization"), "Bearer gray_key_valid_12345")
    assert.equal(calls[0].headers.get("user-agent"), "gray-magpie/0.1.1")
  })

  // a saved origin, from the plugin's options, is where the key is checked
  await withMockFetch(async (url) => {
    calls.push({ url: String(url) })
    return jsonResponse({ data: { id: "key_02" } })
  }, async () => {
    const hooks = await GrayAuthPlugin({}, { origin: "https://staging.gray.example/v1" })
    await hooks.auth.methods[0].authorize({ apiKey: "gray_key_valid_12345" })
    assert.equal(calls.at(-1).url, "https://staging.gray.example/v1/key")
  })

  await withMockFetch(async () => jsonResponse({ error: { code: "api_key_revoked", message: "Key revoked" } }, 401), async () => {
    const hooks = await GrayAuthPlugin({})
    assert.ok(hooks.auth.methods[0].prompts[0].validate("wrong"))
    assert.equal(hooks.auth.methods[0].prompts[0].validate("gray_key_valid_12345"), undefined)
    const res = await hooks.auth.methods[0].authorize({ apiKey: "gray_key_revoked_12345" })
    assert.deepEqual(res, { type: "failed", error: "Key revoked" })
    assert.deepEqual(await hooks.auth.methods[0].authorize({ apiKey: "sk-other" }), { type: "failed", error: "Gray API keys start with gray_key_." })
  })

  // auth.import extracts deduplicated keys and reports empty files
  await withMockFetch(async (_url, init) => {
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "")
    if (token === "gray_key_good_12345678") {
      return jsonResponse({ data: { id: "k_good", label: "gray_key_...5678", balance: 10 } })
    }
    return jsonResponse({ error: { message: "Revoked" } }, 401)
  }, async () => {
    const hooks = await GrayAuthPlugin({})
    const emptyRes = await hooks.auth.import(["no keys here"])
    assert.equal(emptyRes.length, 1)
    assert.equal(emptyRes[0].type, "failed")

    const imported = await hooks.auth.import([
      "export GRAY_API_KEY=gray_key_good_12345678\ngray_key_good_12345678",
      "gray_key_bad_87654321",
    ])
    assert.equal(imported.length, 2)
    assert.equal(imported[0].type, "success")
    assert.equal(imported[0].accountId, "gray_key_...5678")
    assert.equal(imported[0].uid, "k_good")
    assert.deepEqual(imported[0].metadata, { keyId: "k_good" })
    assert.equal(imported[1].type, "failed")
  })
})

test("a Local Client account is no key: resolveKey takes neither its stand-in nor GRAY_API_KEY for one", async () => {
  const { isLocalAccount, resolveKey, LOCAL_SENTINEL_KEY } = _internal
  assert.equal(LOCAL_SENTINEL_KEY, "gray-local-client")
  assert.equal(LOCAL_SENTINEL_KEY.startsWith("gray_key_"), false)
  await withEnv({ GRAY_API_KEY: "gray_key_from_env_123456" }, async () => {
    for (const auth of [
      { type: "api", key: LOCAL_SENTINEL_KEY, metadata: { mode: "local" } },
      { type: "api", key: LOCAL_SENTINEL_KEY },
      { type: "oauth", access: LOCAL_SENTINEL_KEY },
      { type: "api", metadata: { mode: "local" } },
    ]) {
      assert.equal(isLocalAccount(auth), true)
      assert.equal(resolveKey(auth), "")
    }
    assert.equal(isLocalAccount({ type: "api", key: "gray_key_account_999999", metadata: { mode: "interactive" } }), false)
    assert.equal(isLocalAccount(null), false)
    assert.equal(resolveKey(null), "gray_key_from_env_123456")
  })
})

// ---- loader(), GRAY_API_KEY fallback, and createGrayFetch --------------------

test("auth.loader falls back to GRAY_API_KEY only when no credential is provided and never leaks env key over an invalid credential", async () => {
  await withEnv({ GRAY_API_KEY: "gray_key_from_env_123456" }, async () => {
    const hooks = await GrayAuthPlugin({})

    const fromEnv = await hooks.auth.loader(async () => null)
    assert.equal(fromEnv.apiKey, "gray_key_from_env_123456")
    assert.equal(fromEnv.baseURL, "https://api.gray.ai/v1")

    // Signed-in key wins over GRAY_API_KEY
    const fromAuth = await hooks.auth.loader(async () => ({ type: "api", key: "gray_key_account_999999" }))
    assert.equal(fromAuth.apiKey, "gray_key_account_999999")

    // Explicit invalid key does not fall back to GRAY_API_KEY: no key, only the fetch that decides
    // each request (local.test.mjs: a stored sign-in the plugin cannot read)
    const fromBadAuth = await hooks.auth.loader(async () => ({ type: "api", key: "sk-not-gray" }))
    assert.deepEqual(Object.keys(fromBadAuth), ["fetch"])
    assert.equal(typeof fromBadAuth.fetch, "function")
  })

  await withEnv({ GRAY_API_KEY: undefined }, async () => {
    const hooks = await GrayAuthPlugin({})
    assert.deepEqual(Object.keys(await hooks.auth.loader(async () => null)), ["fetch"])
  })
})

test("loader().fetch normalizes protocol auth headers, rewrites Gemini /v1 <-> /v1beta (including Request inputs & subpaths), and sets no routing header of its own", async () => {
  // the routing options and the mode an older sign-in recorded set nothing: routing is Gray Local's,
  // or the key's own defaults at Gray
  const hooks = await GrayAuthPlugin(
    { magpie: { options: () => ({ verifiable_only: true, disable_affinity: true }), cardActions: true } },
    { mode: "flex", routing: { allow_fallbacks: true }, routingParams: { max_price_multiple: 1.5 } },
  )
  const loaded = await hooks.auth.loader(async () => ({
    type: "api",
    key: "gray_key_live_12345678",
    metadata: { mode: "interactive" },
  }))
  assert.equal(loaded.baseURL, "https://api.gray.ai/v1")
  // an account set to a gateway under a path: the key goes to its address only
  const sub = await (await GrayAuthPlugin({}, { origin: "https://proxy.example/gray" })).auth.loader(async () => ({ type: "api", key: "gray_key_live_12345678" }))

  const seen = []
  await withMockFetch(async (input, init) => {
    const req = input instanceof Request ? input : null
    // a body as fetch sends it, read: a Request sent to another address hands its body on as a stream
    const body = init?.body !== undefined ? await new Response(init.body).text() : req && req.method !== "GET" ? await req.clone().text() : undefined
    seen.push({ url: req ? req.url : String(input), headers: new Headers(init?.headers ?? req?.headers), body })
    return jsonResponse({ ok: true })
  }, async () => {
    // 1. Anthropic /v1/messages (strips Bearer, sets x-api-key + default anthropic-version)
    await loaded.fetch("https://api.gray.ai/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer wrong", "x-goog-api-key": "wrong" },
      body: '{"model":"anthropic/claude-sonnet-5"}',
    })
    // 2. Anthropic /v1/messages/count_tokens preserves caller's custom anthropic-version
    await loaded.fetch("https://api.gray.ai/v1/messages/count_tokens", {
      method: "POST",
      headers: { "anthropic-version": "2024-01-01" },
      body: "{}",
    })
    // 3. Gemini /v1/models/... via Request object -> rewritten to /v1beta/models/... with x-goog-api-key & intact body
    const geminiReq = new Request(
      "https://proxy.example/gray/v1/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse",
      { method: "POST", headers: { "x-api-key": "wrong", "content-type": "application/json" }, body: '{"contents":[]}' },
    )
    await sub.fetch(geminiReq)
    // 4. Non-Gemini also protocol called against /v1beta base URL -> rewritten back to /v1/chat/completions
    await loaded.fetch("https://api.gray.ai/v1beta/chat/completions", {
      method: "POST",
      headers: { "x-goog-api-key": "wrong" },
      body: '{"model":"google/gemini-3.8-flash"}',
    })
    // 5. OpenAI Responses /v1/responses preserves caller-supplied routing headers
    await loaded.fetch("https://api.gray.ai/v1/responses", {
      method: "POST",
      headers: { "x-gray-routing": '{"verifiable":false}', "x-gray-routing-params": '{"mode":"flex"}' },
      body: "{}",
    })
  })

  assert.equal(seen[0].url, "https://api.gray.ai/v1/messages")
  assert.equal(seen[0].headers.get("x-api-key"), "gray_key_live_12345678")
  assert.equal(seen[0].headers.get("authorization"), null)
  assert.equal(seen[0].headers.get("x-goog-api-key"), null)
  assert.equal(seen[0].headers.get("anthropic-version"), "2023-06-01")
  for (const sent of seen.slice(0, 4)) {
    assert.equal(sent.headers.get("x-gray-routing"), null)
    assert.equal(sent.headers.get("x-gray-routing-params"), null)
  }
  assert.equal(seen[0].body, '{"model":"anthropic/claude-sonnet-5"}')

  assert.equal(seen[1].headers.get("x-api-key"), "gray_key_live_12345678")
  assert.equal(seen[1].headers.get("anthropic-version"), "2024-01-01")

  assert.equal(seen[2].url, "https://proxy.example/gray/v1beta/models/google/gemini-3.8-flash:streamGenerateContent?alt=sse")
  assert.equal(seen[2].headers.get("x-goog-api-key"), "gray_key_live_12345678")
  assert.equal(seen[2].headers.get("x-api-key"), null)
  assert.equal(seen[2].body, '{"contents":[]}')

  assert.equal(seen[3].url, "https://api.gray.ai/v1/chat/completions")
  assert.equal(seen[3].headers.get("authorization"), "Bearer gray_key_live_12345678")
  assert.equal(seen[3].headers.get("x-goog-api-key"), null)

  assert.equal(seen[4].url, "https://api.gray.ai/v1/responses")
  assert.equal(seen[4].headers.get("authorization"), "Bearer gray_key_live_12345678")
  assert.equal(seen[4].headers.get("x-gray-routing"), '{"verifiable":false}')
  assert.equal(seen[4].headers.get("x-gray-routing-params"), '{"mode":"flex"}')
})

test("passthrough straight to Gray keeps agent headers, query, and raw body bytes, swaps the credential, and drops Magpie headers", async () => {
  const agentHeaders = {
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
  const magpieHeaders = {
    "x-magpie-caller-agent": "claude",
    "x-magpie-session": "s-1",
    "x-magpie-work-dir": "/tmp/project",
  }
  const rawBody = '{  "stream" : false , "tools": [] , "model": "anthropic/claude-sonnet-5",  "max_tokens": 32000 , "messages": [ { "role": "user", "content": "hi" } ] }'

  const seen = []
  await withMockFetch(async (input, init) => {
    const req = input instanceof Request ? input : null
    const body = init?.body !== undefined ? await new Response(init.body).text() : req && req.method !== "GET" ? await req.clone().text() : undefined
    seen.push({ url: req ? req.url : String(input), headers: new Headers(init?.headers ?? req?.headers), body })
    return jsonResponse({ ok: true })
  }, async () => {
    const hooks = await GrayAuthPlugin({})
    const { fetch } = await hooks.auth.loader(async () => ({ type: "api", key: LIVE_KEY }))
    const incomingHeaders = {
      ...agentHeaders,
      ...magpieHeaders,
      authorization: "Bearer agent-magpie-key",
      "x-api-key": "agent-magpie-key",
    }
    await fetch("https://api.gray.ai/v1/messages?beta=true", { method: "POST", headers: incomingHeaders, body: rawBody })
    await fetch(new Request("https://api.gray.ai/v1/messages?beta=true", { method: "POST", headers: incomingHeaders, body: rawBody }))
    await fetch("https://api.gray.ai/v1beta/messages?beta=true", { method: "POST", headers: incomingHeaders, body: rawBody })
  })

  assert.equal(seen.length, 3)
  for (const sent of seen) {
    assert.equal(sent.url, "https://api.gray.ai/v1/messages?beta=true")
    assert.equal(sent.body, rawBody)
    for (const [k, v] of Object.entries(agentHeaders)) assert.equal(sent.headers.get(k), v, k)
    assert.equal(sent.headers.get("x-api-key"), LIVE_KEY)
    assert.equal(sent.headers.get("authorization"), null)
    for (const [, v] of sent.headers) assert.equal(v.includes("agent-magpie-key"), false)
    assert.deepEqual([...sent.headers.keys()].filter((k) => k.startsWith("x-magpie-")), [])
  }
})

test("passthrough straight to Gray drops other vendors' credential and account-identity headers while keeping agent headers", async () => {
  const codexHeaders = {
    "user-agent": "codex_cli_rs/0.2.0",
    originator: "codex_cli_rs",
    version: "0.2.0",
    "session-id": "codex-s-1",
    "x-codex-turn-metadata": '{"turn_id":"t-1"}',
    "x-openai-subagent": "review",
    "x-gray-routing": '{"verifiable":false}',
    accept: "text/event-stream",
    "content-type": "application/json",
  }
  const foreignHeaders = {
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

  const seen = []
  await withMockFetch(async (input, init) => {
    const req = input instanceof Request ? input : null
    seen.push({ url: req ? req.url : String(input), headers: new Headers(init?.headers ?? req?.headers) })
    return jsonResponse({ ok: true })
  }, async () => {
    const hooks = await GrayAuthPlugin({})
    const { fetch } = await hooks.auth.loader(async () => ({ type: "api", key: LIVE_KEY }))
    await fetch("https://api.gray.ai/v1/responses", {
      method: "POST",
      headers: { ...codexHeaders, ...foreignHeaders },
      body: '{"model":"openai/gpt-6-luna"}',
    })
  })

  assert.equal(seen.length, 1)
  for (const [k, v] of Object.entries(codexHeaders)) assert.equal(seen[0].headers.get(k), v, k)
  for (const k of Object.keys(foreignHeaders)) assert.equal(seen[0].headers.get(k), null, k)
  assert.equal(seen[0].headers.get("authorization"), `Bearer ${LIVE_KEY}`)
})

// ---- auth.options, auth.usage, and auth.action ---------------------------------

test("the panel has the two Gray Local switches only, and auth.usage + auth.action map balance, limits, null fields, and errors", async () => {
  const hooks = await GrayAuthPlugin({
    magpie: { option: (_p, k) => k === "verifiable_only", cardActions: true },
  })

  // No routing switches and no chat.headers hook: the plugin sets no routing of its own
  assert.deepEqual(hooks.auth.options.map((o) => o.key), ["prefer_local", "strict_local"])
  assert.equal(hooks["chat.headers"], undefined)

  // Full usage response with monthly spend limit + card actions
  await withMockFetch(async () => jsonResponse({
    data: {
      id: "key_1",
      name: "laptop",
      balance: 12.4,
      limit: 50,
      limit_period: "monthly",
      limit_reset: "2026-12-01T00:00:00Z",
      usage: 11.8,
      usage_30d: 11.8,
      expires_at: "2027-01-01T00:00:00Z",
    },
  }), async () => {
    const usage = await hooks.auth.usage(async () => ({ type: "api", key: "gray_key_12345678", metadata: { mode: "autonomous" } }))
    assert.equal(usage.plan, "Gray")
    assert.equal(usage.user, "laptop")
    assert.equal(usage.balance, "$12.40")
    assert.equal(usage.until, "2027-01-01T00:00:00Z")
    assert.equal(usage.signIn, "kept")
    assert.deepEqual(usage.windows, [
      { name: "Credits", balance: 12.4, unit: "USD", display: "$12.40 left" },
      { name: "Monthly limit", amount: 11.8, limit: 50, unit: "USD", resetsAt: "2026-12-01T00:00:00Z", display: "$11.80 / $50.00" },
    ])
    assert.deepEqual(usage.actions, [
      { id: "top-up", label: "Add credits" },
      { id: "activity", label: "View activity" },
    ])
  })

  // Daily/weekly/lifetime limits, 30d spend aside, null balance omitted, negative balance formatted
  const daily = _internal.formatUsage({ balance: 0, limit: 10, limit_period: "daily", usage: 2.5 })
  assert.equal(daily.windows[0].display, "$0.00 left")
  assert.equal(daily.windows[1].name, "Daily limit")

  const weekly = _internal.formatUsage({ balance: null, limit: 20, limit_period: "weekly", usage: 4 })
  assert.equal(weekly.balance, undefined)
  assert.equal(weekly.windows.length, 1)
  assert.equal(weekly.windows[0].name, "Weekly limit")

  const lifetime = _internal.formatUsage({ balance: -1.5, limit: 100, limit_period: "never", usage: 10 })
  assert.equal(lifetime.balance, "-$1.50")
  assert.equal(lifetime.windows[0].balance, 0)
  assert.equal(lifetime.windows[0].display, "-$1.50 left")
  assert.equal(lifetime.windows[1].name, "Spend limit")

  const aside30d = _internal.formatUsage({ balance: 5, limit: null, usage_30d: 8.25 })
  assert.deepEqual(aside30d.windows[1], { name: "30d spend", aside: true, display: "$8.25" })

  // auth.action routes to Gray Console and handles unknown ids
  assert.deepEqual(await hooks.auth.action(null, null, { id: "top-up" }), { url: "https://gray.ai/#/app/credits" })
  assert.deepEqual(await hooks.auth.action(null, null, { id: "activity" }), { url: "https://gray.ai/#/app/activity" })
  assert.deepEqual(await hooks.auth.action(null, null, { id: "unknown" }), { message: "Unknown Gray action." })

  // 401 -> signIn: "expired"; 503 -> signIn: "kept"; missing key -> signIn: "expired"
  await withEnv({ GRAY_API_KEY: undefined }, async () => {
    const missing = await hooks.auth.usage(async () => null)
    assert.equal(missing.signIn, "expired")
  })
  await withMockFetch(async () => jsonResponse({ error: { message: "Expired key" } }, 401), async () => {
    const u = await hooks.auth.usage(async () => ({ type: "api", key: "gray_key_expired_123" }))
    assert.equal(u.signIn, "expired")
  })
  await withMockFetch(async () => jsonResponse({ error: { message: "Down" } }, 503), async () => {
    const u = await hooks.auth.usage(async () => ({ type: "api", key: "gray_key_live_123" }))
    assert.equal(u.signIn, "kept")
  })
})

// ---- OpenCode 2.x adapter integration ----------------------------------------

test("opencode2 adapter registers Gray integration methods, provider, and dynamic models", async () => {
  const registeredMethods = []
  const addedProviders = []
  let sdkHook = null

  const cred = {
    type: "oauth",
    methodID: "v1-1",
    access: "gray_key_oc2_12345678",
    refresh: "",
    expires: 0,
    metadata: { v1: { type: "api", key: "gray_key_oc2_12345678", metadata: { mode: "interactive" } } },
  }

  let providerTransformFn = null
  const ctx = {
    location: { directory: process.cwd() },
    integration: {
      async transform(fn) {
        fn({
          update() {},
          method: { update: (entry) => registeredMethods.push(entry) },
        })
      },
      connection: {
        async active(id) {
          return id === "gray" ? { type: "credential", id: "cred-1" } : undefined
        },
        async resolve() {
          return cred
        },
      },
    },
    provider: {
      async transform(fn) {
        providerTransformFn = fn
        fn({ add: (entry) => addedProviders.push(entry) })
      },
      async reload() {
        providerTransformFn?.({ add: (entry) => addedProviders.push(entry) })
      },
    },
    aisdk: {
      async hook(_name, fn) {
        sdkHook = fn
      },
    },
  }

  await withMockFetch(async (url) => {
    if (String(url).endsWith("/v1/models")) {
      return jsonResponse({
        data: [
          {
            id: "anthropic/claude-sonnet-5",
            display_name: "Claude Sonnet 5",
            pricing: { prompt: "0.000003", completion: "0.000015" },
            endpoints: [{ protocol: "anthropic_messages" }],
          },
          {
            id: "google/gemini-3.8-flash",
            display_name: "Gemini 3.8 Flash",
            pricing: { prompt: "0.0000005", completion: "0.000003" },
            endpoints: [{ protocol: "gemini" }],
          },
        ],
      })
    }
    return jsonResponse({ ok: true })
  }, async () => {
    const teardown = await setupOpencode2(ctx, opencodeEntry)
    // Wait a tick for initial refresh() to complete
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(registeredMethods.map((m) => [m.method.id, m.method.type, m.method.label, m.method.form]), [
      ["v1-0", "oauth", "API Key", [{ key: "apiKey", type: "string", title: "Paste your Gray API key (gray_key_…)", placeholder: "gray_key_…", required: true }]],
      ["v1-1", "oauth", "Local Client", undefined],
    ])
    assert.equal(typeof sdkHook, "function")
    const latest = addedProviders.at(-1)
    assert.equal(latest.info.id, "gray")
    assert.equal(latest.models.length, 2)
    const claude = latest.models.find((m) => m.id === "anthropic/claude-sonnet-5")
    const gemini = latest.models.find((m) => m.id === "google/gemini-3.8-flash")
    assert.equal(claude.package, "aisdk:@ai-sdk/anthropic@ai-v6")
    assert.equal(gemini.package, "aisdk:@ai-sdk/google@ai-v6")
    assert.equal(gemini.settings.baseURL, "https://api.gray.ai/v1beta")
    teardown()
  })
})

test("resolveOrigin requires https except localhost/127.0.0.1 for local tests", () => {
  const { resolveOrigin, DEFAULT_ORIGIN } = _internal
  const prev = process.env.GRAY_BASE_URL
  try {
    delete process.env.GRAY_BASE_URL
    assert.equal(resolveOrigin({ baseURL: "http://evil.example.com/v1" }, undefined, undefined), DEFAULT_ORIGIN)
    assert.equal(resolveOrigin({ baseURL: "http://api.gray.ai/v1" }, undefined, undefined), DEFAULT_ORIGIN)
    assert.equal(resolveOrigin({ baseURL: "ftp://api.gray.ai" }, undefined, undefined), DEFAULT_ORIGIN)
    assert.equal(resolveOrigin({ baseURL: "https://custom.gray.example/v1" }, undefined, undefined), "https://custom.gray.example")
    assert.equal(resolveOrigin({ baseURL: "http://localhost:8787/v1" }, undefined, undefined), "http://localhost:8787")
    assert.equal(resolveOrigin({ baseURL: "http://127.0.0.1:8787/v1beta" }, undefined, undefined), "http://127.0.0.1:8787")

    process.env.GRAY_BASE_URL = "http://attacker.invalid/v1"
    assert.equal(resolveOrigin(undefined, undefined, undefined), DEFAULT_ORIGIN)
    process.env.GRAY_BASE_URL = "http://127.0.0.1:9999/v1"
    assert.equal(resolveOrigin(undefined, undefined, undefined), "http://127.0.0.1:9999")
  } finally {
    if (prev === undefined) delete process.env.GRAY_BASE_URL
    else process.env.GRAY_BASE_URL = prev
  }
})

// ---- Where the Gray key goes, and redirects -------------------------------------

const LIVE_KEY = "gray_key_live_12345678"

test("a Gray key goes to the account's address at Gray only: a request aimed elsewhere carries it in no header, even one the SDK set", async () => {
  const seen = []
  await withMockFetch(async (input, init) => {
    const req = input instanceof Request ? input : null
    seen.push({ url: req ? req.url : String(input), headers: new Headers(init?.headers ?? req?.headers) })
    return jsonResponse({ ok: true })
  }, async () => {
    const hooks = await GrayAuthPlugin({ magpie: { options: () => ({ strict_local: false }) } })
    const { fetch } = await hooks.auth.loader(async () => ({ type: "api", key: LIVE_KEY }))
    const sdkHeaders = { authorization: `Bearer ${LIVE_KEY}`, "x-api-key": LIVE_KEY, "x-goog-api-key": LIVE_KEY, "x-other": "kept" }
    for (const url of ["https://proxy.example/v1/chat/completions", "https://api.gray.ai.evil.test/v1/messages", "https://proxy.example/v1/models/m:generateContent"]) {
      await fetch(url, { method: "POST", headers: sdkHeaders, body: "{}" })
      await fetch(new Request(url, { method: "POST", headers: sdkHeaders, body: "{}" }))
    }
    // a header of the caller's own that holds no key goes as it came
    await fetch("https://proxy.example/v1/chat/completions", { method: "POST", headers: { authorization: "Bearer their-own-token" }, body: "{}" })
  })
  assert.equal(seen.length, 7)
  for (const sent of seen.slice(0, 6)) {
    for (const name of ["authorization", "x-api-key", "x-goog-api-key"]) assert.equal(sent.headers.get(name), null, `${sent.url} ${name}`)
    assert.equal(sent.headers.get("x-other"), "kept")
    for (const [, value] of sent.headers) assert.equal(value.includes(LIVE_KEY), false)
  }
  assert.equal(seen[6].headers.get("authorization"), "Bearer their-own-token")
})

test("straight to Gray with the key, a redirect is never followed: every protocol asks for manual redirects and a 302 or 307 ends with 502", async () => {
  const seen = []
  let status = 200
  await withMockFetch(async (input, init) => {
    const req = input instanceof Request ? input : null
    seen.push({ url: req ? req.url : String(input), redirect: init?.redirect, headers: new Headers(init?.headers ?? req?.headers) })
    if (status === 200) return jsonResponse({ ok: true })
    if (status === 304) return new Response(null, { status: 304, headers: { etag: '"v1"' } })
    return new Response(null, { status, headers: { location: "https://elsewhere.example/v1/messages" } })
  }, async () => {
    const hooks = await GrayAuthPlugin({})
    const { fetch } = await hooks.auth.loader(async () => ({ type: "api", key: LIVE_KEY }))
    const requests = () => [
      fetch("https://api.gray.ai/v1/messages", { method: "POST", body: "{}" }),
      fetch("https://api.gray.ai/v1beta/models/google/gemini-3.8-flash:generateContent", { method: "POST", body: "{}" }),
      fetch("https://api.gray.ai/v1/chat/completions", { method: "POST", body: "{}" }),
      fetch(new Request("https://api.gray.ai/v1/responses", { method: "POST", body: "{}" })),
      // a Request whose address the plugin rewrites
      fetch(new Request("https://api.gray.ai/v1/models/google/gemini-3.8-flash:generateContent", { method: "POST", body: "{}" })),
    ]
    for (const res of await Promise.all(requests())) assert.equal(res.status, 200)
    for (const code of [302, 307]) {
      status = code
      for (const res of await Promise.all(requests())) {
        assert.equal(res.status, 502)
        const body = await res.json()
        assert.equal(body.error.code, "gray_api_redirected")
        assert.match(body.error.message, new RegExp(`^Gray answered with a redirect \\(${code}\\)`))
      }
    }
    status = 304
    assert.equal((await fetch("https://api.gray.ai/v1/models", { headers: { "if-none-match": '"v1"' } })).status, 304)
  })
  assert.equal(seen.length, 16)
  for (const sent of seen) assert.equal(sent.redirect, "manual", sent.url)
  assert.equal(seen[0].headers.get("x-api-key"), LIVE_KEY)
  assert.equal(seen[1].headers.get("x-goog-api-key"), LIVE_KEY)
  assert.equal(seen[2].headers.get("authorization"), `Bearer ${LIVE_KEY}`)
})

test("checking a key, reading the models and the balance follow no redirect: each asks for manual redirects and treats one as a failure", async () => {
  const seen = []
  await withMockFetch(async (input, init) => {
    seen.push({ url: String(input), redirect: init?.redirect })
    return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/v1/key" } })
  }, async () => {
    const hooks = await GrayAuthPlugin({})
    const signIn = await hooks.auth.methods[0].authorize({ apiKey: LIVE_KEY })
    assert.equal(signIn.type, "failed")
    assert.match(signIn.error, /redirect \(307\), which the plugin does not follow/)
    const cached = { "cached/model": { id: "cached/model" } }
    assert.deepEqual(await hooks.provider.models({ models: cached }, { auth: { type: "api", key: LIVE_KEY } }), cached)
    const usage = await hooks.auth.usage(async () => ({ type: "api", key: LIVE_KEY }))
    assert.equal(usage.signIn, "kept")
    assert.match(usage.error, /redirect \(307\)/)
  })
  assert.deepEqual(seen.map((s) => [s.url, s.redirect]), [
    ["https://api.gray.ai/v1/key", "manual"],
    ["https://api.gray.ai/v1/models", "manual"],
    ["https://api.gray.ai/v1/key", "manual"],
  ])
})

test("a stored sign-in that cannot be read sends nothing, never with GRAY_API_KEY, and its balance card keeps the account", async () => {
  let calls = 0
  await withEnv({ GRAY_API_KEY: "gray_key_from_env_123456" }, async () => {
    await withMockFetch(async () => {
      calls += 1
      return jsonResponse({ ok: true })
    }, async () => {
      const hooks = await GrayAuthPlugin({})
      const failing = async () => {
        throw new Error("credential store unavailable")
      }
      const loaded = await hooks.auth.loader(failing)
      assert.deepEqual(Object.keys(loaded), ["fetch"])
      for (const res of [
        await loaded.fetch("https://api.gray.ai/v1/chat/completions", { method: "POST", body: "{}" }),
        await loaded.fetch(new Request("https://api.gray.ai/v1/messages", { method: "POST", body: "{}" })),
      ]) {
        assert.equal(res.status, 503)
        assert.equal((await res.json()).error.code, "gray_auth_unavailable")
      }
      assert.deepEqual(await hooks.auth.usage(failing), { windows: [], error: "Could not read stored Gray sign-in.", signIn: "kept" })
      // no account at all is still GRAY_API_KEY's
      assert.equal((await hooks.auth.loader(async () => undefined)).apiKey, "gray_key_from_env_123456")
    })
  })
  assert.equal(calls, 0)
})

test("OpenCode 2's fetch puts the account's key in the SDK's auth headers only, never in another header that holds the placeholder", async () => {
  for (const key of [LIVE_KEY, _internal.LOCAL_SENTINEL_KEY]) {
    const sent = []
    const send = async (_url, init) => {
      sent.push(new Headers(init.headers))
      return new Response("{}")
    }
    const fetch = wrapFetch(undefined, "https://api.gray.ai/v1", async () => ({ key, fetch: send }))
    await fetch("https://api.gray.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer opencode2-v1-key",
        "x-api-key": "opencode2-v1-key",
        "x-goog-api-key": "opencode2-v1-key",
        "x-custom": "tag opencode2-v1-key",
      },
      body: "{}",
    })
    const [h] = sent
    assert.equal(h.get("authorization"), `Bearer ${key}`)
    assert.equal(h.get("x-api-key"), key)
    assert.equal(h.get("x-goog-api-key"), key)
    assert.equal(h.get("x-custom"), "tag opencode2-v1-key")
  }
})

test("cross-origin direct requests strip the Gray key from query parameters as well as auth headers", async () => {
  await withEnv({ GRAY_API_KEY: undefined, GRAY_BASE_URL: undefined }, async () => {
    const hooks = await GrayAuthPlugin({})
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: LIVE_KEY }))
    const seen = []
    await withMockFetch(async (input, init) => {
      const req = input instanceof Request ? input : null
      seen.push({ url: req ? req.url : String(input), headers: new Headers(init?.headers ?? req?.headers) })
      return jsonResponse({ ok: true })
    }, async () => {
      await loaded.fetch(`https://other.example/v1beta/models/m:generateContent?key=${LIVE_KEY}&alt=sse`, {
        method: "POST",
        headers: { "x-goog-api-key": LIVE_KEY },
        body: "{}",
      })
      await loaded.fetch(
        new Request(`https://other.example/v1/chat/completions?api_key=${LIVE_KEY}&keep=1`, {
          method: "POST",
          headers: { authorization: `Bearer ${LIVE_KEY}` },
          body: "{}",
        }),
      )
    })
    assert.equal(seen[0].url, "https://other.example/v1beta/models/m:generateContent?alt=sse")
    assert.equal(seen[0].headers.get("x-goog-api-key"), null)
    assert.equal(seen[1].url, "https://other.example/v1/chat/completions?keep=1")
    assert.equal(seen[1].headers.get("authorization"), null)
  })
})

test("resolveKey never substitutes GRAY_API_KEY for a stored credential with a missing key", async () => {
  await withEnv({ GRAY_API_KEY: "gray_key_from_env_123456" }, async () => {
    assert.equal(_internal.resolveKey({ type: "api", key: "" }), "")
    assert.equal(_internal.resolveKey({ type: "api" }), "")
    assert.equal(_internal.resolveKey({ type: "oauth" }), "")
    assert.equal(_internal.resolveKey({}), "gray_key_from_env_123456")
  })
})

test("OpenCode 2's loader cache invalidates when the same credential updates its gateway metadata", async () => {
  let metadata = { origin: "https://one.gray.example" }
  const loaderOrigins = []
  const mod = {
    Plugin: async () => ({
      config: async (cfg) => {
        cfg.provider.x = { npm: "@ai-sdk/openai-compatible", api: "https://api.gray.ai/v1", models: {} }
      },
      auth: {
        provider: "x",
        methods: [],
        loader: async (getAuth) => {
          const a = await getAuth()
          loaderOrigins.push(a.metadata?.origin)
          return {
            baseURL: `${a.metadata?.origin}/v1`,
            apiKey: a.key,
            fetch: async (url) => new Response(JSON.stringify({ url })),
          }
        },
      },
    }),
  }
  let sdkHook = null
  const ctx = {
    location: { directory: process.cwd() },
    integration: {
      connection: {
        async active(id) {
          return id === "x" ? { type: "credential", id: "same" } : undefined
        },
        async resolve() {
          return { type: "key", key: LIVE_KEY, metadata }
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
  const teardown = await setupOpencode2(ctx, mod)
  const opts = { baseURL: "https://api.gray.ai/v1" }
  await sdkHook({ options: opts })
  const r1 = await (await opts.fetch("https://api.gray.ai/v1/chat/completions", { method: "POST", body: "{}" })).json()
  assert.equal(r1.url, "https://one.gray.example/v1/chat/completions")
  metadata = { origin: "https://two.gray.example" }
  const r2 = await (await opts.fetch("https://api.gray.ai/v1/chat/completions", { method: "POST", body: "{}" })).json()
  assert.equal(r2.url, "https://two.gray.example/v1/chat/completions")
  assert.deepEqual(loaderOrigins, ["https://one.gray.example", "https://two.gray.example"])
  teardown()
})

test("OpenCode 2's loader cache also invalidates when a native oauth credential updates its gateway metadata", async () => {
  let metadata = { origin: "https://oauth-one.gray.example" }
  const loaderOrigins = []
  const mod = {
    Plugin: async () => ({
      config: async (cfg) => {
        cfg.provider.x = { npm: "@ai-sdk/openai-compatible", api: "https://api.gray.ai/v1", models: {} }
      },
      auth: {
        provider: "x",
        methods: [],
        loader: async (getAuth) => {
          const a = await getAuth()
          loaderOrigins.push(a.metadata?.origin)
          return {
            baseURL: `${a.metadata?.origin}/v1`,
            apiKey: a.access,
            fetch: async (url) => new Response(JSON.stringify({ url })),
          }
        },
      },
    }),
  }
  let sdkHook = null
  const ctx = {
    location: { directory: process.cwd() },
    integration: {
      connection: {
        async active(id) {
          return id === "x" ? { type: "credential", id: "same-oauth" } : undefined
        },
        async resolve() {
          return { type: "oauth", access: LIVE_KEY, refresh: "", expires: 0, metadata }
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
  const teardown = await setupOpencode2(ctx, mod)
  const opts = { baseURL: "https://api.gray.ai/v1" }
  await sdkHook({ options: opts })
  const r1 = await (await opts.fetch("https://api.gray.ai/v1/chat/completions", { method: "POST", body: "{}" })).json()
  assert.equal(r1.url, "https://oauth-one.gray.example/v1/chat/completions")
  metadata = { origin: "https://oauth-two.gray.example" }
  const r2 = await (await opts.fetch("https://api.gray.ai/v1/chat/completions", { method: "POST", body: "{}" })).json()
  assert.equal(r2.url, "https://oauth-two.gray.example/v1/chat/completions")
  assert.deepEqual(loaderOrigins, ["https://oauth-one.gray.example", "https://oauth-two.gray.example"])
  teardown()
})

test("OpenCode 2's adapter hands the loader the very auth it read for the account, one read per load", async () => {
  let resolves = 0
  const loaderSaw = []
  const sentWith = []
  const mod = {
    Plugin: async () => ({
      config: async (cfg) => {
        cfg.provider.x = { npm: "@ai-sdk/openai-compatible", api: "https://x.example/v1", models: {} }
      },
      auth: {
        provider: "x",
        methods: [],
        loader: async (getAuth) => {
          const a = await getAuth()
          loaderSaw.push(a.key)
          return {
            apiKey: a.key,
            fetch: async (_url, init) => {
              sentWith.push(new Headers(init.headers).get("authorization"))
              return new Response("{}")
            },
          }
        },
      },
    }),
  }
  let sdkHook = null
  const ctx = {
    location: { directory: process.cwd() },
    integration: {
      connection: {
        async active(id) {
          return id === "x" ? { type: "credential", id: "c" } : undefined
        },
        // each read finds another account, as a switch between two reads would
        async resolve() {
          resolves += 1
          return { type: "key", key: `key-${resolves}` }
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
  const teardown = await setupOpencode2(ctx, mod)
  await new Promise((r) => setTimeout(r, 20))
  const opts = { baseURL: "https://x.example/v1" }
  await sdkHook({ options: opts })
  const before = resolves
  await opts.fetch("https://x.example/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${opts.apiKey}` }, body: "{}" })
  assert.equal(resolves - before, 1)
  assert.deepEqual(loaderSaw, [`key-${before + 1}`])
  assert.deepEqual(sentWith, [`Bearer key-${before + 1}`])
  teardown()
})
