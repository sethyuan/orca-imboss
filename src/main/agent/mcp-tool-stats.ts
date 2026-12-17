import type { McpServer } from "@shared/types";
import { createHash } from "crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";
import { getAgentRoot } from "../data-dir";

/**
 * Per-server MCP tool statistics cache (`~/.imboss/agent/mcp-tool-stats.json`).
 *
 * Pi connects MCP servers only after a session started, so the app cannot know
 * how many tools (and how much declaration text) a server exposes at session
 * build time. This cache carries what the probe (`mcp-probe.ts`) and the
 * session observer (`codemode-auto.ts`) measured, so the next build can decide
 * the server's exposure from real numbers (see `codemode-auto.ts`).
 *
 * Design (defensive):
 * - The in-memory map is the source of truth for reads; writes are serialized
 *   through one promise chain and land atomically (temp file + rename, 0600).
 * - A missing/corrupt file degrades to an empty map; invalid entries are
 *   dropped instead of breaking a session.
 * - `configHash` fingerprints the server config the numbers were measured
 *   for: an entry whose hash no longer matches the current config is ignored
 *   (treated as unknown) until measured again.
 * - Write failures only log: stats are an optimization, never a hard
 *   dependency.
 */

export type McpAutoExposure = "direct" | "codemode";

export interface McpToolStats {
  toolCount: number;
  declChars: number;
  demotedCount: number;
  configHash: string;
  /** Epoch ms of the measurement. */
  updatedAt: number;
  /** The last probe failed/timed out: the server stays `direct` until measured again. */
  probeFailed?: boolean;
}

export interface McpToolStatsInput {
  toolCount: number;
  declChars: number;
  demotedCount: number;
  configHash: string;
  probeFailed?: boolean;
}

interface CacheState {
  path: string;
  servers: Map<string, McpToolStats>;
}

let state: CacheState | null = null;
let writeQueue: Promise<void> = Promise.resolve();

export function getMcpToolStatsPath(): string {
  return join(getAgentRoot(), "mcp-tool-stats.json");
}

/** Stable fingerprint of the parts of a server config that decide its tool list. */
export function mcpServerConfigHash(server: McpServer): string {
  return createHash("sha256")
    .update(canonicalJson(server.config))
    .digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function readCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function parseStatsEntry(raw: unknown): McpToolStats | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const toolCount = readCount(record["toolCount"]);
  const declChars = readCount(record["declChars"]);
  const demotedCount = readCount(record["demotedCount"]);
  const updatedAt = readCount(record["updatedAt"]);
  const configHash = record["configHash"];
  if (
    toolCount === null ||
    declChars === null ||
    demotedCount === null ||
    updatedAt === null ||
    typeof configHash !== "string" ||
    configHash.length === 0
  ) {
    return null;
  }
  const entry: McpToolStats = {
    toolCount,
    declChars,
    demotedCount,
    configHash,
    updatedAt,
  };
  if (record["probeFailed"] === true) entry.probeFailed = true;
  return entry;
}

function loadFromDisk(path: string): Map<string, McpToolStats> {
  const servers = new Map<string, McpToolStats>();
  if (!existsSync(path)) return servers;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    console.error(
      "[mcp-stats] failed to parse mcp-tool-stats.json:",
      err instanceof Error ? err.message : err,
    );
    return servers;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return servers;
  }
  const rawServers = (parsed as Record<string, unknown>)["servers"];
  if (
    typeof rawServers !== "object" ||
    rawServers === null ||
    Array.isArray(rawServers)
  ) {
    return servers;
  }
  for (const [name, raw] of Object.entries(
    rawServers as Record<string, unknown>,
  )) {
    const entry = parseStatsEntry(raw);
    if (entry) servers.set(name, entry);
  }
  return servers;
}

function ensureState(): CacheState {
  const path = getMcpToolStatsPath();
  if (state === null || state.path !== path) {
    state = { path, servers: loadFromDisk(path) };
  }
  return state;
}

function serialize(servers: ReadonlyMap<string, McpToolStats>): string {
  const out: Record<string, McpToolStats> = {};
  for (const name of [...servers.keys()].sort((a, b) => a.localeCompare(b))) {
    const entry = servers.get(name);
    if (entry) out[name] = entry;
  }
  return `${JSON.stringify({ version: 1, servers: out }, null, 2)}\n`;
}

function scheduleWrite(cache: CacheState, content: string): void {
  writeQueue = writeQueue
    .then(() => {
      mkdirSync(dirname(cache.path), { recursive: true });
      const tmp = `${cache.path}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, cache.path);
    })
    .catch((err: unknown) => {
      console.error(
        "[mcp-stats] failed to write mcp-tool-stats.json:",
        err instanceof Error ? err.message : err,
      );
    });
}

/** The last measured stats of one server, or `undefined` when unknown. */
export function getMcpToolStats(name: string): McpToolStats | undefined {
  return ensureState().servers.get(name);
}

/** A defensive copy of every cached entry (tests, diagnostics). */
export function getMcpToolStatsSnapshot(): ReadonlyMap<string, McpToolStats> {
  return new Map(ensureState().servers);
}

/**
 * Store one measurement. Returns `false` (and writes nothing) when the entry
 * is unchanged. Never throws on I/O failures.
 */
export function recordMcpToolStats(
  name: string,
  input: McpToolStatsInput,
): boolean {
  const cache = ensureState();
  const previous = cache.servers.get(name);
  const failed = input.probeFailed === true;
  if (
    previous &&
    previous.toolCount === input.toolCount &&
    previous.declChars === input.declChars &&
    previous.demotedCount === input.demotedCount &&
    previous.configHash === input.configHash &&
    (previous.probeFailed === true) === failed
  ) {
    return false;
  }
  const entry: McpToolStats = {
    toolCount: input.toolCount,
    declChars: input.declChars,
    demotedCount: input.demotedCount,
    configHash: input.configHash,
    updatedAt: Date.now(),
    ...(failed ? { probeFailed: true } : {}),
  };
  cache.servers.set(name, entry);
  scheduleWrite(cache, serialize(cache.servers));
  return true;
}

/** Drop one server's stats (deleted or renamed away). Returns whether it existed. */
export function forgetMcpToolStat(name: string): boolean {
  const cache = ensureState();
  if (!cache.servers.delete(name)) return false;
  scheduleWrite(cache, serialize(cache.servers));
  return true;
}

/** Move a renamed server's stats to its new name. */
export function renameMcpToolStat(from: string, to: string): void {
  if (from === to) return;
  const cache = ensureState();
  const entry = cache.servers.get(from);
  if (!entry) return;
  cache.servers.delete(from);
  cache.servers.set(to, entry);
  scheduleWrite(cache, serialize(cache.servers));
}

/** Wait for queued writes to hit the disk (tests, shutdown). */
export async function flushMcpToolStats(): Promise<void> {
  await writeQueue;
}

/** Drop the in-memory state so the next read loads the file again (tests). */
export function resetMcpToolStatsCache(): void {
  state = null;
}
