import { statfsSync } from "node:fs";
import type { Database } from "better-sqlite3";
import { listRunningSessions } from "./agent/session-queue";
import { getDataRoot } from "./data-dir";
import { getDB } from "./db";

/**
 * Periodic compaction of the app database.
 *
 * Two things grow without bound in `~/.imboss/db/imboss.db`:
 * - the FTS5 trigram index: every insert/update/delete appends segments and
 *   the automatic merge does not keep up, so a 0.7 MB transcript can carry an
 *   11 MB index;
 * - free pages: the old-conversation sweep (`chat-retention.ts`) deletes whole
 *   chats, and with `auto_vacuum = NONE` SQLite never shrinks the file.
 *
 * A pass has to run in this order: `optimize` merges the FTS segments (into
 * free pages), `VACUUM` rewrites the file without them, and
 * `wal_checkpoint(TRUNCATE)` is what shrinks the file on disk — in WAL mode the
 * rewrite lands in the `-wal` first. Reversing the first two leaves the freed
 * pages behind again.
 *
 * Runs in-process in whichever process owns the data folder, like
 * `chat-retention.ts`: the desktop main process in local mode, the headless
 * backend in remote mode. better-sqlite3 is synchronous, so a pass blocks the
 * main thread (measured ~0.25 s for a 23 MB database, millisecond range after
 * compaction) and no other JS work can interleave with it — one "is anything
 * streaming?" check at the start is therefore enough.
 */

/** Let the launch settle; the retention sweep has done its first pass by then. */
const FIRST_DELAY_MS = 5 * 60 * 1000;
const TICK_MS = 60 * 60 * 1000;
/** After a successful pass, leave the database alone for a day. */
const MIN_RUN_INTERVAL_MS = 24 * 60 * 60 * 1000;

const FREELIST_MIN_BYTES = 8 * 1024 * 1024;
const FREELIST_MIN_RATIO = 0.2;
const FTS_MIN_BYTES = 8 * 1024 * 1024;
/**
 * FTS index bytes against message-text bytes. A freshly optimized trigram index
 * measures ~2.9× the text; this database had grown to ~14×.
 */
const FTS_MIN_RATIO = 8;
const MIN_FREE_DISK_BYTES = 200 * 1024 * 1024;
/** `VACUUM` + `optimize` hand their rewrite to the WAL before it is checkpointed. */
const DISK_SIZE_MULTIPLIER = 3;

/** The measurements a pass decides on; all byte counts are bytes, not chars. */
export interface DatabaseStats {
  pageCount: number;
  freelistCount: number;
  pageSize: number;
  /** Logical bytes in the FTS5 segment blobs (`messages_fts_data.block`). */
  ftsBytes: number;
  /** Message text bytes (`messages.content`). */
  contentBytes: number;
}

export interface MaintenanceDeps {
  stats(): DatabaseStats;
  /** Whether any agent session is streaming a run right now. */
  isBusy(): boolean;
  /** Free bytes on the data volume, or a negative number when unknown. */
  freeDiskBytes(): number;
  optimizeFts(): void;
  vacuum(): void;
  checkpoint(): void;
}

export type MaintenanceSkipReason =
  "cooldown" | "busy" | "healthy" | "low-disk";

export interface MaintenanceOutcome {
  action: "skipped" | "compacted" | "failed";
  reason?: MaintenanceSkipReason;
  beforeBytes?: number;
  afterBytes?: number;
  durationMs?: number;
}

