import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  API_SERVER_DEFAULT_LISTEN,
  API_SERVER_MIN_TOKEN_LENGTH,
} from "@shared/constants/api-server";
import { getApiServerPath } from "../data-dir";

/**
 * Configuration of the local HTTP API server (`~/.imboss/api-server.json`, 0600).
 *
 * Deliberately **not** in the `settings` table: `pnpm db:export` dumps that table
 * to CSV, and the bearer token must never leave the data folder through an
 * export (the IM integration secrets live in their own file for the same
 * reason).
 *
 * Reads never throw: a missing or corrupt file degrades to the default (disabled,
 * loopback) so a bad edit cannot brick the app's startup. A token that is
 * present but unusable is dropped rather than silently replaced — rotating a
 * token behind the user's back would lock out every script using it.
 */

export interface ApiServerConfig {
  enabled: boolean;
  /** `host:port` to bind; the default is loopback only. */
  listen: string;
  /** Bearer token every request must present, `null` when none is stored. */
  token: string | null;
}

export class ApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiConfigError";
  }
}

export function defaultApiServerConfig(): ApiServerConfig {
  return { enabled: false, listen: API_SERVER_DEFAULT_LISTEN, token: null };
}

/** A fresh 32-byte token, hex encoded (64 characters). */
export function generateApiToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Normalize and validate a bind address.
 *
 * Accepts `localhost`, an IPv4 literal (including `0.0.0.0`) or a bracketed IPv6
 * literal, plus a port in 0-65535 (`0` asks the OS for a free port). Hostnames
 * other than `localhost` are refused: binding a name resolves differently per
 * machine and would silently expose something other than what the user read.
 */
export function resolveApiListen(raw: string): string {
  const value = raw.trim();
  if (value.length === 0) {
    throw new ApiConfigError("Listen address is empty.");
  }
  const v6 = /^\[([0-9a-fA-F:.]+)\]:(\d+)$/.exec(value);
  const v4 = /^([0-9a-zA-Z.\-]+):(\d+)$/.exec(value);
  const match = v6 ?? v4;
  if (!match) {
    throw new ApiConfigError(
      `Listen address must be "host:port" (got ${JSON.stringify(raw)}).`,
    );
  }
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port > 65535 || (port < 1 && port !== 0)) {
    throw new ApiConfigError(`Port is out of range (got ${match[2]}).`);
  }
  const host = (match[1] ?? "").toLowerCase();
  if (!isBindableHost(host)) {
    throw new ApiConfigError(
      `Host must be localhost, an IP address or 0.0.0.0 (got ${JSON.stringify(match[1] ?? "")}).`,
    );
  }
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * Split a validated `host:port` into the parts `net.Server.listen` needs.
 *
 * A string target must never be handed to `listen()` directly: Node reads a bare
 * string as a pipe/socket path, not as `host:port`.
 */
export function splitApiListen(address: string): {
  host: string;
  port: number;
} {
  const index = address.lastIndexOf(":");
  const host = address.slice(0, index).replace(/^\[|\]$/g, "");
  return { host, port: Number(address.slice(index + 1)) };
}

function isBindableHost(host: string): boolean {
  if (host === "localhost") return true;
  if (host.includes(":")) {
    return /^[0-9a-f:.]+$/.test(host);
  }
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every(
    (part) =>
      /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255,
  );
}

/** Validate a presented token; throws an actionable message. */
export function validateApiToken(raw: string, what = "API token"): string {
  const token = raw.trim();
  if (token.length < API_SERVER_MIN_TOKEN_LENGTH) {
    throw new ApiConfigError(
      `${what} must be at least ${API_SERVER_MIN_TOKEN_LENGTH} characters.`,
    );
  }
  if (/[\u0000-\u0020\u007f]/.test(token)) {
    throw new ApiConfigError(
      `${what} must not contain spaces or control characters.`,
    );
  }
  return token;
}

/** Masked hint shown in Settings (the last 4 characters), `null` when absent. */
export function tokenHint(token: string | null): string | null {
  if (token === null || token.length === 0) return null;
  const tail = token.slice(-4);
  return `••••••••${tail}`;
}

/** Load + validate the config file; never throws (falls back to defaults). */
export function loadApiServerConfig(
  path = getApiServerPath(),
): ApiServerConfig {
  if (!existsSync(path)) return defaultApiServerConfig();

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.error(
      `[api] ignoring unreadable ${path}:`,
      error instanceof Error ? error.message : error,
    );
    return defaultApiServerConfig();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error(`[api] ignoring ${path}: not a JSON object`);
    return defaultApiServerConfig();
  }
  const record = parsed as Record<string, unknown>;

  let listen = API_SERVER_DEFAULT_LISTEN;
  const rawListen = record["listen"];
  if (rawListen !== undefined) {
    try {
      listen = resolveApiListen(
        typeof rawListen === "string" ? rawListen : String(rawListen),
      );
    } catch (error) {
      console.error(
        `[api] ignoring stored listen address:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  let token: string | null = null;
  const rawToken = record["token"];
  if (typeof rawToken === "string" && rawToken.trim().length > 0) {
    try {
      token = validateApiToken(rawToken);
    } catch (error) {
      console.error(
        `[api] ignoring stored token:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  return { enabled: record["enabled"] === true, listen, token };
}

/** Persist the config atomically (temp file + rename), owner-only on POSIX. */
export function saveApiServerConfig(
  config: ApiServerConfig,
  path = getApiServerPath(),
): void {
  const body: Record<string, unknown> = {
    enabled: config.enabled,
    listen: config.listen,
  };
  if (config.token !== null) body["token"] = config.token;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, path);
  if (process.platform !== "win32") {
    try {
      chmodSync(path, 0o600);
    } catch {
      // Best-effort hardening only (mirrors `integrations/store.ts`).
    }
  }
}
