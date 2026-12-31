import { expandHomePath, MAX_PATH_TEXT_LENGTH } from "@shared/path-links";
import { homedir } from "os";
import { isAbsolute } from "path";

/**
 * Resolve a path string a message path link carries to an on-disk path on the
 * host that serves it: an absolute path is kept as is, a `~/…` path is expanded
 * against that host's current user home. On Windows `~/…` is not recognised
 * (`null`), matching the splitter's documented POSIX-only `~` support.
 *
 * Returns `null` for anything else (relative, empty, oversized, NUL) so callers
 * keep refusing it.
 */
export function resolveMessagePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_PATH_TEXT_LENGTH) return null;
  if (value.includes("\0")) return null;
  if (value.startsWith("~/")) {
    if (process.platform === "win32") return null;
    return expandHomePath(value, homedir());
  }
  return isAbsolute(value) ? value : null;
}
