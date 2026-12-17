import type { RouteDefinition } from "./types";

/**
 * A tiny path router: literal segments plus `:name` captures.
 *
 * Hand-rolled instead of pulling in a framework: the API has a dozen routes,
 * and a dependency here would land in the packaged backend's review for no
 * behavior this file does not already cover.
 */

export interface RouteMatch {
  route: RouteDefinition;
  params: Record<string, string>;
}

/** Percent-decode one segment; a malformed escape keeps the raw text. */
function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Find the route for `method` + pathname. When two patterns of the same depth
 * both match, the one with more literal segments wins, so the caller's order in
 * the table does not matter.
 */
export function matchRoute(
  routes: readonly RouteDefinition[],
  method: string,
  pathname: string,
): RouteMatch | null {
  const segments = splitPath(pathname);
  if (segments === null) return null;

  let best: RouteMatch | null = null;
  let bestScore = -1;
  for (const route of routes) {
    if (route.method !== method) continue;
    const pattern = splitPath(route.pattern);
    if (pattern === null || pattern.length !== segments.length) continue;

    const params: Record<string, string> = {};
    let literalScore = 0;
    let matched = true;
    for (let index = 0; index < pattern.length; index += 1) {
      const expected = pattern[index] as string;
      const actual = segments[index] as string;
      if (expected.startsWith(":")) {
        if (actual.length === 0) {
          matched = false;
          break;
        }
        params[expected.slice(1)] = decodeSegment(actual);
      } else if (expected === actual) {
        literalScore += 1;
      } else {
        matched = false;
        break;
      }
    }
    if (!matched || literalScore <= bestScore) continue;
    best = { route, params };
    bestScore = literalScore;
  }
  return best;
}

/** True when the method is one the server answers at all (405 otherwise). */
export function isKnownMethod(method: string): boolean {
  return (
    method === "GET" ||
    method === "POST" ||
    method === "PUT" ||
    method === "PATCH" ||
    method === "DELETE"
  );
}

/**
 * Split a path into raw segments. `null` for anything that is not a rooted path
 * (a request target such as `*` or an absolute-form URL).
 */
export function splitPath(path: string): string[] | null {
  if (!path.startsWith("/")) return null;
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const body = trimmed.slice(1);
  return body.length === 0 ? [] : body.split("/");
}
