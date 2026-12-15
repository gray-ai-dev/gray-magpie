// Pure-JS local privacy model tokenizer, windowed ONNX scanner, Magpie label/score
// adapter, and runtime resolver. Zero package.json dependencies: resolves
// onnxruntime-node dynamically from env override, plugin cache, local Gray client,
// or Node resolution.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { resolveDataDir } from "../local.mjs";
import {
  FALLBACK_MODEL_FILES,
  LOCAL_CONFIG_FILE,
  LOCAL_TOKENIZER_FILE,
  MANIFEST_FILE,
  MODEL_DISPLAY_NAME,
  MODEL_LABEL,
  MODEL_ONNX_DIR,
  MODEL_ONNX_EXT,
  MODEL_ONNX_REL_PATH,
} from "./model-config.mjs";

const SAFE_RELEASE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export const WINDOW = 1024;
export const OVERLAP = 128;
export const SECRET_CUT = 0.12;
export const PII_CUT = 0.5;
export const MAGPIE_FLOOR = 0.5;

// Magpie's internal/redact/model.go accepts these 6 labels:
//   secret, private_person, private_address, private_phone, private_email, account_number
const LABEL_TO_MAGPIE = new Map([
  ["identity.person_name", "private_person"],
  ["contact.address", "private_address"],
  ["contact.phone", "private_phone"],
  ["contact.email", "private_email"],
  ["financial.bank_account", "account_number"],
  ["financial.iban", "account_number"],
  ["financial.credit_card", "account_number"],
]);

const CREDENTIAL_LABEL_RE = /^[^-]+-(?:credential\.|developer\.login_credentials$)/;
const whitespace = /^\p{White_Space}$/u;
const delimiter = /^[\p{White_Space}"'`,;()[\]{}<>=:@/\\|。，：；、！？（）【】《》「」『』“”‘’]$/u;

const pair = (left, right) => `${left}:${right}`;
const earlier = (a, b) => a.rank < b.rank || (a.rank === b.rank && a.left < b.left);

/**
 * Calibrate raw credential probability [SECRET_CUT, 1] monotonically into
 * Magpie's [MAGPIE_FLOOR, 1] range so Magpie's default threshold (0.5) matches
 * the calibrated SECRET_CUT (0.12) while higher UI thresholds remain meaningful.
 */
export function calibrateSecretScore(raw) {
  if (!Number.isFinite(raw) || raw < SECRET_CUT) return 0;
  if (raw >= 1) return 1;
  const scaled = MAGPIE_FLOOR + ((raw - SECRET_CUT) / (1 - SECRET_CUT)) * (1 - MAGPIE_FLOOR);
  return Math.min(1, Math.max(MAGPIE_FLOOR, scaled));
}

/** Map a single id2label entry from model config.json to a Magpie redact label or null. */
export function mapModelLabelToMagpie(rawLabel) {
  if (typeof rawLabel !== "string" || rawLabel === "O") return null;
  if (CREDENTIAL_LABEL_RE.test(rawLabel)) return "secret";
  const dash = rawLabel.indexOf("-");
  const base = dash > 0 ? rawLabel.slice(dash + 1) : rawLabel;
  return LABEL_TO_MAGPIE.get(base) ?? null;
}

/** Resolve cache directory for plugin-managed model weights and optional ORT runtime. */
export function defaultPluginCacheDir(env = process.env, platform = process.platform, home = homedir()) {
  const explicit = String(env.GRAY_MAGPIE_CACHE_DIR || "").trim();
  if (explicit) return resolve(explicit);
  if (platform === "darwin") return join(home, "Library", "Caches", "gray-magpie");
  if (platform === "win32") {
    const localAppData = String(env.LOCALAPPDATA || "").trim();
    return join(localAppData || join(home, "AppData", "Local"), "gray-magpie");
  }
  const xdg = String(env.XDG_CACHE_HOME || "").trim();
  return join(xdg || join(home, ".cache"), "gray-magpie");
}

/** Candidate directories where onnxruntime-node may already be installed on disk. */
export function ortCandidatePaths({
  cacheDir = defaultPluginCacheDir(),
  env = process.env,
  platform = process.platform,
  home = homedir(),
} = {}) {
  const out = [];
  const explicit = String(env.GRAY_MODEL_ORT_PATH || "").trim();
  if (explicit) out.push(explicit);
  out.push(join(cacheDir, "model-runtime", "node_modules", "onnxruntime-node"));
  out.push(join(resolveDataDir(undefined, { env, home }), "runtime", "node_modules", "onnxruntime-node"));
  if (platform === "darwin") {
    out.push("/Applications/Gray.app/Contents/Resources/runtime/node_modules/onnxruntime-node");
    out.push(join(home, "Applications", "Gray.app", "Contents", "Resources", "runtime", "node_modules", "onnxruntime-node"));
  }
  out.push(join(home, ".local", "share", "gray-client", "runtime", "node_modules", "onnxruntime-node"));
  out.push(join(home, ".local", "share", "gray-local", "runtime", "node_modules", "onnxruntime-node"));
  return out;
}

/** Find an installed onnxruntime-node module path without loading native bindings. */
export function findOrtPath(options = {}) {
  for (const candidate of ortCandidatePaths(options)) {
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isFile()) return candidate;
    if (st.isDirectory() && existsSync(join(candidate, "package.json"))) return candidate;
  }
  try {
    const req = createRequire(import.meta.url);
    return req.resolve("onnxruntime-node");
  } catch {
    return null;
  }
}

