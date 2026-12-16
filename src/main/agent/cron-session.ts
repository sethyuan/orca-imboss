import { createHash, randomUUID } from "crypto";
import { existsSync } from "fs";
import { mkdir, readFile, rename, rm, rmdir, writeFile } from "fs/promises";
import { dirname, join } from "path";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import type { CronJob } from "../../shared/types/cron";
import { getAgentSessionsDir } from "../data-dir";
import { loadPiSdk, type PiSdk } from "./pi-sdk";

/**
 * Private run sessions of cron jobs: one Pi session file per job, separate from
 * the `(employee, chat)` conversation session.
 *
 * A cron tick used to be a prompt appended to the conversation session, so the
 * job's prompts, tool calls and tool results stayed in the context the boss
 * talks to — the context grew forever and Pi's compaction threw the
 * conversation's detail away first. Here every tick runs with a clean context:
 * the job's file is reset before the run (its previous conversation dropped),
 * the run appends to it, and the file is kept until the next tick rewrites it.
 *
 * The cost must survive that reset. The spend report sums the usage entries of
 * session files, so a reset carries everything every earlier run spent forward
 * as **one** merged `usage` entry (`kind: "cron_carry"`): all counters summed,
 * stamped with the newest merged call's timestamp. One entry however many runs
 * the job made keeps the file from growing a ledger line per call; the sums (and
 * the call count, see `SpendCounters.calls`) stay the job's exact total.
 * Deleting the job deletes its file too, so nothing is left behind.
 *
 * The path is derived from the job id, not stored: the composite id
 * (`chatId/employeeId/jobId`) is immutable for a job and carries the chat it
 * belongs to, so the file is always computable from the job — including after
 * the row is gone.
 */

/** Directory holding the cron jobs' run sessions (one folder per chat). */
function cronSessionsDir(): string {
  return join(getAgentSessionsDir(), "cron");
}

/**
 * Path of one cron job's run session:
 * `<sessionsDir>/cron/<chatId>/<sha256(jobId)>.jsonl`, the chat taken from the
 * job id's own `chatId` segment (never the session's target chat, which is the
 * root chat for an assistant job on a task group).
 */
export function cronSessionPathFor(jobId: string): string {
  const chatId = chatIdOfJobId(jobId);
  // The user-chosen jobId segment can hold any characters; the hash keeps the
  // path flat and free of path separators.
  const hash = createHash("sha256").update(jobId).digest("hex");
  return join(cronSessionsDir(), String(chatId), `${hash}.jsonl`);
}

/**
 * The chat id segment of a composite job id (`chatId/employeeId/jobId`, see
 * `shared/types/cron.ts`). Parsed here rather than through `db/cron` so this
 * module stays free of the database: the session build, the spend report and
 * the delete paths all use it.
 */
function chatIdOfJobId(jobId: string): number {
  if (typeof jobId !== "string" || jobId.length === 0) {
    throw new Error("Cron job id must be a non-empty string.");
  }
  const chatId = Number(jobId.split("/")[0]);
  if (!Number.isSafeInteger(chatId) || chatId <= 0) {
    throw new Error("Cron job id has an invalid chatId.");
  }
  return chatId;
}

/**
 * One usage record of a job session: a single LLM call, or the merged ledger an
 * earlier reset wrote (`calls` & `costFromProvider` are then the stored sums).
 */
export interface CarriedUsage {
  /** ISO timestamp of the call (newest call, once merged). */
  timestamp: string;
  provider: string;
  model: string;
  usage: unknown;
  /** Provider calls folded into `usage`; 1 for a single call. */
  calls: number;
  /** The provider-reported part of `usage.cost.total`, kept apart (summed). */
  costFromProvider: number;
}

/**
 * Every usage-carrying entry of a job session, in append order: assistant
 * messages, the `usage` entry an earlier reset carried, and compaction /
 * branch summaries — the same set `spend.ts` reads.
 */
