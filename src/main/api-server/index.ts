import { API_SERVER_API_VERSION } from "@shared/constants/api-server";
import type {
  ApiServerConfigPatch,
  ApiServerState,
  ApiServerStatus,
} from "@shared/types";
import { getApiServerPath } from "../data-dir";
import { getClipboard } from "../platform";
import type { CallContext, Handler, Subscriber } from "../rpc/types";
import {
  generateApiToken,
  loadApiServerConfig,
  resolveApiListen,
  saveApiServerConfig,
  tokenHint,
  type ApiServerConfig,
} from "./config";
import { startApiServer, type ApiServerHandle } from "./server";
import type { ChannelInvoker } from "./types";

/**
 * Lifecycle of the local HTTP API server: the config file in memory, the
 * running listener, and the state the Settings card renders.
 *
 * Runs in the **desktop main process** in both modes (local and remote shell):
 * the server has to be reachable from the mini-app iframe, which is a page on
 * this machine's loopback, and the remote shell already knows how to reach the
 * data folder — through the gRPC client it is handed as `invoke`.
 *
 * Every switch (enable, listen address, token rotation) is applied immediately
 * by restarting the listener; nothing here ever throws into startup.
 */

interface Host {
  invoke: ChannelInvoker;
  appVersion: string;
}

let host: Host | null = null;
let config: ApiServerConfig | null = null;
let handle: ApiServerHandle | null = null;
let lastError: string | null = null;
/** Serializes start/stop so two quick toggles cannot leave two listeners. */
let operations: Promise<void> = Promise.resolve();

function currentConfig(): ApiServerConfig {
  if (config === null) config = loadApiServerConfig();
  return config;
}

function enqueue(work: () => Promise<void>): Promise<void> {
  const next = operations.then(work, work);
  operations = next.catch(() => undefined);
  return next;
}

async function stopListener(): Promise<void> {
  const running = handle;
  handle = null;
  if (running === null) return;
  try {
    await running.close();
    console.log(`[api] stopped (${running.address})`);
  } catch (error) {
    console.error(
      "[api] failed to close the listener:",
      error instanceof Error ? error.message : error,
    );
  }
}

async function apply(): Promise<void> {
  await stopListener();
  lastError = null;
  const cfg = currentConfig();
  if (!cfg.enabled) return;
  if (cfg.token === null) {
    lastError = "No API token is configured. Generate one to start the server.";
    return;
  }
  if (host === null) {
    lastError = "The API server is not ready yet.";
    return;
  }
  try {
    handle = await startApiServer({
      listen: cfg.listen,
      token: cfg.token,
      invoke: host.invoke,
      appVersion: host.appVersion,
      apiVersion: API_SERVER_API_VERSION,
    });
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    console.error(`[api] failed to listen on ${cfg.listen}:`, lastError);
  }
}

/**
 * Hand the server what it needs to reach the data folder and run its
 * `appVersion`; starts listening right away if the config says enabled.
 * Called once by each desktop bootstrap (local mode: the in-process channel
 * map; remote shell: the gRPC client).
 */
export async function installApiServer(next: Host): Promise<void> {
  host = next;
  if (!currentConfig().enabled) return;
  await enqueue(apply);
}

/** Stop the listener (app quit). Safe to call when it was never started. */
export async function shutdownApiServer(): Promise<void> {
  await enqueue(stopListener);
}

/**
 * The `http://host:port` a client should call. A wildcard bind (`0.0.0.0`,
 * `[::]`) is advertised as loopback: a browser or mini app on this machine
 * reaches the same listener there.
 */
export function advertisedOrigin(address: string): string {
  const index = address.lastIndexOf(":");
  const rawHost = address.slice(0, index);
  const port = address.slice(index + 1);
  const bare = rawHost.replace(/^\[|\]$/g, "");
  const hostName = bare === "0.0.0.0" || bare === "::" ? "127.0.0.1" : rawHost;
  return `http://${hostName}:${port}`;
}

export function getApiServerState(): ApiServerState {
  const cfg = currentConfig();
  let status: ApiServerStatus;
  if (handle !== null) status = "listening";
  else if (!cfg.enabled && lastError === null) status = "disabled";
  else status = "error";
  const address = handle?.address ?? null;
  return {
    enabled: cfg.enabled,
    listen: cfg.listen,
    status,
    address,
    origin: address === null ? null : advertisedOrigin(address),
    error: status === "error" ? (lastError ?? "Not started.") : null,
    tokenHint: tokenHint(cfg.token),
    configPath: getApiServerPath(),
  };
}

/**
 * Apply a config patch and restart the listener. Throws (a readable message the
 * Settings card shows) for an invalid listen address; nothing is saved then.
 */
export async function setApiServerConfig(
  patch: ApiServerConfigPatch,
): Promise<ApiServerState> {
  const cfg = currentConfig();
  const next: ApiServerConfig = { ...cfg };
  if (patch.listen !== undefined) {
    if (typeof patch.listen !== "string") {
      throw new Error("listen must be a string.");
    }
    next.listen = resolveApiListen(patch.listen);
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") {
      throw new Error("enabled must be a boolean.");
    }
    next.enabled = patch.enabled;
    // First enable generates the token, so "turn it on, then copy the token"
    // is one step instead of two.
    if (patch.enabled && next.token === null) next.token = generateApiToken();
  }
  saveApiServerConfig(next);
  config = next;
  await enqueue(apply);
  return getApiServerState();
}

/** Copy the bearer token to the OS clipboard (the token never hits the page). */
export async function copyApiServerToken(): Promise<boolean> {
  const token = currentConfig().token;
  if (token === null) throw new Error("No API token is configured.");
  getClipboard().writeText(token);
  return true;
}

/**
 * Replace the token and restart. Every script and mini app holding the old one
 * stops working — the Settings card asks for confirmation before calling this.
 */
export async function regenerateApiServerToken(): Promise<ApiServerState> {
  const cfg = currentConfig();
  const next: ApiServerConfig = { ...cfg, token: generateApiToken() };
  saveApiServerConfig(next);
  config = next;
  await enqueue(apply);
  return getApiServerState();
}

/**
 * Dispatch an HTTP request straight into the in-process channel table (local
 * mode). The subscriber is inert: no HTTP route touches a point-to-point event
 * channel, and an accidental use must not reach a window.
 */
export function createLocalInvoker(
  handlers: Map<string, Handler>,
): ChannelInvoker {
  const subscriber: Subscriber = {
    id: "http-api",
    alive: true,
    send: () => {
      // The API answers over its own response, never a pushed event.
    },
    onClose: () => () => {
      // Nothing registered.
    },
  };
  return async (channel, args) => {
    const handler = handlers.get(channel);
    if (handler === undefined) {
      throw new Error(`Unknown channel "${channel}".`);
    }
    const ctx: CallContext = { subscriber };
    return await handler(ctx, ...args);
  };
}

/**
 * What a mini app needs to call the API: its origin and the bearer token, or
 * `null` while the server is not listening. The renderer pastes both into the
 * iframe URL's fragment (`location.hash`), which never reaches the mini app's
 * own server.
 */
export function getApiServerBridge(): { origin: string; token: string } | null {
  const cfg = currentConfig();
  if (handle === null || cfg.token === null) return null;
  return { origin: advertisedOrigin(handle.address), token: cfg.token };
}
