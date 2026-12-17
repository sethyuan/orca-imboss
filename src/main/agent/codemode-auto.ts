import type {
  ExtensionAPI,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { McpServer } from "@shared/types";
import {
  getMcpToolStats,
  mcpServerConfigHash,
  recordMcpToolStats,
  type McpAutoExposure,
  type McpToolStats,
} from "./mcp-tool-stats";

/**
 * Automatic Pi codemode decision for MCP servers.
 *
 * Pi hides an MCP server's tools from the model (declaring only a namespace
 * line in the `codemode` system section) when its config says
 * `exposure: "codemode"`. That is worth its fixed cost (~1,676 chars of
 * `codemode` tool declaration per request) only for servers whose tool
 * declarations are large: the threshold is `declChars >= 4000` (~1,000
 * tokens). Exposure is decided per server from the cached statistics
 * (`mcp-tool-stats.ts`, filled by `mcp-probe.ts` and the observer below);
 * unknown or failed measurements stay `direct`.
 *
 * `codemode` itself is activated when any selected server is exposed that way
 * (Pi's MCP extension activates it) or has demoted tools, and `[tools]` /
 * guidelines follow the session's `codemodeAvailable`.
 *
 * Kill switch: `IMBOSS_CODEMODE=off` forces every server `direct`, skips the
 * probe and the cache, and disables the `codemode` tool entirely (see
 * `session.ts`).
 */

/** Server declaration size at or above which tools are exposed through codemode. */
export const CODEMODE_DECL_CHARS_THRESHOLD = 4000;

/**
 * Default number of codemode script workers per process (Pi's own default is
 * 2). The app runs many sessions (employees) concurrently in one process and a
 * script holds its worker until it finishes, so 8 covers a normal team burst
 * while staying well inside the memory budget (each worker is capped at 256 MB
 * by Pi).
 */
export const DEFAULT_PI_CODEMODE_MAX_WORKERS = 8;

export function isCodemodeDisabled(): boolean {
  return process.env["IMBOSS_CODEMODE"]?.trim().toLowerCase() === "off";
}

/**
 * Write the app's default worker limit unless the process environment already
 * sets a positive integer. Pi reads `PI_CODEMODE_MAX_WORKERS` per script call
 * (`dist/extensions/codemode/execute.js`), so setting it before a session
 * builds is enough for every path (desktop main process, remote backend,
 * HTTP API — all build sessions through `AgentSession`).
 */
export function ensureCodemodeWorkerEnv(): void {
  const raw = process.env["PI_CODEMODE_MAX_WORKERS"];
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (raw.trim() !== "" && Number.isInteger(parsed) && parsed > 0) return;
  }
  process.env["PI_CODEMODE_MAX_WORKERS"] = String(
    DEFAULT_PI_CODEMODE_MAX_WORKERS,
  );
}

/**
 * Pi's namespace for a server's tools: `mcp__<server>` with `-` replaced by
 * `_` (mirrors `pi-mcp`'s `mcpNamespace`; duplicated here because
 * `@earendil-works/pi-mcp` is not a direct dependency).
 */
export function mcpNamespaceOf(serverName: string): string {
  return `mcp__${serverName.replace(/-/g, "_")}`;
}

export interface McpToolDeclarationLike {
  name: string;
  description?: unknown;
  parameters?: unknown;
}

/**
 * Declaration size of MCP tools as the model would receive them:
 * `{ name, description, parameters }` JSON. One measure used by both the
 * probe and the session observer so the cached numbers are comparable.
 */
export function measureToolDeclarations(
  tools: readonly McpToolDeclarationLike[],
): { toolCount: number; declChars: number } {
  let declChars = 0;
  for (const tool of tools) {
    let parameters: unknown = {};
    try {
      parameters =
        tool.parameters === undefined
          ? {}
          : JSON.parse(JSON.stringify(tool.parameters));
    } catch {
      parameters = {};
    }
    declChars += JSON.stringify({
      name: tool.name,
      description: typeof tool.description === "string" ? tool.description : "",
      parameters,
    }).length;
  }
  return { toolCount: tools.length, declChars };
}

