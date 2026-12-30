import type {
  AgentSession as PiAgentSession,
  ExtensionFactory,
  McpServerConfig,
} from "@earendil-works/pi-coding-agent";
import type { McpServer } from "@shared/types";
import { getAgentRoot } from "../data-dir";
import {
  isCodemodeDisabled,
  mcpNamespaceOf,
  measureToolDeclarations,
} from "./codemode-auto";
import { toMcpServerEntry } from "./mcp";
import {
  getMcpToolStats,
  mcpServerConfigHash,
  recordMcpToolStats,
} from "./mcp-tool-stats";
import { getModelRuntime } from "./model-runtime";
import { loadPiSdk } from "./pi-sdk";
import { readUserEnv } from "./user-env";
import { resolveWorkDir } from "./workdir";

/**
 * MCP tool-count probe.
 *
 * Pi connects MCP servers only after a session starts, but the exposure of a
 * server's tools (`direct` vs `codemode`, see `codemode-auto.ts`) must be
 * decided before the session registers them. This probe measures a server's
 * real `tools/list` up front by running a throwaway in-memory Pi session with
 * the app's MCP extension for that one server:
 *
 * - the probe entry uses `exposure: "codemode"` so the MCP extension declares a
 *   pending namespace; the probe extension awaits `pi.getPendingNamespaces()`'s
 *   `ready`, which resolves once the tools are registered and rejects with the
 *   connection failure (fast failure, no polling);
 * - `toolExposure: { "*": "direct" }` keeps demoted tools detectable: a tool
 *   whose parameter names providers reject registers as `codemode` while the
 *   rest register as `direct` (with the plain `codemode` server exposure
 *   everything would register as `deferred`);
 * - the probe session is in-memory (no session file), uses the same agent dir,
 *   cwd, credentials and user env as a real session, and is always shut down
 *   and disposed (its connections closed) in `finally`.
 *
 * Results go into the stats cache (`mcp-tool-stats.ts`). A failed or timed out
 * probe records a `probeFailed` entry (the server stays `direct`) so the next
 * message does not probe again until the config changes.
 *
 * `timeoutMs` budgets the whole probe — SDK load, resource reload, session
 * creation, `bindExtensions`, waiting for the connection and reading the tools
 * — and the caller never waits longer than that: closing the throwaway session
 * (which awaits the MCP connection close) runs under its own short cap and
 * settles in the background if a server hangs.
 */

/** Budget for one probe, covering every step of it. */
export const MCP_PROBE_TIMEOUT_MS = 5_000;

/** Cap on closing a probe session (`session_shutdown` + `dispose`). */
export const MCP_PROBE_SHUTDOWN_TIMEOUT_MS = 1_000;

interface ProbeSuccess {
  ok: true;
  toolCount: number;
  declChars: number;
  demotedCount: number;
}

interface ProbeFailure {
  ok: false;
  error: string;
}

type ProbeOutcome = ProbeSuccess | ProbeFailure;

/** Probes already running, keyed by server name + config hash. */
const inFlightProbes = new Map<string, Promise<void>>();

/**
 * Latest config hash requested per server. A probe started for an older config
 * must not write its stats over a newer config's result when it finishes late.
 */
const latestRequestedHash = new Map<string, string>();

/**
 * Make sure every given server has cached stats for its current config,
 * probing the ones that are unknown or whose config changed. Bounded by
 * `timeoutMs` (probes run in parallel); never throws and never fails a run.
 */
export async function ensureMcpToolStats(
  servers: readonly McpServer[],
  options: { timeoutMs?: number } = {},
): Promise<void> {
  if (servers.length === 0 || isCodemodeDisabled()) return;
  try {
    const timeoutMs = options.timeoutMs ?? MCP_PROBE_TIMEOUT_MS;
    const unknown = servers.filter((server) => {
      const stats = getMcpToolStats(server.name);
      return !stats || stats.configHash !== mcpServerConfigHash(server);
    });
    if (unknown.length === 0) return;
    await Promise.all(
      unknown.map((server) => probeAndRecord(server, timeoutMs)),
    );
  } catch (err) {
    console.error(
      "[mcp-probe] failed to measure MCP tool statistics:",
      err instanceof Error ? err.message : err,
    );
  }
}

/** Fire-and-forget probe of one server (e.g. after its config was saved). */
export function prefetchMcpToolStats(servers: readonly McpServer[]): void {
  void ensureMcpToolStats(servers);
}

