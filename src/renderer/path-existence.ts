/**
 * Renderer-side cache of "does this path exist on disk?" for message path
 * links (main resolves `~/…` against the host that owns the file).
 *
 * A path in rendered text only becomes a link once main confirms it exists
 * (`files:existingPaths`), so nothing that is not a real file/folder gets link
 * styling. Candidates are probed in coalesced batches (every candidate found
 * during one render burst goes out in a single IPC call) and the answer is
 * cached for the session: re-rendering a thread or switching modules never
 * re-probes the same path, and a known path renders its link immediately.
 *
 * A failed probe is deliberately **not** cached: the path stays plain for now
 * (unknown = not a link) and a later mount may retry.
 */

/** Paths in flight or resolved; `true` = exists on disk, `false` = missing. */
const known = new Map<string, boolean>();
const pending = new Set<string>();
const watchers = new Map<string, Set<() => void>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** Most paths sent to main in one probe call (the rest go in the next batch). */
const MAX_BATCH = 200;

/** Cached answer for `path`, or `undefined` while unknown. */
export function getKnownPathExistence(path: string): boolean | undefined {
  return known.get(path);
}

/** Subscribe to the answer for one path (usable as `useSyncExternalStore`). */
export function subscribePathExistence(
  path: string,
  listener: () => void,
): () => void {
  let set = watchers.get(path);
  if (set === undefined) {
    set = new Set();
    watchers.set(path, set);
  }
  set.add(listener);
  return () => {
    const current = watchers.get(path);
    if (current === undefined) return;
    current.delete(listener);
    if (current.size === 0) watchers.delete(path);
  };
}

/** Queue one path to be probed (no-op when already known or queued). */
export function requestPathExistence(path: string): void {
  if (known.has(path) || pending.has(path)) return;
  pending.add(path);
  scheduleFlush();
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushExistence();
  }, 0);
}

async function flushExistence(): Promise<void> {
  if (pending.size === 0) return;
  const batch = [...pending].slice(0, MAX_BATCH);
  for (const path of batch) pending.delete(path);
  if (pending.size > 0) scheduleFlush();
  let existing: unknown;
  try {
    existing = await imb.files.existingPaths(batch);
  } catch (err) {
    // Unknown, not missing: leave the paths plain and allow a later retry.
    console.error("[path-existence]", err instanceof Error ? err.message : err);
    return;
  }
  const found = new Set(
    Array.isArray(existing)
      ? existing.filter((value): value is string => typeof value === "string")
      : [],
  );
  for (const path of batch) {
    known.set(path, found.has(path));
    notify(path);
  }
}

function notify(path: string): void {
  const set = watchers.get(path);
  if (set === undefined) return;
  for (const listener of [...set]) listener();
}