export interface McpExposureDecision {
  name: string;
  exposure: McpAutoExposure;
  /** Why this exposure was chosen, with the numbers that decided it. */
  reason: string;
  toolCount: number;
  declChars: number;
  demotedCount: number;
  stats: McpToolStats | undefined;
}

export interface McpExposurePlan {
  decisions: McpExposureDecision[];
  /** `[tools]` lists codemode and the session activates it. */
  available: boolean;
}

/** Decide every selected server's exposure from the cached statistics. */
export function planMcpExposure(
  servers: readonly McpServer[],
  options: { disabled?: boolean } = {},
): McpExposurePlan {
  const disabled = options.disabled ?? isCodemodeDisabled();
  const decisions = servers.map((server) => decideServer(server, disabled));
  const available =
    !disabled &&
    decisions.some(
      (decision) =>
        decision.exposure === "codemode" || decision.demotedCount > 0,
    );
  return { decisions, available };
}

function decideServer(
  server: McpServer,
  disabled: boolean,
): McpExposureDecision {
  const empty = {
    name: server.name,
    toolCount: 0,
    declChars: 0,
    demotedCount: 0,
    stats: undefined as McpToolStats | undefined,
  };
  if (disabled) {
    return {
      ...empty,
      exposure: "direct",
      reason: "codemode disabled (IMBOSS_CODEMODE=off)",
    };
  }
  const stats = getMcpToolStats(server.name);
  if (!stats) {
    return { ...empty, exposure: "direct", reason: "unknown (not measured)" };
  }
  // Stats that no longer describe the current server config (or a failed
  // measurement) are ignored entirely, including the cached demoted count: a
  // stale `demotedCount > 0` must not keep codemode available.
  const invalid = {
    name: server.name,
    toolCount: 0,
    declChars: 0,
    demotedCount: 0,
    stats,
  };
  if (stats.configHash !== mcpServerConfigHash(server)) {
    return {
      ...invalid,
      exposure: "direct",
      reason: "config changed since the stats were measured",
    };
  }
  if (stats.probeFailed === true) {
    return {
      ...invalid,
      exposure: "direct",
      reason: "last probe failed",
    };
  }
  const measured = {
    name: server.name,
    toolCount: stats.toolCount,
    declChars: stats.declChars,
    demotedCount: stats.demotedCount,
    stats,
  };
  const tools = `${stats.toolCount} tool${stats.toolCount === 1 ? "" : "s"}`;
  if (stats.declChars >= CODEMODE_DECL_CHARS_THRESHOLD) {
    return {
      ...measured,
      exposure: "codemode",
      reason: `declChars ${stats.declChars} >= ${CODEMODE_DECL_CHARS_THRESHOLD} (${tools})`,
    };
  }
  return {
    ...measured,
    exposure: "direct",
    reason: `declChars ${stats.declChars} < ${CODEMODE_DECL_CHARS_THRESHOLD} (${tools})`,
  };
}

/** Last exposure logged per server, so only real switches produce a log line. */
const lastLoggedExposure = new Map<string, McpAutoExposure>();

/** Log exposure changes (first switch to codemode, or back to direct). */
export function logMcpExposureChanges(
  decisions: readonly McpExposureDecision[],
): void {
  for (const decision of decisions) {
    const previous = lastLoggedExposure.get(decision.name);
    if (previous === decision.exposure) continue;
    lastLoggedExposure.set(decision.name, decision.exposure);
    if (decision.exposure === "codemode") {
      console.log(
        `[codemode] MCP server "${decision.name}" uses codemode exposure: ${decision.reason}`,
      );
    } else if (previous === "codemode") {
      console.log(
        `[codemode] MCP server "${decision.name}" switched back to direct exposure: ${decision.reason}`,
      );
    }
  }
}

export interface CodemodeObserverOptions {
  /** The MCP servers selected for this session. */
  servers: readonly McpServer[];
}

