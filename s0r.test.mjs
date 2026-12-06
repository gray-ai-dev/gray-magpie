import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { GrayAuthPlugin, _internal } from "./index.mjs";
import {
  DEFAULT_S0R_HF_REPO,
  downloadS0rModel,
  findInstalledS0r,
} from "./src/s0r-model.mjs";
import { handleS0rPanelRequest } from "./src/s0r-panel-service.mjs";
import {
  S0R_MODEL_ID,
  createS0rCoordinator,
  hasRegisteredS0rModel,
} from "./src/s0r-privacy.mjs";
import {
  MAGPIE_FLOOR,
  SECRET_CUT,
  calibrateSecretScore,
  createS0rScanner,
  findOrtPath,
  mapS0rLabelToMagpie,
} from "./src/s0r-scanner.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function gitBlobSha1(buf) {
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

function buildMiniTokenizer() {
  const vocab = { "<bos>": 0, "<eos>": 1 };
  let nextId = 2;
  let extra = 256;
  for (let byte = 0; byte < 256; byte++) {
    const printable = (byte >= 33 && byte <= 126) || (byte >= 161 && byte <= 172) || byte >= 174;
    vocab[String.fromCodePoint(printable ? byte : extra++)] = nextId++;
  }
  return {
    normalizer: null,
    pre_tokenizer: {
      type: "Sequence",
      pretokenizers: [
        { type: "Split", pattern: { Regex: "(?i:'s|'t|'re|'ve|'m|'ll|'d)|\\S+|\\s+" }, behavior: "Isolated", invert: false },
        { type: "ByteLevel", add_prefix_space: false, use_regex: false },
      ],
    },
    post_processor: {
      type: "Sequence",
      processors: [
        { type: "ByteLevel", trim_offsets: false },
        {
          type: "TemplateProcessing",
          single: [{ SpecialToken: { id: "<bos>" } }, { Sequence: { id: "A" } }, { SpecialToken: { id: "<eos>" } }],
          special_tokens: { "<bos>": { ids: [0] }, "<eos>": { ids: [1] } },
        },
      ],
    },
    added_tokens: [
      { id: 0, content: "<bos>", single_word: false, lstrip: false, rstrip: false },
      { id: 1, content: "<eos>", single_word: false, lstrip: false, rstrip: false },
    ],
    model: {
      type: "BPE",
      vocab,
      merges: [],
      dropout: null,
      unk_token: null,
      continuing_subword_prefix: null,
      end_of_word_suffix: null,
      byte_fallback: false,
      ignore_merges: false,
    },
  };
}

function buildMiniConfig() {
  return {
    architectures: ["Lfm2BidirP2ForTokenClassification"],
    id2label: {
      0: "O",
      1: "B-credential.password",
      2: "I-credential.password",
      3: "B-identity.person_name",
      4: "B-contact.email",
    },
  };
}

function writeMiniModelDir(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s0r-small.onnx"), Buffer.from("fake-onnx"));
  writeFileSync(join(dir, "tokenizer.json"), JSON.stringify(buildMiniTokenizer()));
  writeFileSync(join(dir, "config.json"), JSON.stringify(buildMiniConfig()));
}

function encodePfRequest(texts) {
  const parts = [];
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(texts.length, 0);
  parts.push(head);
  for (const t of texts) {
    const b = Buffer.from(t, "utf8");
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32LE(b.length, 0);
    parts.push(len, b);
  }
  return Buffer.concat(parts);
}

test("package.json declares magpie.privacyModels and settings panel while staying zero-dependency", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(pkg.magpie?.privacyModels, {
    command: "node",
    args: ["src/s0r-serve.mjs"],
  });
  assert.ok(Array.isArray(pkg.magpie?.panels));
  assert.ok(pkg.magpie.panels.some((p) => p.slot === "settings" && p.file === "panel/index.html"));
  assert.ok(pkg.files.includes("src/"));
  assert.ok(pkg.files.includes("panel/"));
});