export function collectCarriedUsage(
  entries: readonly FileEntry[],
  fallbackTimestamp: string,
): CarriedUsage[] {
  const out: CarriedUsage[] = [];
  // Model in effect for entries that do not name one themselves.
  let provider = "";
  let model = "";
  for (const entry of entries) {
    if (entry.type === "model_change") {
      provider = nonEmpty(entry.provider) ?? provider;
      model = nonEmpty(entry.modelId) ?? model;
      continue;
    }
    if (entry.type === "message") {
      const message = entry.message as
        | {
            role?: unknown;
            provider?: unknown;
            model?: unknown;
            usage?: unknown;
          }
        | undefined;
      if (message?.role !== "assistant" || !isUsageObject(message.usage)) {
        continue;
      }
      out.push({
        timestamp: timestampOf(entry, fallbackTimestamp),
        provider: nonEmpty(message.provider) ?? provider,
        model: nonEmpty(message.model) ?? model,
        usage: message.usage,
        calls: 1,
        costFromProvider: reportedCostOf(message.usage),
      });
      continue;
    }
    if (entry.type === "usage") {
      if (!isUsageObject(entry.usage)) continue;
      const ledger = ledgerFieldsOf(entry);
      out.push({
        timestamp: timestampOf(entry, fallbackTimestamp),
        provider: nonEmpty(entry.provider) ?? provider,
        model: nonEmpty(entry.model) ?? model,
        usage: entry.usage,
        calls: ledger.calls ?? 1,
        costFromProvider:
          ledger.costFromProvider ?? reportedCostOf(entry.usage),
      });
      continue;
    }
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      if (!isUsageObject(entry.usage)) continue;
      out.push({
        timestamp: timestampOf(entry, fallbackTimestamp),
        provider,
        model,
        usage: entry.usage,
        calls: 1,
        costFromProvider: reportedCostOf(entry.usage),
      });
    }
  }
  return out;
}

/**
 * Fold usage records into the one carried ledger entry a reset writes.
 *
 * The merged entry is stamped with the **newest** merged call's timestamp and
 * stands under its provider/model (the one-entry rule: a job that changed model
 * lands its whole accumulated ledger on the newest model). The sums are exact —
 * token/cost counters added up, `calls` and `costFromProvider` added up too, so
 * the spend report's totals and call count are unchanged by merging.
 */
export function mergeCarriedUsage(
  records: readonly CarriedUsage[],
): CarriedUsage | null {
  if (records.length === 0) return null;
  const first = records[0];
  if (records.length === 1 && first !== undefined) return first;
  let newest = first as CarriedUsage;
  for (const record of records.slice(1)) {
    if (timeOf(record.timestamp) >= timeOf(newest.timestamp)) newest = record;
  }
  let calls = 0;
  let costFromProvider = 0;
  for (const record of records) {
    calls += record.calls;
    costFromProvider += record.costFromProvider;
  }
  return {
    timestamp: newest.timestamp,
    provider: newest.provider,
    model: newest.model,
    usage: sumUsage(records),
    calls,
    costFromProvider,
  };
}

/**
 * Content of a fresh run session file: a session header plus the carried cost
 * ledger (at most one `cron_carry` entry). Nothing of the previous conversation
 * is kept — a run starts from a clean context.
 */
