import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { GrayAuthPlugin, _internal } from "./index.mjs";
import { uiListenerProof } from "./local.mjs";
import {
  DEFAULT_MODEL_HF_ENDPOINT,
  DEFAULT_MODEL_HF_FALLBACK_ENDPOINTS,
  DEFAULT_MODEL_HF_REPO,
  FALLBACK_MODEL_FILES,
  LOCAL_CONFIG_FILE,
  LOCAL_TOKENIZER_FILE,
  MANIFEST_FILE,
  MODEL_APPROX_SIZE_MB,
  MODEL_CONFIG,
  MODEL_DIR_NAME,
  MODEL_DISPLAY_NAME,
  MODEL_FULL_LABEL,
  MODEL_LABEL,
  MODEL_ONNX_REL_PATH,
  MODEL_SLUG,
  MODEL_VERSION,
  formatModelLabel,
} from "./src/model-config.mjs";
import { DEFAULT_MODEL_PANEL_PORT, handleModelPanelRequest } from "./src/model-panel-service.mjs";
import {
  MODEL_ENTRY_ID,
  createModelCoordinator,
  hasRegisteredLocalModel,
} from "./src/model-privacy.mjs";
import {
  MAGPIE_FLOOR,
  SECRET_CUT,
  calibrateSecretScore,
  createModelScanner,
  findOrtPath,
  mapModelLabelToMagpie,
  resolveWeightsFiles,
} from "./src/model-scanner.mjs";
import {
  defaultGrayLocalModelDir,
  defaultPluginModelDir,
  downloadModel,
  findInstalledModel,
} from "./src/model-store.mjs";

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

function writeMiniModelDir(dir, { modelRelPath = MODEL_ONNX_REL_PATH, manifest = null } = {}) {
  const fullModelPath = join(dir, modelRelPath);
  mkdirSync(dirname(fullModelPath), { recursive: true });
  writeFileSync(fullModelPath, Buffer.from("fake-onnx"));
  writeFileSync(join(dir, LOCAL_TOKENIZER_FILE), JSON.stringify(buildMiniTokenizer()));
  writeFileSync(join(dir, LOCAL_CONFIG_FILE), JSON.stringify(buildMiniConfig()));
  if (manifest) {
    writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  }
  return fullModelPath;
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

test("model.config.json matches gray-client required schema and drives model-config exports", () => {
  const raw = JSON.parse(readFileSync(join(ROOT, "model.config.json"), "utf8"));
  for (const key of ["schemaVersion", "identity", "layout", "defaultSource", "packaging", "pinnedReleases"]) {
    assert.ok(Object.hasOwn(raw, key), `model.config.json must define '${key}'`);
  }
  assert.equal(raw.schemaVersion, 1);
  assert.equal(typeof raw.identity.displayName, "string");
  assert.equal(typeof raw.identity.version, "string");
  assert.equal(typeof raw.identity.slug, "string");
  assert.equal(typeof raw.identity.approximateSizeMb, "number");
  assert.equal(typeof raw.layout.dirName, "string");
  assert.equal(typeof raw.layout.manifestFile, "string");
  assert.equal(typeof raw.layout.configFile, "string");
  assert.equal(typeof raw.layout.tokenizerFile, "string");
  assert.equal(typeof raw.layout.coreml?.dir, "string");
  assert.equal(typeof raw.layout.onnx?.dir, "string");
  assert.equal(typeof raw.layout.onnx?.ext, "string");
  assert.equal(typeof raw.defaultSource.repo, "string");
  assert.equal(typeof raw.defaultSource.endpoint, "string");
  assert.ok(Array.isArray(raw.defaultSource.fallbackEndpoints));
  assert.ok(Array.isArray(raw.defaultSource.fallbackModelFiles));
  assert.equal(typeof raw.packaging.linuxArchiveName, "string");
  assert.ok(Array.isArray(raw.pinnedReleases));

  assert.equal(MODEL_CONFIG.schemaVersion, 1);
  assert.equal(MODEL_DISPLAY_NAME, raw.identity.displayName);
  assert.equal(MODEL_VERSION, raw.identity.version);
  assert.equal(MODEL_SLUG, raw.identity.slug);
  assert.equal(MODEL_APPROX_SIZE_MB, raw.identity.approximateSizeMb);
  assert.equal(MODEL_DIR_NAME, raw.layout.dirName);
  assert.equal(MODEL_ONNX_REL_PATH, `${raw.layout.onnx.dir}/${raw.identity.slug}${raw.layout.onnx.ext}`);
  assert.equal(DEFAULT_MODEL_HF_REPO, raw.defaultSource.repo);
  assert.equal(DEFAULT_MODEL_HF_ENDPOINT, raw.defaultSource.endpoint);
  assert.deepEqual(DEFAULT_MODEL_HF_FALLBACK_ENDPOINTS, raw.defaultSource.fallbackEndpoints);
  assert.deepEqual(FALLBACK_MODEL_FILES, raw.defaultSource.fallbackModelFiles);
  assert.equal(MODEL_LABEL, `Gray ${MODEL_DISPLAY_NAME}`);
  assert.equal(MODEL_FULL_LABEL, `Gray ${MODEL_DISPLAY_NAME} ${MODEL_VERSION}`);
});

test("package.json declares magpie.privacyModels, neutral settings panel, model.config.json, and stays zero-dependency", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(pkg.magpie?.privacyModels, {
    command: "node",
    args: ["src/model-serve.mjs"],
  });
  assert.ok(Array.isArray(pkg.magpie?.panels));
  const settingsPanel = pkg.magpie.panels.find((p) => p.slot === "settings" && p.file === "panel/index.html");
  assert.ok(settingsPanel);
  assert.equal(settingsPanel.title, "Gray Privacy Model");
  assert.equal(settingsPanel.titles?.zh, "Gray 隐私模型");
  assert.ok(pkg.files.includes("model.config.json"));
  assert.ok(pkg.files.includes("src/"));
  assert.ok(pkg.files.includes("panel/"));
});