test("calibrateSecretScore, mapS0rLabelToMagpie, and findOrtPath integrity", () => {
  assert.equal(calibrateSecretScore(0), 0);
  assert.equal(calibrateSecretScore(SECRET_CUT - 0.001), 0);
  assert.equal(calibrateSecretScore(SECRET_CUT), MAGPIE_FLOOR);
  assert.ok(calibrateSecretScore(0.5) > MAGPIE_FLOOR && calibrateSecretScore(0.5) < 1);
  assert.equal(calibrateSecretScore(1), 1);

  assert.equal(mapS0rLabelToMagpie("O"), null);
  assert.equal(mapS0rLabelToMagpie("B-credential.api_key"), "secret");
  assert.equal(mapS0rLabelToMagpie("I-developer.login_credentials"), "secret");
  assert.equal(mapS0rLabelToMagpie("B-identity.person_name"), "private_person");
  assert.equal(mapS0rLabelToMagpie("B-contact.email"), "private_email");
  assert.equal(mapS0rLabelToMagpie("B-financial.credit_card"), "account_number");
  assert.equal(mapS0rLabelToMagpie("B-unknown.label"), null);

  const dir = mkdtempSync(join(tmpdir(), "gray-s0r-ort-"));
  try {
    const fakeOrt = join(dir, "s0r-runtime", "node_modules", "onnxruntime-node");
    mkdirSync(fakeOrt, { recursive: true });
    writeFileSync(join(fakeOrt, "package.json"), JSON.stringify({ name: "onnxruntime-node" }));
    assert.equal(findOrtPath({ cacheDir: dir, env: {}, home: dir }), fakeOrt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createS0rScanner produces exact UTF-8 byte offsets and keeps higher-confidence overlapping label", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gray-s0r-scan-"));
  try {
    writeMiniModelDir(dir);
    const tok = buildMiniTokenizer();
    const idOf = (ch) => tok.model.vocab[ch];
    const secretIds = new Set([idOf("S"), idOf("e"), idOf("c"), idOf("1")]);
    const nameIds = new Set([idOf("A"), idOf("l"), idOf("i")]);

    const fakeOrt = {
      Tensor: class {
        constructor(type, data, dims) {
          this.type = type;
          this.data = data;
          this.dims = dims;
        }
      },
      InferenceSession: {
        async create() {
          return {
            async run({ input_ids }) {
              const seqLen = input_ids.dims[1];
              const numLabels = 5;
              const data = new Float32Array(seqLen * numLabels);
              for (let i = 0; i < seqLen; i++) {
                const id = Number(input_ids.data[i]);
                const base = i * numLabels;
                if (secretIds.has(id)) {
                  data[base + 1] = 8;
                  data[base + 0] = 0;
                } else if (nameIds.has(id)) {
                  data[base + 3] = 8;
                  data[base + 1] = 0.2;
                  data[base + 0] = 0;
                } else {
                  data[base + 0] = 8;
                }
              }
              return { logits: { dims: [1, seqLen, numLabels], data } };
            },
          };
        },
      },
    };

    const { scan } = await createS0rScanner({
      ort: fakeOrt,
      modelPath: join(dir, "s0r-small.onnx"),
      tokenizerPath: join(dir, "tokenizer.json"),
      configPath: join(dir, "config.json"),
    });

    const text = "你好 Sec1 和 Ali!";
    const spans = await scan(text);
    const buf = Buffer.from(text, "utf8");
    const extracted = spans.map((s) => ({
      text: buf.subarray(s.start, s.end).toString("utf8"),
      label: s.label,
      score: s.score,
    }));
    assert.equal(extracted.length, 2);
    assert.equal(extracted[0].text, "Sec1");
    assert.equal(extracted[0].label, "secret");
    assert.ok(extracted[0].score > 0.9);
    assert.equal(extracted[1].text, "Ali");
    assert.equal(extracted[1].label, "private_person");
    assert.ok(extracted[1].score > 0.9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("s0r-serve.mjs speaks Magpie pf-serve binary protocol across chunked stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gray-s0r-serve-"));
  try {
    const modelDir = join(dir, "weights");
    writeMiniModelDir(modelDir);

    const ortDir = join(dir, "fake-ort");
    mkdirSync(ortDir, { recursive: true });
    writeFileSync(join(ortDir, "package.json"), JSON.stringify({ name: "onnxruntime-node", main: "index.cjs" }));
    writeFileSync(
      join(ortDir, "index.cjs"),
      `
      const tok = ${JSON.stringify(buildMiniTokenizer())};
      const secretIds = new Set([tok.model.vocab["K"], tok.model.vocab["9"]]);
      class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
      module.exports = {
        Tensor,
        InferenceSession: {
          async create() {
            return {
              async run({ input_ids }) {
                const seqLen = input_ids.dims[1];
                const numLabels = 5;
                const data = new Float32Array(seqLen * numLabels);
                for (let i = 0; i < seqLen; i++) {
                  const id = Number(input_ids.data[i]);
                  const base = i * numLabels;
                  if (secretIds.has(id)) { data[base + 1] = 8; } else { data[base + 0] = 8; }
                }
                return { logits: { dims: [1, seqLen, numLabels], data } };
              },
            };
          },
        },
      };
      `,
    );

    const child = spawn(process.execPath, [join(ROOT, "src", "s0r-serve.mjs"), modelDir], {
      env: { ...process.env, GRAY_S0R_ORT_PATH: ortDir },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = Buffer.alloc(0);
    let stderr = "";
    const waiters = [];
    const wake = () => {
      while (waiters.length) waiters.shift()();
    };
    child.stdout.on("data", (chunk) => {
      stdout = Buffer.concat([stdout, chunk]);
      wake();
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    const waitFor = async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for s0r-serve (stderr=${stderr})`);
        await new Promise((r) => {
          const t = setTimeout(r, 50);
          waiters.push(() => {
            clearTimeout(t);
            r();
          });
        });
      }
    };

    await waitFor(() => stdout.includes(0x0a));
    const nl = stdout.indexOf(0x0a);
    const hello = JSON.parse(stdout.subarray(0, nl).toString("utf8"));
    assert.equal(hello.device, "cpu");
    assert.equal(hello.gpu, false);
    assert.equal(typeof hello.ms, "number");
    stdout = stdout.subarray(nl + 1);

    const req = encodePfRequest(["密码 K9!", "clean"]);
    for (let i = 0; i < req.length; i += 3) {
      child.stdin.write(req.subarray(i, i + 3));
      await new Promise((r) => setTimeout(r, 2));
    }
    child.stdin.end();

    const exitCode = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(exitCode, 0, `s0r-serve exited ${exitCode}: ${stderr}`);

    let off = 0;
    const status = stdout.readUInt32LE(off);
    off += 4;
    assert.equal(status, 0);

    const c0 = stdout.readUInt32LE(off);
    off += 4;
    assert.equal(c0, 1);
    const start = stdout.readInt32LE(off);
    off += 4;
    const end = stdout.readInt32LE(off);
    off += 4;
    const score = stdout.readFloatLE(off);
    off += 4;
    const labelLen = stdout.readUInt8(off);
    off += 1;
    const label = stdout.subarray(off, off + labelLen).toString("utf8");
    off += labelLen;
    assert.equal(Buffer.from("密码 K9!", "utf8").subarray(start, end).toString("utf8"), "K9!");
    assert.equal(label, "secret");
    assert.ok(score > 0.9);

    const c1 = stdout.readUInt32LE(off);
    off += 4;
    assert.equal(c1, 0);
    assert.equal(off, stdout.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("downloadS0rModel enforces HTTPS, 40-hex commit SHA, all-3-file digests, and official-only HF_TOKEN", async () => {
  await assert.rejects(() => downloadS0rModel({ endpoint: "http://evil.example", fallbackEndpoints: [] }), /HTTPS/);

  const dir = mkdtempSync(join(tmpdir(), "gray-s0r-dl-"));
  try {
    const modelBytes = Buffer.from("fake-single-file-onnx-weights");
    const tokBytes = Buffer.from(JSON.stringify(buildMiniTokenizer()));
    const cfgBytes = Buffer.from(JSON.stringify(buildMiniConfig()));
    const commitSha = "a".repeat(40);
    const seenAuth = [];

    const mockFetch = async (url, init = {}) => {
      seenAuth.push({ url, auth: init.headers?.authorization || null });
      if (url.startsWith("https://huggingface.co/")) throw new Error("simulated primary outage");
      if (url === `https://hf-mirror.com/api/models/${DEFAULT_S0R_HF_REPO}/revision/main?blobs=true`) {
        return new Response(
          JSON.stringify({
            id: DEFAULT_S0R_HF_REPO,
            sha: commitSha,
            siblings: [
              { rfilename: "onnx/model.onnx", size: modelBytes.length, lfs: { sha256: sha256(modelBytes), size: modelBytes.length } },
              { rfilename: "tokenizer.json", size: tokBytes.length, blobId: gitBlobSha1(tokBytes) },
              { rfilename: "config.json", size: cfgBytes.length, blobId: gitBlobSha1(cfgBytes) },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith(`/resolve/${commitSha}/onnx/model.onnx`)) {
        return new Response(modelBytes, { status: 200, headers: { "x-repo-commit": commitSha } });
      }
      if (url.endsWith(`/resolve/${commitSha}/tokenizer.json`)) {
        return new Response(tokBytes, { status: 200, headers: { "x-repo-commit": commitSha } });
      }
      if (url.endsWith(`/resolve/${commitSha}/config.json`)) {
        return new Response(cfgBytes, { status: 200, headers: { "x-repo-commit": commitSha } });
      }
      return new Response("not found", { status: 404 });
    };

    const modelDir = join(dir, "s0r");
    const res = await downloadS0rModel({
      modelDir,
      fetchImpl: mockFetch,
      env: { HF_TOKEN: "hf_secret_token" },
    });
    assert.equal(res.endpointUsed, "https://hf-mirror.com");
    assert.equal(res.commitSha, commitSha);
    assert.ok(seenAuth.some((r) => r.url.startsWith("https://huggingface.co/") && r.auth === "Bearer hf_secret_token"));
    assert.ok(seenAuth.filter((r) => r.url.startsWith("https://hf-mirror.com/")).every((r) => r.auth === null));

    const found = findInstalledS0r({ grayLocalDataDir: join(dir, "absent"), pluginModelDir: modelDir });
    assert.equal(found.installed, true);
    assert.equal(found.source, "plugin");
    assert.equal(found.revision, commitSha);

    const badShaFetch = async () =>
      new Response(
        JSON.stringify({ id: DEFAULT_S0R_HF_REPO, sha: "../../etc/passwd", siblings: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    await assert.rejects(
      () => downloadS0rModel({ modelDir: join(dir, "bad-sha"), fallbackEndpoints: [], fetchImpl: badShaFetch, env: {} }),
      /Invalid commit SHA/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findInstalledS0r prefers existing ~/.gray-local/models/s0r to avoid duplicate downloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "gray-s0r-reuse-"));
  try {
    const grayLocalDir = join(dir, "gray-local");
    writeMiniModelDir(join(grayLocalDir, "models", "s0r"));
    const found = findInstalledS0r({ grayLocalDataDir: grayLocalDir, pluginModelDir: join(dir, "plugin-s0r") });
    assert.equal(found.installed, true);
    assert.equal(found.source, "gray-local");
    assert.equal(found.weightsDir, join(grayLocalDir, "models", "s0r"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S0R coordinator and Settings panel service enforce conflict guard and CSRF/Origin security", async () => {
  let localState = { running: true, privacyEnabled: true };
  let downloaded = 0;
  let installedOnDisk = false;

  const coordinator = createS0rCoordinator({
    rawOptions: { models: [{ id: S0R_MODEL_ID, name: "Gray S0R Small", path: "/tmp/s0r" }] },
    discoverLocal: async () => localState,
    findInstalled: () =>
      installedOnDisk
        ? { installed: true, source: "plugin", weightsDir: "/tmp/s0r/current", revision: "a".repeat(40), repo: DEFAULT_S0R_HF_REPO }
        : { installed: false, source: null, weightsDir: null, revision: null, repo: DEFAULT_S0R_HF_REPO },
    downloadModel: async () => {
      downloaded++;
      installedOnDisk = true;
      return { weightsDir: "/tmp/s0r/current", commitSha: "a".repeat(40), repo: DEFAULT_S0R_HF_REPO };
    },
    ensureRuntime: async () => ({ ok: true, path: "/tmp/ort", installedNow: false }),
  });

  // Security: bad Host, bad Origin, missing token all rejected with 403.
  const badHost = await handleS0rPanelRequest(coordinator, { method: "GET", url: "/api/s0r", headers: { host: "evil.example:5328", "x-gray-panel": "tok" } }, { token: "tok", port: 5328 });
  assert.equal(badHost.status, 403);
  const badOrigin = await handleS0rPanelRequest(coordinator, { method: "GET", url: "/api/s0r", headers: { host: "127.0.0.1:5328", origin: "https://evil.example", "x-gray-panel": "tok" } }, { token: "tok", port: 5328 });
  assert.equal(badOrigin.status, 403);
  const noToken = await handleS0rPanelRequest(coordinator, { method: "GET", url: "/api/s0r", headers: { host: "127.0.0.1:5328", origin: "null" } }, { token: "tok", port: 5328 });
  assert.equal(noToken.status, 403);

  // HTML root carries CSP + token and NEVER sets Access-Control-Allow-Origin.
  const rootRes = await handleS0rPanelRequest(coordinator, { method: "GET", url: "/", headers: { host: "127.0.0.1:5328" } }, { token: "tok123", port: 5328 });
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers["access-control-allow-origin"], undefined);
  assert.ok(rootRes.body.includes('content="tok123"'));
  assert.match(rootRes.headers["content-security-policy"], /default-src 'none'/);

  // Active Gray Local -> state is "conflict", install returns 409 without downloading.
  const stRes = await handleS0rPanelRequest(coordinator, { method: "GET", url: "/api/s0r", headers: { host: "127.0.0.1:5328", origin: "null", "x-gray-panel": "tok" } }, { token: "tok", port: 5328 });
  assert.equal(stRes.status, 200);
  assert.deepEqual(JSON.parse(stRes.body), { s0rPrivacy: { state: "conflict" } });

  const conflictRes = await handleS0rPanelRequest(coordinator, { method: "POST", url: "/api/s0r/install", headers: { host: "127.0.0.1:5328", origin: "null", "x-gray-panel": "tok" }, body: "{}" }, { token: "tok", port: 5328 });
  assert.equal(conflictRes.status, 409);
  assert.equal(downloaded, 0);

  // Paused Gray Local -> install succeeds and returns modelEntry for Magpie options.set.
  localState = { running: true, privacyEnabled: false };
  const okRes = await handleS0rPanelRequest(coordinator, { method: "POST", url: "/api/s0r/install", headers: { host: "127.0.0.1:5328", origin: "null", "x-gray-panel": "tok" }, body: "{}" }, { token: "tok", port: 5328 });
  assert.equal(okRes.status, 200);
  assert.equal(downloaded, 1);
  const parsed = JSON.parse(okRes.body);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.modelEntry.id, S0R_MODEL_ID);
  assert.equal(parsed.modelEntry.path, "/tmp/s0r/current");
  assert.equal(parsed.modelEntry.minScore, MAGPIE_FLOOR);
  assert.equal(hasRegisteredS0rModel({ models: [parsed.modelEntry] }), true);
});

test("GrayAuthPlugin registers gray_request_reveal only when local Gray is installed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gray-plugin-s0r-"));
  try {
    const absentDir = join(dir, "absent");
    const hooksWithoutLocal = await GrayAuthPlugin({ magpie: {} }, { localDataDir: absentDir, s0rPort: 0 });
    assert.equal(hooksWithoutLocal.tool, undefined);

    const installedDir = join(dir, "installed");
    mkdirSync(installedDir, { recursive: true });
    writeFileSync(join(installedDir, "tokens.json"), JSON.stringify({ localProxyToken: "tok", uiAuthToken: "ui" }));
    const hooksWithLocal = await GrayAuthPlugin({ magpie: {} }, { localDataDir: installedDir, s0rPort: 0 });
    assert.equal(typeof hooksWithLocal.tool?.gray_request_reveal?.execute, "function");

    // Keep-data uninstall marker suppresses stale gray_request_reveal registration.
    writeFileSync(join(installedDir, ".uninstalled"), "");
    const hooksAfterKeepUninstall = await GrayAuthPlugin({ magpie: {} }, { localDataDir: installedDir, s0rPort: 0 });
    assert.equal(hooksAfterKeepUninstall.tool, undefined);

    // Pre-aborted reveal over an unreachable reveal.sock rejects cleanly without unhandled socket errors.
    rmSync(join(installedDir, ".uninstalled"));
    mkdirSync(join(installedDir, ".ipc"), { recursive: true });
    writeFileSync(join(installedDir, ".ipc", "reveal.sock"), "");
    const preAborted = AbortSignal.abort();
    await assert.rejects(
      hooksWithLocal.tool.gray_request_reveal.execute(
        { placeholderToken: "⟦REDACTED:1234abcd|EMAIL⟧", reason: "pre-aborted" },
        { abort: preAborted },
      ),
      /cancelled or timed out/i,
    );

    // Stale/refused UDS reveal.sock with an active AbortSignal must NOT crash readline and must fall back cleanly to HTTP /mcp.
    const uiToken = "ui-fallback-tok";
    const httpFallbackServer = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        if (req.url === "/") {
          res.writeHead(200, { "Content-Type": "text/html" }).end(`<script>window.__GRAY_UI_TOKEN__=${JSON.stringify(uiToken)};</script>`);
          return;
        }
        if (req.url === "/api/overview") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            proxy: { listening: true, port: 18784 },
            genericSetup: { localProxyToken: "tok" },
            connection: { configured: true, upstreamBaseUrl: "https://api.gray.ai" },
          }));
          return;
        }
        if (req.url === "/mcp" && req.headers.authorization === `Bearer ${uiToken}`) {
          const rpc = JSON.parse(body);
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: "revealed-over-http-fallback" }] },
          }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    httpFallbackServer.listen(0, "127.0.0.1");
    await once(httpFallbackServer, "listening");
    try {
      const uiPort = httpFallbackServer.address().port;
      writeFileSync(join(installedDir, "tokens.json"), JSON.stringify({ localProxyToken: "tok", uiAuthToken: uiToken }));
      writeFileSync(join(installedDir, "config.toml"), `proxy_port = 18784\nui_port = ${uiPort}\n`);
      const activeAc = new AbortController();
      const revealed = await hooksWithLocal.tool.gray_request_reveal.execute(
        { placeholderToken: "⟦REDACTED:1234abcd|EMAIL⟧", reason: "fallback on stale sock" },
        { abort: activeAc.signal },
      );
      assert.equal(revealed, "revealed-over-http-fallback");
    } finally {
      await new Promise((resolve) => httpFallbackServer.close(resolve));
    }

  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both sign-in methods warn when forwarding Magpie placeholders to the Gray app", async (t) => {
  const seenHeaders = [];
  const server = createServer((req, res) => {
    seenHeaders.push(req.headers);
    req.resume();
    req.once("end", () => res.writeHead(204).end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const origin = "https://api.gray.ai";
  const local = {
    owns: () => false,
    forget: () => {},
    find: async () => ({
      running: true,
      configured: true,
      dropsMagpieHeaders: true,
      localProxyToken: "local-tok",
      proxyBaseUrl: `http://127.0.0.1:${server.address().port}`,
      upstreamBaseUrl: origin,
    }),
  };
  const notices = [];
  const options = { origin, local, notify: (message) => notices.push(message) };
  const fetchers = [
    _internal.createGrayFetch({ ...options, key: "gray_key_test", pluginOptions: {} }),
    _internal.createLocalOnlyFetch(options),
  ];
  for (const fetch of fetchers) {
    notices.length = 0;
    const response = await fetch(`${origin}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "secret is {{API_KEY_k3v7x2mq}}" }),
    });
    assert.equal(response.status, 204);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /magpie provider set gray unmasked=yes/);
    assert.equal(seenHeaders[seenHeaders.length - 1]["x-magpie-redacted"], undefined);
  }
});
