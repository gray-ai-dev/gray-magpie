// Coordinates Gray privacy model registration in Magpie's
// Settings → Privacy → Local model menu and enforces the local Gray client
// (~/.gray-client / ~/.gray-local) conflict guard: when local Gray is running with privacy
// active, Magpie-side registration is deferred by default.

import { discoverLocalGray } from "../local.mjs";
import {
  MODEL_DISPLAY_NAME,
  MODEL_LABEL,
  MODEL_VERSION,
  formatModelLabel,
} from "./model-config.mjs";
import { MAGPIE_FLOOR, defaultPluginCacheDir } from "./model-scanner.mjs";
import {
  defaultPluginModelDir,
  downloadModel as defaultDownloadModel,
  ensureOrtRuntime,
  findInstalledModel,
} from "./model-store.mjs";

export const MODEL_ENTRY_ID = "gray-model";
export const MODEL_DEFAULT_MIN_SCORE = MAGPIE_FLOOR;

export function isRegisteredModelEntry(entry) {
  return Boolean(entry && typeof entry === "object" && entry.id === MODEL_ENTRY_ID);
}

export function hasRegisteredLocalModel(pluginOptions) {
  const models = pluginOptions?.models;
  return Array.isArray(models) && models.some(isRegisteredModelEntry);
}

export function createModelCoordinator({
  dataDir,
  rawOptions = {},
  cacheDir = defaultPluginCacheDir(),
  discoverLocal = discoverLocalGray,
  findInstalled = findInstalledModel,
  downloadModel = defaultDownloadModel,
  ensureRuntime = ensureOrtRuntime,
} = {}) {
  const pluginModelDir = defaultPluginModelDir(cacheDir);
  const registeredInMagpie = hasRegisteredLocalModel(rawOptions);
  let localClientActive = false;
  let downloading = false;
  let progress = null;
  let activeInstall = null;

  const currentState = () => {
    const state = downloading
      ? "installing"
      : localClientActive && registeredInMagpie
        ? "conflict"
        : registeredInMagpie
          ? "active"
          : localClientActive
            ? "deferred"
            : "inactive";
    return progress ? { state, progress } : { state };
  };

  async function refresh() {
    const probed = await discoverLocal({ dataDir });
    localClientActive = Boolean(probed?.running && probed?.privacyEnabled !== false);
    return currentState();
  }

  async function install({ force = false } = {}) {
    if (activeInstall) return activeInstall;
    activeInstall = (async () => {
      try {
        const before = await refresh();
        if (localClientActive && !force) {
          return {
            ok: false,
            conflict: true,
            errors: [
              `Gray on-device privacy is active; ${MODEL_LABEL} in Magpie is skipped to avoid running two models. Pause Gray or pass force: true.`,
            ],
            state: before,
          };
        }

        downloading = true;
        progress = null;

        let installed = findInstalled({ grayLocalDataDir: dataDir, pluginModelDir, cacheDir });
        if (!installed.installed) {
          const downloaded = await downloadModel({
            modelDir: pluginModelDir,
            onProgress: (p) => {
              progress = p;
            },
          });
          installed = {
            installed: true,
            source: "plugin",
            rootDir: downloaded.rootDir || installed?.rootDir || pluginModelDir,
            weightsDir: downloaded.weightsDir,
            revision: downloaded.commitSha,
            displayName: downloaded.manifest?.displayName || MODEL_DISPLAY_NAME,
            version: downloaded.manifest?.version || MODEL_VERSION,
          };
        }

        progress = { file: "onnxruntime-node", done: 0, total: 0 };
        await ensureRuntime({ cacheDir });

        downloading = false;
        progress = null;
        // Re-check local Gray right before registration in case it started during download.
        const state = await refresh();
        if (localClientActive && !force) {
          return {
            ok: false,
            conflict: true,
            errors: [
              `Gray on-device privacy became active during download; ${MODEL_LABEL} registration in Magpie was skipped to avoid running two models.`,
            ],
            state,
          };
        }
        if (!installed.weightsDir) {
          throw new Error(`${MODEL_LABEL} weights were not found on disk after installation`);
        }
        const modelEntry = {
          id: MODEL_ENTRY_ID,
          name: formatModelLabel({
            displayName: installed.displayName,
            version: installed.version,
            source: installed.source,
          }),
          // Persist the stable root dir (e.g. ~/.gray-client/model) rather than an ephemeral
          // releases/<id> subdir that Gray App may prune after future model upgrades.
          path: installed.rootDir || installed.weightsDir,
          ...(installed.revision ? { revision: installed.revision } : {}),
          minScore: MODEL_DEFAULT_MIN_SCORE,
        };
        return { ok: true, modelEntry, state };
      } catch (err) {
        downloading = false;
        progress = null;
        return { ok: false, errors: [String(err?.message || err)], state: currentState() };
      } finally {
        activeInstall = null;
      }
    })();
    return activeInstall;
  }

  return {
    state: currentState,
    refresh,
    install,
  };
}
