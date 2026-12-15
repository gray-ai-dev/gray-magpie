// Single source of truth loader for `model.config.json`.
// Pure Node built-ins only (zero npm dependencies).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const MODEL_CONFIG_PATH = fileURLToPath(new URL("../model.config.json", import.meta.url));

export function loadModelConfig(configPath = MODEL_CONFIG_PATH) {
  const parsed = JSON.parse(readFileSync(configPath, "utf8"));
  if (!parsed || parsed.schemaVersion !== 1) {
    throw new Error(`Invalid model.config.json schemaVersion at ${configPath}`);
  }
  if (!parsed.identity?.displayName?.trim() || !SLUG_RE.test(parsed.identity.slug ?? "")) {
    throw new Error(`Invalid identity in ${configPath}`);
  }
  if (
    !parsed.layout?.dirName?.trim()
    || !parsed.layout?.manifestFile?.trim()
    || !parsed.layout?.configFile?.trim()
    || !parsed.layout?.tokenizerFile?.trim()
    || !parsed.layout?.onnx?.dir?.trim()
    || !parsed.layout?.onnx?.ext?.trim()
  ) {
    throw new Error(`Invalid layout in ${configPath}`);
  }
  if (!parsed.defaultSource?.repo?.trim() || !parsed.defaultSource?.endpoint?.trim()) {
    throw new Error(`Invalid defaultSource in ${configPath}`);
  }
  return parsed;
}

export const MODEL_CONFIG = Object.freeze(loadModelConfig());

export const MODEL_DISPLAY_NAME = MODEL_CONFIG.identity.displayName.trim();
export const MODEL_VERSION = String(MODEL_CONFIG.identity.version ?? "").trim();
export const MODEL_SLUG = MODEL_CONFIG.identity.slug.trim();
export const MODEL_APPROX_SIZE_MB = Number(MODEL_CONFIG.identity.approximateSizeMb);

export const MODEL_LABEL = `Gray ${MODEL_DISPLAY_NAME}`;
export const MODEL_FULL_LABEL = MODEL_VERSION ? `Gray ${MODEL_DISPLAY_NAME} ${MODEL_VERSION}` : MODEL_LABEL;

export const MODEL_DIR_NAME = MODEL_CONFIG.layout.dirName.trim();
export const MODEL_ONNX_DIR = MODEL_CONFIG.layout.onnx.dir.trim();
export const MODEL_ONNX_EXT = MODEL_CONFIG.layout.onnx.ext.trim();
export const MODEL_ONNX_REL_PATH = `${MODEL_ONNX_DIR}/${MODEL_SLUG}${MODEL_ONNX_EXT}`;
export const LOCAL_TOKENIZER_FILE = MODEL_CONFIG.layout.tokenizerFile.trim();
export const LOCAL_CONFIG_FILE = MODEL_CONFIG.layout.configFile.trim();
export const MANIFEST_FILE = MODEL_CONFIG.layout.manifestFile.trim();

export const DEFAULT_MODEL_HF_REPO = MODEL_CONFIG.defaultSource.repo.trim();
export const DEFAULT_MODEL_HF_REVISION = String(MODEL_CONFIG.defaultSource.revision ?? "main").trim() || "main";
export const DEFAULT_MODEL_HF_ENDPOINT = MODEL_CONFIG.defaultSource.endpoint.trim();
export const DEFAULT_MODEL_HF_FALLBACK_ENDPOINTS = Object.freeze(
  Array.isArray(MODEL_CONFIG.defaultSource.fallbackEndpoints) ? [...MODEL_CONFIG.defaultSource.fallbackEndpoints] : [],
);
export const DEFAULT_MODEL_TOKENIZER_FILE = String(MODEL_CONFIG.defaultSource.tokenizerFile ?? LOCAL_TOKENIZER_FILE).trim() || LOCAL_TOKENIZER_FILE;
export const DEFAULT_MODEL_CONFIG_FILE = String(MODEL_CONFIG.defaultSource.configFile ?? LOCAL_CONFIG_FILE).trim() || LOCAL_CONFIG_FILE;
export const FALLBACK_MODEL_FILES = Object.freeze(
  Array.isArray(MODEL_CONFIG.defaultSource.fallbackModelFiles)
    ? [...MODEL_CONFIG.defaultSource.fallbackModelFiles]
    : [MODEL_CONFIG.defaultSource.modelFile].filter(Boolean),
);

/**
 * Format a Magpie display name for the registered local model entry.
 * Uses manifest metadata when present; avoids stamping the plugin's own version
 * onto unversioned weights reused from the Gray app.
 */
export function formatModelLabel({ displayName, version, source } = {}) {
  const name = typeof displayName === "string" && displayName.trim() ? displayName.trim() : MODEL_DISPLAY_NAME;
  const ver = typeof version === "string" && version.trim()
    ? version.trim()
    : source === "gray-client" || source === "gray-local"
      ? ""
      : MODEL_VERSION;
  return ver ? `Gray ${name} ${ver}` : `Gray ${name}`;
}
