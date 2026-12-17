/**
 * HTTP API server — renderer-facing state.
 *
 * The token itself never travels to the renderer: `getState` returns a masked
 * hint and the copy/reveal actions run in main (mirroring provider API keys).
 */

export type ApiServerStatus = "disabled" | "listening" | "error";

/** Snapshot returned by `apiServer:getState` and after every mutation. */
export interface ApiServerState {
  enabled: boolean;
  /** Configured `host:port` (what the user typed, e.g. `127.0.0.1:47811`). */
  listen: string;
  status: ApiServerStatus;
  /**
   * Address actually bound while listening (`host:port`; the real port when the
   * configuration asked for `:0`), otherwise `null`.
   */
  address: string | null;
  /** Origin a client should call (`http://127.0.0.1:47811`), while listening. */
  origin: string | null;
  /** Why the last start failed, when `status === "error"`. */
  error: string | null;
  /** Masked token hint (last characters), `null` when no token is stored. */
  tokenHint: string | null;
  /** Absolute path of the config file, shown so the user can find it. */
  configPath: string;
}

/** Patch accepted by `apiServer:setConfig`. */
export interface ApiServerConfigPatch {
  enabled?: boolean;
  listen?: string;
}

/** Where a mini app calls the API, and with what (from `apiServer:bridge`). */
export interface ApiServerBridge {
  /** `http://host:port` of the running listener. */
  origin: string;
  /** Bearer token to send as `Authorization`. */
  token: string;
}
