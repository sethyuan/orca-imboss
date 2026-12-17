import type { ApiServerConfigPatch } from "@shared/types";
import { ipcMain } from "electron";
import {
  copyApiServerToken,
  getApiServerBridge,
  getApiServerState,
  regenerateApiServerToken,
  setApiServerConfig,
} from "../api-server";

/**
 * Settings › Integrations card for the local HTTP API server.
 *
 * Desktop-only channels (`ipcMain.handle`, registered in this process in both
 * modes) on purpose: the listener runs in the desktop main process, so the
 * headless backend must not answer for it — unlike the tables served through
 * `registerRemoteHandlers`, which the remote shell proxies to the backend.
 */
export function registerApiServerHandlers(): void {
  ipcMain.handle("apiServer:getState", () => getApiServerState());

  ipcMain.handle("apiServer:setConfig", (_event, patch: unknown) =>
    setApiServerConfig(assertPatch(patch)),
  );

  ipcMain.handle("apiServer:copyToken", () => copyApiServerToken());

  ipcMain.handle("apiServer:regenerateToken", () => regenerateApiServerToken());

  // Only called by the host renderer, to put the fragment on a mini app's iframe
  // URL (the token has to reach that URL one way or another).
  ipcMain.handle("apiServer:bridge", () => getApiServerBridge());
}

function assertPatch(value: unknown): ApiServerConfigPatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("patch must be an object.");
  }
  const record = value as Record<string, unknown>;
  const patch: ApiServerConfigPatch = {};
  if (record["enabled"] !== undefined) {
    if (typeof record["enabled"] !== "boolean") {
      throw new Error("enabled must be a boolean.");
    }
    patch.enabled = record["enabled"];
  }
  if (record["listen"] !== undefined) {
    if (typeof record["listen"] !== "string") {
      throw new Error("listen must be a string.");
    }
    patch.listen = record["listen"];
  }
  return patch;
}
