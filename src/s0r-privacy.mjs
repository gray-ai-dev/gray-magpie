// Coordinates Gray S0R Small registration in Magpie's Settings → Privacy → Local model
// menu and enforces the local Gray client (~/.gray-local) conflict guard:
// when local Gray is running with privacy active, S0R in Magpie is deferred by default.

import { discoverLocalGray } from "../local.mjs";
import {
  defaultPluginModelDir,
  downloadS0rModel,
  ensureOrtRuntime,
  findInstalledS0r,
} from "./s0r-model.mjs";
import { MAGPIE_FLOOR, defaultPluginCacheDir } from "./s0r-scanner.mjs";

export const S0R_MODEL_ID = "s0r-small";
export const S0R_MODEL_NAME = "Gray S0R Small";
export const S0R_DEFAULT_MIN_SCORE = MAGPIE_FLOOR;

export function hasRegisteredS0rModel(pluginOptions) {
  const models = pluginOptions?.models;
  return Array.isArray(models) && models.some((m) => m && typeof m === "object" && m.id === S0R_MODEL_ID);
}

export function createS0rCoordinator({
  dataDir,
  rawOptions = {},
  cacheDir = defaultPluginCacheDir(),
  discoverLocal = discoverLocalGray,
  findInstalled = findInstalledS0r,
  downloadModel = downloadS0rModel,
  ensureRuntime = ensureOrtRuntime,
} = {}) {
  const pluginModelDir = defaultPluginModelDir(cacheDir);
  const registeredInMagpie = hasRegisteredS0rModel(rawOptions);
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
              "Gray on-device privacy is active; Gray S0R in Magpie is skipped to avoid running two models. Pause Gray or pass force: true.",
            ],
            state: before,
          };
        }

        downloading = true;
        progress = null;

        let installed = findInstalled({ grayLocalDataDir: dataDir, pluginModelDir });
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
            weightsDir: downloaded.weightsDir,
            revision: downloaded.commitSha,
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
              "Gray on-device privacy became active during download; Gray S0R registration in Magpie was skipped to avoid running two models.",
            ],
            state,
          };
        }
        if (!installed.weightsDir) {
          throw new Error("Gray S0R weights were not found on disk after installation");
        }
        const modelEntry = {
          id: S0R_MODEL_ID,
          name: S0R_MODEL_NAME,
          path: installed.weightsDir,
          ...(installed.revision ? { revision: installed.revision } : {}),
          minScore: S0R_DEFAULT_MIN_SCORE,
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
