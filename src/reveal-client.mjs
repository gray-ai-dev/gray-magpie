// Bridges Magpie's `gray_request_reveal` plugin tool to the local Gray client's
// reveal MCP service (~/.gray-client/.ipc/reveal.sock over UDS, with direct loopback HTTP fallback).

import net from "node:net";
import readline from "node:readline";
import { discoverLocalGray, loopbackFetch, readLocalGrayState } from "../local.mjs";
import pkg from "../package.json" with { type: "json" };

const PROTOCOL_VERSION = "2025-06-18";
const MAX_REVEAL_TIMEOUT_MS = 45_000;

function extractToolText(result) {
  if (!result || typeof result !== "object") return "";
  const blocks = Array.isArray(result.content) ? result.content : [];
  return blocks
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function unwrapToolCallReply(msg, fallbackError) {
  if (msg?.error) throw new Error(msg.error.message || fallbackError);
  const text = extractToolText(msg?.result);
  if (msg?.result?.isError) throw new Error(text || "Reveal denied");
  return text;
}

/** Calls gray_request_reveal over ~/.gray-client/.ipc/reveal.sock (MCP JSON-RPC over UDS). */
function callRevealViaSocket(socketPath, args, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error("Reveal request cancelled or timed out"));
  }
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const lines = readline.createInterface({ input: socket, crlfDelay: Infinity });
    let settled = false;
    const callId = "2";

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      lines.close();
      socket.destroy();
    };
    const finishOk = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const send = (msg) => {
      if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(msg)}\n`);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      lines.close();
      if (!socket.destroyed && socket.writable) {
        const msg = `${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: callId, reason: "Magpie tool call aborted or timed out" },
        })}\n`;
        const forceClose = setTimeout(() => socket.destroy(), 200);
        forceClose.unref?.();
        socket.once("close", () => clearTimeout(forceClose));
        socket.end(msg, () => {
          clearTimeout(forceClose);
          socket.destroy();
        });
      } else {
        socket.destroy();
      }
      reject(new Error("Reveal request cancelled or timed out"));
    };

    // Always bind error/close handlers on BOTH socket and readline before any abort listener
    // (readline forwards socket errors onto its own EventEmitter; unhandled ECONNREFUSED would crash the host).
    socket.on("error", finishErr);
    lines.on("error", finishErr);
    socket.once("close", () => {
      if (!settled) finishErr(new Error("The Gray app's reveal socket closed before responding"));
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      send({
        jsonrpc: "2.0",
        id: "1",
        method: "initialize",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "gray-magpie", version: pkg.version },
        },
      });
    });

    lines.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (String(msg.id) === "1") {
        if (msg.error) return finishErr(new Error(msg.error.message || "Reveal MCP initialize failed"));
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({
          jsonrpc: "2.0",
          id: callId,
          method: "tools/call",
          params: { name: "gray_request_reveal", arguments: args },
        });
        return;
      }
      if (String(msg.id) === callId) {
        try {
          finishOk(unwrapToolCallReply(msg, "Reveal MCP tool call failed"));
        } catch (err) {
          finishErr(err);
        }
      }
    });
  });
}

async function callRevealViaHttp(uiPort, uiAuthToken, args, signal) {
  const timeoutSignal = AbortSignal.timeout(args.timeoutMs + 5_000);
  const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await loopbackFetch(`http://127.0.0.1:${uiPort}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${uiAuthToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "gray_request_reveal", arguments: args },
    }),
    signal: reqSignal,
  });
  if (!res.ok) throw new Error(`The Gray app's MCP server returned HTTP ${res.status}`);
  let msg;
  try {
    msg = await res.json();
  } catch {
    throw new Error("The Gray app's MCP server returned invalid JSON");
  }
  return unwrapToolCallReply(msg, "Reveal MCP error");
}

/** Bridges a gray_request_reveal tool call to the locally running Gray client. */
export async function executeRevealRequest(args, options = {}) {
  const { dataDir, signal } = options;
  const state = readLocalGrayState(dataDir);
  if (!state.installed) throw new Error("The Gray app is not installed.");

  const payload = {
    placeholderToken: args?.placeholderToken,
    reason: args?.reason,
    timeoutMs:
      typeof args?.timeoutMs === "number" && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
        ? Math.min(Math.floor(args.timeoutMs), MAX_REVEAL_TIMEOUT_MS)
        : MAX_REVEAL_TIMEOUT_MS,
  };

  if (state.hasRevealSocket) {
    try {
      return await callRevealViaSocket(state.revealSocketPath, payload, signal);
    } catch (err) {
      if (err?.code !== "ECONNREFUSED" && err?.code !== "ENOENT") throw err;
    }
  }

  const discovered = await discoverLocalGray({ dataDir });
  if (!discovered.running || !discovered.uiAuthToken) {
    throw new Error("The Gray app is not running.");
  }
  return callRevealViaHttp(discovered.uiPort, discovered.uiAuthToken, payload, signal);
}