export interface DatabaseMaintenanceTiming {
  firstDelayMs?: number;
  intervalMs?: number;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;
let intervalMs = TICK_MS;
let lastCompactedAt = Number.NEGATIVE_INFINITY;

/** Whether a database this bloated is worth a compaction pass. */
export function shouldCompact(stats: DatabaseStats): boolean {
  if (stats.pageCount <= 0 || stats.pageSize <= 0) return false;
  if (
    stats.freelistCount * stats.pageSize >= FREELIST_MIN_BYTES &&
    stats.freelistCount >= stats.pageCount * FREELIST_MIN_RATIO
  ) {
    return true;
  }
  return (
    stats.ftsBytes >= FTS_MIN_BYTES &&
    stats.ftsBytes >= stats.contentBytes * FTS_MIN_RATIO
  );
}

/**
 * Run one maintenance pass: reclaim the space when the database is bloated
 * enough, otherwise do nothing. Never throws — a failure is logged and the next
 * tick retries. `deps` and `now` are parameters (defaulting to the real
 * database, the session queue and the clock) so the rules can be exercised
 * without a running app.
 */
export function runDatabaseMaintenance(
  deps: MaintenanceDeps = defaultDeps(),
  now: number = Date.now(),
): MaintenanceOutcome {
  try {
    if (now - lastCompactedAt < MIN_RUN_INTERVAL_MS) {
      return { action: "skipped", reason: "cooldown" };
    }
    // A run in flight is the user's work; reclaiming pages can wait an hour.
    if (deps.isBusy()) return { action: "skipped", reason: "busy" };

    const stats = deps.stats();
    if (!shouldCompact(stats)) return { action: "skipped", reason: "healthy" };

    const beforeBytes = stats.pageCount * stats.pageSize;
    const freeDisk = deps.freeDiskBytes();
    const needed = Math.max(
      MIN_FREE_DISK_BYTES,
      beforeBytes * DISK_SIZE_MULTIPLIER,
    );
    if (freeDisk >= 0 && freeDisk < needed) {
      console.warn(
        `[db-maintenance] skipped: ${mb(freeDisk)} free, ${mb(needed)} required`,
      );
      return { action: "skipped", reason: "low-disk" };
    }

    const startedAt = Date.now();
    deps.optimizeFts();
    deps.vacuum();
    deps.checkpoint();
    const durationMs = Date.now() - startedAt;
    const afterBytes = deps.stats().pageCount * stats.pageSize;
    lastCompactedAt = now;
    console.log(
      `[db-maintenance] compacted database: ${mb(beforeBytes)} -> ${mb(afterBytes)} in ${durationMs} ms` +
        ` (freelist ${mb(stats.freelistCount * stats.pageSize)}, fts ${mb(stats.ftsBytes)})`,
    );
    return { action: "compacted", beforeBytes, afterBytes, durationMs };
  } catch (err) {
    console.error(
      "[db-maintenance] maintenance failed:",
      err instanceof Error ? err.message : err,
    );
    return { action: "failed" };
  }
}

/**
 * Start the maintenance loop: one pass `firstDelayMs` after startup, then one
 * per `intervalMs`. Call after `initDatabase()`; idempotent while running.
 * `timing` overrides the cadence (tests).
 */
export function initDatabaseMaintenance(
  timing?: DatabaseMaintenanceTiming,
): void {
  if (started) return;
  started = true;
  intervalMs = timing?.intervalMs ?? TICK_MS;
  schedule(timing?.firstDelayMs ?? FIRST_DELAY_MS);
}

/** Stop the maintenance loop (app quit / backend shutdown). */
export function stopDatabaseMaintenance(): void {
  started = false;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

/** Forget the in-memory cooldown (tests; a process restart does the same). */
export function forgetDatabaseMaintenanceState(): void {
  lastCompactedAt = Number.NEGATIVE_INFINITY;
}

/**
 * The real dependencies, with any subset replaced — for tests that need to fake
 * the busy/disk facts or the failure of a step.
 */
export function databaseMaintenanceDeps(
  overrides: Partial<MaintenanceDeps> = {},
): MaintenanceDeps {
  return { ...defaultDeps(), ...overrides };
}

function schedule(delayMs: number): void {
  timer = setTimeout(() => {
    timer = null;
    if (!started) return;
    // Rescheduled only after the pass settles, so two passes never overlap.
    try {
      runDatabaseMaintenance();
    } finally {
      if (started) schedule(intervalMs);
    }
  }, delayMs);
  // Maintenance must never keep the process alive on its own.
  timer.unref();
}

function defaultDeps(): MaintenanceDeps {
  return {
    stats: () => readStats(getDB()),
    isBusy: () => listRunningSessions().length > 0,
    freeDiskBytes: readFreeDiskBytes,
    optimizeFts: () => {
      getDB().exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
    },
    vacuum: () => {
      getDB().exec("VACUUM");
    },
    checkpoint: () => {
      getDB().pragma("wal_checkpoint(TRUNCATE)");
    },
  };
}

function readStats(db: Database): DatabaseStats {
  const pragma = (name: string): number =>
    db.pragma(name, { simple: true }) as number;
  const fts = db
    .prepare(
      "SELECT COALESCE(SUM(LENGTH(block)), 0) AS bytes FROM messages_fts_data",
    )
    .get() as { bytes: number };
  // `LENGTH(text)` counts characters; casting to BLOB makes it bytes, which is
  // the unit the FTS index size is in and what the ratio compares.
  const content = db
    .prepare(
      "SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS bytes FROM messages",
    )
    .get() as { bytes: number };
  return {
    pageCount: pragma("page_count"),
    freelistCount: pragma("freelist_count"),
    pageSize: pragma("page_size"),
    ftsBytes: fts.bytes,
    contentBytes: content.bytes,
  };
}

function readFreeDiskBytes(): number {
  try {
    const fs = statfsSync(getDataRoot());
    return fs.bavail * fs.bsize;
  } catch {
    return -1;
  }
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