function probeAndRecord(server: McpServer, timeoutMs: number): Promise<void> {
  const configHash = mcpServerConfigHash(server);
  latestRequestedHash.set(server.name, configHash);
  const key = `${server.name}\u0000${configHash}`;
  const running = inFlightProbes.get(key);
  if (running) return running;
  const task = (async () => {
    const outcome = await probeMcpServerTools(server, timeoutMs).catch(
      (err: unknown): ProbeFailure => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    // A newer config was requested while this probe ran: its stats (result or
    // failure) describe an outdated config and must not overwrite the newer one.
    if (latestRequestedHash.get(server.name) !== configHash) return;
    if (outcome.ok) {
      recordMcpToolStats(server.name, {
        toolCount: outcome.toolCount,
        declChars: outcome.declChars,
        demotedCount: outcome.demotedCount,
        configHash,
      });
      return;
    }
    console.warn(
      `[mcp-probe] MCP server "${server.name}" could not be probed (${outcome.error}); its tools stay direct.`,
    );
    recordMcpToolStats(server.name, {
      toolCount: 0,
      declChars: 0,
      demotedCount: 0,
      configHash,
      probeFailed: true,
    });
  })().finally(() => {
    inFlightProbes.delete(key);
  });
  inFlightProbes.set(key, task);
  return task;
}

const TIMED_OUT = Symbol("timed-out");

function timeoutOutcome(timeoutMs: number): ProbeFailure {
  return { ok: false, error: `probe exceeded ${timeoutMs} ms` };
}

/** Resolve with `TIMED_OUT` when `promise` does not settle before `deadline`. */
async function withinDeadline<T>(
  promise: Promise<T>,
  deadline: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(
          () => resolve(TIMED_OUT),
          Math.max(1, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function probeMcpServerTools(
  server: McpServer,
  timeoutMs: number,
): Promise<ProbeOutcome> {
  let outerTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runProbeSession(server, timeoutMs),
      new Promise<ProbeOutcome>((resolve) => {
        outerTimer = setTimeout(
          () => resolve(timeoutOutcome(timeoutMs)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (outerTimer !== undefined) clearTimeout(outerTimer);
  }
}

async function runProbeSession(
  server: McpServer,
  timeoutMs: number,
): Promise<ProbeOutcome> {
  const deadline = Date.now() + timeoutMs;
  const namespaceName = mcpNamespaceOf(server.name);
  let session: PiAgentSession | undefined;
  try {
    const pi = await withinDeadline(loadPiSdk(), deadline);
    if (pi === TIMED_OUT) return timeoutOutcome(timeoutMs);
    const cwd = resolveWorkDir();
    const agentDir = getAgentRoot();
    const entry = toMcpServerEntry(server, readUserEnv(), "codemode");
    const probeConfig: McpServerConfig = {
      ...entry.config,
      exposure: "codemode",
      toolExposure: { "*": "direct" },
    };

    let resolveOutcome: (outcome: ProbeOutcome) => void = () => {
      /* replaced below */
    };
    const outcomePromise = new Promise<ProbeOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    const probeExtension: ExtensionFactory = (api) => {
      api.on("session_start", () => {
        const pending = api
          .getPendingNamespaces()
          .filter((item) => item.namespace?.name === namespaceName);
        if (pending.length === 0) {
          resolveOutcome({
            ok: false,
            error: "the server did not start connecting",
          });
          return;
        }
        void Promise.all(pending.map((item) => item.ready)).then(
          () =>
            resolveOutcome({
              ok: true,
              toolCount: 0,
              declChars: 0,
              demotedCount: 0,
            }),
          (err: unknown) =>
            resolveOutcome({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
        );
      });
    };

    // Same trust stance as the real employee sessions: the probe must not load
    // `<cwd>/.pi/*` resources either.
    const settingsManager = pi.SettingsManager.inMemory(
      {},
      { projectTrusted: false },
    );
    const mcpExtension = pi.createMcpExtension({
      loadConfig: () => ({
        servers: [{ ...entry, config: probeConfig }],
        errors: [],
      }),
    });
    const resourceLoader = new pi.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      systemPromptOverride: () => "",
      agentsFilesOverride: () => ({ agentsFiles: [] }),
      skillsOverride: () => ({ skills: [], diagnostics: [] }),
      extensionFactories: [mcpExtension, probeExtension],
    });

    const reloaded = await withinDeadline(resourceLoader.reload(), deadline);
    if (reloaded === TIMED_OUT) return timeoutOutcome(timeoutMs);
    const modelRuntime = await withinDeadline(getModelRuntime(), deadline);
    if (modelRuntime === TIMED_OUT) return timeoutOutcome(timeoutMs);
    const created = await withinDeadline(
      pi.createAgentSession({
        cwd,
        agentDir,
        modelRuntime,
        resourceLoader,
        sessionManager: pi.SessionManager.inMemory(cwd),
        settingsManager,
      }),
      deadline,
    );
    if (created === TIMED_OUT) return timeoutOutcome(timeoutMs);
    session = created.session;
    const bound = await withinDeadline(session.bindExtensions({}), deadline);
    if (bound === TIMED_OUT) return timeoutOutcome(timeoutMs);
    const outcome = await withinDeadline(outcomePromise, deadline);
    if (outcome === TIMED_OUT) return timeoutOutcome(timeoutMs);
    if (!outcome.ok) return outcome;
    const tools = session
      .getAllTools()
      .filter(
        (tool) =>
          tool.namespace?.name === namespaceName && tool.exposure !== "hidden",
      );
    const { toolCount, declChars } = measureToolDeclarations(tools);
    const demotedCount = tools.filter(
      (tool) => tool.exposure === "codemode",
    ).length;
    return { ok: true, toolCount, declChars, demotedCount };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (session) await shutdownProbeSession(session);
  }
}

/**
 * Close a probe session without ever holding the caller past a short cap: the
 * MCP extension's `session_shutdown` awaits connection close, which a wedged
 * server can stretch out. Disposing aborts the work either way.
 */
async function shutdownProbeSession(session: PiAgentSession): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const close = (async () => {
    try {
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
    } catch {
      /* closing a throwaway session must never fail the caller */
    }
    try {
      session.dispose();
      disposed = true;
    } catch {
      /* same */
    }
  })();
  try {
    await Promise.race([
      close,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, MCP_PROBE_SHUTDOWN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!disposed) {
    try {
      session.dispose();
    } catch {
      /* same */
    }
  }
}