/**
 * Session extension that keeps the statistics cache fresh and keeps the active
 * tool set consistent with Pi's tool exposures:
 *
 * - `before_agent_start` (runs after Pi's MCP handler waited for direct
 *   servers and before the codemode section is built): records per-server
 *   stats, activates `codemode` when the measured tools need it first session
 *   included, and cleans active tools whose exposure is not declarable.
 * - `turn_start`: repeats the cleanup, since a server that connects during a
 *   run registers its tools mid-run (Pi 1.10 activates transcript-pending
 *   names unconditionally, which would re-declare codemode-exposed tools until
 *   the next run).
 * - `tool_call`: blocks `imb_*` calls issued from inside a codemode script; team
 *   tools have side effects and contracts (e.g. `imb_ask` ends the turn) that a
 *   script would bypass. Direct calls are unaffected.
 *
 * Every handler is exception-safe: a failing observer must never break a run.
 */
export function createCodemodeObserverExtension(
  options: CodemodeObserverOptions,
): ExtensionFactory {
  const { servers } = options;
  return (pi: ExtensionAPI) => {
    pi.on("before_agent_start", async () => {
      runObserverStage(pi, servers, true);
    });

    pi.on("turn_start", async () => {
      runObserverStage(pi, servers, false);
    });

    pi.on("tool_call", async (event) => {
      try {
        if (
          event.parentToolCallId !== undefined &&
          typeof event.toolName === "string" &&
          event.toolName.startsWith("imb_")
        ) {
          return {
            block: true,
            reason: `Do not call ${event.toolName} from inside a codemode script. Call imb_* tools directly as normal tool calls.`,
          };
        }
      } catch (err) {
        console.error(
          "[codemode] tool_call guard failed:",
          err instanceof Error ? err.message : err,
        );
      }
      return undefined;
    });
  };
}

function runObserverStage(
  pi: ExtensionAPI,
  servers: readonly McpServer[],
  recordAndActivate: boolean,
): void {
  try {
    if (isCodemodeDisabled()) return;
    const tools = pi.getAllTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const active = pi.getActiveTools();
    // Tools with an exposure other than direct/model-only must not be declared.
    // Transcript restore pushes recorded names into active without checking the
    // exposure (see the header comment), so drop them here.
    const cleaned = active.filter((name) => {
      const tool = byName.get(name);
      return (
        tool === undefined ||
        tool.exposure === "direct" ||
        tool.exposure === "model-only"
      );
    });
    if (cleaned.length !== active.length) pi.setActiveTools(cleaned);
    if (!recordAndActivate) return;

    let needsCodemode = false;
    for (const server of servers) {
      const namespace = mcpNamespaceOf(server.name);
      const serverTools = tools.filter(
        (tool) =>
          tool.namespace?.name === namespace && tool.exposure !== "hidden",
      );
      // No registered tools yet: still connecting (or a server with none).
      // Keep whatever the cache already knows instead of overwriting it with 0.
      if (serverTools.length === 0) continue;
      const { toolCount, declChars } = measureToolDeclarations(serverTools);
      const demotedCount = serverTools.filter(
        (tool) => tool.exposure === "codemode",
      ).length;
      recordMcpToolStats(server.name, {
        toolCount,
        declChars,
        demotedCount,
        configHash: mcpServerConfigHash(server),
      });
      if (declChars >= CODEMODE_DECL_CHARS_THRESHOLD || demotedCount > 0) {
        needsCodemode = true;
      }
    }
    if (!needsCodemode) {
      needsCodemode = tools.some(
        (tool) =>
          tool.namespace?.name.startsWith("mcp__") === true &&
          (tool.exposure === "codemode" || tool.exposure === "deferred"),
      );
    }
    const current = pi.getActiveTools();
    if (needsCodemode && !current.includes("codemode")) {
      pi.setActiveTools([...current, "codemode"]);
    }
  } catch (err) {
    console.error(
      "[codemode] observer stage failed:",
      err instanceof Error ? err.message : err,
    );
  }
}