export function buildCronSessionFile(input: {
  entries: readonly FileEntry[];
  version: number;
  sessionId: string;
  now: string;
  cwd: string;
}): string {
  const lines: string[] = [
    JSON.stringify({
      type: "session",
      version: input.version,
      id: input.sessionId,
      timestamp: input.now,
      cwd: input.cwd,
    }),
  ];
  const carried = mergeCarriedUsage(
    collectCarriedUsage(input.entries, input.now),
  );
  if (carried !== null) {
    lines.push(
      JSON.stringify({
        type: "usage",
        id: "carry00000",
        parentId: null,
        timestamp: carried.timestamp,
        kind: "cron_carry",
        provider: carried.provider,
        model: carried.model,
        usage: carried.usage,
        calls: carried.calls,
        costFromProvider: carried.costFromProvider,
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Reset one cron job's run session file for its next tick and return the path
 * to open the run session from. Throws on an unreadable/unwritable file — the
 * caller decides how to degrade.
 */
export async function resetCronSessionFile(input: {
  jobId: string;
  cwd: string;
}): Promise<string> {
  const path = cronSessionPathFor(input.jobId);
  const pi = await loadPiSdk();
  const entries = await readSessionEntries(path, pi);
  const content = buildCronSessionFile({
    entries,
    version: pi.CURRENT_SESSION_VERSION,
    sessionId: randomUUID(),
    now: new Date().toISOString(),
    cwd: input.cwd,
  });
  await mkdir(dirname(path), { recursive: true });
  // Write-then-rename: a crash mid-write must never leave a truncated ledger
  // whose cost the next reset would silently lose.
  const temp = `${path}.tmp`;
  await writeFile(temp, content, "utf8");
  await rename(temp, path);
  return path;
}

/**
 * Delete one cron job's run session file and drop its chat folder when empty
 * (job deleted). Best-effort, like `removeChatSessionDir`: a file problem must
 * never block the DB delete.
 */
export async function removeCronSessionFile(jobId: string): Promise<void> {
  let path: string;
  try {
    path = cronSessionPathFor(jobId);
  } catch {
    return;
  }
  try {
    await rm(path, { force: true });
  } catch (err) {
    console.error(
      `[cron-session] failed to remove ${path}:`,
      err instanceof Error ? err.message : err,
    );
  }
  try {
    // Non-recursive on purpose: another job of this chat may still hold a file.
    await rmdir(dirname(path));
  } catch {
    // Other jobs' sessions remain, or the folder is already gone.
  }
}

/**
 * The existing run-session files of the given jobs, paired with the
 * `(employee, chat)` they belong to — how the spend report finds them.
 */
export function listCronSessionFiles(
  jobs: ReadonlyArray<Pick<CronJob, "id" | "chatId" | "employeeId">>,
): Array<{ employeeId: number; chatId: number; session: string }> {
  const out: Array<{ employeeId: number; chatId: number; session: string }> =
    [];
  for (const job of jobs) {
    let path: string;
    try {
      path = cronSessionPathFor(job.id);
    } catch {
      continue;
    }
    if (!existsSync(path)) continue;
    out.push({ employeeId: job.employeeId, chatId: job.chatId, session: path });
  }
  return out;
}

/** Parse a session file tolerantly; a file that does not exist is empty. */
async function readSessionEntries(
  path: string,
  pi: PiSdk,
): Promise<FileEntry[]> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return pi.parseSessionEntries(content);
}

/** The app-written ledger fields of a carried `usage` entry. */
function ledgerFieldsOf(entry: unknown): {
  calls?: number;
  costFromProvider?: number;
} {
  if (entry === null || typeof entry !== "object") return {};
  const record = entry as { calls?: unknown; costFromProvider?: unknown };
  const out: { calls?: number; costFromProvider?: number } = {};
  if (
    typeof record.calls === "number" &&
    Number.isSafeInteger(record.calls) &&
    record.calls > 0
  ) {
    out.calls = record.calls;
  }
  if (
    typeof record.costFromProvider === "number" &&
    Number.isFinite(record.costFromProvider) &&
    record.costFromProvider >= 0
  ) {
    out.costFromProvider = record.costFromProvider;
  }
  return out;
}

/** The provider-reported part of one raw `Usage` object (`cost.totalFromProvider`). */
function reportedCostOf(usage: unknown): number {
  if (usage === null || typeof usage !== "object") return 0;
  const cost = (usage as { cost?: unknown }).cost;
  if (cost === null || typeof cost !== "object") return 0;
  const record = cost as { total?: unknown; totalFromProvider?: unknown };
  if (record.totalFromProvider !== true) return 0;
  return amount(record.total);
}

/** Sum of the merged calls' raw `Usage` counters (SDK `Usage` shape). */
function sumUsage(records: readonly CarriedUsage[]): unknown {
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      totalFromProvider: false,
    },
  };
  const optional: Record<string, number> = {};
  let allReported = true;
  for (const record of records) {
    const raw =
      record.usage !== null && typeof record.usage === "object"
        ? (record.usage as Record<string, unknown>)
        : {};
    usage.input += amount(raw["input"]);
    usage.output += amount(raw["output"]);
    usage.cacheRead += amount(raw["cacheRead"]);
    usage.cacheWrite += amount(raw["cacheWrite"]);
    usage.totalTokens +=
      amount(raw["totalTokens"]) ||
      amount(raw["input"]) +
        amount(raw["output"]) +
        amount(raw["cacheRead"]) +
        amount(raw["cacheWrite"]);
    for (const field of ["cacheWrite1h", "reasoning", "imageOutput"]) {
      const value = raw[field];
      if (typeof value === "number" && Number.isFinite(value)) {
        optional[field] = (optional[field] ?? 0) + value;
      }
    }
    const cost =
      raw["cost"] !== null && typeof raw["cost"] === "object"
        ? (raw["cost"] as Record<string, unknown>)
        : {};
    usage.cost.input += amount(cost["input"]);
    usage.cost.output += amount(cost["output"]);
    usage.cost.cacheRead += amount(cost["cacheRead"]);
    usage.cost.cacheWrite += amount(cost["cacheWrite"]);
    usage.cost.total += amount(cost["total"]);
    if (reportedCostOf(record.usage) !== amount(cost["total"])) {
      allReported = false;
    }
  }
  // Only a ledger whose every call was provider-reported keeps the flag; a
  // mixed one is spelled out by the entry's own `costFromProvider` sum.
  usage.cost.totalFromProvider = allReported && usage.cost.total > 0;
  return { ...usage, ...optional };
}

function amount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/** Epoch ms of one ISO timestamp; unparseable stamps sort last. */
function timeOf(timestamp: string): number {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function timestampOf(entry: { timestamp?: unknown }, fallback: string): string {
  return typeof entry.timestamp === "string" && entry.timestamp.length > 0
    ? entry.timestamp
    : fallback;
}

function isUsageObject(value: unknown): boolean {
  return value !== null && typeof value === "object";
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
