// Hugging Face Hub downloader, integrity verifier, and local reuse manager for
// the Gray privacy model configured in `model.config.json`. Pure Node
// built-ins only. Enforces HTTPS-only downloads, official-origin HF_TOKEN
// scoping, 40-hex commit pinning, fail-closed SHA-256 / Git-blob SHA-1
// verification across all 3 runtime files (model, tokenizer, config), and
// atomic staging directory swap.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DEFAULT_MODEL_CONFIG_FILE,
  DEFAULT_MODEL_HF_ENDPOINT,
  DEFAULT_MODEL_HF_FALLBACK_ENDPOINTS,
  DEFAULT_MODEL_HF_REPO,
  DEFAULT_MODEL_HF_REVISION,
  DEFAULT_MODEL_TOKENIZER_FILE,
  FALLBACK_MODEL_FILES,
  LOCAL_CONFIG_FILE,
  LOCAL_TOKENIZER_FILE,
  MANIFEST_FILE,
  MODEL_DIR_NAME,
  MODEL_DISPLAY_NAME,
  MODEL_ONNX_REL_PATH,
  MODEL_SLUG,
  MODEL_VERSION,
} from "./model-config.mjs";
import { resolveDataDir } from "../local.mjs";
import { defaultPluginCacheDir, findOrtPath, resolveWeightsFiles } from "./model-scanner.mjs";
import pkg from "../package.json" with { type: "json" };

export {
  DEFAULT_MODEL_HF_ENDPOINT,
  DEFAULT_MODEL_HF_FALLBACK_ENDPOINTS,
  DEFAULT_MODEL_HF_REPO,
};
export const DEFAULT_ORT_VERSION = "1.31.1";

const USER_AGENT = `gray-magpie/${pkg.version} (local-model)`;

const COMMIT_SHA_RE = /^[a-f0-9]{40}$/i;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const BLOB_SHA1_RE = /^[a-f0-9]{40}$/i;
const CREDENTIAL_LABEL_RE = /^[^-]+-(?:credential\.|developer\.login_credentials$)/;
const MAX_REDIRECTS = 5;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const ORT_INSTALL_TIMEOUT_MS = 3 * 60 * 1000;

export function defaultPluginModelDir(cacheDir = defaultPluginCacheDir()) {
  return join(cacheDir, MODEL_DIR_NAME);
}

export function defaultGrayLocalModelDir(dataDir) {
  return join(resolveDataDir(dataDir), MODEL_DIR_NAME);
}