/** Load onnxruntime-node from the first available candidate or Node module resolution. */
export function loadOrtRuntime(options = {}) {
  const req = createRequire(import.meta.url);
  const errors = [];
  for (const candidate of ortCandidatePaths(options)) {
    if (!existsSync(candidate)) continue;
    try {
      return req(candidate);
    } catch (err) {
      errors.push(`${candidate}: ${err?.message || err}`);
    }
  }
  try {
    return req("onnxruntime-node");
  } catch (err) {
    errors.push(err?.message || String(err));
  }
  throw new Error(
    `onnxruntime-node is not installed (install ${MODEL_LABEL} in Magpie → Settings → Plugins or install the Gray app): ${errors[0] || "module not found"}`,
  );
}

function isSafeRelativeArtifactPath(relPath) {
  if (typeof relPath !== "string" || !relPath || isAbsolute(relPath) || relPath.startsWith("/") || relPath.endsWith("/")) {
    return false;
  }
  return !relPath.split("/").some((part) => !part || part === "." || part === ".." || part.includes("\\"));
}

function readActiveReleaseDir(modelDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(modelDir, "active.json"), "utf8"));
    if (!parsed || parsed.schemaVersion !== 1 || typeof parsed.release !== "string") return null;
    if (!SAFE_RELEASE_ID_RE.test(parsed.release)) return null;
    const candidate = join(modelDir, "releases", parsed.release);
    return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() ? candidate : null;
  } catch {
    return null;
  }
}

