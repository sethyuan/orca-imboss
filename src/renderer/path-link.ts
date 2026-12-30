/**
 * "Open this path" requests raised by path links in rendered messages.
 *
 * `Markdown` (and every message view that uses it) only emits the click; the
 * single owner of the reader / image viewer / folder-or-reveal dispatch is
 * `components/path-link-host`, mounted once in `App`. The click target's rect
 * travels along so the overlay can FLIP out of the link, exactly like an
 * attachment chip.
 *
 * Module-level state (not the app store): a request is a one-shot UI intent
 * carrying a DOM element, and nothing outside the host needs a snapshot of it.
 */

export interface PathLinkRequest {
  /** Monotonic id: the host ignores a request it has already handled. */
  id: number;
  path: string;
  /** The clicked button (FLIP origin); `null` when it is already detached. */
  origin: { el: HTMLElement; rect: DOMRect } | null;
}

let current: PathLinkRequest | null = null;
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function subscribePathLinks(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Current request (`null` once the host consumed it). Stable reference. */
export function getPathLinkRequest(): PathLinkRequest | null {
  return current;
}

/** Ask the host to open one absolute path; no-op for a blank / non-string path. */
export function openPathLink(path: string, el?: HTMLElement | null): void {
  if (typeof path !== "string" || path.length === 0) return;
  current = {
    id: nextId,
    path,
    origin:
      el !== null && el !== undefined && el.isConnected
        ? { el, rect: el.getBoundingClientRect() }
        : null,
  };
  nextId += 1;
  emit();
}

/** Drop a consumed request (only when it is still the current one). */
export function clearPathLink(id: number): void {
  if (current === null || current.id !== id) return;
  current = null;
  emit();
}