function assertHttpsOrigin(raw) {
  const parsed = new URL(String(raw || DEFAULT_MODEL_HF_ENDPOINT).trim());
  if (parsed.protocol !== "https:") throw new Error(`Endpoint must use HTTPS: ${raw}`);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`Endpoint must be a plain origin/path: ${raw}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function readHfToken(env = process.env, home = homedir()) {
  const fromEnv = String(env.HF_TOKEN || env.HUGGING_FACE_HUB_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  const files = [
    env.HF_TOKEN_PATH,
    env.HF_HOME && join(env.HF_HOME, "token"),
    env.XDG_CACHE_HOME && join(env.XDG_CACHE_HOME, "huggingface", "token"),
    join(home, ".cache", "huggingface", "token"),
  ].filter(Boolean);
  for (const file of files) {
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value) return value;
    } catch {}
  }
  return "";
}

/** HF credentials are strictly scoped to https://huggingface.co (exact origin, default port only). */
function authHeaderFor(url, token) {
  if (!token) return {};
  return new URL(url).origin === "https://huggingface.co" ? { authorization: `Bearer ${token}` } : {};
}

async function fetchHttps(url, { headers = {}, fetchImpl = globalThis.fetch, signal, token = "" } = {}) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (new URL(current).protocol !== "https:") throw new Error(`Refusing non-HTTPS URL: ${current}`);
    const res = await fetchImpl(current, {
      method: "GET",
      headers: { "user-agent": USER_AGENT, ...headers, ...authHeaderFor(current, token) },
      redirect: "manual",
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      res.body?.cancel?.().catch(() => {});
      if (!loc) throw new Error(`Redirect without Location from ${current}`);
      current = new URL(loc, current).toString();
      continue;
    }
    return res;
  }
  throw new Error(`Too many redirects fetching ${url}`);
}

function digestOf(sibling, headers) {
  const sha = sibling?.lfs?.sha256 || sibling?.lfs?.oid || headers?.get?.("x-linked-etag")?.replace(/^"|"$/g, "");
  const sha256 = typeof sha === "string" && SHA256_RE.test(sha) ? sha.toLowerCase() : null;
  const blob = sibling?.blobId;
  const blobSha1 = typeof blob === "string" && BLOB_SHA1_RE.test(blob) ? blob.toLowerCase() : null;
  return { sha256, blobSha1 };
}

function validateStagedJson(configPath, tokenizerPath) {
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const id2label = cfg?.id2label;
  if (!id2label || typeof id2label !== "object") throw new Error(`${LOCAL_CONFIG_FILE} is missing id2label`);
  const keys = Object.keys(id2label);
  if (keys.length === 0) throw new Error(`${LOCAL_CONFIG_FILE} has empty id2label`);
  let hasCred = false;
  for (let i = 0; i < keys.length; i++) {
    const label = id2label[String(i)];
    if (typeof label !== "string") throw new Error(`${LOCAL_CONFIG_FILE} id2label index ${i} is missing`);
    if (CREDENTIAL_LABEL_RE.test(label)) hasCred = true;
  }
  if (!hasCred) throw new Error(`${LOCAL_CONFIG_FILE} has no credential labels`);
  const tok = JSON.parse(readFileSync(tokenizerPath, "utf8"));
  if (tok?.model?.type !== "BPE") throw new Error(`${LOCAL_TOKENIZER_FILE} must be a Hugging Face BPE tokenizer`);
}

function assertInsideRealRoot(rootReal, targetPath) {
  const real = realpathSync(targetPath);
  if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
    throw new Error(`Path escapes managed ${MODEL_DISPLAY_NAME} directory: ${targetPath}`);
  }
  return real;
}

/**
 * Inspect already-installed local model weights, preferring ~/.gray-client/model (or legacy ~/.gray-local/model)
 * before plugin-managed cache dirs so users who installed the Gray app never
 * download duplicate weights.
 */
export function findInstalledModel({
  grayLocalDataDir,
  pluginModelDir,
  cacheDir = defaultPluginCacheDir(),
} = {}) {
  const resolvedPluginDir = pluginModelDir ?? defaultPluginModelDir(cacheDir);

  const candidates = [
    { source: "gray-client", dir: defaultGrayLocalModelDir(grayLocalDataDir) },
    { source: "plugin", dir: resolvedPluginDir },
  ];

  for (const { source, dir } of candidates) {
    try {
      const files = resolveWeightsFiles(dir);
      const rootReal = realpathSync(dir);
      const weightsReal = assertInsideRealRoot(rootReal, files.dir);
      assertInsideRealRoot(weightsReal, files.modelPath);
      assertInsideRealRoot(weightsReal, files.tokenizerPath);
      assertInsideRealRoot(weightsReal, files.configPath);
      validateStagedJson(files.configPath, files.tokenizerPath);
      let manifest = null;
      for (const candidate of [join(files.dir, MANIFEST_FILE), join(dir, MANIFEST_FILE)]) {
        try {
          manifest = JSON.parse(readFileSync(candidate, "utf8"));
          break;
        } catch {}
      }
      // A previous installation may have cached a different model in this slot.
      if (manifest?.repo === "gray-ai/s0r-small") continue;
      if (manifest && Array.isArray(manifest.files)) {
        for (const entry of manifest.files) {
          if (!entry?.localName || typeof entry.size !== "number" || entry.size <= 0) continue;
          const filePath = join(files.dir, entry.localName);
          assertInsideRealRoot(weightsReal, filePath);
          const st = statSync(filePath, { throwIfNoEntry: false });
          if (!st?.isFile() || st.size !== entry.size) throw new Error(`Manifest size mismatch for ${entry.localName}`);
        }
      }
      return {
        installed: true,
        source,
        weightsDir: files.dir,
        rootDir: dir,
        modelPath: files.modelPath,
        revision: typeof manifest?.commitSha === "string" && COMMIT_SHA_RE.test(manifest.commitSha) ? manifest.commitSha : null,
        repo: typeof manifest?.repo === "string" ? manifest.repo : DEFAULT_MODEL_HF_REPO,
        displayName: typeof manifest?.displayName === "string" && manifest.displayName.trim() ? manifest.displayName.trim() : null,
        version: typeof manifest?.version === "string" && manifest.version.trim() ? manifest.version.trim() : null,
        slug: typeof manifest?.slug === "string" && manifest.slug.trim() ? manifest.slug.trim() : null,
      };
    } catch {}
  }
  return {
    installed: false,
    source: null,
    weightsDir: null,
    rootDir: resolvedPluginDir,
    modelPath: null,
    revision: null,
    repo: DEFAULT_MODEL_HF_REPO,
    displayName: null,
    version: null,
    slug: null,
  };
}

async function fetchRemoteMeta({ endpoints, token, fetchImpl, signal }) {
  let lastError = null;
  for (const ep of endpoints) {
    try {
      const url = `${ep}/api/models/${DEFAULT_MODEL_HF_REPO}/revision/${encodeURIComponent(DEFAULT_MODEL_HF_REVISION)}?blobs=true`;
      const res = await fetchHttps(url, {
        headers: { accept: "application/json" },
        fetchImpl,
        signal: signal ?? AbortSignal.timeout(CHECK_TIMEOUT_MS),
        token,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${ep}`);
      const meta = await res.json();
      const commitSha = String(meta?.sha || "").trim().toLowerCase();
      if (!COMMIT_SHA_RE.test(commitSha)) {
        throw new Error(`Invalid commit SHA in Hugging Face metadata: ${commitSha.slice(0, 64)}`);
      }
      const siblings = Array.isArray(meta?.siblings) ? meta.siblings : [];
      if (siblings.some((s) => /\.onnx[_.]data$/i.test(String(s.rfilename || "")))) {
        throw new Error("External ONNX data files (*.onnx_data) are not supported");
      }
      const byPath = new Map(siblings.map((s) => [s.rfilename, s]));
      const modelSibling = FALLBACK_MODEL_FILES.map((f) => byPath.get(f)).find(Boolean);
      const tokSibling = byPath.get(DEFAULT_MODEL_TOKENIZER_FILE) ?? byPath.get(LOCAL_TOKENIZER_FILE);
      const cfgSibling = byPath.get(DEFAULT_MODEL_CONFIG_FILE) ?? byPath.get(LOCAL_CONFIG_FILE);
      if (!modelSibling || !tokSibling || !cfgSibling) {
        throw new Error(`Repository ${DEFAULT_MODEL_HF_REPO} is missing required ${MODEL_DISPLAY_NAME} files`);
      }
      const modelDigest = digestOf(modelSibling);
      if (!modelDigest.sha256) throw new Error(`Model file ${modelSibling.rfilename} is missing LFS SHA-256`);
      const tokDigest = digestOf(tokSibling);
      const cfgDigest = digestOf(cfgSibling);
      if (!tokDigest.sha256 && !tokDigest.blobSha1) throw new Error(`${LOCAL_TOKENIZER_FILE} is missing digest metadata`);
      if (!cfgDigest.sha256 && !cfgDigest.blobSha1) throw new Error(`${LOCAL_CONFIG_FILE} is missing digest metadata`);
      return {
        endpointUsed: ep,
        commitSha,
        specs: [
          {
            remotePath: modelSibling.rfilename,
            localName: MODEL_ONNX_REL_PATH,
            sha256: modelDigest.sha256,
            blobSha1: null,
            size: Number(modelSibling.lfs?.size ?? modelSibling.size ?? 0),
          },
          {
            remotePath: tokSibling.rfilename,
            localName: LOCAL_TOKENIZER_FILE,
            ...tokDigest,
            size: Number(tokSibling.lfs?.size ?? tokSibling.size ?? 0),
          },
          {
            remotePath: cfgSibling.rfilename,
            localName: LOCAL_CONFIG_FILE,
            ...cfgDigest,
            size: Number(cfgSibling.lfs?.size ?? cfgSibling.size ?? 0),
          },
        ],
      };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error(`Could not query Hugging Face repo ${DEFAULT_MODEL_HF_REPO}`);
}

