#!/usr/bin/env node
// Magpie `magpie.privacyModels` helper speaking pf-serve's stdin/stdout protocol:
//
//   node src/model-serve.mjs <weights-dir-or-model.onnx>
//
// Startup: prints one JSON line to stdout:
//   {"device":"cpu","gpu":false,"ms":<loadMs>}
// or {"error":"..."} and exits 1.
//
// Request framing (little-endian):
//   u32 n, then n times: u32 byteLen, byteLen UTF-8 bytes
// Reply framing (little-endian):
//   u32 0, then n times: u32 count, count times: (i32 start, i32 end, f32 score, u8 labelLen, labelBytes)
// or on error:
//   u32 1, u32 errLen, errBytes

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelScanner, loadOrtRuntime, resolveWeightsFiles } from "./model-scanner.mjs";

function writeHello(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function writeAll(buf) {
  return new Promise((resolveDone, rejectDone) => {
    let settled = false;
    const onDrain = () => finish();
    const onError = (err) => finish(err);
    const finish = (err) => {
      if (settled) return;
      settled = true;
      process.stdout.off("drain", onDrain);
      process.stdout.off("error", onError);
      if (err) rejectDone(err);
      else resolveDone();
    };
    const ok = process.stdout.write(buf, (err) => {
      if (err) finish(err);
      else if (ok) finish();
    });
    if (!ok) {
      process.stdout.once("drain", onDrain);
      process.stdout.once("error", onError);
    }
  });
}

/** Buffered exact-byte reader over a Node Readable stream (handles arbitrary chunking). */
class BinaryReader {
  constructor(stream) {
    this.stream = stream;
    this.chunks = [];
    this.buffered = 0;
    this.ended = false;
    this.error = null;
    this.waiter = null;

    stream.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      this.chunks.push(buf);
      this.buffered += buf.length;
      this.#wake();
    });
    stream.on("end", () => {
      this.ended = true;
      this.#wake();
    });
    stream.on("error", (err) => {
      this.error = err;
      this.ended = true;
      this.#wake();
    });
  }

  #wake() {
    if (!this.waiter) return;
    const { need, resolve, reject } = this.waiter;
    if (this.error) {
      this.waiter = null;
      reject(this.error);
      return;
    }
    if (this.buffered >= need || this.ended) {
      this.waiter = null;
      resolve();
    }
  }

  async readExact(n) {
    if (n === 0) return Buffer.alloc(0);
    while (this.buffered < n) {
      if (this.error) throw this.error;
      if (this.ended) return null;
      await new Promise((resolve, reject) => {
        this.waiter = { need: n, resolve, reject };
      });
    }
    if (this.buffered < n) return null;
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const head = this.chunks[0];
      const take = Math.min(head.length, n - copied);
      head.copy(out, copied, 0, take);
      copied += take;
      this.buffered -= take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    return out;
  }

  async readU32() {
    const b = await this.readExact(4);
    return b ? b.readUInt32LE(0) : null;
  }
}

export function encodeOkReply(batchSpans) {
  const parts = [];
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(0, 0);
  parts.push(head);

  for (const spans of batchSpans) {
    const countBuf = Buffer.allocUnsafe(4);
    countBuf.writeUInt32LE(spans.length, 0);
    parts.push(countBuf);
    for (const span of spans) {
      const labelBytes = Buffer.from(String(span.label || ""), "utf8").subarray(0, 255);
      const item = Buffer.allocUnsafe(13 + labelBytes.length);
      item.writeInt32LE(span.start, 0);
      item.writeInt32LE(span.end, 4);
      item.writeFloatLE(span.score, 8);
      item.writeUInt8(labelBytes.length, 12);
      labelBytes.copy(item, 13);
      parts.push(item);
    }
  }
  return Buffer.concat(parts);
}

export function encodeErrorReply(message) {
  const msg = Buffer.from(String(message || "classify failed"), "utf8");
  const out = Buffer.allocUnsafe(8 + msg.length);
  out.writeUInt32LE(1, 0);
  out.writeUInt32LE(msg.length, 4);
  msg.copy(out, 8);
  return out;
}

async function main() {
  const weightsArg = process.argv[2];
  if (!weightsArg) {
    writeHello({ error: "usage: model-serve.mjs <weights-dir-or-model.onnx>" });
    process.exit(2);
  }

  const t0 = Date.now();
  let scanner;
  try {
    const files = resolveWeightsFiles(weightsArg);
    const ort = loadOrtRuntime();
    const includePii = process.env.GRAY_MODEL_SECRETS_ONLY !== "1";
    const created = await createModelScanner({
      ort,
      modelPath: files.modelPath,
      tokenizerPath: files.tokenizerPath,
      configPath: files.configPath,
      includePii,
    });
    scanner = created.scan;
    // Warm up once before signaling ready so first user request does not pay JIT/init latency.
    await scanner("local model startup check");
  } catch (err) {
    writeHello({ error: String(err?.message || err) });
    process.exit(1);
  }

  writeHello({ device: "cpu", gpu: false, ms: Date.now() - t0 });

  const reader = new BinaryReader(process.stdin);
  for (;;) {
    const n = await reader.readU32();
    if (n === null) break;
    const texts = [];
    let truncated = false;
    for (let i = 0; i < n; i++) {
      const len = await reader.readU32();
      if (len === null) {
        truncated = true;
        break;
      }
      const bytes = await reader.readExact(len);
      if (bytes === null) {
        truncated = true;
        break;
      }
      texts.push(bytes.toString("utf8"));
    }
    if (truncated) break;

    try {
      const batch = [];
      for (const text of texts) {
        batch.push(text.length > 0 ? await scanner(text) : []);
      }
      await writeAll(encodeOkReply(batch));
    } catch (err) {
      await writeAll(encodeErrorReply(err?.message || err));
    }
  }
}

const isEntrypoint = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    try {
      writeHello({ error: String(err?.message || err) });
    } catch {}
    process.exit(1);
  });
}