function findOnnxInRoot(root) {
  try {
    const manifest = JSON.parse(readFileSync(join(root, MANIFEST_FILE), "utf8"));
    const rel = manifest?.artifactPath;
    if (typeof rel === "string" && rel.endsWith(MODEL_ONNX_EXT) && isSafeRelativeArtifactPath(rel)) {
      const candidate = join(root, rel);
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  } catch {}

  const configuredPath = join(root, MODEL_ONNX_REL_PATH);
  if (statSync(configuredPath, { throwIfNoEntry: false })?.isFile()) return configuredPath;

  const onnxSubdir = join(root, MODEL_ONNX_DIR);
  if (statSync(onnxSubdir, { throwIfNoEntry: false })?.isDirectory()) {
    try {
      const entries = readdirSync(onnxSubdir)
        .filter((name) => name.endsWith(MODEL_ONNX_EXT))
        .sort();
      for (const name of entries) {
        const candidate = join(onnxSubdir, name);
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    } catch {}
  }

  for (const rel of FALLBACK_MODEL_FILES) {
    if (!isSafeRelativeArtifactPath(rel)) continue;
    const candidate = join(root, rel);
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return null;
}

/**
 * Resolve model, tokenizer, and config file paths from either a weights directory
 * (e.g. ~/.gray-client/model or <cache>/model/current) or a direct .onnx file path.
 */
export function resolveWeightsFiles(weightsPath) {
  const abs = resolve(String(weightsPath || ""));
  const st = statSync(abs, { throwIfNoEntry: false });
  if (!st) throw new Error(`${MODEL_DISPLAY_NAME} weights path does not exist: ${abs}`);
  if (st.isFile()) {
    const dir = dirname(abs);
    const parent = dirname(dir);
    const tokenizerPath = existsSync(join(dir, LOCAL_TOKENIZER_FILE))
      ? join(dir, LOCAL_TOKENIZER_FILE)
      : join(parent, LOCAL_TOKENIZER_FILE);
    const configPath = existsSync(join(dir, LOCAL_CONFIG_FILE))
      ? join(dir, LOCAL_CONFIG_FILE)
      : join(parent, LOCAL_CONFIG_FILE);
    if (!existsSync(tokenizerPath) || !existsSync(configPath)) {
      throw new Error(`Missing ${LOCAL_TOKENIZER_FILE} or ${LOCAL_CONFIG_FILE} beside ${abs}`);
    }
    return { modelPath: abs, tokenizerPath, configPath, dir: dirname(configPath) };
  }
  if (!st.isDirectory()) throw new Error(`${MODEL_DISPLAY_NAME} weights path must be a file or directory: ${abs}`);
  const activeRelease = readActiveReleaseDir(abs);
  const roots = [activeRelease, join(abs, "current"), abs].filter(Boolean);
  for (const root of roots) {
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
    const tokenizerPath = join(root, LOCAL_TOKENIZER_FILE);
    const configPath = join(root, LOCAL_CONFIG_FILE);
    if (!existsSync(tokenizerPath) || !existsSync(configPath)) continue;
    const modelPath = findOnnxInRoot(root);
    if (modelPath) {
      return { modelPath, tokenizerPath, configPath, dir: root };
    }
  }
  throw new Error(
    `Incomplete ${MODEL_DISPLAY_NAME} model directory (expected model ${MODEL_ONNX_EXT}, ${LOCAL_TOKENIZER_FILE}, ${LOCAL_CONFIG_FILE}): ${abs}`,
  );
}

/** Merge byte pairs in vocab rank order, keeping the source codepoint extent. */
function mergeBytes(bytes, merges) {
  const next = bytes.map((_, i) => i + 1);
  const previous = bytes.map((_, i) => i - 1);
  const queue = [];

  function enqueue(left) {
    const right = next[left];
    const a = bytes[left];
    const b = bytes[right];
    if (!a || !b) return;
    const merge = merges.get(pair(a.id, b.id));
    if (!merge) return;
    const candidate = { ...merge, left, right };
    let index = queue.length;
    queue.push(candidate);
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (!earlier(candidate, queue[parent])) break;
      queue[index] = queue[parent];
      index = parent;
    }
    queue[index] = candidate;
  }

  for (let i = 0; i + 1 < bytes.length; i++) enqueue(i);
  while (queue.length) {
    const { left, right, rank, id } = queue[0];
    const tail = queue.pop();
    if (queue.length) {
      let index = 0;
      for (let child = 1; child < queue.length; child = 2 * index + 1) {
        if (queue[child + 1] && earlier(queue[child + 1], queue[child])) child++;
        if (!earlier(queue[child], tail)) break;
        queue[index] = queue[child];
        index = child;
      }
      queue[index] = tail;
    }

    if (next[left] !== right || merges.get(pair(bytes[left].id, bytes[right].id))?.rank !== rank) continue;
    bytes[left] = { id, start: bytes[left].start, end: bytes[right].end };
    next[left] = next[right];
    next[right] = -1;
    previous[next[left]] = left;
    enqueue(previous[left]);
    enqueue(left);
  }

  const pieces = [];
  for (let i = 0; i < bytes.length; i = next[i]) pieces.push(bytes[i]);
  return pieces;
}

export function readTokenizer(file) {
  const spec = JSON.parse(readFileSync(file, "utf8"));
  const { model, pre_tokenizer: pre, post_processor: post, added_tokens: added } = spec;
  const [split, byteLevel] = pre?.pretokenizers ?? [];
  const [offsets, template] = post?.processors ?? [];
  if (
    spec.normalizer !== null ||
    model?.type !== "BPE" ||
    model.dropout ||
    model.unk_token ||
    model.continuing_subword_prefix ||
    model.end_of_word_suffix ||
    model.byte_fallback ||
    model.ignore_merges ||
    pre?.type !== "Sequence" ||
    pre.pretokenizers.length !== 2 ||
    split?.type !== "Split" ||
    split.behavior !== "Isolated" ||
    split.invert ||
    byteLevel?.type !== "ByteLevel" ||
    byteLevel.add_prefix_space ||
    byteLevel.use_regex ||
    post?.type !== "Sequence" ||
    post.processors.length !== 2 ||
    offsets?.type !== "ByteLevel" ||
    offsets.trim_offsets ||
    template?.type !== "TemplateProcessing" ||
    (added ?? []).some((token) => token.single_word || token.lstrip || token.rstrip)
  ) {
    throw new Error(`Unsupported ${MODEL_DISPLAY_NAME} tokenizer`);
  }

  // Normalize PCRE/Python inline case-insensitive groups like (?i:'s|'t|...) so the
  // tokenizer runs cleanly on Node 18/20/22 as well as Node 24+ and Bun.
  const normalizedSplit = split.pattern.Regex
    .replace(/\(\?i:([^()]+)\)/g, (_, inner) =>
      `(?:${inner.replace(/[A-Za-z]/g, (ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`)})`,
    )
    .replaceAll("\\s", "\\p{White_Space}")
    .replaceAll("\\S", "\\P{White_Space}");
  const splitPattern = new RegExp(normalizedSplit, "gu");
  const ids = new Map((added ?? []).map(({ content, id }) => [content, id]));
  const specials = new RegExp(
    [...ids.keys()]
      .sort((a, b) => b.length - a.length)
      .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|") || "(?!)",
    "gu",
  );
  const vocabId = (symbol) => {
    const id = model.vocab[symbol];
    if (!Number.isInteger(id)) throw new Error(`Invalid ${MODEL_DISPLAY_NAME} vocabulary`);
    return id;
  };
  let extra = 256;
  const bytes = Array.from({ length: 256 }, (_, byte) => {
    const printable = (byte >= 33 && byte <= 126) || (byte >= 161 && byte <= 172) || byte >= 174;
    return vocabId(String.fromCodePoint(printable ? byte : extra++));
  });
  const merges = new Map(
    model.merges.map(([left, right], rank) => [
      pair(vocabId(left), vocabId(right)),
      { id: vocabId(left + right), rank },
    ]),
  );
  const boundary = template.single.findIndex((piece) => "Sequence" in piece && piece.Sequence.id === "A");
  if (boundary < 0) throw new Error(`Invalid ${MODEL_DISPLAY_NAME} tokenizer template`);
  function specialIds(pieces) {
    return pieces.flatMap((piece) => {
      if (!("SpecialToken" in piece)) throw new Error(`Invalid ${MODEL_DISPLAY_NAME} tokenizer template`);
      return template.special_tokens[piece.SpecialToken.id].ids;
    });
  }
  const prefix = specialIds(template.single.slice(0, boundary));
  const suffix = specialIds(template.single.slice(boundary + 1));
  const room = WINDOW - prefix.length - suffix.length;
  if (room <= OVERLAP) throw new Error(`Invalid ${MODEL_DISPLAY_NAME} tokenizer window`);

  function encode(text) {
    const pieces = [];
    let position = 0;
    function encodePlain(plain) {
      for (const part of plain.matchAll(splitPattern)) {
        const input = [];
        for (const char of part[0]) {
          for (const byte of Buffer.from(char)) {
            input.push({ id: bytes[byte], start: position, end: position + 1 });
          }
          position++;
        }
        for (const piece of mergeBytes(input, merges)) pieces.push(piece);
      }
    }
    let cursor = 0;
    for (const token of text.matchAll(specials)) {
      encodePlain(text.slice(cursor, token.index));
      const end = position + Array.from(token[0]).length;
      pieces.push({ id: ids.get(token[0]), start: position, end });
      position = end;
      cursor = token.index + token[0].length;
    }
    encodePlain(text.slice(cursor));
    return pieces;
  }

  return { encode, prefix, suffix, room };
}

function mergeScoredRanges(ranges) {
  const merged = [];
  for (const span of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
      last.score = Math.max(last.score, span.score);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

function trimRange(chars, start, end, score) {
  while (start < end && whitespace.test(chars[start])) start++;
  while (start < end && whitespace.test(chars[end - 1])) end--;
  return start < end ? [{ start, end, score }] : [];
}

function withPadding(chars, end, multiline) {
  const start = chars[end - 1] === "=" ? end - 1 : end;
  let padded = start;
  while (padded < start + 2 && chars[padded] === "=") padded++;
  if (
    padded <= end ||
    (chars[padded] !== undefined && (chars[padded] === "=" || !delimiter.test(chars[padded])))
  ) {
    return end;
  }
  let count = 0;
  let typed = false;
  for (let i = start - 1; i >= Math.max(0, start - 64); i--) {
    const char = chars[i];
    if (/^[A-Za-z0-9+/_-]$/.test(char)) {
      count++;
      typed ||= /^[0-9+]$/.test(char);
    } else if (!multiline || (char !== "\r" && char !== "\n")) {
      break;
    }
  }
  return count >= 16 && typed ? padded : end;
}

function secretValueSpans(chars, runs) {
  const values = new Map();
  const spans = [];
  for (const span of runs.flatMap(({ start, end, score }) => trimRange(chars, start, end, score))) {
    const body = chars.slice(span.start, span.end);
    if (body.includes(" ") || body.includes("\n")) {
      spans.push({ start: span.start, end: withPadding(chars, span.end, body.includes("\n")), score: span.score });
      continue;
    }
    let { start, end } = span;
    while (start > 0 && !delimiter.test(chars[start - 1])) start--;
    while (end < chars.length && !delimiter.test(chars[end])) end++;
    const key = pair(start, end);
    const value = values.get(key);
    if (value) value.evidence.push(span);
    else values.set(key, { start, end, evidence: [span] });
  }
  for (const { start, end, evidence } of values.values()) {
    const merged = mergeScoredRanges(evidence);
    const covered = merged.reduce((total, span) => total + span.end - span.start, 0);
    const score = merged.reduce((best, span) => Math.max(best, span.score), 0);
    if (covered * 2 >= end - start) {
      spans.push({ start, end: withPadding(chars, end, false), score });
    } else {
      for (const span of merged) spans.push(span);
    }
  }
  return mergeScoredRanges(spans);
}

function positiveRuns(pieces, scores, cutoff) {
  const runs = [];
  let active = null;
  for (let i = 0; i < pieces.length; i++) {
    const { start, end } = pieces[i];
    const s = scores[i];
    if (s < cutoff) {
      active = null;
    } else if (active && start <= active.end + 1) {
      active.end = Math.max(active.end, end);
      active.score = Math.max(active.score, s);
    } else {
      active = { start, end, score: s };
      runs.push(active);
    }
  }
  return runs;
}

function resolveOverlaps(spans) {
  // Prefer higher confidence score first so a low-score secret (e.g. 0.55) never
  // discards a high-score PII span (e.g. 0.95) before Magpie applies a user threshold.
  const ordered = [...spans].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aSec = a.label === "secret" ? 1 : 0;
    const bSec = b.label === "secret" ? 1 : 0;
    if (aSec !== bSec) return bSec - aSec;
    return (b.end - b.start) - (a.end - a.start);
  });
  const kept = [];
  for (const cand of ordered) {
    if (kept.some((k) => cand.start < k.end && cand.end > k.start)) continue;
    kept.push(cand);
  }
  return kept.sort((a, b) => a.start - b.start);
}

/**
 * Create a reusable local privacy model scanner returning UTF-8 byte-offset spans
 * compatible with Magpie's pf-serve protocol: `{ start, end, score, label }`.
 */
export async function createModelScanner({
  ort,
  modelPath,
  tokenizerPath,
  configPath,
  includePii = true,
  threads = Math.min(availableParallelism(), 8),
}) {
  const { id2label } = JSON.parse(readFileSync(configPath, "utf8"));
  const numLabels = Object.keys(id2label ?? {}).length;
  const labelMap = Array.from({ length: numLabels }, (_, i) => {
    const raw = id2label[i];
    if (typeof raw !== "string") throw new Error(`Invalid ${MODEL_DISPLAY_NAME} label indices`);
    return mapModelLabelToMagpie(raw);
  });
  if (!labelMap.includes("secret")) throw new Error(`${MODEL_DISPLAY_NAME} has no credential labels`);

  const activeLabels = includePii
    ? [...new Set(labelMap.filter(Boolean))]
    : ["secret"];
  const labelToBucket = new Map(activeLabels.map((l, idx) => [l, idx]));
  const idToBucket = Int32Array.from(labelMap, (l) => (l && labelToBucket.has(l) ? labelToBucket.get(l) : -1));
  const secretBucket = labelToBucket.get("secret");

  const { encode, prefix, suffix, room } = readTokenizer(tokenizerPath);
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ["cpu"],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
  });

  async function scan(text) {
    if (typeof text !== "string" || text.length === 0) return [];
    const chars = Array.from(text);
    const utf8 = new Int32Array(chars.length + 1);
    for (let i = 0; i < chars.length; i++) {
      utf8[i + 1] = utf8[i] + Buffer.byteLength(chars[i], "utf8");
    }

    const pieces = encode(text);
    if (pieces.length === 0) return [];
    const bucketScores = activeLabels.map(() => new Float32Array(pieces.length));

    for (let start = 0; start < pieces.length;) {
      const end = Math.min(start + room, pieces.length);
      const ids = BigInt64Array.from(
        [...prefix, ...pieces.slice(start, end).map(({ id }) => id), ...suffix],
        BigInt,
      );
      const dims = [1, ids.length];
      const { logits } = await session.run({
        input_ids: new ort.Tensor("int64", ids, dims),
        attention_mask: new ort.Tensor("int64", new BigInt64Array(ids.length).fill(1n), dims),
      });
      if (
        !logits ||
        logits.dims.length !== 3 ||
        logits.dims[0] !== 1 ||
        logits.dims[1] !== ids.length ||
        logits.dims[2] !== numLabels ||
        !(logits.data instanceof Float32Array) ||
        logits.data.length !== ids.length * numLabels ||
        !logits.data.every(Number.isFinite)
      ) {
        throw new Error(`Invalid ${MODEL_DISPLAY_NAME} logits`);
      }

      const sums = new Float64Array(activeLabels.length);
      for (let i = start; i < end; i++) {
        const offset = (i - start + prefix.length) * numLabels;
        const row = logits.data.subarray(offset, offset + numLabels);
        let max = -Infinity;
        for (let j = 0; j < numLabels; j++) if (row[j] > max) max = row[j];
        let total = 0;
        sums.fill(0);
        for (let j = 0; j < numLabels; j++) {
          const weight = Math.exp(row[j] - max);
          total += weight;
          const b = idToBucket[j];
          if (b >= 0) sums[b] += weight;
        }
        for (let b = 0; b < activeLabels.length; b++) {
          const p = sums[b] / total;
          if (p > bucketScores[b][i]) bucketScores[b][i] = p;
        }
      }
      if (end === pieces.length) break;
      start = end - OVERLAP;
    }

    const found = [];
    // Secrets use calibrated valueSpans expansion and score calibration into [0.5, 1.0].
    const secretRuns = positiveRuns(pieces, bucketScores[secretBucket], SECRET_CUT);
    for (const span of secretValueSpans(chars, secretRuns)) {
      const byteStart = utf8[span.start];
      const byteEnd = utf8[span.end];
      const score = calibrateSecretScore(span.score);
      if (byteStart < byteEnd && score >= MAGPIE_FLOOR) {
        found.push({ start: byteStart, end: byteEnd, score, label: "secret" });
      }
    }

    // Non-secret PII labels emit trimmed runs directly above PII_CUT (0.5).
    for (let b = 0; b < activeLabels.length; b++) {
      if (b === secretBucket) continue;
      const label = activeLabels[b];
      const runs = positiveRuns(pieces, bucketScores[b], PII_CUT);
      for (const run of runs) {
        for (const trimmed of trimRange(chars, run.start, run.end, run.score)) {
          const byteStart = utf8[trimmed.start];
          const byteEnd = utf8[trimmed.end];
          if (byteStart < byteEnd && trimmed.score >= MAGPIE_FLOOR) {
            found.push({
              start: byteStart,
              end: byteEnd,
              score: Math.min(1, Math.max(MAGPIE_FLOOR, trimmed.score)),
              label,
            });
          }
        }
      }
    }

    return resolveOverlaps(found);
  }

  return { scan };
}
