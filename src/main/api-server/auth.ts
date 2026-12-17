import { timingSafeEqual } from "node:crypto";

/**
 * Bearer-token comparison shared by the two inbound surfaces (the headless
 * backend's gRPC methods and the local HTTP API server).
 *
 * The comparison is constant-time and length-flat: a length difference must not
 * short-circuit the work, so a caller cannot measure how many characters of the
 * token were right.
 */

/** Constant-time string equality (length differences leak nothing useful). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) {
    // Still compare something of the same length so the timing stays flat.
    const padded = Buffer.alloc(left.length);
    right.copy(padded);
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    timingSafeEqual(left, padded);
    return false;
  }
  return timingSafeEqual(left, right);
}

/**
 * The token from an `Authorization` header, or `null` when the header is absent
 * or is not a bearer credential. Header values arrive as `string | string[]`
 * from Node; anything unexpected is treated as "no credential".
 */
export function bearerToken(
  header: string | string[] | undefined,
): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < 8) return null;
  if (trimmed.slice(0, 7).toLowerCase() !== "bearer ") return null;
  const token = trimmed.slice(7).trim();
  return token.length > 0 ? token : null;
}

/** True when `presented` equals the configured token. */
export function tokenMatches(
  presented: string | null,
  expected: string,
): boolean {
  if (presented === null) return false;
  // Compare the full header form, exactly like the gRPC surface does.
  return safeEqual(`Bearer ${presented}`, `Bearer ${expected}`);
}
