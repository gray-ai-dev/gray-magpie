// Tiny loopback HTTP service for the Magpie Settings → Plugins local model panel.
// Zero external dependencies, strict Host + Origin + per-run token CSRF guard, and
// native Magpie theme/language/height integration via parent-frame postMessage bridge.

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  MODEL_APPROX_SIZE_MB,
  MODEL_DISPLAY_NAME,
  MODEL_LABEL,
  MODEL_VERSION,
} from "./model-config.mjs";
import { MODEL_ENTRY_ID } from "./model-privacy.mjs";

export const DEFAULT_MODEL_PANEL_PORT = 5328;
const MAX_BODY = 16 * 1024;

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function panelHtml(token) {
  const safeTitle = escapeHtml(MODEL_LABEL);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="gray-panel-token" content="${token}">
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 4px 2px 6px;
    background: transparent;
    color: var(--magpie-fg, #18181b);
    font: 13px/1.5 var(--magpie-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .title { font-weight: 600; font-size: 13px; }
  .badge {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 500;
    border: 1px solid var(--magpie-line, rgba(128,128,128,0.22));
    color: var(--magpie-muted, #63636e);
    background: var(--magpie-card, transparent);
  }
  .badge .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .badge[data-tone="success"] { color: var(--magpie-green, #15803d); border-color: color-mix(in srgb, currentColor 32%, transparent); }
  .badge[data-tone="warning"] { color: var(--magpie-amber, #b45309); border-color: color-mix(in srgb, currentColor 32%, transparent); }
  .badge[data-tone="info"] { color: var(--magpie-accent, #2563eb); border-color: color-mix(in srgb, currentColor 32%, transparent); }
  .desc { margin: 6px 0 0; color: var(--magpie-muted, #63636e); font-size: 12px; }
  .notice {
    margin: 10px 0 0; padding: 8px 10px; border-radius: 8px; font-size: 12px;
    border: 1px solid color-mix(in srgb, var(--magpie-amber, #b45309) 35%, transparent);
    background: color-mix(in srgb, var(--magpie-amber, #b45309) 8%, transparent);
    color: var(--magpie-fg, #18181b);
  }
  .notice[data-tone="danger"] {
    border-color: color-mix(in srgb, var(--magpie-red, #dc2626) 40%, transparent);
    background: color-mix(in srgb, var(--magpie-red, #dc2626) 9%, transparent);
    color: var(--magpie-red, #dc2626);
  }
  .prog { margin: 10px 0 0; height: 5px; border-radius: 999px; overflow: hidden; background: var(--magpie-line, rgba(128,128,128,0.2)); }
  .prog > span { display: block; height: 100%; background: var(--magpie-accent, #2563eb); transition: width 160ms ease; }
  button {
    appearance: none; cursor: pointer; font: inherit; font-size: 12px; font-weight: 500;
    padding: 5px 12px; border-radius: 7px;
    border: 1px solid var(--magpie-line, rgba(128,128,128,0.28));
    background: var(--magpie-card, transparent);
    color: var(--magpie-fg, #18181b);
  }
  button.primary {
    background: var(--magpie-accent, #18181b);
    color: var(--magpie-accent-fg, #ffffff);
    border-color: transparent;
  }
  button:disabled { opacity: 0.52; cursor: not-allowed; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
  <div class="row">
    <div class="head">
      <span class="title">${safeTitle}</span>
      <span id="badge" class="badge" data-tone="neutral"><span class="dot" hidden></span><span id="badgeText">Checking</span></span>
    </div>
    <button id="actionBtn" type="button" hidden></button>
  </div>
  <p id="desc" class="desc">Checking…</p>
  <div id="progWrap" class="prog" hidden><span id="progBar" style="width:0%"></span></div>
  <div id="conflictBox" class="notice" hidden></div>
  <div id="errorBox" class="notice" data-tone="danger" role="alert" hidden></div>
  <script src="app.js"></script>
</body>
</html>`;
}

function buildPanelJs() {
  const modelMeta = JSON.stringify({
    entryId: MODEL_ENTRY_ID,
    displayName: MODEL_DISPLAY_NAME,
    version: MODEL_VERSION,
    approximateSizeMb: MODEL_APPROX_SIZE_MB,
    label: MODEL_LABEL,
  });
  return `(() => {
  const MODEL_META = ${modelMeta};
  const MODEL_ENTRY_ID = MODEL_META.entryId;
  const MODEL_LABEL = MODEL_META.label;
  const SIZE_MB = MODEL_META.approximateSizeMb;
  const token = document.querySelector('meta[name="gray-panel-token"]')?.content || "";
  const badge = document.getElementById("badge");
  const badgeDot = badge.querySelector(".dot");
  const badgeText = document.getElementById("badgeText");
  const desc = document.getElementById("desc");
  const actionBtn = document.getElementById("actionBtn");
  const progWrap = document.getElementById("progWrap");
  const progBar = document.getElementById("progBar");
  const conflictBox = document.getElementById("conflictBox");
  const errorBox = document.getElementById("errorBox");

  let lang = "en";
  let busy = false;
  let pollTimer = null;
  let current = null;
  let errorText = "";
  let bridgeSeq = 1;
  const pending = new Map();

  const COPY = {
    en: {
      checking: "Checking",
      active: "Active",
      paused: "Paused",
      conflict: "Conflict",
      notInstalled: "Not installed",
      installing: (f) => (f ? "Installing (" + f + ")" : "Installing…"),
      descActive: "Select " + MODEL_LABEL + " in Settings → Privacy → Local model.",
      descDeferred: "Paused while Gray on-device privacy is active.",
      descInactive: "Download " + MODEL_LABEL + " (~" + SIZE_MB + " MB, or reuse Gray weights) and register it in Settings → Privacy.",
      descInstalling: "Downloading weights and verifying integrity…",
      conflictMsg: "Gray on-device privacy is already active. Remove " + MODEL_LABEL + " from Magpie to avoid running two models.",
      install: "Install",
      remove: "Remove",
      working: "Working…",
    },
    zh: {
      checking: "检测中",
      active: "已注册",
      paused: "已暂停",
      conflict: "冲突",
      notInstalled: "未安装",
      installing: (f) => (f ? "安装中（" + f + "）" : "安装中…"),
      descActive: "请前往「设置 → 隐私 → 本地模型」下拉框选择 " + MODEL_LABEL + "。",
      descDeferred: "本机 Gray 隐私保护正在运行，已自动暂停 Magpie 侧注册以避免重复脱敏。",
      descInactive: "下载 " + MODEL_LABEL + "（约 " + SIZE_MB + " MB，已有 Gray 客户端权重则直接复用）并注册到「设置 → 隐私」下拉框。",
      descInstalling: "正在下载权重并校验完整性…",
      conflictMsg: "本机 Gray 隐私保护已开启。建议从 Magpie 移除 " + MODEL_LABEL + "，避免同时运行两个模型。",
      install: "安装",
      remove: "移除",
      working: "处理中…",
    },
  };
  const tr = () => (lang.toLowerCase().startsWith("zh") ? COPY.zh : COPY.en);

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    if (typeof theme.lang === "string" && theme.lang) lang = theme.lang;
    const root = document.documentElement;
    if (typeof theme.dark === "boolean") {
      root.dataset.theme = theme.dark ? "dark" : "light";
      root.style.colorScheme = theme.dark ? "dark" : "light only";
    }
    if (theme.tokens && typeof theme.tokens === "object") {
      for (const [k, v] of Object.entries(theme.tokens)) {
        if (typeof v === "string") root.style.setProperty("--magpie-" + k, v);
      }
    }
    render();
  }

  function postSize() {
    if (window.parent && window.parent !== window) {
      const h = Math.ceil(document.documentElement.scrollHeight || document.body.scrollHeight);
      window.parent.postMessage({ magpie: 1, method: "size", params: { height: h } }, "*");
    }
  }

  function callBridge(method, params) {
    if (!window.parent || window.parent === window) {
      return Promise.reject(new Error("Magpie bridge is only available inside Magpie."));
    }
    return new Promise((resolve, reject) => {
      const id = "gray-model-" + bridgeSeq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Magpie bridge timed out (" + method + ")"));
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      window.parent.postMessage({ magpie: 1, id, method, params: params || {} }, "*");
    });
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window.parent) return;
    const m = ev.data;
    if (!m || m.magpie !== 1) return;
    if (m.event === "theme") { applyTheme(m.data); return; }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(String(m.error)));
      else p.resolve(m.result);
    }
  });

  async function setModelInMagpie(modelEntry) {
    const cur = await callBridge("options.get", {});
    const next = cur && typeof cur === "object" && !Array.isArray(cur) ? { ...cur } : {};
    const list = Array.isArray(next.models) ? next.models.filter((m) => m && typeof m === "object") : [];
    const others = list.filter((m) => m.id !== MODEL_ENTRY_ID);
    if (modelEntry) next.models = [...others, modelEntry];
    else if (others.length > 0) next.models = others;
    else delete next.models;
    await callBridge("options.set", { options: next });
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "x-gray-panel": token,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 403) { location.reload(); return null; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((Array.isArray(data.errors) && data.errors.join(" ")) || ("HTTP " + res.status));
    return data;
  }

  function render() {
    const t = tr();
    const st = current?.state || null;
    const installing = busy || st === "installing";
    let tone = "neutral";
    let label = t.checking;
    let dot = false;
    let line = t.checking + "…";
    let btnMode = null;
    let btnDisabled = false;

    if (st === "conflict") {
      tone = "warning"; label = t.conflict; dot = true; line = ""; btnMode = "remove"; btnDisabled = installing;
    } else if (installing) {
      tone = "info"; label = t.installing(current?.progress?.file || ""); dot = true; line = t.descInstalling; btnMode = "install"; btnDisabled = true;
    } else if (st === "active") {
      tone = "success"; label = t.active; dot = true; line = t.descActive; btnMode = "remove";
    } else if (st === "deferred") {
      tone = "info"; label = t.paused; dot = false; line = t.descDeferred; btnMode = "install"; btnDisabled = true;
    } else if (st === "inactive") {
      tone = "neutral"; label = t.notInstalled; dot = false; line = t.descInactive; btnMode = "install";
    }

    badge.dataset.tone = tone;
    badgeDot.hidden = !dot;
    badgeText.textContent = label;
    desc.hidden = !line;
    desc.textContent = line;

    if (btnMode) {
      actionBtn.hidden = false;
      actionBtn.disabled = btnDisabled;
      actionBtn.className = btnMode === "install" && !btnDisabled ? "primary" : "";
      actionBtn.dataset.mode = btnMode;
      actionBtn.textContent = busy ? t.working : btnMode === "remove" ? t.remove : t.install;
    } else {
      actionBtn.hidden = true;
    }

    if (installing) {
      const p = current?.progress;
      const pct = p && p.total > 0 ? Math.min(100, Math.round((p.done / p.total) * 100)) : 20;
      progWrap.hidden = false;
      progBar.style.width = pct + "%";
    } else {
      progWrap.hidden = true;
    }

    conflictBox.hidden = st !== "conflict";
    conflictBox.textContent = st === "conflict" ? t.conflictMsg : "";
    errorBox.hidden = !errorText;
    errorBox.textContent = errorText;
    postSize();
  }

  async function refresh() {
    try {
      const data = await api("api/model");
      if (!data) return;
      current = data.modelPrivacy || null;
      render();
      if (current?.state === "installing") schedulePoll();
    } catch (e) {
      errorText = e instanceof Error ? e.message : String(e);
      render();
    }
  }

  function schedulePoll() {
    if (pollTimer) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (busy || current?.state === "installing") void refresh();
    }, 1000);
  }

  const fromUrl = (() => {
    try {
      const raw = new URLSearchParams(location.search).get("from") || "";
      const u = new URL(raw);
      const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
      if ((u.protocol === "http:" || u.protocol === "https:") && local && u.pathname.startsWith("/_magpie/plugin/")) return u.href;
      if (u.protocol === "wails:" && u.pathname.startsWith("/_magpie/plugin/")) return u.href;
      return "";
    } catch { return ""; }
  })();

  function stopPoll() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  function wakeHost() {
    if (fromUrl) location.replace(fromUrl);
    else location.reload();
  }

  async function syncRegisteredFromMagpie() {
    const opts = await callBridge("options.get", {});
    const models = Array.isArray(opts?.models) ? opts.models : [];
    const registered = models.some((m) => m && typeof m === "object" && m.id === MODEL_ENTRY_ID);
    const localActive = current?.state === "deferred" || current?.state === "conflict";
    current = {
      state: localActive && registered ? "conflict" : registered ? "active" : localActive ? "deferred" : "inactive",
    };
  }

  actionBtn.addEventListener("click", async () => {
    const mode = actionBtn.dataset.mode;
    if (busy || !mode) return;
    busy = true;
    errorText = "";
    render();
    if (mode === "install") schedulePoll();
    try {
      if (mode === "remove") {
        stopPoll();
        await setModelInMagpie(null);
        await syncRegisteredFromMagpie();
      } else {
        let res;
        try {
          res = await api("api/model/install", {});
        } catch (netErr) {
          if (netErr instanceof TypeError && fromUrl) { wakeHost(); return; }
          throw netErr;
        }
        stopPoll();
        if (!res?.ok || !res.modelEntry) throw new Error("Could not install " + MODEL_LABEL + ".");
        await setModelInMagpie(res.modelEntry);
        await syncRegisteredFromMagpie();
      }
    } catch (e) {
      errorText = e instanceof Error ? e.message : String(e);
    } finally {
      stopPoll();
      busy = false;
      render();
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(postSize).observe(document.body);
  }
  callBridge("hello", {}).then(applyTheme).catch(() => {});
  void refresh();
})();`;
}

const PANEL_JS = buildPanelJs();

/** Handles one HTTP request to the loopback local model panel service. */
export async function handleModelPanelRequest(coordinator, req, { token, port }) {
  const own = `http://127.0.0.1:${port}`;
  const owns = [own, `http://localhost:${port}`];
  const plain = {
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  };
  const cors = {
    ...plain,
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, x-gray-panel",
    "access-control-allow-methods": "GET, POST",
  };
  const answer = (status, body, headers = {}) => ({ status, headers: { ...cors, ...headers }, body });
  const json = (status, value) => answer(status, JSON.stringify(value), { "content-type": "application/json; charset=utf-8" });

  if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
    return answer(403, "Not this service's address.");
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== "null" && !owns.includes(origin)) {
    return answer(403, "Only the plugin's panel asks this service.");
  }
  const path = new URL(req.url, own).pathname;
  if (req.method === "OPTIONS") return answer(204, "");

  if (req.method === "GET" && path === "/") {
    const self = `'self' ${owns.join(" ")}`;
    // Never send Access-Control-Allow-Origin on the HTML document holding the per-run token.
    return {
      status: 200,
      headers: {
        ...plain,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src ${self}; style-src 'unsafe-inline'; connect-src ${self}; base-uri 'none'; form-action 'none'`,
      },
      body: panelHtml(token),
    };
  }
  if (req.method === "GET" && path === "/app.js") {
    return answer(200, PANEL_JS, { "content-type": "text/javascript; charset=utf-8" });
  }

  if (!path.startsWith("/api/")) return answer(404, "Not found.");
  if (req.headers["x-gray-panel"] !== token) return json(403, { errors: ["Open this panel from Magpie."] });

  if (req.method === "GET" && path === "/api/model") {
    if (!coordinator) return json(501, { errors: [`${MODEL_LABEL} coordinator is not available.`] });
    const state = coordinator.state().state === "installing" ? coordinator.state() : await coordinator.refresh();
    return json(200, { modelPrivacy: state });
  }
  if (req.method === "POST" && path === "/api/model/install") {
    if (!coordinator) return json(501, { errors: [`${MODEL_LABEL} coordinator is not available.`] });
    let body = {};
    if (req.body && req.body.trim()) {
      try {
        body = JSON.parse(req.body);
      } catch {
        return json(400, { errors: ["The request must be JSON."] });
      }
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return json(400, { errors: ["The request body must be a JSON object."] });
    }
    if (body.force !== undefined && typeof body.force !== "boolean") {
      return json(400, { errors: ["force must be a boolean."] });
    }
    const out = await coordinator.install({ force: body.force === true });
    if (out.ok) return json(200, out);
    return json(out.conflict ? 409 : 500, { errors: out.errors, conflict: out.conflict === true, state: out.state });
  }
  return json(404, { errors: ["Not found."] });
}

/** Runs the loopback local model panel service on 127.0.0.1:`port` (unref'd so it never keeps processes alive). */
export function startModelPanelService({ port = DEFAULT_MODEL_PANEL_PORT, getCoordinator }) {
  const token = randomBytes(16).toString("hex");
  let timer = null;
  let stopped = false;
  const server = createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY) {
        res.writeHead(413, { "x-content-type-options": "nosniff" }).end();
        req.destroy();
      } else {
        chunks.push(buf);
      }
    });
    req.on("end", async () => {
      if (res.headersSent) return;
      try {
        const body = Buffer.concat(chunks).toString("utf8");
        const out = await handleModelPanelRequest(
          getCoordinator(),
          { method: req.method, url: req.url, headers: req.headers, body },
          { token, port },
        );
        res.writeHead(out.status, out.headers).end(out.body);
      } catch {
        res.writeHead(500, { "x-content-type-options": "nosniff" }).end();
      }
    });
  });
  server.on("error", () => {
    if (stopped) return;
    timer = setTimeout(listen, 2000);
    timer.unref?.();
  });
  const listen = () => {
    if (!stopped) server.listen(port, "127.0.0.1");
  };
  listen();
  server.unref();
  return {
    port,
    token,
    stop() {
      stopped = true;
      clearTimeout(timer);
      server.close();
    },
  };
}