test("calibrateSecretScore, mapModelLabelToMagpie, and findOrtPath integrity", () => {
  assert.equal(calibrateSecretScore(0), 0);
  assert.equal(calibrateSecretScore(SECRET_CUT - 0.001), 0);
  assert.equal(calibrateSecretScore(SECRET_CUT), MAGPIE_FLOOR);
  assert.ok(calibrateSecretScore(0.5) > MAGPIE_FLOOR && calibrateSecretScore(0.5) < 1);
  assert.equal(calibrateSecretScore(1), 1);

  assert.equal(mapModelLabelToMagpie("O"), null);
  assert.equal(mapModelLabelToMagpie("B-credential.api_key"), "secret");
  assert.equal(mapModelLabelToMagpie("I-developer.login_credentials"), "secret");
  assert.equal(mapModelLabelToMagpie("B-identity.person_name"), "private_person");
  assert.equal(mapModelLabelToMagpie("B-contact.email"), "private_email");
  assert.equal(mapModelLabelToMagpie("B-financial.credit_card"), "account_number");
  assert.equal(mapModelLabelToMagpie("B-unknown.label"), null);

  const dir = mkdtempSync(join(tmpdir(), "gray-model-ort-"));
  try {
    const modernOrt = join(dir, "model-runtime", "node_modules", "onnxruntime-node");
    mkdirSync(modernOrt, { recursive: true });
    writeFileSync(join(modernOrt, "package.json"), JSON.stringify({ name: "onnxruntime-node" }));
    assert.equal(findOrtPath({ cacheDir: dir, env: {}, home: dir }), modernOrt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createModelScanner produces exact UTF-8 byte offsets and keeps higher-confidence overlapping label", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gray-model-scan-"));
  try {
    const modelPath = writeMiniModelDir(dir);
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

    const { scan } = await createModelScanner({
      ort: fakeOrt,
      modelPath,
      tokenizerPath: join(dir, LOCAL_TOKENIZER_FILE),
      configPath: join(dir, LOCAL_CONFIG_FILE),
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

test("model-serve.mjs speaks Magpie pf-serve binary protocol across chunked stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gray-model-serve-"));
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

    const child = spawn(process.execPath, [join(ROOT, "src", "model-serve.mjs"), modelDir], {
      env: { ...process.env, GRAY_MODEL_ORT_PATH: ortDir },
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
        if (Date.now() > deadline) throw new Error(`Timed out waiting for model-serve (stderr=${stderr})`);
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
    assert.equal(exitCode, 0, `model-serve exited ${exitCode}: ${stderr}`);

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

test("downloadModel enforces HTTPS, 40-hex commit SHA, all-3-file digests, official-only HF_TOKEN, and stages into onnx/<slug>.onnx", async () => {
  await assert.rejects(() => downloadModel({ endpoint: "http://evil.example", fallbackEndpoints: [] }), /HTTPS/);

  const dir = mkdtempSync(join(tmpdir(), "gray-model-dl-"));
  try {
    const modelBytes = Buffer.from("fake-single-file-onnx-weights");
    const tokBytes = Buffer.from(JSON.stringify(buildMiniTokenizer()));
    const cfgBytes = Buffer.from(JSON.stringify(buildMiniConfig()));
    const commitSha = "a".repeat(40);
    const seenAuth = [];

    const mockFetch = async (url, init = {}) => {
      seenAuth.push({ url, auth: init.headers?.authorization || null });
      if (url.startsWith("https://huggingface.co/")) throw new Error("simulated primary outage");
      if (url === `https://hf-mirror.com/api/models/${DEFAULT_MODEL_HF_REPO}/revision/main?blobs=true`) {
        return new Response(
          JSON.stringify({
            id: DEFAULT_MODEL_HF_REPO,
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

    const modelDir = defaultPluginModelDir(dir);
    assert.equal(modelDir, join(dir, MODEL_DIR_NAME));
    const res = await downloadModel({
      modelDir,
      fetchImpl: mockFetch,
      env: { HF_TOKEN: "hf_secret_token" },
    });
    assert.equal(res.endpointUsed, "https://hf-mirror.com");
    assert.equal(res.commitSha, commitSha);
    assert.ok(existsSync(join(res.weightsDir, MODEL_ONNX_REL_PATH)));
    assert.equal(res.manifest.displayName, MODEL_DISPLAY_NAME);
    assert.equal(res.manifest.slug, MODEL_SLUG);
    assert.equal(res.manifest.version, MODEL_VERSION);
    assert.equal(res.manifest.artifactPath, MODEL_ONNX_REL_PATH);
    assert.ok(seenAuth.some((r) => r.url.startsWith("https://huggingface.co/") && r.auth === "Bearer hf_secret_token"));
    assert.ok(seenAuth.filter((r) => r.url.startsWith("https://hf-mirror.com/")).every((r) => r.auth === null));

    const found = findInstalledModel({ grayLocalDataDir: join(dir, "absent"), cacheDir: dir });
    assert.equal(found.installed, true);
    assert.equal(found.source, "plugin");
    assert.equal(found.revision, commitSha);
    assert.equal(found.modelPath, join(res.weightsDir, MODEL_ONNX_REL_PATH));
    assert.equal(found.displayName, MODEL_DISPLAY_NAME);
    assert.equal(found.version, MODEL_VERSION);

    const badShaFetch = async () =>
      new Response(
        JSON.stringify({ id: DEFAULT_MODEL_HF_REPO, sha: "../../etc/passwd", siblings: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    await assert.rejects(
      () => downloadModel({ modelDir: join(dir, "bad-sha"), fallbackEndpoints: [], fetchImpl: badShaFetch, env: {} }),
      /Invalid commit SHA/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findInstalledModel prefers ~/.gray-client/model (onnx/<slug>.onnx + manifest.json) over plugin cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "gray-model-reuse-"));
  try {
    const cacheDir = join(dir, "cache");
    const grayClientDir = join(dir, "gray-client");
    assert.equal(defaultGrayLocalModelDir(grayClientDir), join(grayClientDir, MODEL_DIR_NAME));

    // 1. Plugin cache (<cache>/model/current/onnx/<slug>.onnx) is used when Gray app weights are absent.
    const pluginDir = join(cacheDir, MODEL_DIR_NAME, "current");
    writeMiniModelDir(pluginDir, { modelRelPath: MODEL_ONNX_REL_PATH });
    const fromPlugin = findInstalledModel({ grayLocalDataDir: grayClientDir, cacheDir });
    assert.equal(fromPlugin.installed, true);
    assert.equal(fromPlugin.source, "plugin");
    assert.equal(fromPlugin.weightsDir, pluginDir);
    assert.equal(DEFAULT_MODEL_HF_REPO, "gray-ai/graphite");
    writeFileSync(join(pluginDir, "manifest.json"), JSON.stringify({ repo: "gray-ai/s0r-small" }));
    assert.equal(findInstalledModel({ grayLocalDataDir: grayClientDir, cacheDir }).installed, false);
    writeFileSync(join(pluginDir, "manifest.json"), JSON.stringify({ repo: DEFAULT_MODEL_HF_REPO }));
    assert.equal(findInstalledModel({ grayLocalDataDir: grayClientDir, cacheDir }).installed, true);

    // 2. Gray app dir (~/.gray-client/model with active.json -> releases/<id>/onnx/<slug>.onnx + manifest.json) wins over plugin cache.
    const modernRoot = join(grayClientDir, MODEL_DIR_NAME);
    const releaseDir = join(modernRoot, "releases", "rel-051");
    const modernOnnx = writeMiniModelDir(releaseDir, {
      modelRelPath: MODEL_ONNX_REL_PATH,
      manifest: {
        schemaVersion: 1,
        displayName: MODEL_DISPLAY_NAME,
        slug: MODEL_SLUG,
        version: "0.5.1",
        repo: "gray-ai/graphite",
        commitSha: "b".repeat(40),
        artifactPath: MODEL_ONNX_REL_PATH,
        files: [],
      },
    });
    writeFileSync(join(modernRoot, "active.json"), JSON.stringify({ schemaVersion: 1, release: "rel-051" }));

    const fromModernGray = findInstalledModel({ grayLocalDataDir: grayClientDir, cacheDir });
    assert.equal(fromModernGray.installed, true);
    assert.equal(fromModernGray.source, "gray-client");
    assert.equal(fromModernGray.weightsDir, releaseDir);
    assert.equal(fromModernGray.rootDir, modernRoot);
    assert.equal(fromModernGray.modelPath, modernOnnx);
    assert.equal(fromModernGray.version, "0.5.1");
    assert.equal(fromModernGray.revision, "b".repeat(40));
    assert.equal(
      formatModelLabel({ displayName: fromModernGray.displayName, version: fromModernGray.version, source: fromModernGray.source }),
      `Gray ${MODEL_DISPLAY_NAME} 0.5.1`,
    );

    // 3. resolveWeightsFiles also honors custom manifest.artifactPath and arbitrary onnx/*.onnx filenames.
    const customDir = join(dir, "custom-artifact");
    const customOnnx = writeMiniModelDir(customDir, {
      modelRelPath: "onnx/custom-v2.onnx",
      manifest: { schemaVersion: 1, artifactPath: "onnx/custom-v2.onnx" },
    });
    assert.equal(resolveWeightsFiles(customDir).modelPath, customOnnx);

    const globDir = join(dir, "any-onnx");
    const globOnnx = writeMiniModelDir(globDir, { modelRelPath: "onnx/other.onnx" });
    assert.equal(resolveWeightsFiles(globDir).modelPath, globOnnx);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model coordinator, Settings panel service, and modelPort option", async () => {
  assert.equal(_internal.resolveModelPanelPort({}), DEFAULT_MODEL_PANEL_PORT);
  assert.equal(_internal.resolveModelPanelPort({ modelPort: 0 }), 0);
  assert.equal(_internal.resolveModelPanelPort({ modelPort: 5402 }), 5402);

  assert.equal(MODEL_ENTRY_ID, "gray-model");
  assert.equal(hasRegisteredLocalModel({ models: [{ id: MODEL_ENTRY_ID, name: MODEL_FULL_LABEL, path: "/tmp/model" }] }), true);
  assert.equal(hasRegisteredLocalModel({ models: [{ id: "other-model", name: "Other", path: "/tmp/other" }] }), false);

  let localState = { running: true, privacyEnabled: true };
  let downloaded = 0;
  let installedOnDisk = false;

  const coordinator = createModelCoordinator({
    rawOptions: { models: [{ id: MODEL_ENTRY_ID, name: MODEL_LABEL, path: "/tmp/model" }] },
    discoverLocal: async () => localState,
    findInstalled: () =>
      installedOnDisk
        ? {
            installed: true,
            source: "plugin",
            weightsDir: "/tmp/model/current",
            rootDir: "/tmp/model",
            revision: "a".repeat(40),
            repo: DEFAULT_MODEL_HF_REPO,
            displayName: MODEL_DISPLAY_NAME,
            version: MODEL_VERSION,
          }
        : {
            installed: false,
            source: null,
            weightsDir: null,
            rootDir: "/tmp/model",
            revision: null,
            repo: DEFAULT_MODEL_HF_REPO,
            displayName: null,
            version: null,
          },
    downloadModel: async () => {
      downloaded++;
      installedOnDisk = true;
      return {
        weightsDir: "/tmp/model/current",
        commitSha: "a".repeat(40),
        repo: DEFAULT_MODEL_HF_REPO,
        manifest: { displayName: MODEL_DISPLAY_NAME, version: MODEL_VERSION },
      };
    },
    ensureRuntime: async () => ({ ok: true, path: "/tmp/ort", installedNow: false }),
  });

  // Security: bad Host, bad Origin, missing token all rejected with 403.
  const badHost = await handleModelPanelRequest(coordinator, { method: "GET", url: "/api/model", headers: { host: "evil.example:5328", "x-gray-panel": "tok" } }, { token: "tok", port: 5328 });
  assert.equal(badHost.status, 403);
  const badOrigin = await handleModelPanelRequest(coordinator, { method: "GET", url: "/api/model", headers: { host: "127.0.0.1:5328", origin: "https://evil.example", "x-gray-panel": "tok" } }, { token: "tok", port: 5328 });
  assert.equal(badOrigin.status, 403);
  const noToken = await handleModelPanelRequest(coordinator, { method: "GET", url: "/api/model", headers: { host: "127.0.0.1:5328", origin: "null" } }, { token: "tok", port: 5328 });
  assert.equal(noToken.status, 403);

  // HTML root carries CSP + token + config-injected label and NEVER sets Access-Control-Allow-Origin.
  const rootRes = await handleModelPanelRequest(coordinator, { method: "GET", url: "/", headers: { host: "127.0.0.1:5328" } }, { token: "tok123", port: 5328 });
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers["access-control-allow-origin"], undefined);
  assert.ok(rootRes.body.includes('content="tok123"'));
  assert.ok(rootRes.body.includes(MODEL_LABEL));
  assert.match(rootRes.headers["content-security-policy"], /default-src 'none'/);

  // Served app.js injects config metadata and neutral entry ID.
  const jsRes = await handleModelPanelRequest(coordinator, { method: "GET", url: "/app.js", headers: { host: "127.0.0.1:5328" } }, { token: "tok123", port: 5328 });
  assert.equal(jsRes.status, 200);
  assert.ok(jsRes.body.includes(JSON.stringify(MODEL_ENTRY_ID)));
  assert.ok(jsRes.body.includes(String(MODEL_APPROX_SIZE_MB)));

  // Active Gray Client -> state is "conflict", install returns 409 without downloading.
  const stRes = await handleModelPanelRequest(coordinator, { method: "GET", url: "/api/model", headers: { host: "127.0.0.1:5328", origin: "null", "x-gray-panel": "tok" } }, { token: "tok", port: 5328 });
  assert.equal(stRes.status, 200);
  assert.deepEqual(JSON.parse(stRes.body), { modelPrivacy: { state: "conflict" } });

  const conflictRes = await handleModelPanelRequest(coordinator, { method: "POST", url: "/api/model/install", headers: { host: "127.0.0.1:5328", origin: "null", "x-gray-panel": "tok" }, body: "{}" }, { token: "tok", port: 5328 });
  assert.equal(conflictRes.status, 409);
  assert.equal(downloaded, 0);

  // Paused Gray Client -> install succeeds and returns neutral gray-model entry with stable rootDir path.
  localState = { running: true, privacyEnabled: false };
  const okRes = await handleModelPanelRequest(coordinator, { method: "POST", url: "/api/model/install", headers: { host: "127.0.0.1:5328", origin: "null", "x-gray-panel": "tok" }, body: "{}" }, { token: "tok", port: 5328 });
  assert.equal(okRes.status, 200);
  assert.equal(downloaded, 1);
  const parsed = JSON.parse(okRes.body);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.modelEntry.id, MODEL_ENTRY_ID);
  assert.equal(parsed.modelEntry.name, MODEL_FULL_LABEL);
  assert.equal(parsed.modelEntry.path, "/tmp/model");
  assert.equal(parsed.modelEntry.minScore, MAGPIE_FLOOR);
  assert.equal(hasRegisteredLocalModel({ models: [parsed.modelEntry] }), true);
});

test("GrayAuthPlugin registers gray_request_reveal only when local Gray is installed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gray-rev-"));
  const savedEnv = {
    HOME: process.env.HOME,
    GRAY_CLIENT_DATA_DIR: process.env.GRAY_CLIENT_DATA_DIR,
    GRAY_LOCAL_DATA_DIR: process.env.GRAY_LOCAL_DATA_DIR,
  };
  try {
    const cleanHome = join(dir, "h");
    mkdirSync(cleanHome, { recursive: true });
    process.env.HOME = cleanHome;
    delete process.env.GRAY_CLIENT_DATA_DIR;
    delete process.env.GRAY_LOCAL_DATA_DIR;

    // Default HOME resolution without localDataDir never leaks the host user's ~/.gray-client or ~/.gray-local.
    const hooksInCleanHome = await GrayAuthPlugin({ magpie: {} }, { modelPort: 0, heartbeat: false });
    assert.equal(hooksInCleanHome.tool, undefined);

    const absentDir = join(dir, "absent");
    const hooksWithoutLocal = await GrayAuthPlugin({ magpie: {} }, { localDataDir: absentDir, modelPort: 0, heartbeat: false });
    assert.equal(hooksWithoutLocal.tool, undefined);

    const installedDir = join(dir, "i");
    mkdirSync(installedDir, { recursive: true });
    writeFileSync(join(installedDir, "tokens.json"), JSON.stringify({ localProxyToken: "tok", uiAuthToken: "ui" }));
    const hooksWithLocal = await GrayAuthPlugin({ magpie: {} }, { localDataDir: installedDir, modelPort: 0, heartbeat: false });
    assert.equal(typeof hooksWithLocal.tool?.gray_request_reveal?.execute, "function");
    assert.doesNotMatch(hooksWithLocal.tool.gray_request_reveal.description, /tool arguments/i);

    // Keep-data uninstall marker suppresses stale gray_request_reveal registration.
    writeFileSync(join(installedDir, ".uninstalled"), "");
    const hooksAfterKeepUninstall = await GrayAuthPlugin({ magpie: {} }, { localDataDir: installedDir, modelPort: 0, heartbeat: false });
    assert.equal(hooksAfterKeepUninstall.tool, undefined);

    // Pre-aborted reveal over an unreachable reveal.sock rejects cleanly without unhandled socket errors.
    rmSync(join(installedDir, ".uninstalled"));
    mkdirSync(join(installedDir, ".ipc"), { recursive: true });
    const staleSockPath = join(installedDir, ".ipc", "reveal.sock");
    // Leave a genuine stale Unix domain socket (no listener) so connect() returns ECONNREFUSED on both macOS and Linux.
    execFileSync(
      process.execPath,
      ["-e", 'require("node:net").createServer().listen(process.argv[1], () => process.exit(0))', staleSockPath],
    );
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
        if (req.url.startsWith("/api/ui/proof?")) {
          const nonce = new URL(req.url, "http://127.0.0.1").searchParams.get("nonce") ?? "";
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ proof: uiListenerProof(uiToken, req.socket.localPort, nonce) }));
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
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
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