async function downloadVerified({ url, destPath, spec, commitSha, token, fetchImpl, signal, onProgress }) {
  const res = await fetchHttps(url, { fetchImpl, signal, token });
  if (!res.ok) throw new Error(`Download failed for ${spec.remotePath}: HTTP ${res.status}`);
  const repoCommit = res.headers.get("x-repo-commit")?.trim().toLowerCase();
  if (repoCommit && repoCommit !== commitSha) {
    res.body?.cancel?.().catch(() => {});
    throw new Error(`Commit mismatch for ${spec.remotePath}: expected ${commitSha}, got ${repoCommit}`);
  }
  const headerSha = digestOf(null, res.headers).sha256;
  if (spec.sha256 && headerSha && headerSha !== spec.sha256) {
    res.body?.cancel?.().catch(() => {});
    throw new Error(`Header SHA-256 mismatch for ${spec.remotePath}`);
  }
  if (!res.body) throw new Error(`Empty response body for ${spec.remotePath}`);

  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });

  const sha256Hash = createHash("sha256");
  const blobChunks = !spec.sha256 && spec.blobSha1 ? [] : null;
  let bytes = 0;
  const total = spec.size || Number(res.headers.get("content-length") || 0);
  const nodeStream = typeof res.body.getReader === "function" ? Readable.fromWeb(res.body) : res.body;
  nodeStream.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    sha256Hash.update(buf);
    if (blobChunks) blobChunks.push(buf);
    bytes += buf.length;
    onProgress?.({ file: spec.remotePath, done: bytes, total });
  });
  await pipeline(nodeStream, createWriteStream(destPath, { mode: 0o644 }));

  const actualSha256 = sha256Hash.digest("hex");
  if (spec.sha256 && actualSha256 !== spec.sha256) {
    throw new Error(`SHA-256 mismatch for ${spec.remotePath}`);
  }
  if (spec.size > 0 && bytes !== spec.size) {
    throw new Error(`Size mismatch for ${spec.remotePath}: expected ${spec.size}, got ${bytes}`);
  }
  if (blobChunks) {
    const buf = Buffer.concat(blobChunks);
    const actualBlob = createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
    if (actualBlob !== spec.blobSha1) throw new Error(`Git blob SHA-1 mismatch for ${spec.remotePath}`);
  }
  return { path: spec.remotePath, localName: spec.localName, size: bytes, sha256: actualSha256 };
}

