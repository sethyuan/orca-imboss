import {
  API_SERVER_FRAGMENT_ORIGIN_KEY,
  API_SERVER_FRAGMENT_TOKEN_KEY,
} from "./constants/api-server";

/**
 * The contract between the app and a mini app about the local HTTP API.
 *
 * The host appends the API's origin and bearer token to a mini app's entry URL as
 * a **fragment** (`#imb-api=…&imb-token=…`). A fragment is never sent to the
 * mini app's own web server, so the secret cannot end up in that server's
 * request logs the way a query string could; the page reads it once with
 * `readApiFragment(location.hash)`.
 */

export interface ApiBridge {
  /** `http://host:port` of the running listener. */
  origin: string;
  /** Bearer token for `Authorization: Bearer …`. */
  token: string;
}

/** Append the API bridge to `entry`'s fragment, keeping any hash params it had. */
export function withApiFragment(
  entry: string,
  bridge: ApiBridge | null,
): string {
  if (bridge === null) return entry;
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return entry;
  }
  const params = new URLSearchParams(url.hash.replace(/^#/, ""));
  params.set(API_SERVER_FRAGMENT_ORIGIN_KEY, bridge.origin);
  params.set(API_SERVER_FRAGMENT_TOKEN_KEY, bridge.token);
  url.hash = params.toString();
  return url.toString();
}

/**
 * Read the API bridge out of a location hash (`location.hash` or `location.href`).
 * Returns `null` when either half is missing, so a mini app degrades to "no AI
 * features" instead of authenticating with an empty token.
 */
export function readApiFragment(hash: string): ApiBridge | null {
  const raw = hash.includes("#") ? hash.slice(hash.indexOf("#") + 1) : hash;
  if (raw.length === 0) return null;
  const params = new URLSearchParams(raw);
  const origin = params.get(API_SERVER_FRAGMENT_ORIGIN_KEY)?.trim() ?? "";
  const token = params.get(API_SERVER_FRAGMENT_TOKEN_KEY)?.trim() ?? "";
  if (origin.length === 0 || token.length === 0) return null;
  return { origin, token };
}