/**
 * Download the configured local privacy model from Hugging Face Hub (with
 * configured mirror fallback), verify all 3 files fail-closed, validate
 * config/tokenizer, and atomically swap into `<modelDir>/current`.
 */
export async function downloadModel({
  modelDir = defaultPluginModelDir(),
  endpoint,
  fallbackEndpoints = DEFAULT_MODEL_HF_FALLBACK_ENDPOINTS,
  fetchImpl = globalThis.fetch,
  env = process.env,
  signal,
  onProgress,
} = {}) {
  const offline = String(env.HF_HUB_OFFLINE || "").trim().toLowerCase();
  if (offline === "1" || offline === "true" || offline === "yes") throw new Error("HF_HUB_OFFLINE is enabled");

  const primary = assertHttpsOrigin(endpoint || env.HF_ENDPOINT || DEFAULT_MODEL_HF_ENDPOINT);
  const endpoints = [...new Set([primary, ...fallbackEndpoints.map(assertHttpsOrigin)])];
  const token = readHfToken(env);

  mkdirSync(modelDir, { recursive: true, mode: 0o700 });
  const nonce = randomUUID().slice(0, 12);
  const stageDir = join(modelDir, `.stage-${nonce}`);
  const currentDir = join(modelDir, "current");
  const prevDir = join(modelDir, `.prev-${nonce}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  try {
    const remote = await fetchRemoteMeta({ endpoints, token, fetchImpl, signal });
    const dlSignal = signal ?? AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const files = [];
    for (const spec of remote.specs) {
      const encoded = spec.remotePath.split("/").map(encodeURIComponent).join("/");
      const url = `${remote.endpointUsed}/${DEFAULT_MODEL_HF_REPO}/resolve/${remote.commitSha}/${encoded}`;
      files.push(await downloadVerified({
        url,
        destPath: join(stageDir, spec.localName),
        spec,
        commitSha: remote.commitSha,
        token,
        fetchImpl,
        signal: dlSignal,
        onProgress,
      }));
    }
    validateStagedJson(join(stageDir, LOCAL_CONFIG_FILE), join(stageDir, LOCAL_TOKENIZER_FILE));
    const manifest = {
      schemaVersion: 1,
      displayName: MODEL_DISPLAY_NAME,
      slug: MODEL_SLUG,
      version: MODEL_VERSION,
      repo: DEFAULT_MODEL_HF_REPO,
      commitSha: remote.commitSha,
      artifactPath: MODEL_ONNX_REL_PATH,
      endpointUsed: remote.endpointUsed,
      installedAtMs: Date.now(),
      files,
    };
    writeFileSync(join(stageDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2), { mode: 0o644 });

    const hadCurrent = existsSync(currentDir);
    if (hadCurrent) renameSync(currentDir, prevDir);
    try {
      renameSync(stageDir, currentDir);
    } catch (swapErr) {
      if (hadCurrent && !existsSync(currentDir) && existsSync(prevDir)) renameSync(prevDir, currentDir);
      throw swapErr;
    }
    rmSync(prevDir, { recursive: true, force: true });

    return {
      rootDir: modelDir,
      weightsDir: currentDir,
      commitSha: remote.commitSha,
      repo: DEFAULT_MODEL_HF_REPO,
      endpointUsed: remote.endpointUsed,
      manifest,
    };
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

/** Ensure `onnxruntime-node` is available for `src/model-serve.mjs`, installing into `<cacheDir>/model-runtime` if needed. */
export async function ensureOrtRuntime({
  cacheDir = defaultPluginCacheDir(),
  ortVersion = DEFAULT_ORT_VERSION,
  installer = null,
} = {}) {
  const existing = findOrtPath({ cacheDir });
  if (existing) return { ok: true, path: existing, installedNow: false };

  const runtimeDir = join(cacheDir, "model-runtime");
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const pkgJson = join(runtimeDir, "package.json");
  if (!existsSync(pkgJson)) {
    writeFileSync(pkgJson, JSON.stringify({ name: "gray-magpie-model-runtime", private: true }, null, 2));
  }
  if (typeof installer === "function") await installer({ runtimeDir, ortVersion });
  else await runPackageInstall(runtimeDir, `onnxruntime-node@${ortVersion}`);

  const resolved = findOrtPath({ cacheDir });
  if (!resolved) throw new Error(`onnxruntime-node installation completed in ${runtimeDir}, but module was not found`);
  return { ok: true, path: resolved, installedNow: true };
}

function runPackageInstall(cwd, spec) {
  const isWin = process.platform === "win32";
  const attempts = [
    { cmd: isWin ? "bun.exe" : "bun", args: ["add", "--no-save", spec], shell: false },
    { cmd: isWin ? "npm.cmd" : "npm", args: ["install", "--no-save", "--no-audit", "--no-fund", spec], shell: isWin },
  ];
  return new Promise((resolveDone, rejectDone) => {
    let idx = 0;
    const errors = [];
    const next = () => {
      if (idx >= attempts.length) return rejectDone(new Error(`Could not install ${spec}: ${errors.join("; ")}`));
      const { cmd, args, shell } = attempts[idx++];
      const child = spawn(cmd, args, { cwd, shell, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, ORT_INSTALL_TIMEOUT_MS);
      child.stderr.on("data", (d) => {
        if (stderr.length < 4096) stderr += String(d).slice(0, 4096 - stderr.length);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        errors.push(`${cmd}: ${err.message}`);
        next();
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (!timedOut && code === 0) return resolveDone();
        errors.push(timedOut ? `${cmd} timed out` : `${cmd} exited ${code}: ${stderr.trim().slice(0, 200)}`);
        next();
      });
    };
    next();
  });
}
