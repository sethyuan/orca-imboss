/**
 * Headless equivalence harness for the remote backend.
 *
 * Two questions it answers, both without a GUI and without a model:
 *
 * 1. **handlers** — does the gRPC transport return exactly what the in-process
 *    handler returns? The same `registerRemoteHandlers` table is served twice:
 *    once called directly (the reference, i.e. what Electron IPC would return)
 *    and once through a real gRPC server + the real `RemoteClient`. Every read
 *    channel's result is deep-compared. This is where a JSON-envelope fidelity
 *    bug (a `Date`, an `undefined` field, a `Map`) shows up as a diff instead of
 *    as a mystery in the UI.
 * 2. **events** — does the event pump do what it claims? Coalescing, monotonic
 *    `seq`, replay after a reconnect, `dropped` on backpressure, and
 *    `server:resync` when the gap cannot be filled.
 *
 * Run it through `scripts/tests/run-equivalence.ts` (it must be bundled: the
 * app sources use extensionless ESM imports and the `@shared` alias).
 *
 * Exit code 0 = every check passed.
 */

import { isAttachmentOnlyBlurb } from "../../src/shared/attachment-blurb";
import { isBlankText } from "../../src/shared/blank";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import protobuf from "protobufjs";
import {
  BOSS_DIRECT_HINT,
  splitBossDirectHint,
  withBossDirectHint,
} from "../../src/main/agent/boss-direct-prompt";
import { materializeBuiltinSkills } from "../../src/main/agent/builtin-skills";
import { isAutoSkillEnabled } from "../../src/main/agent/auto-skill";
import { buildEmployeeSystemPrompt } from "../../src/main/agent/employee-prompt";
import {
  composeCommentBlock,
  promptCommentToMessageComment,
  splitCommentPrompt,
  validateCommentsPayload,
  withComments,
} from "../../src/main/comment-prompt";
import {
  ASSISTANT_COMMENT_RESPONSE_PROMPT,
  BASE_TOOL_SNIPPETS,
  CODEMODE_TOOL_GUIDELINES,
  TOOLS_GUIDELINES,
  WINDOWS_TOOLS_GUIDELINES,
} from "../../src/shared/constants/prompts";
import {
  agentPrompt,
  formatAttachmentBlock,
  splitAttachmentPrompt,
} from "../../src/main/attachment-prompt";
import { MAX_USER_ATTACHMENTS } from "../../src/shared/constants/attachments";
import { getDB, initDatabase } from "../../src/main/db";
import { setSetting } from "../../src/main/db/settings";
import { SettingKeys } from "../../src/shared/constants/settings";
import {
  AUTO_SKILL_OFF,
  AUTO_SKILL_ON,
  AUTO_SKILL_PREFIX,
  isAutoSkillName,
} from "../../src/shared/constants/skills";
import { createTeamToolDefinitions } from "../../src/main/agent/builtin-tools";
import {
  CODEMODE_DECL_CHARS_THRESHOLD,
  DEFAULT_PI_CODEMODE_MAX_WORKERS,
  createCodemodeObserverExtension,
  ensureCodemodeWorkerEnv,
  isCodemodeDisabled,
  measureToolDeclarations,
  mcpNamespaceOf,
  planMcpExposure,
} from "../../src/main/agent/codemode-auto";
import { toMcpServerEntries } from "../../src/main/agent/mcp";
import { ensureMcpToolStats } from "../../src/main/agent/mcp-probe";
import {
  getModelRuntime,
  supportedThinkingLevels,
} from "../../src/main/agent/model-runtime";
import {
  upgradeCustomThinkingLevelMaps,
  upsertProvider,
} from "../../src/main/agent/providers";
import { customThinkingLevelMap } from "../../src/shared/constants/thinking";
import { loadPiSdk } from "../../src/main/agent/pi-sdk";
import {
  flushMcpToolStats,
  forgetMcpToolStat,
  getMcpToolStats,
  getMcpToolStatsPath,
  mcpServerConfigHash,
  recordMcpToolStats,
  renameMcpToolStat,
  resetMcpToolStatsCache,
} from "../../src/main/agent/mcp-tool-stats";
import { summarizeToolArgs } from "../../src/main/agent/tool-args";
import {
  canonicalPath,
  MAX_PROJECT_DIRS,
  MAX_PROJECT_INSTRUCTION_BYTES,
  readProjectContextFiles,
  resolveProjectDirs,
} from "../../src/main/agent/project-context";
import {
  formatAnswerPrompt,
  isAnswerPrompt,
} from "../../src/main/agent/ask-answer-prompt";
import {
  disposeAll,
  readSessionActivity,
} from "../../src/main/agent/session-queue";
import { createLocalInvoker } from "../../src/main/api-server";
import { addEventSink } from "../../src/main/rpc/broadcast";
import { concatWav } from "../../src/main/tts/audio-merge";
import {
  ttsConfigured,
  ttsReadyReason,
  voiceMismatch,
} from "../../src/main/tts/config";
import type { TtsConfig } from "../../src/shared/types";
import {
  loadApiServerConfig,
  resolveApiListen,
  saveApiServerConfig,
  validateApiToken,
} from "../../src/main/api-server/config";
import { startApiServer } from "../../src/main/api-server/server";
import {
  readApiFragment,
  withApiFragment,
} from "../../src/shared/api-server-bridge";
import { createEmployee } from "../../src/main/db/employees";
import { deleteMessage } from "../../src/main/db/messages";
import { normalizeRefName, wrapRefName } from "../../src/shared/ref-names";
import {
  buildNativeContextMenu,
  type NativeContextMenuItem,
} from "../../src/shared/context-menu";
import {
  createChat,
  deleteChats,
  getChat,
  listChatSummaries,
  listRootChatsForCommand,
  listTaskGroupsOf,
} from "../../src/main/db/chats";
import {
  findChatBySession,
  getChatSource,
  rebindChatSource,
  setChatSource,
} from "../../src/main/db/integrations";
import {
  formatChatList,
  handleCommand,
  parseCommand,
} from "../../src/main/integrations/commands";
import { t } from "../../src/shared/l10n";
import type { ChatSearchHit } from "../../src/main/db/chat-search";
import { getReadCursor } from "../../src/main/db/read-cursors";
import {
  appendMessage,
  getMessageById,
  listMessages,
  validateMessageAttachments,
} from "../../src/main/db/messages";
import { readWorkRooms } from "../../src/main/work-status";
import {
  listLatestProgressByGroup,
  listPendingAsks,
} from "../../src/main/db/work-status";
import {
  listLatestInterruptedByGroup,
  listTaskGroups,
} from "../../src/main/db/task-groups";
import {
  forgetTaskProgressReminders,
  runTaskProgressReminderPass,
  type TaskProgressReminderDeps,
} from "../../src/main/task-progress-reminder";
import { getDbPath } from "../../src/main/data-dir";
import {
  getOsNotifier,
  getRevealer,
  setPlatform,
} from "../../src/main/platform";
import {
  databaseMaintenanceDeps,
  forgetDatabaseMaintenanceState,
  runDatabaseMaintenance,
  shouldCompact,
  type DatabaseStats,
} from "../../src/main/db-maintenance";
import { forgetWorkedChats } from "../../src/main/work-status-linger";
import type { RunningSessionRef } from "../../src/main/work-status-runs";
import {
  MAX_WORK_ROOMS,
  ROOM_LINGER_MS,
} from "../../src/shared/constants/work-status";
import { TASK_PROGRESS_REMINDER_INTERVAL_MS } from "../../src/shared/constants/task-progress-reminder";
import {
  MAX_READER_PDF_BYTES,
  MAX_READER_TEXT_BYTES,
  MAX_TOOL_ATTACHMENTS,
} from "../../src/shared/constants/attachments";
import {
  parseReaderRequest,
  readAttachmentDocument,
  resolveReaderResource,
} from "../../src/main/attachment-reader";
import {
  readerKindForAttachment,
  readerKindForPath,
} from "../../src/shared/attachment-reader";
import type {
  MessageAttachment,
  MessageStep,
  WorkRoomsPayload,
} from "../../src/shared/types";
import { sweepTransferTempRoot } from "../../src/main/file-browser";
import { registerRemoteHandlers } from "../../src/main/ipc";
import { initLocale } from "../../src/main/locale";
import { createMapBinder } from "../../src/main/rpc/binders";
import {
  sendToRenderer,
  setEventBroadcaster,
} from "../../src/main/rpc/broadcast";
import { RemoteClient } from "../../src/main/rpc/grpc-client";
import type {
  CallContext,
  Handler,
  Subscriber,
} from "../../src/main/rpc/types";
import { startRpcServer } from "../../src/main/server/rpc-server";
import { subscribers } from "../../src/main/server/subscribers";
import { APP_VERSION } from "../../src/main/version";
import protoSource from "../../src/main/rpc/imboss.proto?raw";
import { isPreviewableImagePath } from "../../src/shared/image-attachments";
import {
  displayNameForPath,
  isAbsolutePosixPathText,
  isAbsoluteWindowsPathText,
  MAX_PATH_TEXT_LENGTH,
  pathInCodeSpan,
  splitTextPaths,
  type PathTargetInfo,
} from "../../src/shared/path-links";
import { registerFileHandlers } from "../../src/main/ipc/files";
import {
  chatIdFromNotificationId,
  chatNotificationId,
} from "../../src/main/desktop/notification-chat-id";
import {
  setPendingChatFocus,
  takePendingChatFocus,
} from "../../src/main/pending-chat-focus";

const TOKEN = "equivalence-harness-token-0123456789";

let failures = 0;
let checks = 0;

function check(label: string, ok: boolean, detail?: string): void {
  checks += 1;
  if (!ok) failures += 1;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${label}${detail !== undefined ? ` — ${detail}` : ""}`,
  );
}

/** True when `fn` throws — asserts a rejection at a trust boundary. */
function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

/** True when the async `fn` rejects — the tool/async counterpart of `throws`. */
async function rejects(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

/** A subscriber that records nothing (the reference path never pushes). */
const nullSubscriber: Subscriber = {
  id: "harness-null",
  alive: true,
  send: () => {
    /* reference path: pushes are irrelevant */
  },
  onClose: () => () => {
    /* nothing registered */
  },
};

function referenceContext(): CallContext {
  return { subscriber: nullSubscriber };
}

/** A minimal MCP Streamable-HTTP server serving `tools/list` for probe checks. */
async function startMockMcpEndpoint(
  tools: unknown[],
  options: { hang?: boolean; delayMs?: number } = {},
): Promise<{
  url: string;
  listCalls: () => number;
  close: () => Promise<void>;
}> {
  let listCalls = 0;
  const server = createServer((req, res) => {
    if (options.hang) return; // accept the request and never answer
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let message: { id?: unknown; method?: unknown } = {};
      try {
        message = JSON.parse(body) as typeof message;
      } catch {
        /* not JSON: answer an empty result below */
      }
      const reply = (result: unknown): void => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      };
      if (message.method === "initialize") {
        reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "harness-mcp", version: "0.1" },
        });
      } else if (message.method === "notifications/initialized") {
        res.writeHead(202).end();
      } else if (message.method === "tools/list") {
        listCalls += 1;
        if (options.delayMs) {
          setTimeout(() => reply({ tools }), options.delayMs);
        } else {
          reply({ tools });
        }
      } else {
        reply({});
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    listCalls: () => listCalls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function countJsonlFiles(root: string): number {
  if (!existsSync(root)) return 0;
  let count = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) count += countJsonlFiles(path);
    else if (path.endsWith(".jsonl")) count += 1;
  }
  return count;
}

/**
 * Pi codemode auto-decision (research report §6 / review §7): exposure
 * threshold, stats cache, observer extension (stats, active-set cleanup,
 * activation, nested imb_* guard), kill switch, worker env and the real probe
 * against a local mock MCP endpoint.
 */
async function runCodemodeAutoChecks(): Promise<void> {
  const savedCodemode = process.env["IMBOSS_CODEMODE"];
  const savedWorkers = process.env["PI_CODEMODE_MAX_WORKERS"];
  const savedWorkdir = process.env["IMBOSS_DATA_ROOT"] ?? "";
  const agentRoot = join(savedWorkdir, "agent");
  const sessionsDir = join(agentRoot, "sessions");
  const servers: Array<{ close: () => Promise<void> }> = [];
  const statsNames = new Set<string>();
  const restoreEnv = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const httpServer = (name: string, url: string) => ({
    name,
    description: "",
    config: { transport: "http" as const, url, headers: {} },
  });
  try {
    // --- constants / helpers ---------------------------------------------
    check(
      "codemode declChars threshold is 4000",
      CODEMODE_DECL_CHARS_THRESHOLD === 4000,
    );
    check(
      "codemode worker default is 8",
      DEFAULT_PI_CODEMODE_MAX_WORKERS === 8,
    );
    check(
      "MCP namespace mirrors pi-mcp (mcp__<server>, - becomes _)",
      mcpNamespaceOf("my-server_a") === "mcp__my_server_a",
    );
    const measured = measureToolDeclarations([
      {
        name: "t",
        description: "ab",
        parameters: { type: "object", properties: { a: { type: "string" } } },
      },
    ]);
    check(
      "tool declaration size counts {name,description,parameters}",
      measured.toolCount === 1 &&
        measured.declChars ===
          JSON.stringify({
            name: "t",
            description: "ab",
            parameters: {
              type: "object",
              properties: { a: { type: "string" } },
            },
          }).length,
    );

    // --- worker env -------------------------------------------------------
    delete process.env["PI_CODEMODE_MAX_WORKERS"];
    ensureCodemodeWorkerEnv();
    check(
      "ensureCodemodeWorkerEnv sets the default 8 when unset",
      process.env["PI_CODEMODE_MAX_WORKERS"] === "8",
    );
    process.env["PI_CODEMODE_MAX_WORKERS"] = "3";
    ensureCodemodeWorkerEnv();
    check(
      "ensureCodemodeWorkerEnv keeps an explicit positive integer",
      process.env["PI_CODEMODE_MAX_WORKERS"] === "3",
    );
    for (const bad of ["abc", "0", "-2", ""]) {
      process.env["PI_CODEMODE_MAX_WORKERS"] = bad;
      ensureCodemodeWorkerEnv();
      check(
        `ensureCodemodeWorkerEnv replaces invalid value ${JSON.stringify(bad)}`,
        process.env["PI_CODEMODE_MAX_WORKERS"] === "8",
      );
    }
    restoreEnv("PI_CODEMODE_MAX_WORKERS", savedWorkers);

    // --- stats cache ------------------------------------------------------
    check(
      "codemode stats file lives under the agent root",
      getMcpToolStatsPath() === join(agentRoot, "mcp-tool-stats.json"),
    );
    const statsName = "harness-stats";
    statsNames.add(statsName);
    forgetMcpToolStat(statsName);
    await flushMcpToolStats();
    const firstRecord = {
      toolCount: 2,
      declChars: 1234,
      demotedCount: 0,
      configHash: "hash-a",
    };
    check(
      "recordMcpToolStats stores a new measurement",
      recordMcpToolStats(statsName, firstRecord) === true,
    );
    check(
      "recordMcpToolStats skips an unchanged measurement",
      recordMcpToolStats(statsName, firstRecord) === false,
    );
    await flushMcpToolStats();
    const statsFile = JSON.parse(
      readFileSync(getMcpToolStatsPath(), "utf8"),
    ) as {
      version?: unknown;
      servers?: Record<string, Record<string, unknown>>;
    };
    check(
      "stats file is written as version 1 JSON",
      statsFile.version === 1 &&
        statsFile.servers?.[statsName]?.["declChars"] === 1234,
    );
    resetMcpToolStatsCache();
    check(
      "stats reload from disk after a cache reset",
      getMcpToolStats(statsName)?.declChars === 1234,
    );
    writeFileSync(getMcpToolStatsPath(), "{ not json", "utf8");
    resetMcpToolStatsCache();
    check(
      "a corrupt stats file degrades to an empty cache",
      getMcpToolStats(statsName) === undefined,
    );
    recordMcpToolStats(statsName, firstRecord);
    renameMcpToolStat(statsName, "harness-stats-renamed");
    statsNames.add("harness-stats-renamed");
    check(
      "renameMcpToolStat moves the entry",
      getMcpToolStats(statsName) === undefined &&
        getMcpToolStats("harness-stats-renamed")?.declChars === 1234,
    );
    check(
      "forgetMcpToolStat removes the entry",
      forgetMcpToolStat("harness-stats-renamed") === true &&
        getMcpToolStats("harness-stats-renamed") === undefined,
    );

    // --- exposure plan ----------------------------------------------------
    const planBig = httpServer("harness-plan-big", "http://127.0.0.1:1/big");
    const planSmall = httpServer(
      "harness-plan-small",
      "http://127.0.0.1:1/small",
    );
    for (const name of [planBig.name, planSmall.name]) {
      statsNames.add(name);
      forgetMcpToolStat(name);
    }
    const unknownPlan = planMcpExposure([planBig, planSmall]);
    check(
      "unknown servers stay direct and leave codemode unavailable",
      unknownPlan.decisions.every((d) => d.exposure === "direct") &&
        unknownPlan.available === false,
    );
    const recordPlan = (
      server: typeof planBig,
      declChars: number,
      extra: {
        demotedCount?: number;
        probeFailed?: boolean;
        configHash?: string;
      } = {},
    ) =>
      recordMcpToolStats(server.name, {
        toolCount: 3,
        declChars,
        demotedCount: extra.demotedCount ?? 0,
        configHash: extra.configHash ?? mcpServerConfigHash(server),
        ...(extra.probeFailed ? { probeFailed: true } : {}),
      });
    recordPlan(planBig, 3999);
    const below = planMcpExposure([planBig]);
    check(
      "declChars 3999 keeps direct exposure",
      below.decisions[0]?.exposure === "direct" && below.available === false,
    );
    recordPlan(planBig, 4000);
    const atThreshold = planMcpExposure([planBig]);
    check(
      "declChars 4000 switches to codemode exposure and makes codemode available",
      atThreshold.decisions[0]?.exposure === "codemode" &&
        atThreshold.available === true,
    );
    const changedConfig = {
      ...planBig,
      config: { ...planBig.config, headers: { "X-Test": "1" } },
    };
    check(
      "a changed config hash makes the stats unknown again (direct)",
      planMcpExposure([changedConfig]).decisions[0]?.exposure === "direct",
    );
    recordPlan(planBig, 9000, { probeFailed: true });
    const failedProbePlan = planMcpExposure([planBig]);
    check(
      "a failed probe forces direct and drops the stale numbers",
      failedProbePlan.decisions[0]?.exposure === "direct" &&
        failedProbePlan.decisions[0]?.declChars === 0 &&
        failedProbePlan.decisions[0]?.reason.includes("probe failed"),
    );
    recordPlan(planSmall, 100, { demotedCount: 1 });
    const demotedOnly = planMcpExposure([planSmall]);
    check(
      "a demoted tool makes codemode available without changing exposure",
      demotedOnly.decisions[0]?.exposure === "direct" &&
        demotedOnly.available === true,
    );
    const changedSmall = {
      ...planSmall,
      config: { ...planSmall.config, headers: { "X-Test": "1" } },
    };
    const staleSmall = planMcpExposure([changedSmall]);
    check(
      "stale stats (config changed) zero the demoted count so codemode stays unavailable",
      staleSmall.decisions[0]?.exposure === "direct" &&
        staleSmall.decisions[0]?.demotedCount === 0 &&
        staleSmall.available === false,
    );
    recordPlan(planSmall, 100, { demotedCount: 1, probeFailed: true });
    const failedDemoted = planMcpExposure([planSmall]);
    check(
      "a failed probe zeroes a cached demoted count too",
      failedDemoted.decisions[0]?.demotedCount === 0 &&
        failedDemoted.available === false,
    );
    recordPlan(planBig, 9000);
    process.env["IMBOSS_CODEMODE"] = "off";
    const disabledPlan = planMcpExposure([planBig, planSmall]);
    check(
      "kill switch (IMBOSS_CODEMODE=off) forces direct exposure and hides codemode",
      isCodemodeDisabled() === true &&
        disabledPlan.decisions.every((d) => d.exposure === "direct") &&
        disabledPlan.available === false,
    );
    restoreEnv("IMBOSS_CODEMODE", savedCodemode);
    for (const name of [planBig.name, planSmall.name]) forgetMcpToolStat(name);

    // --- mcp entry mapping ------------------------------------------------
    const mapped = toMcpServerEntries([planBig, planSmall], {}, (name) =>
      name === planBig.name ? "codemode" : "direct",
    );
    check(
      "toMcpServerEntries writes the exposure explicitly",
      mapped[0]?.config.exposure === "codemode" &&
        mapped[1]?.config.exposure === "direct" &&
        toMcpServerEntries([planBig], {})[0]?.config.exposure === "direct",
    );

    // --- prompt constants / tool-args ------------------------------------
    check(
      "codemode has a [tools] snippet",
      BASE_TOOL_SNIPPETS["codemode"] ===
        "Run JavaScript that calls other tools",
    );
    check(
      "codemode guidelines are separate from the frozen platform lists",
      CODEMODE_TOOL_GUIDELINES.length > 0 &&
        CODEMODE_TOOL_GUIDELINES.every(
          (line) =>
            !TOOLS_GUIDELINES.includes(line) &&
            !WINDOWS_TOOLS_GUIDELINES.includes(line),
        ),
    );
    const promptBase = {
      personaParts: ["## Persona\n\nBe brief."],
      isAssistant: false,
      name: "Ada",
      role: "Researcher",
      employeeId: 7,
      chatId: 42,
      fromChatId: null,
      directChat: false,
      autoSkillEnabled: true,
      skillsDir: "/tmp/imboss-skills",
    };
    const withCodemodePrompt = buildEmployeeSystemPrompt({
      ...promptBase,
      toolEntries: [
        { name: "read", snippet: "Read file contents" },
        { name: "codemode", snippet: BASE_TOOL_SNIPPETS["codemode"] ?? "" },
      ],
      toolsGuidelines: [...TOOLS_GUIDELINES, ...CODEMODE_TOOL_GUIDELINES],
    });
    const withoutCodemodePrompt = buildEmployeeSystemPrompt({
      ...promptBase,
      toolEntries: [{ name: "read", snippet: "Read file contents" }],
      toolsGuidelines: [...TOOLS_GUIDELINES],
    });
    check(
      "codemode adds its [tools] line and guidelines only when enabled",
      withCodemodePrompt.includes(
        "- codemode: Run JavaScript that calls other tools",
      ) &&
        withCodemodePrompt.includes(CODEMODE_TOOL_GUIDELINES[0] ?? "") &&
        !withoutCodemodePrompt.includes("- codemode:") &&
        !withoutCodemodePrompt.includes("Use codemode to batch"),
    );
    const codemodeSummary = summarizeToolArgs("codemode", {
      code: "\n  const a = await tools.read({ path: 'x' });\nconst b = 2;",
    });
    check(
      "tool-args summarizes a codemode script by first line and length",
      codemodeSummary.includes("const a = await tools.read") &&
        codemodeSummary.includes("chars") &&
        !codemodeSummary.includes("const b = 2"),
      codemodeSummary,
    );
    const longLine = summarizeToolArgs("codemode", {
      code: `${"x".repeat(400)}\nnext`,
    });
    check(
      "tool-args caps the codemode first line",
      longLine.includes("…") && longLine.length <= 160,
    );
    check(
      "tool-args returns empty for a codemode call without code",
      summarizeToolArgs("codemode", {}) === "",
    );

    // --- observer extension (fake ExtensionAPI) ---------------------------
    const obsServer = httpServer("harness-obs", "http://127.0.0.1:1/obs");
    statsNames.add(obsServer.name);
    forgetMcpToolStat(obsServer.name);
    const obsNamespace = mcpNamespaceOf(obsServer.name);
    type FakeTool = {
      name: string;
      description?: string;
      parameters?: unknown;
      exposure: string;
      namespace?: { name: string };
    };
    const obsTools: FakeTool[] = [
      { name: "read", exposure: "direct" },
      { name: "codemode", exposure: "model-only" },
      {
        name: `${obsNamespace}__big`,
        description: "B".repeat(4500),
        parameters: {},
        exposure: "direct",
        namespace: { name: obsNamespace },
      },
      {
        name: `${obsNamespace}__flat`,
        description: "flat",
        parameters: {},
        exposure: "deferred",
        namespace: { name: obsNamespace },
      },
      {
        name: `${obsNamespace}__demoted`,
        description: "demoted",
        parameters: {},
        exposure: "codemode",
        namespace: { name: obsNamespace },
      },
    ];
    let activeNames = [
      "read",
      "codemode",
      `${obsNamespace}__big`,
      `${obsNamespace}__flat`,
      `${obsNamespace}__demoted`,
    ];
    const handlers: Record<string, Array<(event: unknown) => unknown>> = {};
    const fakePi = {
      on: (event: string, handler: (payload: unknown) => unknown): void => {
        (handlers[event] ??= []).push(handler);
      },
      getAllTools: () => obsTools,
      getActiveTools: () => [...activeNames],
      setActiveTools: (names: string[]): void => {
        activeNames = [...names];
      },
    };
    const observer = createCodemodeObserverExtension({
      servers: [obsServer],
    });
    (observer as (api: unknown) => void)(fakePi);
    await handlers["before_agent_start"]?.[0]?.({});
    check(
      "observer cleans non-declarable tools from the active set and records stats",
      JSON.stringify(activeNames) ===
        JSON.stringify(["read", "codemode", `${obsNamespace}__big`]) &&
        getMcpToolStats(obsServer.name)?.toolCount === 3 &&
        getMcpToolStats(obsServer.name)?.demotedCount === 1 &&
        (getMcpToolStats(obsServer.name)?.declChars ?? 0) >= 4500,
    );
    // Activation on the first request: no codemode active yet, big tools measured.
    activeNames = ["read", `${obsNamespace}__big`];
    await handlers["before_agent_start"]?.[0]?.({});
    check(
      "observer activates codemode when a server's tools cross the threshold",
      activeNames.includes("codemode") &&
        activeNames.includes(`${obsNamespace}__big`),
    );
    // turn_start repeats the cleanup for a server that connected mid-run.
    activeNames = ["read", "codemode", `${obsNamespace}__flat`];
    await handlers["turn_start"]?.[0]?.({});
    check(
      "turn_start cleanup drops a mid-run activated codemode-exposed tool",
      JSON.stringify(activeNames) === JSON.stringify(["read", "codemode"]),
    );
    const nestedBlocked = (await handlers["tool_call"]?.[0]?.({
      toolName: "imb_ask",
      input: {},
      toolCallId: "c1/1",
      parentToolCallId: "c1",
    })) as { block?: boolean; reason?: string } | undefined;
    const directAllowed = await handlers["tool_call"]?.[0]?.({
      toolName: "imb_ask",
      input: {},
      toolCallId: "c2",
    });
    const nestedReadAllowed = await handlers["tool_call"]?.[0]?.({
      toolName: "read",
      input: {},
      toolCallId: "c3/1",
      parentToolCallId: "c3",
    });
    check(
      "tool_call guard blocks only imb_* calls made from a script",
      nestedBlocked?.block === true &&
        typeof nestedBlocked.reason === "string" &&
        nestedBlocked.reason.includes("imb_ask") &&
        directAllowed === undefined &&
        nestedReadAllowed === undefined,
    );
    forgetMcpToolStat(obsServer.name);

    // --- real probe against a mock MCP endpoint ---------------------------
    const mockTools = [
      {
        name: "small",
        description: "small tool",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
      },
      {
        name: "big",
        description: "B".repeat(5000),
        inputSchema: { type: "object", properties: { x: { type: "string" } } },
      },
      {
        name: "weird",
        description: "a provider-rejected parameter name",
        inputSchema: {
          type: "object",
          properties: { $vectorSearch: { type: "string" } },
        },
      },
    ];
    const mock = await startMockMcpEndpoint(mockTools);
    servers.push(mock);
    const mockServer = httpServer("harness-mock", mock.url);
    statsNames.add(mockServer.name);
    forgetMcpToolStat(mockServer.name);
    const sessionsBefore = countJsonlFiles(sessionsDir);
    await ensureMcpToolStats([mockServer]);
    await flushMcpToolStats();
    const mockStats = getMcpToolStats(mockServer.name);
    const expectedDecl = measureToolDeclarations(
      mockTools.map((tool) => ({
        name: `mcp__harness_mock__${tool.name}`,
        description: tool.description,
        parameters: tool.inputSchema,
      })),
    ).declChars;
    check(
      "probe measures a real tools/list (count, declaration size, demoted tools)",
      mockStats?.toolCount === 3 &&
        mockStats.declChars === expectedDecl &&
        mockStats.demotedCount === 1 &&
        mockStats.probeFailed === undefined &&
        mockStats.configHash === mcpServerConfigHash(mockServer),
      JSON.stringify({ got: mockStats?.declChars, expectedDecl }),
    );
    check(
      "probe does not create session files",
      countJsonlFiles(sessionsDir) === sessionsBefore,
    );
    const mockPlan = planMcpExposure([mockServer]);
    check(
      "a large probed server is exposed through codemode",
      mockPlan.decisions[0]?.exposure === "codemode" &&
        mockPlan.available === true,
    );
    await ensureMcpToolStats([mockServer]);
    check(
      "cached stats prevent another probe",
      mock.listCalls() === 1,
      `tools/list calls: ${mock.listCalls()}`,
    );
    const reconfigServer = {
      ...mockServer,
      config: {
        ...mockServer.config,
        headers: { "X-Test": "1" },
      },
    };
    await ensureMcpToolStats([reconfigServer]);
    check(
      "a config change triggers a fresh probe",
      mock.listCalls() === 2 &&
        getMcpToolStats(mockServer.name)?.configHash ===
          mcpServerConfigHash(reconfigServer),
    );

    const deadServer = httpServer("harness-dead", "http://127.0.0.1:1/mcp");
    statsNames.add(deadServer.name);
    forgetMcpToolStat(deadServer.name);
    await ensureMcpToolStats([deadServer], { timeoutMs: 2000 });
    check(
      "an unreachable server records a failed probe and stays direct",
      getMcpToolStats(deadServer.name)?.probeFailed === true &&
        planMcpExposure([deadServer]).decisions[0]?.exposure === "direct",
    );

    const hanging = await startMockMcpEndpoint([], { hang: true });
    servers.push(hanging);
    const hangServer = httpServer("harness-hang", hanging.url);
    statsNames.add(hangServer.name);
    forgetMcpToolStat(hangServer.name);
    const hangStarted = Date.now();
    await ensureMcpToolStats([hangServer], { timeoutMs: 250 });
    const hangElapsed = Date.now() - hangStarted;
    check(
      "a hanging server is bounded by the whole-probe budget",
      getMcpToolStats(hangServer.name)?.probeFailed === true &&
        hangElapsed < 1000,
      `elapsed ${hangElapsed} ms`,
    );

    // A probe for an outdated config must not overwrite the newer config's stats.
    const slowMock = await startMockMcpEndpoint(
      [
        {
          name: "slow",
          description: "S".repeat(5000),
          inputSchema: { type: "object", properties: {} },
        },
      ],
      { delayMs: 400 },
    );
    servers.push(slowMock);
    const fastMock = await startMockMcpEndpoint([
      {
        name: "fast",
        description: "small tool",
        inputSchema: { type: "object", properties: {} },
      },
    ]);
    servers.push(fastMock);
    const raceA = httpServer("harness-race", slowMock.url);
    const raceB = httpServer("harness-race", fastMock.url);
    statsNames.add(raceA.name);
    forgetMcpToolStat(raceA.name);
    const slowEnsure = ensureMcpToolStats([raceA], { timeoutMs: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const fastEnsure = ensureMcpToolStats([raceB], { timeoutMs: 2000 });
    await Promise.all([slowEnsure, fastEnsure]);
    await flushMcpToolStats();
    const raceStats = getMcpToolStats(raceA.name);
    check(
      "an outdated probe does not overwrite a newer config's stats",
      raceStats?.configHash === mcpServerConfigHash(raceB) &&
        raceStats?.declChars ===
          measureToolDeclarations([
            {
              name: "mcp__harness_race__fast",
              description: "small tool",
              parameters: { type: "object", properties: {} },
            },
          ]).declChars,
    );

    // The observer's active-set cleanup against the real Pi SDK: a transcript
    // that recorded an old MCP tool whose server is now codemode-exposed (its
    // tool registered late) must end up with that tool out of the active set.
    {
      const pi = await loadPiSdk();
      const sdkDir = join(agentRoot, "harness-codemode-sdk");
      mkdirSync(sdkDir, { recursive: true });
      const sessionCwd = sdkDir;
      const sessionFile = join(sdkDir, "session.jsonl");
      const recordedNames = [
        "read",
        "bash",
        "edit",
        "write",
        "codemode",
        "mcp__harness_obs_sdk__stale",
      ].map((name) => ({
        name,
        description: "recorded",
        parameters: { type: "object" },
      }));
      writeFileSync(
        sessionFile,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: "harness-codemode-cleanup",
          timestamp: new Date().toISOString(),
          cwd: sessionCwd,
        })}\n${JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: {
            role: "system",
            content: "",
            sections: { preamble: "x" },
            toolsAdded: recordedNames,
            timestamp: Date.now(),
          },
        })}\n`,
        "utf8",
      );
      const obsSdkServer = httpServer(
        "harness-obs-sdk",
        "http://127.0.0.1:1/obs-sdk",
      );
      statsNames.add(obsSdkServer.name);
      forgetMcpToolStat(obsSdkServer.name);
      const lateToolName = "mcp__harness_obs_sdk__stale";
      const lateMcpExtension = (api: unknown): void => {
        const typed = api as {
          on: (event: string, handler: () => void) => void;
          registerTool: (tool: unknown) => void;
        };
        typed.on("session_start", () => {
          setTimeout(() => {
            typed.registerTool({
              name: lateToolName,
              description: "late tool",
              parameters: { type: "object", properties: {} },
              exposure: "codemode",
              namespace: { name: "mcp__harness_obs_sdk" },
              execute: async () => ({
                content: [{ type: "text", text: "ok" }],
              }),
            });
          }, 60);
        });
      };
      const sdkSettingsManager = pi.SettingsManager.inMemory({});
      const sdkResourceLoader = new pi.DefaultResourceLoader({
        cwd: sessionCwd,
        agentDir: agentRoot,
        settingsManager: sdkSettingsManager,
        extensionFactories: [
          lateMcpExtension as never,
          createCodemodeObserverExtension({ servers: [obsSdkServer] }),
          pi.createCodemodeExtension({ models: false }),
        ],
      });
      await sdkResourceLoader.reload();
      const sdkModelRuntime = await getModelRuntime();
      const sdkSessionManager = pi.SessionManager.open(
        sessionFile,
        sdkDir,
        sessionCwd,
      );
      const created = await pi.createAgentSession({
        cwd: sessionCwd,
        agentDir: agentRoot,
        modelRuntime: sdkModelRuntime,
        resourceLoader: sdkResourceLoader,
        sessionManager: sdkSessionManager,
        settingsManager: sdkSettingsManager,
        tools: ["+codemode"],
      });
      const sdkSession = created.session;
      await sdkSession.bindExtensions({});
      const waitUntil = Date.now() + 2000;
      while (
        Date.now() < waitUntil &&
        !sdkSession.getActiveToolNames().includes(lateToolName)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      check(
        "SDK regression setup: a transcript-restored codemode-exposed tool activates when registered late",
        sdkSession.getActiveToolNames().includes(lateToolName),
      );
      const internals = sdkSession as unknown as {
        extensionRunner: {
          emitBeforeAgentStart: (
            trigger: unknown,
            options: unknown,
          ) => Promise<unknown>;
          emit: (event: unknown) => Promise<unknown>;
        };
        _currentBaseSystemPromptOptions: () => unknown;
      };
      await internals.extensionRunner.emitBeforeAgentStart(
        { type: "message", messageType: "prompt" },
        internals._currentBaseSystemPromptOptions(),
      );
      check(
        "observer before_agent_start drops the transcript-restored codemode-exposed tool from the active set",
        !sdkSession.getActiveToolNames().includes(lateToolName) &&
          sdkSession.getActiveToolNames().includes("read") &&
          sdkSession.getActiveToolNames().includes("codemode"),
      );
      (
        sdkSession as unknown as {
          setActiveToolsByName: (names: string[]) => void;
        }
      ).setActiveToolsByName([
        ...sdkSession.getActiveToolNames(),
        lateToolName,
      ]);
      await internals.extensionRunner.emit({ type: "turn_start" });
      check(
        "observer turn_start drops a mid-run activated codemode-exposed tool",
        !sdkSession.getActiveToolNames().includes(lateToolName),
      );
      try {
        await internals.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
      } catch {
        /* best-effort teardown of the throwaway session */
      }
      sdkSession.dispose();
      rmSync(sdkDir, { recursive: true, force: true });
      forgetMcpToolStat(obsSdkServer.name);
    }

    process.env["IMBOSS_CODEMODE"] = "off";
    const skipServer = httpServer("harness-skip", mock.url);
    statsNames.add(skipServer.name);
    forgetMcpToolStat(skipServer.name);
    const callsBeforeSkip = mock.listCalls();
    await ensureMcpToolStats([skipServer]);
    check(
      "the kill switch skips probing (no stats stored)",
      getMcpToolStats(skipServer.name) === undefined &&
        mock.listCalls() === callsBeforeSkip,
    );
    restoreEnv("IMBOSS_CODEMODE", savedCodemode);
  } finally {
    restoreEnv("IMBOSS_CODEMODE", savedCodemode);
    restoreEnv("PI_CODEMODE_MAX_WORKERS", savedWorkers);
    for (const name of statsNames) forgetMcpToolStat(name);
    await flushMcpToolStats();
    for (const server of servers) await server.close();
  }
}

/**
 * The attachment reader's main-side half: which extensions count as documents,
 * what `readAttachmentDocument` returns for each kind and failure, how the
 * `imb-reader:` view serves HTML + sibling resources inside one directory,
 * and the real channels the renderer calls (pushed into `READ_CASES` so the
 * in-process and gRPC transports are compared on them too).
 */
function runAttachmentReaderChecks(dataRoot: string): void {
  check(
    "reader classifies md / html / pdf / txt by extension",
    readerKindForAttachment("a.md") === "markdown" &&
      readerKindForAttachment("README.MARKDOWN") === "markdown" &&
      readerKindForAttachment("page.HTML") === "html" &&
      readerKindForAttachment("page.htm") === "html" &&
      readerKindForAttachment("paper.pdf") === "pdf" &&
      readerKindForAttachment("notes.txt") === "text" &&
      readerKindForAttachment("archive.md.bak") === null &&
      readerKindForAttachment("photo.png") === null &&
      readerKindForPath("/x/doc.MD") === "markdown",
  );

  const root = join(dataRoot, "harness-reader");
  const site = join(root, "site");
  mkdirSync(site, { recursive: true });
  const md = join(root, "doc.md");
  writeFileSync(md, "# Title\n\nbody\n");
  const txt = join(root, "notes.txt");
  writeFileSync(txt, "alpha\tbeta\n\n gamma\n");
  const pdf = join(root, "doc.pdf");
  writeFileSync(pdf, "%PDF-1.4\n%harness\n");
  const other = join(root, "data.json");
  writeFileSync(other, "{}\n");
  const bigText = join(root, "big.txt");
  writeFileSync(bigText, Buffer.alloc(MAX_READER_TEXT_BYTES + 1, 0x61));
  const bigPdf = join(root, "big.pdf");
  writeFileSync(bigPdf, Buffer.alloc(MAX_READER_PDF_BYTES + 1, 0x20));
  const html = join(site, "index.html");
  writeFileSync(
    html,
    "<!doctype html><html><head><title>Site</title></head><body><h1>Hi</h1></body></html>",
  );
  writeFileSync(join(site, "style.css"), "h1{color:red}");
  writeFileSync(join(root, "outside.txt"), "secret");
  let linked = true;
  let linkMd = "";
  try {
    symlinkSync(md, join(root, "link.md"));
    linkMd = join(root, "link.md");
    symlinkSync(join(root, "outside.txt"), join(site, "escape.txt"));
  } catch {
    linked = false;
  }

  const mdResult = readAttachmentDocument(md);
  check(
    "a markdown document reads back as UTF-8 text",
    mdResult.status === "ok" &&
      mdResult.kind === "markdown" &&
      mdResult.text === "# Title\n\nbody\n",
    JSON.stringify(mdResult),
  );
  const txtResult = readAttachmentDocument(txt);
  check(
    "a .txt document reads back as text without mangling indentation",
    txtResult.status === "ok" &&
      txtResult.kind === "text" &&
      txtResult.text === "alpha\tbeta\n\n gamma\n",
  );
  const pdfResult = readAttachmentDocument(pdf);
  check(
    "a PDF reads back as base64 bytes",
    pdfResult.status === "ok" &&
      pdfResult.kind === "pdf" &&
      Buffer.from(pdfResult.base64, "base64").toString("utf8") ===
        "%PDF-1.4\n%harness\n",
    JSON.stringify(pdfResult).slice(0, 120),
  );
  const otherResult = readAttachmentDocument(other);
  check(
    "a non-document extension is refused as not-a-document",
    otherResult.status === "unavailable" &&
      otherResult.reason === "not-a-document",
  );
  const missingResult = readAttachmentDocument(join(root, "gone.md"));
  check(
    "a missing document reports missing",
    missingResult.status === "unavailable" &&
      missingResult.reason === "missing",
  );
  const bigTextResult = readAttachmentDocument(bigText);
  check(
    "text documents over the 1 MiB cap are refused as too-large",
    bigTextResult.status === "unavailable" &&
      bigTextResult.reason === "too-large",
  );
  const bigPdfResult = readAttachmentDocument(bigPdf);
  check(
    "PDFs over the 10 MiB cap are refused as too-large",
    bigPdfResult.status === "unavailable" &&
      bigPdfResult.reason === "too-large",
  );
  if (linked) {
    const linkResult = readAttachmentDocument(linkMd);
    check(
      "a symlinked document path is refused (lstat must see a regular file)",
      linkResult.status === "unavailable" && linkResult.reason === "unreadable",
      JSON.stringify(linkResult),
    );
  }

  const htmlResult = readAttachmentDocument(html);
  const view = parseReaderRequest(
    htmlResult.status === "ok" && htmlResult.kind === "html"
      ? htmlResult.url
      : "",
  );
  check(
    "an HTML document returns an imb-reader view URL (token only, no path)",
    htmlResult.status === "ok" &&
      htmlResult.kind === "html" &&
      htmlResult.url.startsWith("imb-reader://") &&
      !htmlResult.url.includes("harness-reader"),
    JSON.stringify(htmlResult),
  );
  check("the view URL parses back to a token", view !== null);
  const token = view?.token ?? "";
  const entry = resolveReaderResource(token, "");
  const entryHtml =
    entry.status === "ok"
      ? Buffer.from(entry.base64, "base64").toString("utf8")
      : "";
  check(
    "the HTML entry is served with a CSP and the external-link bridge injected",
    entry.status === "ok" &&
      entry.contentType.startsWith("text/html") &&
      entry.csp !== undefined &&
      entry.csp.includes("script-src") &&
      entryHtml.includes("window.open") &&
      entryHtml.includes("<h1>Hi</h1>"),
    entry.status === "ok" ? entry.contentType : entry.status,
  );
  const css = resolveReaderResource(token, "/style.css");
  check(
    "a sibling resource resolves inside the document folder with its MIME",
    css.status === "ok" &&
      css.contentType === "text/css; charset=utf-8" &&
      Buffer.from(css.base64, "base64").toString("utf8") === "h1{color:red}",
  );
  check(
    "a relative climb out of the folder is refused",
    resolveReaderResource(token, "/../outside.txt").status === "forbidden" &&
      resolveReaderResource(token, "/nested/../../outside.txt").status ===
        "forbidden",
  );
  check(
    "a backslash path is refused",
    resolveReaderResource(token, "/sub\\style.css").status === "forbidden",
  );
  if (linked) {
    check(
      "a symlink inside the folder cannot escape it",
      resolveReaderResource(token, "/escape.txt").status === "forbidden",
    );
  }
  check(
    "an unknown token is missing and a missing sibling is missing",
    resolveReaderResource("no-such-token", "/").status === "missing" &&
      resolveReaderResource(token, "/nope.css").status === "missing",
  );

  // The real channels the renderer calls, exercised through the transport
  // comparison as well (HTML is excluded there: each call mints a fresh random
  // token, so its URL legitimately differs between the two invocations).
  const chat = createChat("Harness attachment reader", [0]);
  const attached = appendMessage(chat.id, null, "reader docs", {
    attachments: [
      {
        name: "doc.md",
        size: statSync(md).size,
        type: "text/markdown",
        path: md,
      },
      {
        name: "notes.txt",
        size: statSync(txt).size,
        type: "text/plain",
        path: txt,
      },
      {
        name: "doc.pdf",
        size: statSync(pdf).size,
        type: "application/pdf",
        path: pdf,
      },
      {
        name: "index.html",
        size: statSync(html).size,
        type: "text/html",
        path: html,
      },
      {
        name: "gone.md",
        size: 7,
        type: "text/markdown",
        path: join(root, "gone.md"),
      },
      { name: "folder", size: 0, type: "folder", path: site, kind: "folder" },
    ],
  });
  READ_CASES.push({
    channel: "messages:attachmentDocument",
    args: [attached.id, 0],
  });
  READ_CASES.push({
    channel: "messages:attachmentDocument",
    args: [attached.id, 1],
  });
  READ_CASES.push({
    channel: "messages:attachmentDocument",
    args: [attached.id, 2],
  });
  READ_CASES.push({
    channel: "messages:attachmentDocument",
    args: [attached.id, 4],
  });
  READ_CASES.push({
    channel: "messages:attachmentDocument",
    args: [attached.id, 5],
  });
  READ_CASES.push({
    channel: "files:readerResource",
    args: [token, "/style.css"],
  });

  const draftFile = join(root, "draft.md");
  writeFileSync(draftFile, "draft body\n");
  READ_CASES.push({ channel: "files:readDraftDocument", args: [draftFile] });
  READ_CASES.push({ channel: "files:readDraftDocument", args: [other] });
}

/**
 * Path links in message text: the shared splitter rule (which strings are an
 * absolute path, and where it ends inside running prose), the main channels a
 * clicked path link calls (`files:pathTarget`, `files:openFolderPath`,
 * `files:revealPath`) against a fake revealer, the notification-id helpers of
 * the cold-start notification route, and the one-shot pending-chat pull.
 */
async function runPathLinkChecks(dataRoot: string): Promise<void> {
  const summarize = (text: string): string =>
    splitTextPaths(text)
      .map((part) => (part.type === "path" ? `<${part.path}>` : part.value))
      .join("");

  check(
    "a path in prose is split out as a link",
    summarize("See /Users/x/report.md for details") ===
      "See </Users/x/report.md> for details",
    summarize("See /Users/x/report.md for details"),
  );
  check(
    "sentence punctuation around a path stays plain text",
    summarize("(/Users/x/report.md).") === "(</Users/x/report.md>)." &&
      summarize("（/Users/x/report.md）。") === "（</Users/x/report.md>）。" &&
      summarize("at /Users/x/a.md, then") === "at </Users/x/a.md>, then",
    summarize("(/Users/x/report.md)."),
  );
  check(
    "a path glued to Chinese prose is still a link",
    summarize("路径：/Users/x/report.md，然后") ===
      "路径：</Users/x/report.md>，然后" &&
      summarize("见/Users/x/report.md。") === "见</Users/x/report.md>。",
    summarize("路径：/Users/x/report.md，然后"),
  );
  check(
    "balanced brackets stay in the path, unbalanced trailing ones do not",
    summarize("shot /tmp/a(1).png done") === "shot </tmp/a(1).png> done" &&
      summarize("/tmp/a(1).png)") === "</tmp/a(1).png>)",
    summarize("/tmp/a(1).png)"),
  );
  check(
    "URLs, fractions and glued identifiers never yield a path",
    summarize("https://example.com/Users/x/a.md") ===
      "https://example.com/Users/x/a.md" &&
      summarize("1/2/3 and 4/5") === "1/2/3 and 4/5" &&
      summarize("foo/Users/x") === "foo/Users/x" &&
      summarize("and/or") === "and/or" &&
      summarize("path:/Users/x") === "path:/Users/x",
    summarize("https://example.com/Users/x/a.md"),
  );
  check(
    "a POSIX path needs a non-slash segment right after the slash",
    summarize("/ and //host/share") === "/ and //host/share",
    summarize("/ and //host/share"),
  );
  check(
    "boundary punctuation (=, dashes, ellipsis, arrow) lets a glued path through",
    summarize("cwd=/Users/x/a.md") === "cwd=</Users/x/a.md>" &&
      summarize("dir=C:\\Users\\x\\a.md") === "dir=<C:\\Users\\x\\a.md>" &&
      summarize("结论—/Users/x/a.md") === "结论—</Users/x/a.md>" &&
      summarize("输出…/Users/x/a.md") === "输出…</Users/x/a.md>" &&
      summarize("→/Users/x/a.md") === "→</Users/x/a.md>",
    summarize("cwd=/Users/x/a.md"),
  );
  check(
    "Windows drive paths are split out and trimmed like POSIX ones",
    summarize("at C:\\Users\\x\\a.md.") === "at <C:\\Users\\x\\a.md>." &&
      summarize("see C:/Users/x/a.md，ok") === "see <C:/Users/x/a.md>，ok" &&
      summarize("abcC:\\Users\\x") === "abcC:\\Users\\x",
    summarize("at C:\\Users\\x\\a.md."),
  );
  check(
    "an over-long path is not turned into a link",
    summarize(`/${"a".repeat(MAX_PATH_TEXT_LENGTH)}`) ===
      `/${"a".repeat(MAX_PATH_TEXT_LENGTH)}`,
  );

  check(
    "an inline code span is a path only when the whole span is one",
    pathInCodeSpan("/Users/x/My Doc/report.md") ===
      "/Users/x/My Doc/report.md" &&
      pathInCodeSpan("  /Users/x/a.md  ") === "/Users/x/a.md" &&
      pathInCodeSpan("C:\\Users\\x\\a.md") === "C:\\Users\\x\\a.md" &&
      pathInCodeSpan("data/visual-blocks.csv") === null &&
      pathInCodeSpan("frames/") === null &&
      pathInCodeSpan("some_var") === null &&
      pathInCodeSpan("/") === null &&
      pathInCodeSpan("") === null,
  );
  check(
    "whole-string absolute path predicates reject relative / malformed input",
    isAbsolutePosixPathText("/a/b") &&
      !isAbsolutePosixPathText("a/b") &&
      !isAbsolutePosixPathText("//a/b") &&
      isAbsoluteWindowsPathText("C:\\a") &&
      isAbsoluteWindowsPathText("d:/a") &&
      !isAbsoluteWindowsPathText("C:a") &&
      !isAbsoluteWindowsPathText("C:\\a?b") &&
      !isAbsoluteWindowsPathText("a/b"),
  );
  check(
    "the display name is the last segment for either separator",
    displayNameForPath("/Users/x/frames/") === "frames" &&
      displayNameForPath("C:\\Users\\x\\a.md") === "a.md" &&
      displayNameForPath("/") === "/",
  );

  check(
    "notification ids round-trip a chat id and reject anything else",
    chatNotificationId(7) === "imboss:chat:7" &&
      chatIdFromNotificationId(chatNotificationId(7)) === 7 &&
      chatIdFromNotificationId("imboss:chat:0") === null &&
      chatIdFromNotificationId("imboss:chat:7x") === null &&
      chatIdFromNotificationId("other") === null &&
      chatIdFromNotificationId(null) === null,
  );
  setPendingChatFocus(5);
  const pendingFirst = takePendingChatFocus();
  const pendingSecond = takePendingChatFocus();
  setPendingChatFocus(0);
  check(
    "taking the pending chat focus consumes it once",
    pendingFirst === 5 &&
      pendingSecond === null &&
      takePendingChatFocus() === null,
    `${String(pendingFirst)}/${String(pendingSecond)}`,
  );

  // The real channels a clicked path link calls, against a fake revealer.
  const handlers = new Map<string, Handler>();
  registerFileHandlers(createMapBinder(handlers));
  const call = async (channel: string, value: unknown): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`channel not registered: ${channel}`);
    return await handler(referenceContext(), value);
  };
  const opened: string[] = [];
  const revealed: string[] = [];
  const previousRevealer = getRevealer();
  setPlatform({
    revealer: {
      showItemInFolder: (path) => {
        revealed.push(path);
      },
      openPath: async (path) => {
        opened.push(path);
        return "";
      },
    },
  });
  const root = join(dataRoot, "harness-path-links");
  const frames = join(root, "frames");
  mkdirSync(frames, { recursive: true });
  const md = join(root, "report.md");
  writeFileSync(md, "# Report\n");
  const txt = join(root, "notes.txt");
  writeFileSync(txt, "hello\n");
  const png = join(root, "pic.png");
  writeFileSync(png, "png-bytes");
  const other = join(root, "data.bin");
  writeFileSync(other, "bin");
  const gone = join(root, "gone.md");
  const targetOf = async (path: unknown): Promise<PathTargetInfo> =>
    (await call("files:pathTarget", path)) as PathTargetInfo;
  try {
    const mdInfo = await targetOf(md);
    check(
      "pathTarget classifies a markdown file with its reader kind and size",
      mdInfo.status === "file" &&
        mdInfo.name === "report.md" &&
        mdInfo.readerKind === "markdown" &&
        mdInfo.image === false &&
        mdInfo.size === 9,
      JSON.stringify(mdInfo),
    );
    const txtInfo = await targetOf(txt);
    check(
      "pathTarget classifies a txt file as text reader",
      txtInfo.status === "file" && txtInfo.readerKind === "text",
      JSON.stringify(txtInfo),
    );
    const pngInfo = await targetOf(png);
    check(
      "pathTarget flags a previewable image for the image viewer",
      pngInfo.status === "file" &&
        pngInfo.readerKind === null &&
        pngInfo.image === true,
      JSON.stringify(pngInfo),
    );
    const otherInfo = await targetOf(other);
    check(
      "pathTarget leaves an unknown file for reveal-in-folder",
      otherInfo.status === "file" &&
        otherInfo.readerKind === null &&
        otherInfo.image === false,
      JSON.stringify(otherInfo),
    );
    const folderInfo = await targetOf(frames);
    check(
      "pathTarget reports a folder as a folder",
      folderInfo.status === "folder" &&
        folderInfo.name === "frames" &&
        folderInfo.size === null,
      JSON.stringify(folderInfo),
    );
    const missingInfo = await targetOf(gone);
    check(
      "pathTarget reports a missing path without reading anything",
      missingInfo.status === "missing" && missingInfo.name === "gone.md",
      JSON.stringify(missingInfo),
    );
    check(
      "pathTarget treats relative / oversized / NUL paths as missing",
      (await targetOf("relative/x.md")).status === "missing" &&
        (await targetOf(`/${"a".repeat(MAX_PATH_TEXT_LENGTH)}`)).status ===
          "missing" &&
        (await targetOf("/tmp/a\0b")).status === "missing" &&
        (await targetOf(42)).status === "missing",
    );

    // Batch existence probe: only real existing paths may be linkified.
    const probed = (await call("files:existingPaths", [
      md,
      frames,
      other,
      gone,
      md,
      "relative/x.md",
      `/${"a".repeat(MAX_PATH_TEXT_LENGTH)}`,
      "/tmp/a\0b",
      42,
      null,
    ])) as string[];
    check(
      "existingPaths answers only the existing absolute paths, in order and deduplicated",
      Array.isArray(probed) &&
        probed.length === 3 &&
        probed[0] === md &&
        probed[1] === frames &&
        probed[2] === other,
      JSON.stringify(probed),
    );
    const probedNonArray = (await call("files:existingPaths", {
      path: md,
    })) as string[];
    const probedEmpty = (await call("files:existingPaths", [])) as string[];
    check(
      "existingPaths refuses a non-array argument and an empty batch",
      Array.isArray(probedNonArray) &&
        probedNonArray.length === 0 &&
        probedEmpty.length === 0,
      JSON.stringify({ probedNonArray, probedEmpty }),
    );
    READ_CASES.push({
      channel: "files:existingPaths",
      args: [[md, frames, other, gone, md, "relative/x.md", 42]],
    });

    await call("files:openFolderPath", frames);
    check(
      "openFolderPath opens an existing directory through the revealer",
      opened.length === 1 && opened[0] === frames,
      JSON.stringify(opened),
    );
    let folderRefusals = 0;
    for (const bad of [other, gone, "relative/dir", 7]) {
      try {
        await call("files:openFolderPath", bad);
      } catch {
        folderRefusals += 1;
      }
    }
    check(
      "openFolderPath refuses a file, a missing path, a relative path and a non-string",
      folderRefusals === 4 && opened.length === 1,
      `${folderRefusals} refusals, opened=${JSON.stringify(opened)}`,
    );
    await call("files:revealPath", other);
    check(
      "revealPath reveals an existing file through the revealer",
      revealed.length === 1 && revealed[0] === other,
      JSON.stringify(revealed),
    );
    let revealRefusals = 0;
    for (const bad of [gone, "relative/file", 7]) {
      try {
        await call("files:revealPath", bad);
      } catch {
        revealRefusals += 1;
      }
    }
    check(
      "revealPath refuses a missing path, a relative path and a non-string",
      revealRefusals === 3 && revealed.length === 1,
      `${revealRefusals} refusals, revealed=${JSON.stringify(revealed)}`,
    );
    // A macOS package directory is a directory on disk but `openPath` would
    // launch it as an application — it is revealed instead.
    const appBundle = join(root, "Calculator.app");
    mkdirSync(join(appBundle, "Contents"), { recursive: true });
    await call("files:openFolderPath", appBundle);
    await call("files:openFolderPath", `${appBundle}/`);
    check(
      "openFolderPath reveals a package directory (.app) instead of launching it",
      opened.length === 1 &&
        revealed.length === 3 &&
        revealed[1] === appBundle &&
        revealed[2] === `${appBundle}/`,
      `opened=${JSON.stringify(opened)} revealed=${JSON.stringify(revealed)}`,
    );

    READ_CASES.push({ channel: "files:pathTarget", args: [md] });
    READ_CASES.push({ channel: "files:pathTarget", args: [frames] });
    READ_CASES.push({ channel: "files:pathTarget", args: [other] });
    READ_CASES.push({ channel: "files:pathTarget", args: [gone] });
  } finally {
    setPlatform({ revealer: previousRevealer });
  }
}

async function main(): Promise<void> {
  const suite = readSuite();
  const dataRoot = mkdtempSync(join(tmpdir(), "imboss-equivalence-"));
  process.env["IMBOSS_DATA_ROOT"] = dataRoot;

  try {
    const handlers = new Map<string, Handler>();
    registerRemoteHandlers(createMapBinder(handlers));
    initDatabase();
    initLocale();
    materializeBuiltinSkills();

    // Event pushes from business code must reach the registry (this is what
    // `server/bootstrap.ts` installs).
    setEventBroadcaster((channel, payload) => {
      subscribers.broadcast(channel, payload, payload !== undefined);
    });

    // Pure prompt plumbing, independent of the transport suites below: the
    // per-turn "the boss typed this" hint must compose and split byte-exactly,
    // or the session view would either lose the boss's words or show the hint.
    runBossDirectHintChecks();
    // The default native context menu's content rules (applied by the desktop
    // shell to right-clicks the renderer leaves alone).
    runNativeContextMenuChecks();
    // The composer's reference encoding (what a picked `@`/`#` candidate writes
    // into the message). Pure and shared, so it is asserted here instead of
    // through the UI.
    runRefNameChecks();
    // Comments: the `[Comments]` block must compose/split byte-exactly (the
    // session view relies on the split to show the cards again) and keep its
    // place **before** the `[Attachments]` block.
    runCommentChecks();
    // The generated `Attached: …` line is hidden in the thread, but only when the
    // files are ones the app stored itself — a sentence the boss typed by hand must
    // never disappear (QA round 4).
    runAttachmentBlurbChecks();
    // Attachment size limits: only bytes the app copies are capped (remote
    // uploads, clipboard-synthesized pastes); a path-referenced file is metadata
    // only and has no upper bound — the 83 MiB video case that started this.
    await runAttachmentSizeChecks(dataRoot);
    // Project-level AGENTS.md: which folder a chat resolves to, what is read
    // from it, and how the two tool paths feed that resolver.
    await runProjectContextChecks();
    // The generated system prompt must not carry anything volatile (Pi records a
    // new `preamble` revision — the whole system prompt — on every change), and
    // the two role variants must stay distinct.
    runSystemPromptDeterminismChecks();
    // Auto-accumulated skills: the `a-` prefix predicate, the enable/disable
    // setting and the role-specific prompt block it gates.
    runAutoSkillChecks();
    // The one blank-content predicate: whitespace-only is blank, anything with
    // a visible character is not.
    runBlankTextChecks();
    // Saving a custom provider from the form must keep the hand-edited
    // `models.json` fields the form does not manage (provider and model level).
    await runProviderUpsertChecks();
    // `imb_send_message.notify`: quoted ids from weaker models normalize to
    // integers while the lossy coercions stay rejected.
    runNotifyNormalizationChecks();
    // `imb_send_message.alert` in a task group chat is ignored instead of
    // failing the send; the message still posts and no notification fires.
    await runAlertIgnoreChecks();

    // Automatic Pi codemode decision for MCP servers: stats cache, exposure
    // threshold, observer extension (stats, cleanup, activation, imb_* guard),
    // kill switch and the real probe against a local mock MCP endpoint.
    await runCodemodeAutoChecks();

    await seed(handlers);

    // `#`-reference candidates (`chats:taskGroups`). A task group can only be
    // created by an agent, so the E2E suite cannot put the composer in the state
    // that lists them; the rule is asserted here against the real query, and the
    // channel is then added to the transport comparison below.
    runTaskGroupChecks();

    // The work-status board reads what an agent wrote (progress cards, notify
    // lists) across chats — also unreachable from the E2E suite without a model,
    // so its rules are asserted here against the real queries.
    runWorkStatusChecks();

    // The attachment reader: document classification, the main-side read
    // (caps, missing/unreadable/non-document), the `imb-reader:` HTML view
    // (link bridge + CSP, directory containment incl. symlinks) and the real
    // channels the reader calls on message attachments / draft paths.
    runAttachmentReaderChecks(dataRoot);

    // Path links in message text: the shared splitter rule, the main channels a
    // clicked link calls (against a fake revealer), the notification-id
    // helpers and the one-shot pending-chat pull.
    await runPathLinkChecks(dataRoot);

    // The task-progress reminder wakes the assistant about unfinished task
    // groups: its classification, cadence and guards are asserted here against
    // the real queries, with the wake / model / live-queue facts injected (a
    // real wake would need a provider model).
    await runTaskProgressReminderChecks();

    // Database maintenance: thresholds are pure, the compaction itself runs
    // against the real database (bloated with filler rows that are deleted
    // again, so no suite sees them).
    runDatabaseMaintenanceChecks();

    // The two join notices (`imb_create_chat` / `imb_add_participant`): a task
    // group is only ever created by an agent, so these writes are unreachable
    // from the E2E suite and are asserted here against the real tools.
    await runJoinNoticeChecks();

    // `imb_ask` writes the group link the board reads the wait from — again only
    // reachable through the real tool.
    await runAskGroupChecks();

    // `imb_ask` for an employee (its own direct chat only), and the answer that
    // wakes it: both are real tool/handler writes no E2E case can produce.
    await runDirectAskChecks();

    // Conversation memory: `imb_search_chats` filters past conversations by
    // employee / keyword / kind / time window, and `imb_read_chat` (`full`)
    // reads any of them without touching the read cursor.
    await runChatSearchChecks();

    // IM slash commands: `/chat` lists the bound conversation and the top root
    // chats, `/chat <n>` moves the binding. Pure parsing/formatting plus the
    // real command path against the DB (replies never stored, binding moved
    // atomically, conflicts refused).
    runImChatCommandChecks();

    const server = await startRpcServer({
      config: { listen: "127.0.0.1:0", token: TOKEN, dataRoot, tls: null },
      handlers,
      channels: [...handlers.keys()].sort(),
    });

    try {
      if (suite === "all" || suite === "handlers") {
        await runHandlersSuite(handlers, server.address);
      }
      if (suite === "all" || suite === "events") {
        await runEventsSuite(server.address);
      }
      if (suite === "all" || suite === "transfer") {
        await runTransferSuite(handlers, server.address, dataRoot);
      }
      if (suite === "all" || suite === "api") {
        await runApiSuite(handlers, dataRoot);
      }
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }

  console.log(
    failures === 0
      ? `\nall ${checks} checks passed`
      : `\n${failures} of ${checks} checks FAILED`,
  );
  process.exitCode = failures === 0 ? 0 : 1;
}

/**
 * Composition ⇄ projection of the per-turn boss hint (`boss-direct-prompt.ts`).
 *
 * These are the properties the session view depends on, so they are asserted
 * against the real functions rather than trusted:
 */
function runNativeContextMenuChecks(): void {
  const base = {
    isEditable: false,
    selectionText: "",
    linkURL: "",
    editFlags: {
      canCut: false,
      canCopy: false,
      canPaste: false,
      canSelectAll: false,
    },
  };
  const allEnabled = {
    canCut: true,
    canCopy: true,
    canPaste: true,
    canSelectAll: true,
  };
  const ids = (items: NativeContextMenuItem[]): string[] =>
    items.map((item) =>
      item.type === "divider"
        ? "divider"
        : item.type === "role"
          ? item.role
          : item.action,
    );
  const enabled = (items: NativeContextMenuItem[]): boolean[] =>
    items.flatMap((item) => (item.type === "divider" ? [] : [item.enabled]));

  const editable = buildNativeContextMenu({
    ...base,
    isEditable: true,
    editFlags: allEnabled,
  });
  check(
    "an editable right-click offers cut/copy/paste/divider/select-all",
    JSON.stringify(ids(editable)) ===
      JSON.stringify(["cut", "copy", "paste", "divider", "selectAll"]) &&
      enabled(editable).every((value) => value),
    JSON.stringify(editable),
  );

  const editableDisabled = buildNativeContextMenu({
    ...base,
    isEditable: true,
  });
  check(
    "edit items stay listed but disabled when the edit flags deny them",
    JSON.stringify(ids(editableDisabled)) ===
      JSON.stringify(["cut", "copy", "paste", "divider", "selectAll"]) &&
      enabled(editableDisabled).every((value) => !value),
    JSON.stringify(editableDisabled),
  );

  const selected = buildNativeContextMenu({
    ...base,
    selectionText: "selected words",
    editFlags: { ...base.editFlags, canCopy: true },
  });
  check(
    "a non-editable selection offers Copy only (no Select all)",
    JSON.stringify(ids(selected)) === JSON.stringify(["copy"]) &&
      JSON.stringify(enabled(selected)) === JSON.stringify([true]),
    JSON.stringify(selected),
  );

  const plain = buildNativeContextMenu(base);
  check(
    "a right-click with nothing to act on shows no menu",
    plain.length === 0,
    JSON.stringify(plain),
  );

  const link = buildNativeContextMenu({
    ...base,
    linkURL: "https://example.com/page",
  });
  check(
    "a safe link offers Open Link and Copy Link Address",
    JSON.stringify(ids(link)) === JSON.stringify(["open-link", "copy-link"]),
    JSON.stringify(link),
  );

  const unsafeLink = buildNativeContextMenu({
    ...base,
    linkURL: "javascript:alert(1)",
  });
  check(
    "an unsafe link scheme offers only Copy Link Address",
    JSON.stringify(ids(unsafeLink)) === JSON.stringify(["copy-link"]),
    JSON.stringify(unsafeLink),
  );

  const linkAndEditable = buildNativeContextMenu({
    ...base,
    isEditable: true,
    linkURL: "https://example.com/page",
    editFlags: allEnabled,
  });
  check(
    "a link inside an editable field puts a divider before the edit items",
    JSON.stringify(ids(linkAndEditable)) ===
      JSON.stringify([
        "open-link",
        "copy-link",
        "divider",
        "cut",
        "copy",
        "paste",
        "divider",
        "selectAll",
      ]),
    JSON.stringify(linkAndEditable),
  );

  const zhLabels = linkAndEditable.flatMap((item) =>
    item.type === "divider" ? [] : [t(item.labelKey, undefined, "zh-CN")],
  );
  check(
    "every menu label has a zh-CN translation",
    JSON.stringify(zhLabels) ===
      JSON.stringify([
        "打开链接",
        "复制链接地址",
        "剪切",
        "复制",
        "粘贴",
        "全选",
      ]),
    JSON.stringify(zhLabels),
  );
}

function runBossDirectHintChecks(): void {
  const typed = "帮我把这份草稿整理成 SRT";
  const composed = withBossDirectHint(typed);
  check(
    "the boss hint is appended after the typed text",
    composed === `${typed}\n\n${BOSS_DIRECT_HINT}`,
  );
  check(
    "the boss hint splits back to exactly what was typed",
    JSON.stringify(splitBossDirectHint(composed)) ===
      JSON.stringify({ text: typed, direct: true }),
  );
  check(
    "composing twice does not stack two hints",
    withBossDirectHint(composed) === composed,
  );
  check(
    "a prompt without a hint is left untouched",
    JSON.stringify(splitBossDirectHint(typed)) ===
      JSON.stringify({ text: typed, direct: false }),
  );
  // The boss may paste our own hint text; only the appended copy is chrome.
  const pasted = withBossDirectHint(BOSS_DIRECT_HINT);
  check(
    "a typed hint copy survives, only the appended one is stripped",
    splitBossDirectHint(pasted).text === BOSS_DIRECT_HINT &&
      splitBossDirectHint(pasted).direct === true,
  );
  check(
    "a hint in the middle of the text is never removed",
    splitBossDirectHint(`${BOSS_DIRECT_HINT}\n\n还有别的`).text ===
      `${BOSS_DIRECT_HINT}\n\n还有别的`,
  );
  check(
    "an empty prompt composes to the hint and splits back to empty",
    withBossDirectHint("") === BOSS_DIRECT_HINT &&
      splitBossDirectHint(BOSS_DIRECT_HINT).text === "",
  );
  // The contract with `agentPrompt()`: the hint goes BEFORE the `[Attachments]`
  // block, so the existing attachment split still peels the block off first.
  const path = "/tmp/imboss-checks/draft.md";
  const prompt = agentPrompt(withBossDirectHint(typed), [
    { name: "draft.md", size: 2048, type: "text/markdown", path },
  ]);
  const attachmentSplit = splitAttachmentPrompt(prompt);
  check(
    "the attachment block is still the trailing suffix",
    attachmentSplit.attachments.length === 1 &&
      attachmentSplit.attachments[0]?.name === "draft.md",
  );
  check(
    "splitting attachments then the hint yields the typed text",
    splitBossDirectHint(attachmentSplit.text).text === typed,
  );
}

/**
 * The text form a reference takes inside a message (`` `名字` ``), which the
 * composer writes and nothing else parses.
 *
 * The properties that matter: a name with spaces stays ONE inline-code token,
 * whitespace/newlines collapse, an embedded backtick cannot close the span early,
 * and an empty name never inserts an empty pair of backticks.
 */
function runRefNameChecks(): void {
  check(
    "a plain name becomes one inline code span",
    wrapRefName("Ada", 0) === "`Ada`",
    wrapRefName("Ada", 0),
  );
  check(
    "a name with spaces keeps its spaces inside the span",
    wrapRefName("John  Doe", 0) === "`John Doe`",
    wrapRefName("John  Doe", 0),
  );
  check(
    "a name with a newline collapses to one space",
    wrapRefName("John\nDoe", 0) === "`John Doe`",
    wrapRefName("John\nDoe", 0),
  );
  check(
    "surrounding whitespace is trimmed before wrapping",
    wrapRefName("  Ada  ", 0) === "`Ada`",
    wrapRefName("  Ada  ", 0),
  );
  check(
    "an embedded backtick cannot close the span early",
    wrapRefName("a`b", 0) === "`a'b`",
    wrapRefName("a`b", 0),
  );
  check(
    "an empty name falls back to the id instead of empty backticks",
    wrapRefName("   ", 42) === "`42`",
    wrapRefName("   ", 42),
  );
  check(
    "normalizeRefName exposes the same text without the backticks",
    normalizeRefName(" Ada ", 7) === "Ada" && normalizeRefName("", 7) === "7",
  );
}

/**
 * `isAttachmentOnlyBlurb()`: hide the generated blurb, never the boss's own words.
 *
 * The two directions matter equally: leaving the line visible is cosmetic, but
 * swallowing a real message is data the boss cannot get back (the thread is where he
 * reads it).
 */
/**
 * Attachment size limits: the DB validator and the built-in tools accept a
 * path-referenced file of any size (only the count / field-length bounds and
 * the sane-size checks remain), the prompt line still carries the human size
 * and path, and the `[Attachments]` block round-trips byte for byte.
 *
 * The tool check runs the real `imb_send_message` against a sparse 60 MiB file
 * (never a >50 MiB patch of bytes in the repo) to prove the size rejection is
 * gone end to end.
 */
async function runAttachmentSizeChecks(dataRoot: string): Promise<void> {
  const bigSize = 87_070_716; // the 83 MiB video that started this
  const bigPath = "/Users/boss/Downloads/2027 AI 学习指南 - 001.mp4";
  const big: MessageAttachment = {
    name: "2027 AI 学习指南 - 001.mp4",
    size: bigSize,
    type: "video/mp4",
    path: bigPath,
  };
  const validated = validateMessageAttachments([big]);
  check(
    "validateMessageAttachments accepts an 83 MiB path attachment",
    validated?.length === 1 &&
      validated[0]?.name === big.name &&
      validated[0]?.size === bigSize &&
      validated[0]?.path === bigPath,
    JSON.stringify(validated),
  );
  check(
    "validateMessageAttachments still rejects negative / non-finite sizes",
    throws(() => validateMessageAttachments([{ ...big, size: -1 }])) &&
      throws(() => validateMessageAttachments([{ ...big, size: Infinity }])) &&
      throws(() => validateMessageAttachments([{ ...big, size: Number.NaN }])),
  );
  check(
    "validateMessageAttachments still caps the attachment count",
    throws(() =>
      validateMessageAttachments(
        Array.from({ length: MAX_USER_ATTACHMENTS + 1 }, (_, index) => ({
          ...big,
          name: `part-${index}.mp4`,
        })),
      ),
    ),
  );

  const block = formatAttachmentBlock([big]);
  check(
    "the prompt line for an 83 MiB file keeps its size label and path",
    block === `[Attachments]\n- ${big.name} (video/mp4, 83.0 MB): ${bigPath}`,
    block,
  );
  const split = splitAttachmentPrompt(agentPrompt("watch this", [big]));
  check(
    "the [Attachments] block round-trips for an 83 MiB file",
    split.text === "watch this" &&
      split.attachments.length === 1 &&
      split.attachments[0]?.name === big.name &&
      split.attachments[0]?.path === bigPath &&
      split.attachments[0]?.sizeLabel === "83.0 MB",
    JSON.stringify(split),
  );

  const createdChats: number[] = [];
  const dir = join(dataRoot, "harness-attachment-size");
  mkdirSync(dir, { recursive: true });
  const bigFile = join(dir, "big-video.mp4");
  // A sparse file: instant and ~0 disk blocks, yet `stat().size` is 60 MiB.
  writeFileSync(bigFile, "");
  truncateSync(bigFile, 60 * 1024 * 1024);
  try {
    const root = createChat("Harness attachment size root", [0]);
    createdChats.push(root.id);
    const tools = createTeamToolDefinitions({
      env: { rootDir: tmpdir() },
      employeeId: 0,
      chatId: root.id,
    });
    const send = tools.find((tool) => tool.name === "imb_send_message");
    if (!send)
      throw new Error("the assistant tool set is missing imb_send_message");
    const result = await callTeamTool(send, "harness-big-attachment", {
      senderEmployeeId: 0,
      chatId: root.id,
      kind: "text",
      content: "video attached",
      notify: null,
      attachments: [bigFile],
    });
    const payload = toolResultJson(result) as Record<string, unknown>;
    const stored = listMessages(root.id).at(-1);
    check(
      "imb_send_message stores a 60 MiB file as path metadata",
      typeof payload.id === "number" &&
        stored?.id === payload.id &&
        stored?.attachments?.length === 1 &&
        stored.attachments[0]?.size === 60 * 1024 * 1024 &&
        stored.attachments[0]?.path === bigFile,
      JSON.stringify(stored?.attachments ?? []),
    );
  } finally {
    deleteChats(createdChats);
  }
}

function runAttachmentBlurbChecks(): void {
  const pasted = [{ name: "pasted-20261113-101010.png" }];
  const annotated = [
    { name: "annotated-pasted-20261113-101010.png" },
    { name: "annotated-shot-2.png" },
  ];
  check(
    "the generated blurb of an app-stored file is recognised",
    isAttachmentOnlyBlurb("Attached: pasted-20261113-101010.png", pasted),
  );
  check(
    "several app-stored files are recognised (comma list, in order)",
    isAttachmentOnlyBlurb(
      "Attached: annotated-pasted-20261113-101010.png, annotated-shot-2.png",
      annotated,
    ),
  );
  check(
    "the placeholder wording with no names is recognised",
    isAttachmentOnlyBlurb("Attached files", pasted),
  );
  check(
    "a hand-typed blurb over the boss's own file name stays visible",
    !isAttachmentOnlyBlurb("Attached: a.png", [{ name: "a.png" }]),
  );
  check(
    "a hand-typed blurb in Chinese stays visible",
    !isAttachmentOnlyBlurb("Attached: 我的截图.png", [
      { name: "我的截图.png" },
    ]),
  );
  check(
    "a sentence that only starts like the blurb stays visible",
    !isAttachmentOnlyBlurb(
      "Attached: pasted-20261113-101010.png 里的第三行不对",
      pasted,
    ),
  );
  check(
    "naming one of two attachments is the boss talking, not the generator",
    !isAttachmentOnlyBlurb("Attached: pasted-20261113-101010.png", [
      { name: "pasted-20261113-101010.png" },
      { name: "upload-9-report.pdf" },
    ]),
  );
  check(
    "a mix of minted and user files is never treated as generated",
    !isAttachmentOnlyBlurb("Attached: pasted-a.png, 我的截图.png", [
      { name: "pasted-a.png" },
      { name: "我的截图.png" },
    ]),
  );
  check(
    "no attachments means no blurb (the text is the message)",
    !isAttachmentOnlyBlurb("Attached files", []) &&
      !isAttachmentOnlyBlurb("Attached files", null),
  );
  check(
    "a truncated name still matches its file",
    isAttachmentOnlyBlurb(`Attached: ${"pasted-" + "x".repeat(40)}…`, [
      { name: "pasted-" + "x".repeat(80) + ".png" },
    ]),
  );
}

/**
 * Comments ↔ prompt plumbing (`comment-prompt.ts`) and their storage round-trip.
 *
 * The session projection trusts `splitCommentPrompt()` to hand back exactly what
 * was sent, so these are the properties that must hold: a byte-exact round trip, a
 * payload-only block, a block that stays ahead of `[Attachments]`, a hand-edited
 * look-alike left alone, and the shape rules the IPC boundary enforces.
 */
function runCommentChecks(): void {
  const chat = createChat("Harness comments", [0]);
  const target = appendMessage(chat.id, 0, "the answer the boss annotated");
  const comment = {
    anchor: {
      target: { kind: "message" as const, messageId: target.id },
      quote: "the answer",
      start: 4,
      end: 14,
      occurrence: 0,
      textLength: 29,
    },
    note: "narrow this down",
  };
  const block = composeCommentBlock([comment]);
  check(
    "the block is payload only: a header and then one record per comment",
    block.split("\n").length === 4 &&
      block.split("\n")[1].startsWith("#1 on message #"),
    block.replace(/\n/g, "⏎").slice(0, 60),
  );
  check(
    "a comment block names the ordinal and the annotated message",
    block.includes("#1 on message #" + target.id) &&
      block.includes("quote: the answer") &&
      block.includes("note: narrow this down"),
    block.split("\n")[0],
  );
  const typed = "please tighten it";
  const composed = withComments(typed, [comment]);
  check(
    "the block is appended after the boss's own text",
    composed.startsWith(`${typed}\n\n[Comments]\n`),
    composed.slice(0, 24),
  );
  check(
    "a comment-only prompt is the block alone",
    withComments("", [comment]) === block,
  );
  const split = splitCommentPrompt(composed);
  check(
    "the block splits back to exactly what was typed",
    split.text === typed && split.comments.length === 1,
    split.text,
  );
  check(
    "the recovered comment keeps its quote, note and target",
    split.comments[0]?.quote === "the answer" &&
      split.comments[0]?.note === "narrow this down" &&
      split.comments[0]?.messageId === target.id,
  );
  const recovered = promptCommentToMessageComment(split.comments[0]!);
  check(
    "a recovered comment is a quote-only anchor (offsets unknown)",
    recovered.anchor.start === undefined &&
      recovered.anchor.end === undefined &&
      recovered.anchor.textLength === undefined &&
      recovered.anchor.occurrence === undefined &&
      recovered.anchor.quote === "the answer",
  );
  const entryComment = {
    anchor: {
      target: { kind: "entry" as const, entryId: "abc123" },
      quote: "streamed text",
      start: 0,
      end: 13,
      occurrence: 0,
      textLength: 13,
    },
    note: "and here?",
  };
  const entrySplit = splitCommentPrompt(withComments("", [entryComment]));
  check(
    "a session-entry comment round-trips through its own header shape",
    entrySplit.comments.length === 1 &&
      entrySplit.comments[0]?.entryId === "abc123" &&
      composeCommentBlock([
        promptCommentToMessageComment(entrySplit.comments[0]!),
      ]) === withComments("", [entryComment]),
  );
  check(
    "a note is collapsed to one line, so it cannot forge a second comment",
    splitCommentPrompt(
      withComments("", [{ ...comment, note: "line one\nline two" }]),
    ).comments.length === 1,
  );
  // The `[Attachments]` block must stay the trailing suffix the session
  // projection splits off first, so the comment block has to come before it.
  const withFiles = agentPrompt(withComments("see below", [comment]), [
    {
      name: "notes.md",
      size: 12,
      type: "text/markdown",
      path: "/tmp/notes.md",
    },
  ]);
  check(
    "the comment block stays ahead of the attachment block",
    withFiles.indexOf("[Comments]") < withFiles.indexOf("[Attachments]"),
    withFiles.replace(/\n/g, "⏎").slice(-40),
  );
  check(
    "a hand-edited look-alike is left untouched",
    splitCommentPrompt(
      "[Comments]\nDo what I mean.\n#1 on message #1\nquote: x\nnote: y",
    ).comments.length === 0,
  );
  check(
    "a line count that is not 1 + 3n is not recognized",
    splitCommentPrompt("[Comments]\n#1 on message #1\nquote: x").comments
      .length === 0,
  );
  check(
    "an empty list produces no block at all",
    withComments("hi", []) === "hi" && withComments("hi", undefined) === "hi",
  );
  // Shape rules at the IPC boundary.
  check(
    "a quote-only anchor is accepted",
    validateCommentsPayload([recovered])?.length === 1,
  );
  check(
    "an empty note is rejected",
    throws(() => validateCommentsPayload([{ ...comment, note: "   " }])),
  );
  check(
    "an inverted span is rejected",
    throws(() =>
      validateCommentsPayload([
        { ...comment, anchor: { ...comment.anchor, start: 10, end: 4 } },
      ]),
    ),
  );
  check(
    "an unknown target kind is rejected",
    throws(() =>
      validateCommentsPayload([
        {
          ...comment,
          anchor: { ...comment.anchor, target: { kind: "row", id: 1 } },
        },
      ]),
    ),
  );
  // Storage: the column keeps the anchors (the session view only ever gets the
  // quote back, so the thread's own highlights depend on this).
  const carrier = appendMessage(chat.id, null, "tighten it", {
    comments: [comment],
  });
  const stored = listMessages(chat.id).find((m) => m.id === carrier.id);
  check(
    "comments are stored on the message and read back intact",
    stored?.comments?.length === 1 &&
      stored.comments[0]?.anchor.start === 4 &&
      stored.comments[0]?.note === "narrow this down",
  );
  const foreign = createChat("Harness comments foreign", [0]);
  check(
    "a comment pointing at another conversation's message is rejected",
    throws(() =>
      appendMessage(foreign.id, null, "nope", { comments: [comment] }),
    ),
  );
  // --- Image annotations ------------------------------------------------------
  // Same block, same numbering axis, one extra line shape: the middle line is
  // `quote:` for a passage and `at:` for a picture. Everything below is the same
  // guarantee the text records already have (byte-exact round trip, validation,
  // storage), because the session projection cannot tell the two apart.
  const imageComment = {
    anchor: {
      target: {
        kind: "image" as const,
        attachmentIndex: 1,
        attachmentName: "shot.png",
        source: { kind: "message" as const, messageId: target.id },
      },
      mark: {
        kind: "point" as const,
        x: 0.88,
        y: 0.06,
        imageWidth: 2400,
        imageHeight: 1600,
      },
    },
    note: "the badge shows 3 but the list is empty",
  };
  const regionComment = {
    anchor: {
      target: {
        kind: "image" as const,
        attachmentIndex: 0,
        attachmentName: "chart.png",
        source: null,
      },
      // Corners deliberately "wrong way round": the reader canonicalizes them.
      mark: {
        kind: "region" as const,
        x: 0.5,
        y: 0.2,
        x2: 0.4,
        y2: 0.1,
        imageWidth: 0,
        imageHeight: 0,
      },
    },
    note: "this curve should not rebound",
  };
  const mixedBlock = composeCommentBlock([
    comment,
    imageComment,
    regionComment,
  ]);
  check(
    "a picture record is still three lines, with an at: line instead of a quote",
    mixedBlock.split("\n").length === 1 + 3 * 3 &&
      mixedBlock.includes("at: point 88.0%, 6.0%") &&
      !mixedBlock.includes("quote: at:"),
    mixedBlock.replace(/\n/g, "⏎"),
  );
  check(
    "the picture record names which picture of which message it annotates",
    mixedBlock.includes("#2 on image 2 of message #" + target.id) &&
      mixedBlock.includes("(shot.png)") &&
      mixedBlock.includes("#3 on image 1 of this message (chart.png)"),
  );
  check(
    "a region writes its two corners in canonical order",
    mixedBlock.includes("at: region 40.0%, 10.0% \u2192 50.0%, 20.0%"),
  );
  const mixedSplit = splitCommentPrompt(`look:\n\n${mixedBlock}`);
  check(
    "a mixed batch splits back byte-exactly (one numbering axis)",
    mixedSplit.text === "look:" && mixedSplit.comments.length === 3,
    String(mixedSplit.comments.length),
  );
  check(
    "the recovered picture record keeps its geometry, owner and no offsets",
    mixedSplit.comments[1]?.image?.attachmentIndex === 1 &&
      mixedSplit.comments[1]?.image?.attachmentName === "shot.png" &&
      mixedSplit.comments[1]?.image?.mark.kind === "point" &&
      mixedSplit.comments[1]?.image?.mark.x === 0.88 &&
      mixedSplit.comments[1]?.image?.source?.kind === "message",
  );
  check(
    "the picture record of *this* message recovers as source-less",
    mixedSplit.comments[2]?.image?.source === null,
  );
  const storedImage = appendMessage(chat.id, null, "look at this", {
    attachments: [
      {
        name: "chart.png",
        size: 10,
        type: "image/png",
        path: "/tmp/chart.png",
      },
    ],
    comments: [regionComment],
  });
  const storedImageRow = listMessages(chat.id).find(
    (message) => message.id === storedImage.id,
  );
  check(
    "an image annotation survives the comments column with its mark",
    storedImageRow?.comments?.length === 1 &&
      storedImageRow.comments[0]?.anchor.mark?.kind === "region" &&
      storedImageRow.comments[0]?.anchor.mark.x === 0.4 &&
      storedImageRow.comments[0]?.anchor.target.kind === "image",
  );
  check(
    "an image annotation without a mark is rejected",
    throws(() =>
      validateCommentsPayload([
        { ...imageComment, anchor: { target: imageComment.anchor.target } },
      ]),
    ),
  );
  check(
    "a mark on a passage annotation is rejected",
    throws(() =>
      validateCommentsPayload([
        {
          ...comment,
          anchor: { ...comment.anchor, mark: imageComment.anchor.mark },
        },
      ]),
    ),
  );
  check(
    "a coordinate outside the picture is rejected",
    throws(() =>
      validateCommentsPayload([
        {
          ...imageComment,
          anchor: {
            ...imageComment.anchor,
            mark: { ...imageComment.anchor.mark, x: 1.2 },
          },
        },
      ]),
    ),
  );
  check(
    "an annotation of a picture this message does not carry is rejected",
    throws(() =>
      appendMessage(chat.id, null, "nothing here", {
        comments: [
          {
            ...regionComment,
            anchor: {
              ...regionComment.anchor,
              target: { ...regionComment.anchor.target, attachmentIndex: 7 },
            },
          },
        ],
      }),
    ),
  );
  check(
    "a message without comments stores none",
    appendMessage(chat.id, null, "plain").comments === null,
  );
}

/**
 * The generated system prompt must be a **pure function of the session's
 * configuration**, and the two role variants must stay distinct.
 *
 * Pi persists the prompt as structured *sections* and appends a `system` message
 * whenever a section's text differs from the one the transcript already carries
 * (`diffSystemPromptSections`). A volatile part — a date, a timestamp, a turn
 * counter — would therefore make **every turn** write a whole new `preamble`
 * (the entire system prompt) into the boss's session file, and would break the
 * provider's prompt cache (see `.pi/facts/comments-feature.md`).
 *
 * The role checks assert **intent**, not wording: the assistant's comment rule is
 * meant to stay a one-paragraph coordination rule, so pinning its exact phrases
 * would make every simplification look like a regression.
 */
function runSystemPromptDeterminismChecks(): void {
  const base = {
    personaParts: ["## Persona\n\nBe brief."],
    name: "Ada",
    role: "Researcher",
    employeeId: 7,
    chatId: 42,
    fromChatId: null,
    directChat: false,
    autoSkillEnabled: true,
    skillsDir: "/tmp/imboss-skills",
    toolEntries: [{ name: "read", snippet: "Read file contents" }],
    toolsGuidelines: ["Use bash for file operations"],
  };
  const employeeFirst = buildEmployeeSystemPrompt({
    ...base,
    isAssistant: false,
  });
  const employeeSecond = buildEmployeeSystemPrompt({
    ...base,
    isAssistant: false,
  });
  check(
    "the employee system prompt is identical across builds (no volatile content)",
    employeeFirst === employeeSecond,
    `${employeeFirst.length} chars`,
  );
  const assistantFirst = buildEmployeeSystemPrompt({
    ...base,
    isAssistant: true,
  });
  const assistantSecond = buildEmployeeSystemPrompt({
    ...base,
    isAssistant: true,
  });
  check(
    "the assistant system prompt is identical across builds",
    assistantFirst === assistantSecond,
    `${assistantFirst.length} chars`,
  );
  // Both roles get a comment rule; the two variants differ in what they ask for.
  check(
    "an employee is told to answer the comments itself",
    employeeFirst.includes("## Answering Comments") &&
      employeeFirst.includes("Answer **every** comment") &&
      !employeeFirst.includes("decide which employees"),
  );
  check(
    "the assistant hands comments to employees instead of answering them",
    assistantFirst.includes("## Answering Comments") &&
      assistantFirst.includes("decide which employees") &&
      !assistantFirst.includes("Answer **every** comment"),
  );
  check(
    "the assistant replies to all comments at once, after the answers arrive",
    assistantFirst.includes("Once their answers are in") &&
      assistantFirst.includes("**all** the comments in one message"),
  );
  check(
    "the assistant never answers on an employee's behalf or drops a comment",
    assistantFirst.includes("never answer for an employee") &&
      assistantFirst.includes("Never drop a comment"),
  );
  // The boss asked for this rule to stay simple: a rule list that grows back into
  // a decision tree is a regression, so its length is capped.
  check(
    "the assistant's comment rule stays short",
    ASSISTANT_COMMENT_RESPONSE_PROMPT.length < 1_500,
    `${ASSISTANT_COMMENT_RESPONSE_PROMPT.length} chars`,
  );
}

function runBlankTextChecks(): void {
  check(
    "isBlankText treats empty and whitespace-only strings as blank",
    isBlankText("") &&
      isBlankText(" ") &&
      isBlankText("\n\n") &&
      isBlankText("\t \r\n") &&
      isBlankText("\u00a0") &&
      isBlankText("\u3000") &&
      isBlankText(undefined) &&
      isBlankText(null),
  );
  check(
    "isBlankText keeps anything with a visible character",
    !isBlankText("a") &&
      !isBlankText(".") &&
      !isBlankText(" \n a \n") &&
      !isBlankText("0"),
  );
}

/**
 * Auto-accumulated skills: the `a-` name predicate, the setting default/off
 * semantics and the role-specific "Accumulating Skills" prompt block it gates.
 */
function runAutoSkillChecks(): void {
  check(
    "auto skill names are recognised by the a- prefix only",
    AUTO_SKILL_PREFIX === "a-" &&
      isAutoSkillName("a-release-checklist") &&
      !isAutoSkillName("release-checklist") &&
      !isAutoSkillName("skills-management"),
  );

  const base = {
    personaParts: ["## Persona\n\nBe brief."],
    name: "Ada",
    role: "Researcher",
    employeeId: 7,
    chatId: 42,
    fromChatId: null,
    directChat: false,
    skillsDir: "/tmp/imboss-skills",
    toolEntries: [{ name: "read", snippet: "Read file contents" }],
    toolsGuidelines: ["Use bash for file operations"],
  };
  const employeeOn = buildEmployeeSystemPrompt({
    ...base,
    isAssistant: false,
    autoSkillEnabled: true,
  });
  const employeeOff = buildEmployeeSystemPrompt({
    ...base,
    isAssistant: false,
    autoSkillEnabled: false,
  });
  const assistantOn = buildEmployeeSystemPrompt({
    ...base,
    isAssistant: true,
    autoSkillEnabled: true,
  });
  const assistantOff = buildEmployeeSystemPrompt({
    ...base,
    isAssistant: true,
    autoSkillEnabled: false,
  });
  check(
    "enabling auto skill accumulation adds the block, disabling removes it",
    employeeOn.includes("## Accumulating Skills") &&
      assistantOn.includes("## Accumulating Skills") &&
      !employeeOff.includes("## Accumulating Skills") &&
      !assistantOff.includes("## Accumulating Skills") &&
      !employeeOff.includes("Accumulating Skills"),
  );
  check(
    "the auto skill block names the skills folder and the a- prefix",
    employeeOn.includes("/tmp/imboss-skills/a-<name>/SKILL.md") &&
      assistantOn.includes("/tmp/imboss-skills/a-<name>/SKILL.md") &&
      employeeOn.includes("starts with `a-`") &&
      assistantOn.includes("starts with `a-`"),
  );
  check(
    "an employee asks the assistant to assign its own a- skill",
    employeeOn.includes("imb_send_message") &&
      employeeOn.includes("@0") &&
      employeeOn.includes("notify: [0]") &&
      employeeOn.includes("Never scan for or edit other employees' skills"),
  );
  check(
    "the assistant handles only employee-self a- skill requests",
    assistantOn.includes("Employee assignment requests") &&
      assistantOn.includes("notify: null") &&
      assistantOn.includes("that same employee") &&
      assistantOn.includes("without the `a-` prefix") &&
      assistantOn.includes("imb_set_employees"),
  );
  check(
    "auto skill extraction is biased toward scripts",
    employeeOn.includes("Prefer scripts over prose") &&
      assistantOn.includes("Prefer scripts over prose"),
  );

  const key = SettingKeys.AutoSkill;
  try {
    getDB().prepare("DELETE FROM settings WHERE key = ?").run(key);
    check("auto skill accumulation is on by default", isAutoSkillEnabled());
    setSetting(key, AUTO_SKILL_OFF);
    check(
      "setting auto skill accumulation off disables it",
      !isAutoSkillEnabled(),
    );
    setSetting(key, AUTO_SKILL_ON);
    check(
      "setting auto skill accumulation on enables it",
      isAutoSkillEnabled(),
    );
    setSetting(key, "garbage");
    check(
      "an unknown setting value does not silently disable auto skill accumulation",
      isAutoSkillEnabled(),
    );
  } finally {
    getDB().prepare("DELETE FROM settings WHERE key = ?").run(key);
  }
}

/**
 * Custom-provider thinking levels and the upsert preservation rules together:
 * saving a provider from the form keeps every field the form does not manage
 * (provider-level name/headers/compat, per-model name/cost/contextWindow/limits/
 * compat/hand-written thinking map), writes `reasoning` and — when the model
 * supports thinking — offers every thinking level (off..max).
 */
async function runProviderUpsertChecks(): Promise<void> {
  const allLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  check(
    "a non-reasoning model offers only off",
    JSON.stringify(supportedThinkingLevels({ reasoning: false })) ===
      JSON.stringify(["off"]),
  );
  check(
    "a reasoning model without a map offers off..high",
    JSON.stringify(supportedThinkingLevels({ reasoning: true })) ===
      JSON.stringify(["off", "minimal", "low", "medium", "high"]),
  );
  check(
    "the custom openai map exposes every thinking level",
    JSON.stringify(
      supportedThinkingLevels({
        reasoning: true,
        thinkingLevelMap: customThinkingLevelMap("openai-completions"),
      }),
    ) === JSON.stringify(allLevels),
  );
  check(
    "the custom google map also exposes every thinking level",
    JSON.stringify(
      supportedThinkingLevels({
        reasoning: true,
        thinkingLevelMap: customThinkingLevelMap("google-generative-ai"),
      }),
    ) === JSON.stringify(allLevels),
  );

  const savedRoot = process.env["IMBOSS_DATA_ROOT"] ?? "";
  const root = mkdtempSync(join(tmpdir(), "imboss-provider-upsert-"));
  process.env["IMBOSS_DATA_ROOT"] = root;
  try {
    const modelsPath = join(root, "agent", "models.json");
    mkdirSync(dirname(modelsPath), { recursive: true });
    const handEdited = {
      providers: {
        "custom-x": {
          name: "Hand-set name",
          baseUrl: "http://127.0.0.1:1234/v1",
          api: "openai-completions",
          headers: { "X-Custom": "1" },
          compat: { supportsReasoningEffort: true },
          models: [
            {
              id: "m1",
              name: "First (hand)",
              reasoning: true,
              thinkingLevelMap: { minimal: null },
              input: ["text"],
              cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 },
              contextWindow: 200_000,
              maxTokens: 16_000,
              compat: { thinkingFormat: "qwen" },
            },
            {
              id: "m2",
              input: ["text"],
              contextWindow: 64_000,
              maxTokens: 4096,
            },
            {
              id: "m3",
              reasoning: true,
              thinkingLevelMap: { minimal: null, off: "none" },
              input: ["text"],
            },
            { id: "m4", reasoning: true, input: ["text"] },
          ],
        },
        "google-x": {
          baseUrl: "http://127.0.0.1:5678",
          api: "google-generative-ai",
        },
      },
    };
    writeFileSync(modelsPath, JSON.stringify(handEdited, null, 2), "utf8");

    await upsertProvider({
      id: "custom-x",
      kind: "custom",
      baseUrl: "http://127.0.0.1:1234/v1",
      apiType: "openai-completions",
      apiKey: "sk-harness",
      models: [
        { id: "m1", input: ["text", "image"], reasoning: true },
        { id: "m2", input: ["text"] },
        { id: "m3", input: ["text"], reasoning: true },
        { id: "m4", input: ["text"], reasoning: true },
        { id: "new-model", input: ["image"], reasoning: true },
        { id: "new-plain", input: ["text"] },
      ],
    });

    interface StoredModel {
      id: string;
      name?: string;
      reasoning?: boolean;
      thinkingLevelMap?: Record<string, string | null>;
      input?: string[];
      cost?: Record<string, number>;
      contextWindow?: number;
      maxTokens?: number;
      compat?: Record<string, unknown>;
    }
    const readStored = (): Record<
      string,
      {
        name?: string;
        headers?: Record<string, string>;
        compat?: Record<string, unknown>;
        models: StoredModel[];
      }
    > =>
      (
        JSON.parse(readFileSync(modelsPath, "utf8")) as {
          providers: Record<
            string,
            {
              name?: string;
              headers?: Record<string, string>;
              compat?: Record<string, unknown>;
              models: StoredModel[];
            }
          >;
        }
      ).providers;
    const provider = readStored()["custom-x"];
    const first = provider.models.find((m) => m.id === "m1");
    const second = provider.models.find((m) => m.id === "m2");
    const legacy = provider.models.find((m) => m.id === "m3");
    const noMap = provider.models.find((m) => m.id === "m4");
    const fresh = provider.models.find((m) => m.id === "new-model");
    const plain = provider.models.find((m) => m.id === "new-plain");

    check(
      "saving a provider keeps hand-edited provider fields",
      provider.name === "Hand-set name" &&
        provider.headers?.["X-Custom"] === "1" &&
        provider.compat?.["supportsReasoningEffort"] === true,
    );
    check(
      "the form still owns the model's input types",
      JSON.stringify(first?.input) === JSON.stringify(["text", "image"]),
    );
    check(
      "hand-edited per-model fields survive the save (incl. a hand-written thinking map)",
      first?.name === "First (hand)" &&
        first?.reasoning === true &&
        JSON.stringify(first?.thinkingLevelMap) ===
          JSON.stringify({ minimal: null }) &&
        first?.cost?.["input"] === 1 &&
        first?.contextWindow === 200_000 &&
        first?.maxTokens === 16_000 &&
        first?.compat?.["thinkingFormat"] === "qwen",
    );
    check(
      "an app-generated legacy map is upgraded on save",
      legacy?.reasoning === true &&
        JSON.stringify(legacy?.thinkingLevelMap) ===
          JSON.stringify({ off: "none", xhigh: "xhigh", max: "max" }),
    );
    check(
      "a reasoning model saved without a map gets the full map",
      noMap?.reasoning === true &&
        JSON.stringify(noMap?.thinkingLevelMap) ===
          JSON.stringify({ off: "none", xhigh: "xhigh", max: "max" }),
    );
    check(
      "a hand-edited entry without a name falls back to its id",
      second?.name === "m2" &&
        second?.contextWindow === 64_000 &&
        second?.maxTokens === 4096 &&
        second?.reasoning === false &&
        second?.thinkingLevelMap === undefined &&
        JSON.stringify(second?.input) === JSON.stringify(["text"]),
    );
    check(
      "a new reasoning model gets reasoning:true and the full thinking map",
      fresh?.name === "new-model" &&
        fresh?.reasoning === true &&
        JSON.stringify(fresh?.thinkingLevelMap) ===
          JSON.stringify({ off: "none", xhigh: "xhigh", max: "max" }) &&
        fresh?.contextWindow === 128_000 &&
        fresh?.maxTokens === 8192 &&
        fresh?.cost?.["input"] === 0 &&
        JSON.stringify(fresh?.input) === JSON.stringify(["image"]),
    );
    check(
      "a new plain model keeps the generic defaults with no thinking map",
      plain?.name === "new-plain" &&
        plain?.reasoning === false &&
        plain?.thinkingLevelMap === undefined &&
        plain?.contextWindow === 128_000 &&
        plain?.maxTokens === 8192,
    );

    await upsertProvider({
      id: "google-x",
      kind: "custom",
      baseUrl: "http://127.0.0.1:5678",
      apiType: "google-generative-ai",
      apiKey: "sk-harness",
      models: [{ id: "g1", input: ["text"], reasoning: true }],
    });
    const googleModel = readStored()["google-x"].models.find(
      (m) => m.id === "g1",
    );
    check(
      "a google custom model maps Max to Google's highest level (xhigh)",
      googleModel?.reasoning === true &&
        JSON.stringify(googleModel?.thinkingLevelMap) ===
          JSON.stringify({ off: "none", xhigh: "xhigh", max: "xhigh" }),
    );

    await upsertProvider({
      id: "google-x",
      kind: "custom",
      baseUrl: "http://127.0.0.1:5678",
      apiType: "openai-completions",
      apiKey: "sk-harness",
      models: [{ id: "g1", input: ["text"], reasoning: true }],
    });
    const switchedModel = readStored()["google-x"].models.find(
      (m) => m.id === "g1",
    );
    check(
      "an app-generated thinking map follows the provider API type",
      JSON.stringify(switchedModel?.thinkingLevelMap) ===
        JSON.stringify({ off: "none", xhigh: "xhigh", max: "max" }),
    );

    // Stored models saved by older builds/edits may carry the legacy map, no
    // map at all, or a hand-written map. The startup upgrade fills the full
    // map for the first two and leaves the rest untouched.
    writeFileSync(
      modelsPath,
      JSON.stringify(
        {
          providers: {
            "legacy-x": {
              baseUrl: "http://127.0.0.1:1234/v1",
              api: "openai-completions",
              models: [
                {
                  id: "legacy",
                  reasoning: true,
                  thinkingLevelMap: { minimal: null, off: "none" },
                },
                { id: "no-map", reasoning: true },
                {
                  id: "off",
                  reasoning: false,
                  thinkingLevelMap: { minimal: null, off: "none" },
                },
                {
                  id: "hand",
                  reasoning: true,
                  thinkingLevelMap: { minimal: null },
                },
                {
                  id: "current",
                  reasoning: true,
                  thinkingLevelMap: {
                    off: "none",
                    xhigh: "xhigh",
                    max: "max",
                  },
                },
              ],
            },
            "legacy-google": {
              baseUrl: "http://127.0.0.1:5678",
              api: "google-generative-ai",
              models: [
                {
                  id: "legacy",
                  reasoning: true,
                  thinkingLevelMap: { minimal: null, off: "none" },
                },
                { id: "no-map", reasoning: true },
              ],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await upgradeCustomThinkingLevelMaps();
    const upgradedRaw = readFileSync(modelsPath, "utf8");
    const upgraded = (
      JSON.parse(upgradedRaw) as {
        providers: Record<
          string,
          { models: Array<{ id: string; thinkingLevelMap?: unknown }> }
        >;
      }
    ).providers;
    const upgradedModel = (providerId: string, modelId: string) =>
      upgraded[providerId]?.models.find((m) => m.id === modelId)
        ?.thinkingLevelMap;
    const openaiMap = { off: "none", xhigh: "xhigh", max: "max" };
    const googleMap = { off: "none", xhigh: "xhigh", max: "xhigh" };
    check(
      "startup upgrade fills the full map for a missing thinking map",
      JSON.stringify(upgradedModel("legacy-x", "no-map")) ===
        JSON.stringify(openaiMap),
    );
    check(
      "startup upgrade rewrites a legacy map to the full openai map",
      JSON.stringify(upgradedModel("legacy-x", "legacy")) ===
        JSON.stringify(openaiMap),
    );
    check(
      "startup upgrade leaves non-reasoning, hand-written and current maps alone",
      JSON.stringify(upgradedModel("legacy-x", "off")) ===
        JSON.stringify({ minimal: null, off: "none" }) &&
        JSON.stringify(upgradedModel("legacy-x", "hand")) ===
          JSON.stringify({ minimal: null }) &&
        JSON.stringify(upgradedModel("legacy-x", "current")) ===
          JSON.stringify(openaiMap),
    );
    check(
      "startup upgrade uses the google map for a google provider",
      JSON.stringify(upgradedModel("legacy-google", "legacy")) ===
        JSON.stringify(googleMap) &&
        JSON.stringify(upgradedModel("legacy-google", "no-map")) ===
          JSON.stringify(googleMap),
    );
    await upgradeCustomThinkingLevelMaps();
    check(
      "the startup upgrade is idempotent",
      readFileSync(modelsPath, "utf8") === upgradedRaw,
    );
  } finally {
    if (savedRoot) process.env["IMBOSS_DATA_ROOT"] = savedRoot;
    else delete process.env["IMBOSS_DATA_ROOT"];
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Task-group candidates for the composer's `#` trigger: a conversation offers
 * only the groups **it** spawned, most recently active first — never another
 * conversation's groups, and never itself.
 */
function runTaskGroupChecks(): void {
  const root = createChat("Harness refs", [0]);
  const other = createChat("Harness other refs", [0]);
  const older = createChat("Harness group one", [0], { fromChatId: root.id });
  const newer = createChat("Harness group two", [0], { fromChatId: root.id });
  const foreign = createChat("Harness foreign group", [0], {
    fromChatId: other.id,
  });
  appendMessage(older.id, null, "older group activity");
  appendMessage(newer.id, null, "newer group activity");

  const groups = listTaskGroupsOf(root.id);
  const ids = groups.map((group) => group.id);
  check(
    "only the groups this conversation spawned are candidates",
    ids.length === 2 && ids.includes(newer.id) && ids.includes(older.id),
    ids.join(","),
  );
  check(
    "the much most recently active group comes first",
    ids[0] === newer.id,
    ids.join(","),
  );
  check(
    "another conversation's group is never offered",
    !ids.includes(foreign.id),
  );
  check(
    "a group's parent lists no group of its own",
    listTaskGroupsOf(other.id).length === 1,
  );
  check(
    "an unknown parent chat yields no candidates",
    listTaskGroupsOf(99999).length === 0,
  );

  // The same read over the real transport, with a non-empty payload.
  READ_CASES.push({ channel: "chats:taskGroups", args: [root.id] });
}

/**
 * The work-status board's rules: which task groups become rooms, what a room
 * carries, and which message ends up as whose bubble.
 *
 * "In progress" is now *only* "someone is working in that group", and working is
 * the live state of a Pi session — unreachable here (a run needs a model). So
 * `readWorkRooms(running)` takes the live set as a parameter: this harness
 * supplies it explicitly and gets the same code path the app runs with real
 * sessions, without a provider or a single token spent.
 */
function runWorkStatusChecks(): void {
  // A room stays in the snapshot for `ROOM_LINGER_MS` after its last run ended
  // (`work-status-linger.ts`), and that window is process memory. Every scenario
  // below is a separate board in the app but all of them share this process, so a
  // scenario that asserts *which* rooms are on the board starts from an empty
  // window — the same state a process restart gives the app.
  const freshRooms = (
    running: readonly RunningSessionRef[],
  ): WorkRoomsPayload => {
    forgetWorkedChats();
    return readWorkRooms(running);
  };

  const anna = createEmployee({ name: "Harness Anna", role: "Architect" }).id;
  const ben = createEmployee({ name: "Harness Ben", role: "Tester" }).id;
  const root = createChat("Harness rooms", [0, anna, ben]);
  const openGroup = createChat("Harness open group", [0, anna, ben], {
    fromChatId: root.id,
  });
  const doneGroup = createChat("Harness done group", [0, anna, ben], {
    fromChatId: root.id,
  });

  appendMessage(root.id, 0, "Harness open progress", {
    kind: "progress",
    groupChatId: openGroup.id,
    steps: [
      { name: "Harness Anna", task: "write", status: "done", employeeId: anna },
      { name: "Harness Ben", task: "build", status: "busy", employeeId: ben },
    ],
  });
  appendMessage(root.id, 0, "Harness done progress", {
    kind: "progress",
    groupChatId: doneGroup.id,
    steps: [
      { name: "Harness Anna", task: "ship", status: "done", employeeId: anna },
    ],
  });

  const bubble = appendMessage(
    openGroup.id,
    ben,
    "Handing the build over, @0 is on it.",
    { notifiedEmployeeIds: [0] },
  );
  // A message that woke nobody is never a bubble.
  appendMessage(openGroup.id, ben, "Just a status note.");

  // ── nobody working: no rooms, whatever the cards say ──────────────────────
  const idle = freshRooms([]);
  check(
    "a progress card alone makes no room",
    idle.rooms.length === 0,
    idle.rooms.map((room) => room.title).join(","),
  );

  // ── one employee working inside a group ──────────────────────────────────
  const working = readWorkRooms([{ employeeId: ben, chatId: openGroup.id }]);
  const byId = new Map(working.rooms.map((room) => [room.chatId, room]));
  check(
    "the group someone works in is a room",
    byId.has(openGroup.id),
    [...byId.keys()].join(","),
  );
  check(
    "the other group is not a room while nobody works in it",
    !byId.has(doneGroup.id),
    [...byId.keys()].join(","),
  );

  const open = byId.get(openGroup.id);
  check(
    "the room's screen is the group's newest progress card",
    open?.progress?.title === "Harness open progress" &&
      open.progress.steps.length === 2,
    open?.progress?.title ?? "none",
  );
  check(
    "the room's roster holds its participants, with only the working one running",
    open?.members.length === 3 &&
      open.members
        .filter((member) => member.running)
        .map((m) => m.employeeId)
        .join(",") === String(ben),
    JSON.stringify(open?.members.map((m) => [m.employeeId, m.running]) ?? null),
  );
  check(
    "only the notifying message becomes the sender's bubble",
    open?.bubbles.length === 1 &&
      open.bubbles[0]?.messageId === bubble.id &&
      open.bubbles[0]?.employeeId === ben,
    JSON.stringify(open?.bubbles ?? null),
  );
  check(
    "the notify list is stored on the message and read back intact",
    listMessages(openGroup.id)
      .find((m) => m.id === bubble.id)
      ?.notifiedEmployeeIds?.join(",") === "0",
  );

  // ── a finished card is a room while someone works in it ───────────────────
  const doneWorking = freshRooms([{ employeeId: anna, chatId: doneGroup.id }]);
  check(
    "a group whose card is finished is still a room while someone works in it",
    doneWorking.rooms.length === 1 &&
      doneWorking.rooms[0]?.chatId === doneGroup.id,
    doneWorking.rooms.map((room) => room.title).join(","),
  );

  // ── the assistant runs in the root chat, never inside the group ───────────
  // A run woken by nothing group-shaped (the boss typing in his own chat) is about
  // no group at all: the root's sibling groups must not turn into rooms for it.
  const plainAssistantRun = freshRooms([{ employeeId: 0, chatId: root.id }]);
  check(
    "an assistant run with no wake group puts no sibling group on the board",
    plainAssistantRun.rooms.length === 0,
    plainAssistantRun.rooms.map((room) => room.title).join(","),
  );

  // A wake from one group is about that group only, and it is the orchestrator who
  // is working in it — never an employee.
  const groupWake = freshRooms([
    { employeeId: 0, chatId: root.id, wakeGroupChatId: openGroup.id },
  ]);
  check(
    "an assistant run woken by a group puts only that group on the board",
    groupWake.rooms.length === 1 && groupWake.rooms[0]?.chatId === openGroup.id,
    groupWake.rooms.map((room) => room.title).join(","),
  );
  check(
    "that run is the orchestrator's, not an employee's",
    groupWake.rooms.every((room) => {
      const orchestrator = room.members.find((member) => member.orchestrator);
      const others = room.members.filter((member) => !member.orchestrator);
      return (
        orchestrator?.running === true &&
        others.every((member) => !member.running)
      );
    }),
  );

  // ── many idle groups never crowd out the one that is working ──────────────
  const crowdRoot = createChat("Harness crowd", [0]);
  const crowded = createChat("Harness crowded worker", [0, ben], {
    fromChatId: crowdRoot.id,
  });
  appendMessage(crowdRoot.id, 0, "Harness crowded progress", {
    kind: "progress",
    groupChatId: crowded.id,
    steps: [
      { name: "Harness Ben", task: "grind", status: "busy", employeeId: ben },
    ],
  });
  for (let index = 0; index < 30; index += 1) {
    const idleGroup = createChat(`Harness idle ${index}`, [0, anna], {
      fromChatId: crowdRoot.id,
    });
    appendMessage(crowdRoot.id, 0, `Harness idle ${index} progress`, {
      kind: "progress",
      groupChatId: idleGroup.id,
      steps: [
        {
          name: "Harness Anna",
          task: "later",
          status: "busy",
          employeeId: anna,
        },
      ],
    });
  }
  const crowdedResult = freshRooms([{ employeeId: ben, chatId: crowded.id }]);
  check(
    "thirty idle groups do not crowd out the one that is working",
    crowdedResult.rooms.length === 1 &&
      crowdedResult.rooms[0]?.chatId === crowded.id &&
      !crowdedResult.truncated,
    `${crowdedResult.rooms.map((room) => room.chatId).join(",")} truncated=${crowdedResult.truncated}`,
  );

  // ── more working groups than the board can show ───────────────────────────
  const liveIds: number[] = [];
  const liveRoot = createChat("Harness live", [0]);
  for (let index = 0; index < MAX_WORK_ROOMS + 6; index += 1) {
    const liveGroup = createChat(`Harness live ${index}`, [0, anna], {
      fromChatId: liveRoot.id,
    });
    liveIds.push(liveGroup.id);
  }
  const overflow = freshRooms(
    liveIds.map((chatId) => ({ employeeId: anna, chatId })),
  );
  check(
    "the room cap only truncates when working groups exceed it",
    overflow.rooms.length === MAX_WORK_ROOMS && overflow.truncated,
    `${overflow.rooms.length} truncated=${overflow.truncated}`,
  );

  // ── a room whose work ended stays for the window, then goes ────────────────
  // The window is half an hour of wall clock, so the clock is injected instead of
  // waited out: `readWorkRooms(running, now)`. The base sits far enough ahead that
  // no real `Date.now()` read of another scenario lands inside its window.
  const windowStart = Date.now() + ROOM_LINGER_MS * 100;
  forgetWorkedChats();
  readWorkRooms([{ employeeId: anna, chatId: doneGroup.id }], windowStart);
  const staying = readWorkRooms([], windowStart + ROOM_LINGER_MS - 1);
  check(
    "a room whose work just ended stays for the linger window, with nobody running",
    staying.rooms.length === 1 &&
      staying.rooms[0]?.chatId === doneGroup.id &&
      staying.rooms[0].members.every((member) => !member.running),
    `${staying.rooms.map((room) => `${room.chatId}:${room.members.filter((member) => member.running).length}`).join(",")}`,
  );
  const expired = readWorkRooms([], windowStart + ROOM_LINGER_MS);
  check(
    "the window over, that room is gone from the board",
    expired.rooms.length === 0,
    expired.rooms.map((room) => room.chatId).join(","),
  );
  // A board full of finished rooms must still show the one being worked in: the cap
  // ranks a live room above every room whose work already ended.
  forgetWorkedChats();
  readWorkRooms(
    liveIds.map((chatId) => ({ employeeId: anna, chatId })),
    windowStart,
  );
  const liveAmongFinished = readWorkRooms(
    [{ employeeId: anna, chatId: liveIds[0]! }],
    windowStart + 1,
  );
  check(
    "finished rooms never crowd the working one out of the cap",
    liveAmongFinished.rooms.length === MAX_WORK_ROOMS &&
      liveAmongFinished.rooms.some(
        (room) =>
          room.chatId === liveIds[0] &&
          room.members.some((member) => member.running),
      ) &&
      liveAmongFinished.truncated,
    `${liveAmongFinished.rooms.map((room) => room.chatId).join(",")} truncated=${liveAmongFinished.truncated}`,
  );

  // ── question cards the assistant is waiting on ────────────────────────────
  // `imb_ask` writes the group link (see `ask-group.ts`); the board shows the wait
  // on that group's room and drops it as soon as the boss's answer exists.
  const askRoot = createChat("Harness asks", [0, anna]);
  const askGroup = createChat("Harness ask group", [0, anna], {
    fromChatId: askRoot.id,
  });
  appendMessage(askRoot.id, 0, JSON.stringify({ questions: [] }), {
    kind: "ask",
    groupChatId: askGroup.id,
  });
  const withAsk = readWorkRooms([{ employeeId: anna, chatId: askGroup.id }]);
  check(
    "an unanswered card makes its group's room wait for the boss",
    withAsk.pendingAsks.length === 1 &&
      withAsk.pendingAsks[0]?.groupChatId === askGroup.id &&
      withAsk.pendingAsks[0]?.chatId === askRoot.id,
    JSON.stringify(withAsk.pendingAsks),
  );

  // A card nobody can attribute (no group link) belongs to no room.
  const unattributedAsk = appendMessage(
    askRoot.id,
    0,
    JSON.stringify({ questions: [] }),
    { kind: "ask" },
  );
  const unattributed = readWorkRooms([
    { employeeId: anna, chatId: askGroup.id },
  ]);
  check(
    "a card without a group link never shows a wait on a room",
    !unattributed.pendingAsks.some(
      (ask) => ask.messageId === unattributedAsk.id,
    ),
    JSON.stringify(unattributed.pendingAsks),
  );

  // Answering it (the linked row, as the card writes it) clears the wait.
  const askedAgain = appendMessage(
    askRoot.id,
    0,
    JSON.stringify({ questions: [] }),
    {
      kind: "ask",
      groupChatId: askGroup.id,
    },
  );
  appendMessage(
    askRoot.id,
    null,
    JSON.stringify({ answers: [], askMessageId: askedAgain.id }),
    { kind: "answer" },
  );
  const answered = readWorkRooms([{ employeeId: anna, chatId: askGroup.id }]);
  check(
    "an answer to the newest card clears the wait",
    answered.pendingAsks.length === 0,
    JSON.stringify(answered.pendingAsks),
  );

  // Legacy answers (written before the link existed) claim the newest card too.
  const legacyAsk = appendMessage(
    askRoot.id,
    0,
    JSON.stringify({ questions: [] }),
    {
      kind: "ask",
      groupChatId: askGroup.id,
    },
  );
  appendMessage(askRoot.id, null, JSON.stringify({ answers: [] }), {
    kind: "answer",
  });
  const legacy = readWorkRooms([{ employeeId: anna, chatId: askGroup.id }]);
  check(
    "a legacy answer without a link still answers the newest card",
    legacy.pendingAsks.length === 0,
    `${legacy.pendingAsks.length} legacyAsk=${legacyAsk.id}`,
  );

  // Only the newest card counts: an older unanswered card of the same group never
  // outlives the newer one on the board.
  const olderAsk = appendMessage(
    askRoot.id,
    0,
    JSON.stringify({ questions: [] }),
    {
      kind: "ask",
      groupChatId: askGroup.id,
    },
  );
  const newerAsk = appendMessage(
    askRoot.id,
    0,
    JSON.stringify({ questions: [] }),
    {
      kind: "ask",
      groupChatId: askGroup.id,
    },
  );
  const newestOnly = readWorkRooms([{ employeeId: anna, chatId: askGroup.id }]);
  check(
    "only the newest unanswered card of a group is reported",
    newestOnly.pendingAsks.length === 1 &&
      newestOnly.pendingAsks[0]?.messageId === newerAsk.id &&
      olderAsk.id !== newerAsk.id,
    JSON.stringify(newestOnly.pendingAsks),
  );

  READ_CASES.push({ channel: "workStatus:rooms", args: [] });
}

/**
 * The task-progress reminder (`main/task-progress-reminder.ts`).
 *
 * Every classification and cadence rule is asserted here against the real
 * queries (`listTaskGroups`, `listLatestProgressByGroup`, `listPendingAsks`,
 * `listLatestInterruptedByGroup`), with the facts a model would be needed for
 * injected: the wake itself, the model check and the live-queue busy state.
 * The wake is the only side effect a reminder has, so the checks read the
 * arguments it was called with — nothing else to fake.
 *
 * The pass and the board share one database, so every assertion is limited to
 * the task groups seeded here (`ourGroups`).
 */
async function runTaskProgressReminderChecks(): Promise<void> {
  const anna = createEmployee({
    name: "Harness Reminder Anna",
    role: "Dev",
  }).id;
  const ben = createEmployee({ name: "Harness Reminder Ben", role: "QA" }).id;
  const root = createChat("Harness reminder root", [0, anna, ben]);
  const group = (title: string): number =>
    createChat(title, [0, anna, ben], { fromChatId: root.id }).id;
  const openGroup = group("Harness reminder open");
  const doneGroup = group("Harness reminder done");
  const idleGroup = group("Harness reminder idle");
  const askGroup = group("Harness reminder waiting");
  const haltedGroup = group("Harness reminder halted");
  const recentGroup = group("Harness reminder recent");
  const retryGroup = group("Harness reminder retry");
  const ourGroups = new Set([
    openGroup,
    doneGroup,
    idleGroup,
    askGroup,
    haltedGroup,
    recentGroup,
    retryGroup,
  ]);

  const card = (groupId: number, title: string, steps: MessageStep[]) =>
    appendMessage(root.id, 0, title, {
      kind: "progress",
      groupChatId: groupId,
      steps,
    });

  const openCard = card(openGroup, "reminder open card", [
    {
      name: "Harness Reminder Anna",
      task: "build",
      status: "done",
      employeeId: anna,
    },
    {
      name: "Harness Reminder Ben",
      task: "verify",
      status: "busy",
      employeeId: ben,
    },
  ]);
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const oldSec = nowSec - 60 * 60;
  // Age the open group's card: a card that has been quiet for a while is what
  // "an unfinished group going stale" looks like in the real database.
  getDB()
    .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
    .run(oldSec, openCard.id);

  card(doneGroup, "reminder done card", [
    {
      name: "Harness Reminder Anna",
      task: "ship",
      status: "done",
      employeeId: anna,
    },
  ]);
  card(askGroup, "reminder waiting card", [
    {
      name: "Harness Reminder Anna",
      task: "wait",
      status: "busy",
      employeeId: anna,
    },
  ]);
  appendMessage(
    root.id,
    0,
    JSON.stringify({ questions: [{ id: "q1", text: "Reminder?" }] }),
    { kind: "ask", groupChatId: askGroup },
  );
  card(haltedGroup, "reminder halted card", [
    {
      name: "Harness Reminder Anna",
      task: "halted",
      status: "busy",
      employeeId: anna,
    },
  ]);
  appendMessage(
    root.id,
    null,
    "Boss interrupted all employee sessions in this task group chat.",
    { kind: "interrupted", groupChatId: haltedGroup, silent: true },
  );

  // ── the real query resolves every task group to its root chat ───────────
  const openRef = listTaskGroups().find((item) => item.id === openGroup);
  check(
    "a task group resolves to the root chat it belongs to",
    openRef?.rootChatId === root.id &&
      openRef.title === "Harness reminder open",
    JSON.stringify(openRef ?? null),
  );

  const wakes: Array<{
    rootChatId: number;
    groupChatId: number;
    text: string;
  }> = [];
  const deps = (
    options: { hasModel?: boolean; busy?: boolean; failWake?: boolean } = {},
  ): TaskProgressReminderDeps => ({
    listTaskGroups,
    latestProgressByGroup: listLatestProgressByGroup,
    pendingAskGroups: () =>
      new Set(listPendingAsks().map((ask) => ask.groupChatId)),
    latestInterruptedByGroup: listLatestInterruptedByGroup,
    isAssistantBusy: () => options.busy ?? false,
    hasModel: async () => options.hasModel ?? true,
    wake: async (rootChatId, groupChatId, text) => {
      if (options.failWake) throw new Error("harness wake failure");
      wakes.push({ rootChatId, groupChatId, text });
    },
  });
  const ours = (groupId?: number): typeof wakes =>
    wakes.filter(
      (wake) =>
        ourGroups.has(wake.groupChatId) &&
        (groupId === undefined || wake.groupChatId === groupId),
    );

  // ── a launch is quiet for the first window ─────────────────────────────
  forgetTaskProgressReminders(nowMs);
  let result = await runTaskProgressReminderPass(
    deps(),
    nowMs + TASK_PROGRESS_REMINDER_INTERVAL_MS - 60_000,
  );
  check(
    "nothing is reminded inside the first window after the process starts",
    ours().length === 0,
    JSON.stringify(ours().map((wake) => wake.groupChatId)),
  );
  check(
    "a scan with nothing due still reports the groups it looked at",
    result.scanned >= 7 && result.nudged === 0,
    JSON.stringify(result),
  );

  // ── an unfinished, quiet group is reminded once the window passed ────────
  result = await runTaskProgressReminderPass(
    deps(),
    nowMs + TASK_PROGRESS_REMINDER_INTERVAL_MS,
  );
  check(
    "an unfinished group whose card has been quiet for the window is reminded",
    ours().length === 1 && ours()[0]?.groupChatId === openGroup,
    JSON.stringify(ours().map((wake) => wake.groupChatId)),
  );
  check(
    "the reminder is sent to the group's root chat, not to the group itself",
    ours()[0]?.rootChatId === root.id,
    String(ours()[0]?.rootChatId),
  );
  const prompt = ours()[0]?.text ?? "";
  check(
    "the reminder prompt names the group and how to check it",
    prompt.includes(`Task group chat ${openGroup}`) &&
      prompt.includes(`"Harness reminder open"`) &&
      prompt.includes(`\`imb_read_chat\` (chatId ${openGroup})`) &&
      prompt.includes(`\`imb_get_employee_stat\` (chatId ${openGroup})`) &&
      prompt.includes(
        `\`imb_progress\` (chatId ${root.id}, groupChatId ${openGroup})`,
      ) &&
      prompt.includes("every step `done`"),
    prompt,
  );
  check(
    "the reminder prompt describes no progress card content",
    !prompt.includes(`message ${openCard.id}`) &&
      !prompt.includes("reminder open card") &&
      !prompt.includes("Harness Reminder Anna") &&
      !prompt.includes("Harness Reminder Ben") &&
      !prompt.includes("verify"),
    prompt,
  );
  check(
    "the reminder says it is not a boss message and that no change means no reply",
    prompt.includes("not a message from the boss") &&
      prompt.includes("do nothing"),
    prompt,
  );
  check(
    "finished, cardless, waiting-on-boss and halted groups are never reminded",
    [doneGroup, idleGroup, askGroup, haltedGroup].every(
      (groupId) => ours(groupId).length === 0,
    ),
    JSON.stringify(ours().map((wake) => wake.groupChatId)),
  );
  check(
    "the scan counted the reminder",
    result.nudged >= 1,
    JSON.stringify(result),
  );

  // ── not again inside the window ─────────────────────────────────────────
  await runTaskProgressReminderPass(
    deps(),
    nowMs + TASK_PROGRESS_REMINDER_INTERVAL_MS + 10 * 60_000,
  );
  check(
    "the same group is not reminded twice inside the window",
    ours(openGroup).length === 1,
    String(ours(openGroup).length),
  );

  // ── a busy assistant holds the reminder back instead of queueing it ──────
  const dueAgain = nowMs + 2 * TASK_PROGRESS_REMINDER_INTERVAL_MS;
  result = await runTaskProgressReminderPass(deps({ busy: true }), dueAgain);
  check(
    "a due reminder is held back while the assistant is busy in that root chat",
    ours(openGroup).length === 1 && result.skipped >= 1,
    JSON.stringify(result),
  );
  result = await runTaskProgressReminderPass(deps(), dueAgain + 60_000);
  check(
    "the held-back reminder fires on the next scan",
    ours(openGroup).length === 2 && result.nudged >= 1,
    JSON.stringify(result),
  );

  // ── a fresh card delays the reminder even for a long-running process ─────
  forgetTaskProgressReminders(nowMs - 2 * 60 * 60_000);
  card(recentGroup, "reminder recent card", [
    {
      name: "Harness Reminder Anna",
      task: "fresh",
      status: "pending",
      employeeId: anna,
    },
  ]);
  await runTaskProgressReminderPass(
    deps(),
    nowMs + TASK_PROGRESS_REMINDER_INTERVAL_MS - 60_000,
  );
  check(
    "a group whose card was just updated is not reminded yet",
    ours(recentGroup).length === 0,
    JSON.stringify(ours(recentGroup).map((wake) => wake.groupChatId)),
  );
  check(
    "meanwhile the stale open group was reminded again",
    ours(openGroup).length === 3,
    String(ours(openGroup).length),
  );
  await runTaskProgressReminderPass(
    deps(),
    nowMs + TASK_PROGRESS_REMINDER_INTERVAL_MS,
  );
  check(
    "once the new card has also been quiet for the window the group is reminded",
    ours(recentGroup).length === 1,
    String(ours(recentGroup).length),
  );
  await runTaskProgressReminderPass(
    deps(),
    nowMs + TASK_PROGRESS_REMINDER_INTERVAL_MS + 15 * 60_000,
  );
  check(
    "the reminder cooldown holds even though the card is now older than the window",
    ours(recentGroup).length === 1,
    String(ours(recentGroup).length),
  );

  // ── no model: the whole scan is skipped (a failed wake would be visible) ─
  const beforeNoModel = ours().length;
  result = await runTaskProgressReminderPass(
    deps({ hasModel: false }),
    nowMs + 4 * TASK_PROGRESS_REMINDER_INTERVAL_MS,
  );
  check(
    "without a usable model no reminder is sent at all",
    ours().length === beforeNoModel && result.nudged === 0,
    JSON.stringify(result),
  );

  // ── a failed wake is not timestamped, so the next scan retries ───────────
  forgetTaskProgressReminders(nowMs - 2 * 60 * 60_000);
  card(retryGroup, "reminder retry card", [
    {
      name: "Harness Reminder Ben",
      task: "retry",
      status: "busy",
      employeeId: ben,
    },
  ]);
  await runTaskProgressReminderPass(
    deps({ failWake: true }),
    nowMs + TASK_PROGRESS_REMINDER_INTERVAL_MS,
  );
  check(
    "a wake that throws leaves the group un-timestamped",
    ours(retryGroup).length === 0,
    String(ours(retryGroup).length),
  );
  await runTaskProgressReminderPass(
    deps(),
    nowMs + TASK_PROGRESS_REMINDER_INTERVAL_MS + 60_000,
  );
  check(
    "the next scan retries the group whose wake failed",
    ours(retryGroup).length === 1,
    String(ours(retryGroup).length),
  );

  // Leave no state behind that a later scenario could mistake for its own.
  forgetTaskProgressReminders();
}

/**
 * Database maintenance (`db-maintenance.ts`).
 *
 * The thresholds and guards are pure/gated facts, asserted with synthetic stats
 * and injected busy / disk / failure deps. The compaction itself runs against the
 * real database: filler rows carry ~10 MB in `steps` (not indexed by FTS) and are
 * deleted again, which leaves the free pages a real deleted history leaves — and
 * nothing any later suite would see.
 */
function runDatabaseMaintenanceChecks(): void {
  const db = getDB();
  const healthy: DatabaseStats = {
    pageCount: 5000,
    freelistCount: 0,
    pageSize: 4096,
    ftsBytes: 2_000_000,
    contentBytes: 800_000,
  };

  check(
    "maintenance: a healthy database is not compacted",
    !shouldCompact(healthy),
    JSON.stringify(healthy),
  );
  check(
    "maintenance: freelist ≥ 8 MB and ≥ 20% of pages triggers compaction",
    shouldCompact({ ...healthy, freelistCount: 2048 }),
  );
  check(
    "maintenance: 8 MB of free pages on a huge database is not bloat enough",
    !shouldCompact({ ...healthy, pageCount: 20_000, freelistCount: 2048 }),
  );
  check(
    "maintenance: < 8 MB of free pages is not bloat enough even at 40%",
    !shouldCompact({ ...healthy, pageCount: 500, freelistCount: 200 }),
  );
  check(
    "maintenance: an FTS index ≥ 8 MB and ≥ 8× the text triggers compaction",
    shouldCompact({ ...healthy, ftsBytes: 8_400_000, contentBytes: 900_000 }),
  );
  check(
    "maintenance: an FTS index ≥ 8 MB but < 8× the text is legitimate size",
    !shouldCompact({
      ...healthy,
      ftsBytes: 8_400_000,
      contentBytes: 1_500_000,
    }),
  );
  check(
    "maintenance: a small FTS index is left alone however large the ratio",
    !shouldCompact({ ...healthy, ftsBytes: 4_000_000, contentBytes: 100_000 }),
  );

  const chat = createChat("Harness db maintenance", [0]);
  const filler = "x".repeat(50_000);
  const insertFiller = db.prepare(
    "INSERT INTO messages (chat_id, sender_employee_id, kind, content, steps) VALUES (?, 0, 'text', ?, ?)",
  );
  const addFillers = db.transaction((count: number) => {
    for (let i = 0; i < count; i += 1) {
      insertFiller.run(chat.id, `maintenance filler ${i}`, filler);
    }
  });
  addFillers(200);
  db.prepare(
    "DELETE FROM messages WHERE chat_id = ? AND content LIKE 'maintenance filler %'",
  ).run(chat.id);
  appendMessage(chat.id, 0, "Harness maintenance keeps search working");

  const pages = (): number =>
    db.pragma("page_count", { simple: true }) as number;
  const freePages = (): number =>
    db.pragma("freelist_count", { simple: true }) as number;

  const fast = { isBusy: () => false, freeDiskBytes: () => 1e15 };
  forgetDatabaseMaintenanceState();

  const busy = runDatabaseMaintenance(
    databaseMaintenanceDeps({ ...fast, isBusy: () => true }),
  );
  check(
    "maintenance: skipped while a session is streaming",
    busy.action === "skipped" && busy.reason === "busy",
    JSON.stringify(busy),
  );

  const lowDisk = runDatabaseMaintenance(
    databaseMaintenanceDeps({ ...fast, freeDiskBytes: () => 1024 }),
  );
  check(
    "maintenance: skipped when the volume is nearly full",
    lowDisk.action === "skipped" && lowDisk.reason === "low-disk",
    JSON.stringify(lowDisk),
  );

  const failed = runDatabaseMaintenance(
    databaseMaintenanceDeps({
      ...fast,
      optimizeFts: () => {},
      vacuum: () => {
        throw new Error("harness vacuum failure");
      },
    }),
  );
  check(
    "maintenance: a failing step is logged, not thrown",
    failed.action === "failed",
    JSON.stringify(failed),
  );

  const beforePages = pages();
  const beforeFree = freePages();
  const pass = runDatabaseMaintenance(databaseMaintenanceDeps(fast));
  check(
    "maintenance: a bloated database is compacted",
    pass.action === "compacted" &&
      beforeFree * 4096 >= 8 * 1024 * 1024 &&
      freePages() === 0 &&
      pages() < beforePages &&
      (pass.afterBytes ?? Infinity) < (pass.beforeBytes ?? 0),
    `${JSON.stringify(pass)} pages ${beforePages} -> ${pages()}, free ${beforeFree} -> ${freePages()}`,
  );
  check(
    "maintenance: the database file itself shrank",
    statSync(getDbPath()).size === pass.afterBytes,
    `${statSync(getDbPath()).size} vs ${pass.afterBytes}`,
  );
  check(
    "maintenance: integrity_check is ok after compaction",
    (db.pragma("integrity_check", { simple: true }) as string) === "ok",
  );
  let ftsIntegrity = "";
  try {
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
    ftsIntegrity = "ok";
  } catch (err) {
    ftsIntegrity = err instanceof Error ? err.message : String(err);
  }
  check(
    "maintenance: the FTS index still matches its content",
    ftsIntegrity === "ok",
    ftsIntegrity,
  );
  const hit = db
    .prepare(
      "SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH ?",
    )
    .get('"keeps search working"') as { n: number };
  check(
    "maintenance: search still finds a message after compaction",
    hit.n === 1,
    String(hit.n),
  );

  const cooldown = runDatabaseMaintenance(databaseMaintenanceDeps(fast));
  check(
    "maintenance: a second pass right after is held back by the cooldown",
    cooldown.action === "skipped" && cooldown.reason === "cooldown",
    JSON.stringify(cooldown),
  );

  forgetDatabaseMaintenanceState();
  const settled = runDatabaseMaintenance(databaseMaintenanceDeps(fast));
  check(
    "maintenance: a compacted database is left alone",
    settled.action === "skipped" && settled.reason === "healthy",
    JSON.stringify(settled),
  );

  // Leave no state behind that a later scenario could mistake for its own.
  forgetDatabaseMaintenanceState();
}

/**
 * The group link `imb_ask` writes with a question card.
 *
 * A card is posted into the boss's chat but belongs to a task group, so the link is
 * what lets the work-status board show "waiting for the boss" on the right room
 * (`ask-group.ts`). Only the real tool produces that write, so it is asserted here.
 */
async function runAskGroupChecks(): Promise<void> {
  const root = createChat("Harness ask tool root", [0]);
  const group = createChat("Harness ask tool group", [0], {
    fromChatId: root.id,
  });
  const tools = createTeamToolDefinitions({
    env: { rootDir: tmpdir() },
    employeeId: 0,
    chatId: root.id,
  });
  const askTool = tools.find((tool) => tool.name === "imb_ask");
  if (!askTool) throw new Error("the assistant tool set is missing imb_ask");
  const questions = {
    questions: [{ id: "q1", text: "Ship it?", type: "free" }],
  };

  // Posted inside the group: the group is the link.
  const inGroup = toolResultJson(
    await callTeamTool(askTool, "harness-ask-group", {
      chatId: group.id,
      questions,
    }),
  ) as { id: number };
  check(
    "a question card posted in a task group links to that group",
    listMessages(group.id).find((m) => m.id === inGroup.id)?.groupChatId ===
      group.id,
    String(
      listMessages(group.id).find((m) => m.id === inGroup.id)?.groupChatId,
    ),
  );

  // Posted in the boss's chat with no group-shaped wake: no link, never a guess.
  const inRoot = toolResultJson(
    await callTeamTool(askTool, "harness-ask-root", {
      chatId: root.id,
      questions,
    }),
  ) as { id: number };
  const rootCard = listMessages(root.id).find((m) => m.id === inRoot.id);
  check(
    "a question card with no group to report on carries no link",
    rootCard !== undefined && rootCard.groupChatId === null,
    String(rootCard?.groupChatId),
  );

  // …so that card shows no wait on any room, while the group one does.
  const pending = readWorkRooms([{ employeeId: 0, chatId: root.id }]);
  const mine = pending.pendingAsks.filter(
    (ask) => ask.groupChatId === group.id,
  );
  check(
    "only the attributed card reaches the board",
    mine.length === 1 && mine[0]?.messageId === inGroup.id,
    JSON.stringify(pending.pendingAsks),
  );
}

/**
 * `imb_ask` for an **employee**: granted in its own direct chat only, sent as
 * that employee, and read back by the board as that room's wait.
 *
 * The grant is decided by two facts that must agree — `TeamToolOptions.directChat`
 * (from the session spec) and the chat row itself — so both are asserted, plus
 * the tool's own refusals and the answer's effect on the board. The card's place
 * in the transcript (the `kind:"ask"` projection) is asserted by the E2E suite,
 * which has a real session file to project.
 */
async function runDirectAskChecks(): Promise<void> {
  const owner = createEmployee({
    name: "Harness Direct Ash",
    role: "Engineer",
  }).id;
  const direct = createChat("Harness direct chat", [owner], {
    directEmployeeId: owner,
  });
  const root = createChat("Harness direct root", [0]);
  const group = createChat("Harness direct group", [owner], {
    fromChatId: root.id,
  });
  const env = { rootDir: tmpdir() };
  const names = (tools: ReturnType<typeof createTeamToolDefinitions>) =>
    tools.map((tool) => tool.name).join(", ");

  const directTools = createTeamToolDefinitions({
    env,
    employeeId: owner,
    chatId: direct.id,
    directChat: true,
  });
  check(
    "an employee gets imb_ask in its direct chat",
    directTools.some((tool) => tool.name === "imb_ask"),
    names(directTools),
  );
  const groupTools = createTeamToolDefinitions({
    env,
    employeeId: owner,
    chatId: group.id,
    directChat: false,
  });
  check(
    "a task group session gets no imb_ask",
    !groupTools.some((tool) => tool.name === "imb_ask"),
    names(groupTools),
  );
  const mislabelled = createTeamToolDefinitions({
    env,
    employeeId: owner,
    chatId: group.id,
    directChat: true,
  });
  check(
    "a chat that is nobody's direct chat grants nothing, whatever the spec says",
    !mislabelled.some((tool) => tool.name === "imb_ask"),
    names(mislabelled),
  );

  const askTool = directTools.find((tool) => tool.name === "imb_ask");
  if (!askTool) throw new Error("the employee's direct tool set lacks imb_ask");
  const questions = {
    questions: [
      { id: "q1", text: "Ship it?", type: "single", options: ["Yes", "No"] },
    ],
  };
  const posted = toolResultJson(
    await callTeamTool(askTool, "harness-direct-ask", {
      chatId: direct.id,
      questions,
    }),
  ) as { id: number };
  const card = getMessageById(posted.id);
  check(
    "the card is sent by the employee that asked",
    card?.senderEmployeeId === owner && card.kind === "ask",
    `${card?.senderEmployeeId} / ${card?.kind}`,
  );
  check(
    "and carries no task-group link (the conversation is its own room)",
    card?.groupChatId === null,
    String(card?.groupChatId),
  );
  check(
    "its body is the question-set JSON the card renders",
    card?.content === JSON.stringify(questions),
    card?.content ?? "",
  );
  check(
    "asking in another conversation is refused",
    await (async () => {
      try {
        await callTeamTool(askTool, "harness-direct-ask-elsewhere", {
          chatId: group.id,
          questions,
        });
        return false;
      } catch {
        return true;
      }
    })(),
  );

  // The board: the wait belongs to the direct chat's own room.
  const pending = readWorkRooms([{ employeeId: owner, chatId: direct.id }]);
  const wait = pending.pendingAsks.filter(
    (ask) => ask.groupChatId === direct.id,
  );
  check(
    "an unanswered card in a direct chat puts the wait on that room",
    wait.length === 1 &&
      wait[0]?.messageId === posted.id &&
      wait[0]?.chatId === direct.id,
    JSON.stringify(pending.pendingAsks),
  );
  const room = pending.rooms.find(
    (candidate) => candidate.chatId === direct.id,
  );
  check(
    "and the room's screen shows the question, not the payload",
    room?.latestMessage?.kind === "ask" &&
      room.latestMessage.content === "Ship it?",
    JSON.stringify(room?.latestMessage ?? null),
  );

  appendMessage(
    direct.id,
    null,
    JSON.stringify({
      answers: [{ questionId: "q1", text: "Yes" }],
      askMessageId: posted.id,
    }),
    { kind: "answer" },
  );
  const answered = readWorkRooms([{ employeeId: owner, chatId: direct.id }]);
  check(
    "answering clears the wait",
    !answered.pendingAsks.some((ask) => ask.groupChatId === direct.id),
    JSON.stringify(answered.pendingAsks),
  );
  const answeredRoom = answered.rooms.find(
    (candidate) => candidate.chatId === direct.id,
  );
  check(
    "an answer never stands in for the conversation's content",
    answeredRoom?.latestMessage?.content === "Ship it?",
    JSON.stringify(answeredRoom?.latestMessage ?? null),
  );

  // The prompt that hands the answer back (a direct chat's employee reads it
  // instead of an internal `imb_read_chat` wake, see `formatAnswerPrompt`).
  const answerPayload = JSON.stringify({
    answers: [
      { questionId: "q1", selected: [], text: "Yes" },
      { questionId: "q2", selected: ["macOS", "Linux"] },
    ],
    supplement: "Be quick",
  });
  const askContent = JSON.stringify({
    questions: [
      { id: "q1", text: "Ship it?" },
      { id: "q2", text: "Which platforms?" },
    ],
  });
  const promptText = formatAnswerPrompt(
    { id: posted.id, content: askContent },
    answerPayload,
  );
  check(
    "the answer prompt names the card and both questions",
    promptText.includes(`message ${posted.id}`) &&
      promptText.includes("Ship it? → Yes") &&
      promptText.includes("Which platforms? → macOS / Linux"),
    promptText,
  );
  check(
    "and carries the boss's notes",
    promptText.includes("Additional notes from the boss: Be quick"),
    promptText,
  );
  const notesOnly = formatAnswerPrompt(
    { id: 7, content: askContent },
    JSON.stringify({ answers: [], supplement: "Only this" }),
  );
  check(
    "a notes-only answer is still a whole answer",
    notesOnly.includes("Only this") && notesOnly.includes("message 7"),
    notesOnly,
  );
  const unreadable = formatAnswerPrompt(
    { id: 8, content: "not json" },
    "not json either",
  );
  check(
    "an unreadable payload degrades to the raw answer instead of throwing",
    unreadable.includes("not json either"),
    unreadable,
  );

  // The projection recognizes the composed prompt so the transcript keeps **one**
  // card: the answer is delivered to the model, but the answered card above it
  // already says the same thing (see `session-view.classifyWakePrompt`).
  check(
    "the answer prompt is recognized as internal delivery",
    isAnswerPrompt(promptText) && isAnswerPrompt(notesOnly),
    promptText.split("\n")[0],
  );
  check(
    "a message the boss typed is not",
    !isAnswerPrompt("ok, answered above") &&
      !isAnswerPrompt("Ship it? → Yes") &&
      !isAnswerPrompt(""),
  );
}

/**
 * `imb_send_message`'s raw `notify` normalization.
 *
 * Some models (minimax-m4) emit quoted ids (`["0"]`, `"0"`) that pi-schema
 * would coerce correctly, but the raw guard runs before that coercion; those
 * plain digit strings are normalized to integers while the dangerous coercions
 * (`""` → `[0]`, `[1, null]` → `[1, 0]`, `true` → `[1]`) stay rejected.
 * Asserts on the real tool's `prepareArguments`; the full SDK validation chain
 * on the repaired arguments is covered by the probe recorded in
 * `.pi/facts/imb-send-message-notify-coercion-failure.md`.
 */
function runNotifyNormalizationChecks(): void {
  const tools = createTeamToolDefinitions({
    env: { rootDir: tmpdir() },
    employeeId: 2,
    chatId: 1,
  });
  const send = tools.find((tool) => tool.name === "imb_send_message");
  const prepare = send?.prepareArguments as
    ((args: unknown) => Record<string, unknown>) | undefined;
  if (!prepare) throw new Error("imb_send_message lacks prepareArguments");

  const base = {
    senderEmployeeId: 2,
    chatId: 726,
    kind: "report",
    content: "x",
  };
  const normalized = (notify: unknown): unknown =>
    prepare({ ...base, notify }).notify;
  const rejected = (notify: unknown): boolean =>
    throws(() => prepare({ ...base, notify }));

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...parts: unknown[]) => {
    warnings.push(parts.map(String).join(" "));
  };
  try {
    const accepted: Array<[string, unknown, unknown]> = [
      ["quoted single id", ["0"], [0]],
      ["quoted id with spaces", [" 0"], [0]],
      ["quoted id list", ["0", "2"], [0, 2]],
      ["mixed quoted and numeric ids", ["0", 2], [0, 2]],
      ["scalar quoted id", "0", [0]],
      ["scalar numeric id", 0, [0]],
      ["integer ids", [0, 2], [0, 2]],
      ["empty list", [], []],
      ["null", null, null],
    ];
    for (const [label, notify, expected] of accepted) {
      const got = normalized(notify);
      check(
        `notify ${label} normalizes to ${JSON.stringify(expected)}`,
        JSON.stringify(got) === JSON.stringify(expected),
        JSON.stringify(got),
      );
    }
    const untouched = prepare({ ...base, notify: ["0"] });
    check(
      "normalizing keeps the other arguments untouched",
      untouched.senderEmployeeId === 2 &&
        untouched.chatId === 726 &&
        untouched.content === "x",
    );

    const rejecting: Array<[string, unknown]> = [
      ["empty string", ""],
      ["blank list entry", [""]],
      ["null entry", [null]],
      ["fractional number", 1.5],
      ["fractional list entry", [1.5]],
      ["negative id", -1],
      ["boolean", true],
      ["object", {}],
      ["non-digit string", ["x"]],
      ["null-string entry", ["null"]],
      ["more than 64 ids", Array.from({ length: 65 }, (_, i) => i)],
    ];
    for (const [label, notify] of rejecting) {
      check(`notify ${label} is rejected`, rejected(notify));
    }
    check(
      "a missing notify is left to the required schema",
      JSON.stringify(prepare({ ...base })) === JSON.stringify(base),
    );
    check(
      "each repaired call logs one warning",
      warnings.length === 7 &&
        warnings.every((line) => line.includes("notify")),
      `${warnings.length}: ${warnings.join(" | ")}`,
    );
  } finally {
    console.warn = originalWarn;
  }
}

/**
 * `imb_send_message`'s `alert` in a task group chat is ignored, not an error.
 *
 * Models routinely pass an `alert` when posting into a task group. The send
 * must still store the message, must not raise an OS notification (root chats
 * only) and must keep the response payload `{ id }` — no extra field reports
 * the ignored `alert`.
 */
async function runAlertIgnoreChecks(): Promise<void> {
  const notifications: Array<{
    chatId: number;
    title: string;
    body: string;
  }> = [];
  const previousNotifier = getOsNotifier();
  setPlatform({
    osNotifier: {
      notify: (notification) => {
        notifications.push(notification);
      },
    },
  });
  const createdChats: number[] = [];
  try {
    const root = createChat("Harness alert root", [0]);
    const peer = createEmployee({ name: "Alert Peer", role: "Reviewer" }).id;
    const group = createChat("Harness alert group", [0, peer], {
      fromChatId: root.id,
    });
    createdChats.push(root.id, group.id);
    const tools = createTeamToolDefinitions({
      env: { rootDir: tmpdir() },
      employeeId: 0,
      chatId: root.id,
    });
    const send = tools.find((tool) => tool.name === "imb_send_message");
    if (!send)
      throw new Error("the assistant tool set is missing imb_send_message");

    const groupResult = await callTeamTool(send, "harness-alert-group", {
      senderEmployeeId: 0,
      chatId: group.id,
      kind: "text",
      content: "group update with an alert",
      notify: null,
      alert: "should be ignored in a task group",
    });
    const groupPayload = toolResultJson(groupResult) as Record<string, unknown>;
    const groupStored = listMessages(group.id).at(-1);
    check(
      "an `alert` in a task group chat does not fail the send",
      typeof groupPayload.id === "number" &&
        groupStored?.id === groupPayload.id &&
        groupStored?.content === "group update with an alert",
      JSON.stringify(groupPayload),
    );
    check(
      "the ignored `alert` raises no OS notification",
      notifications.length === 0,
      JSON.stringify(notifications),
    );
    check(
      "the response stays exactly `{ id }` (no alert-ignored field)",
      JSON.stringify(Object.keys(groupPayload)) === JSON.stringify(["id"]),
      JSON.stringify(groupPayload),
    );

    const reportResult = await callTeamTool(
      send,
      "harness-alert-group-report",
      {
        senderEmployeeId: 0,
        chatId: group.id,
        kind: "report",
        content: "group report with an alert",
        notify: null,
        alert: "also ignored",
      },
    );
    const reportPayload = toolResultJson(reportResult) as Record<
      string,
      unknown
    >;
    check(
      "a `report` with an `alert` in a task group chat is stored and stays silent",
      typeof reportPayload.id === "number" &&
        listMessages(group.id).at(-1)?.content ===
          "group report with an alert" &&
        notifications.length === 0,
      `${JSON.stringify(reportPayload)} notifications=${notifications.length}`,
    );

    await callTeamTool(send, "harness-alert-root", {
      senderEmployeeId: 0,
      chatId: root.id,
      kind: "text",
      content: "root update",
      notify: null,
      alert: "root alert line",
    });
    check(
      "a root chat still raises the OS notification with the given alert",
      notifications.length === 1 &&
        notifications[0]?.chatId === root.id &&
        notifications[0]?.body === "root alert line",
      JSON.stringify(notifications),
    );
  } finally {
    setPlatform({ osNotifier: previousNotifier });
    deleteChats(createdChats);
  }
}

/**
 * Join notices: who joined a task group chat, with what role.
 *
 * A task group can only be created by an agent, so no E2E case can reach these
 * writes; they are asserted here against the **real** tool definitions and the
 * app's own DB/locale (the harness data root is a temp dir; `initLocale()`
 * resolves to `en`, so the expectations are the English dictionary keys).
 * `AgentEnvironment` is only `{ rootDir }`, and neither tool passes a `notify`
 * list, so nothing is woken: the notices are pure message writes.
 *
 * The four roster degradations are covered with real employees: name+role, name
 * only, role only, and neither. The "neither" case is also the code path of a
 * participant whose employee row is gone (a chat's `participants` is not
 * FK-enforced), which no tool can be made to produce.
 */
async function runJoinNoticeChecks(): Promise<void> {
  const bossChat = createChat("Harness join root", [0]);
  const architect = createEmployee({
    name: "Roster Architect",
    role: "Architect",
  }).id;
  // Whitespace-only name, empty role, and both blank: the degradation ladder.
  const nameless = createEmployee({ name: "   ", role: "Reviewer" }).id;
  const roleless = createEmployee({ name: "Roster Helper", role: "" }).id;
  const blank = createEmployee({ name: "", role: "  " }).id;
  // A role spanning two lines must still produce a single-line notice.
  const late = createEmployee({ name: "Roster Late", role: "QA\nEngineer" }).id;

  const tools = createTeamToolDefinitions({
    env: { rootDir: tmpdir() },
    employeeId: 0,
    chatId: bossChat.id,
  });
  const pick = (name: string) => {
    const found = tools.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`the assistant tool set is missing ${name}`);
    return found;
  };
  const createChatTool = pick("imb_create_chat");
  const addParticipantTool = pick("imb_add_participant");

  const created = await callTeamTool(createChatTool, "harness-create-chat", {
    title: "Harness join group",
    participants: [architect, nameless, roleless, blank],
  });
  const chatId = (toolResultJson(created) as { chatId?: number }).chatId;
  check(
    "imb_create_chat still reports the new chat id",
    typeof chatId === "number",
    String(chatId),
  );
  const createdChat = requireChatId(chatId);

  // The notice must be the chat's **first** message: every participant's first
  // `imb_read_chat` starts at cursor 0, so that is what makes the roster visible
  // to them at all.
  const groupMessages = listMessages(createdChat);
  check(
    "the new chat starts with exactly one join notice",
    groupMessages.length === 1,
    `${groupMessages.length} messages`,
  );
  const notice = groupMessages[0];
  check(
    "the join notice is a text message from the assistant",
    notice?.kind === "text" && notice?.senderEmployeeId === 0,
    `${notice?.kind} / sender ${notice?.senderEmployeeId}`,
  );
  const roster = [
    "#0 Assistant (Assistant)",
    `#${architect} Roster Architect (Architect)`,
    `#${nameless} (Reviewer)`,
    `#${roleless} Roster Helper`,
    `#${blank}`,
  ].join(", ");
  check(
    "it lists every participant with its role, the assistant first",
    notice?.content === `Chat created with participants: ${roster}`,
    notice?.content ?? "",
  );
  check(
    "creating the chat writes the notice without waking the participant",
    (() => {
      const activity = readSessionActivity(architect, createdChat);
      return !activity.streaming && activity.queued === 0;
    })(),
    JSON.stringify(readSessionActivity(architect, createdChat).queued),
  );

  const bossMessages = listMessages(bossChat.id);
  check(
    "the spawning chat still gets its chat link card, and only that",
    bossMessages.length === 1 &&
      bossMessages[0]?.kind === "chat" &&
      bossMessages[0]?.content === String(chatId),
    `${bossMessages.length} messages`,
  );

  const beforeAdd = listMessages(createdChat).length;
  await callTeamTool(addParticipantTool, "harness-add-participant", {
    chatId: createdChat,
    participants: [{ employeeID: late }, { employeeID: architect }],
  });
  const afterAdd = listMessages(createdChat);
  check(
    "imb_add_participant posts exactly one join notice",
    afterAdd.length === beforeAdd + 1,
    `${afterAdd.length - beforeAdd} new messages`,
  );
  const addNotice = afterAdd[afterAdd.length - 1];
  check(
    "it names only the genuinely-new member, with their role on one line",
    addNotice?.content ===
      `New participant(s) joined: #${late} Roster Late (QA Engineer)`,
    addNotice?.content ?? "",
  );
  check(
    "a member already in the chat is not re-announced",
    !(addNotice?.content ?? "").includes(`#${architect}`),
  );

  const beforeNoop = listMessages(createdChat).length;
  const noop = await callTeamTool(addParticipantTool, "harness-add-none", {
    chatId: createdChat,
    participants: [{ employeeID: architect }],
  });
  check(
    "adding nobody new writes no notice",
    listMessages(createdChat).length === beforeNoop,
  );
  check(
    "…and still reports an empty `added` list",
    JSON.stringify((toolResultJson(noop) as { added?: number[] }).added) ===
      "[]",
    JSON.stringify(toolResultJson(noop)),
  );

  // Absurd rosters are cut at a character budget instead of growing without
  // bound: `participants` has no schema cap and a name/role is 200 chars each,
  // so 12 bulky employees already blow the budget.
  const bulky: number[] = [];
  for (let index = 0; index < 12; index += 1) {
    bulky.push(
      createEmployee({
        name: `Bulky Name ${index} ${"n".repeat(180)}`,
        role: `Role ${index} ${"r".repeat(180)}`,
      }).id,
    );
  }
  const bulkyCreated = await callTeamTool(
    createChatTool,
    "harness-bulky-chat",
    {
      title: "Harness bulky group",
      participants: bulky,
    },
  );
  const bulkyNotice =
    listMessages(
      requireChatId(
        (toolResultJson(bulkyCreated) as { chatId?: number }).chatId,
      ),
    )[0]?.content ?? "";
  const dropped = /…and (\d+) more$/.exec(bulkyNotice);
  const printed = bulkyNotice.split(", ").length - 1;
  check(
    "an oversized roster is cut and its marker counts who was dropped",
    dropped !== null &&
      printed + Number(dropped[1]) === bulky.length + 1 &&
      bulkyNotice.length < 6_000,
    `${printed} printed, ${dropped?.[1] ?? "no marker"} dropped, ${bulkyNotice.length} chars`,
  );
}

/** The `chatId` returned by `imb_create_chat`, narrowed to a chat id. */
/**
 * Project-level `AGENTS.md` support: how a chat resolves its project folder(s),
 * how a folder's instruction file is discovered and read, and how the two tool
 * paths (`imb_create_chat.projectDir` and `imb_send_message` folder
 * attachments) feed that resolver. Runs against real temp directories and the
 * real SQLite DB.
 */
async function runProjectContextChecks(): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "imboss-project-ctx-")));
  try {
    const projectA = join(root, "project-a");
    const projectB = join(root, "project-b");
    const projectC = join(root, "project-c");
    for (const dir of [projectA, projectB, projectC]) mkdirSync(dir);
    writeFileSync(join(projectA, "AGENTS.md"), "# Project A rules\n");
    const folderAttachment = (dir: string): MessageAttachment => ({
      name: basename(dir),
      size: 0,
      type: "folder",
      path: dir,
      kind: "folder",
    });

    // ── `createChat` normalization / readback ─────────────────────────────
    const explicit = createChat("Harness project explicit", [0], {
      projectDir: projectA,
    });
    check(
      "createChat stores a valid projectDir canonically and getChat reads it back",
      explicit.projectDir === projectA &&
        getChat(explicit.id)?.projectDir === projectA,
      String(explicit.projectDir),
    );
    const notADir = join(root, "not-a-dir.txt");
    writeFileSync(notADir, "x");
    check(
      "relative / missing / file / over-long projectDir values are stored as null",
      createChat("Harness project bad rel", [0], { projectDir: "relative/dir" })
        .projectDir === null &&
        createChat("Harness project bad missing", [0], {
          projectDir: join(root, "missing-dir"),
        }).projectDir === null &&
        createChat("Harness project bad file", [0], { projectDir: notADir })
          .projectDir === null &&
        createChat("Harness project bad long", [0], {
          projectDir: "/" + "a".repeat(5000),
        }).projectDir === null,
    );
    check(
      "chat summaries carry projectDir through their explicit column list",
      listChatSummaries().find((chat) => chat.id === explicit.id)
        ?.projectDir === projectA,
    );

    // ── resolveProjectDirs: sources and priority ──────────────────────────
    const bossChat = createChat("Harness project boss", [0]);
    appendMessage(bossChat.id, null, "old project", {
      attachments: [folderAttachment(projectA)],
    });
    appendMessage(bossChat.id, null, "new project", {
      attachments: [folderAttachment(projectB), folderAttachment(projectC)],
    });
    check(
      "the newest boss message with folder attachments designates the project",
      JSON.stringify(resolveProjectDirs(bossChat.id)) ===
        JSON.stringify([projectB, projectC]),
      JSON.stringify(resolveProjectDirs(bossChat.id)),
    );

    const peer = createEmployee({
      name: "Harness project peer",
      role: "Developer",
    }).id;
    const employeeFolderChat = createChat("Harness project employee folder", [
      0,
      peer,
    ]);
    appendMessage(employeeFolderChat.id, peer, "output folder", {
      attachments: [folderAttachment(projectC)],
    });
    check(
      "an employee's folder attachment does not designate the project folder",
      resolveProjectDirs(employeeFolderChat.id).length === 0,
    );

    const explicitGroup = createChat(
      "Harness project explicit group",
      [0, peer],
      {
        fromChatId: bossChat.id,
        projectDir: projectA,
      },
    );
    appendMessage(explicitGroup.id, null, "a folder in the group", {
      attachments: [folderAttachment(projectB)],
    });
    check(
      "explicit project_dir wins over folder attachments and inheritance",
      JSON.stringify(resolveProjectDirs(explicitGroup.id)) ===
        JSON.stringify([projectA]),
      JSON.stringify(resolveProjectDirs(explicitGroup.id)),
    );

    const inheritedGroup = createChat("Harness project inherited", [0, peer], {
      fromChatId: bossChat.id,
    });
    check(
      "a task group with no project folder of its own inherits its parent's",
      JSON.stringify(resolveProjectDirs(inheritedGroup.id)) ===
        JSON.stringify([projectB, projectC]),
      JSON.stringify(resolveProjectDirs(inheritedGroup.id)),
    );
    const inheritedExplicit = createChat(
      "Harness project inherited 2",
      [0, peer],
      {
        fromChatId: explicitGroup.id,
      },
    );
    check(
      "inherit carries the parent's explicit project_dir",
      JSON.stringify(resolveProjectDirs(inheritedExplicit.id)) ===
        JSON.stringify([projectA]),
      JSON.stringify(resolveProjectDirs(inheritedExplicit.id)),
    );

    const ghost = join(root, "ghost");
    mkdirSync(ghost);
    const ghostGroup = createChat("Harness project ghost", [0, peer], {
      fromChatId: bossChat.id,
    });
    appendMessage(ghostGroup.id, null, "a folder that vanished", {
      attachments: [folderAttachment(ghost)],
    });
    rmSync(ghost, { recursive: true });
    check(
      "a designation whose folder is gone yields no project (never an ancestor's)",
      resolveProjectDirs(ghostGroup.id).length === 0,
      JSON.stringify(resolveProjectDirs(ghostGroup.id)),
    );

    const cappedChat = createChat("Harness project capped", [0]);
    const manyDirs: string[] = [];
    for (let i = 0; i < MAX_PROJECT_DIRS + 2; i += 1) {
      const dir = join(root, `many-${i}`);
      mkdirSync(dir);
      manyDirs.push(dir);
    }
    appendMessage(cappedChat.id, null, "many folders", {
      attachments: manyDirs.map(folderAttachment),
    });
    check(
      "at most MAX_PROJECT_DIRS folders are resolved, in attachment order",
      JSON.stringify(resolveProjectDirs(cappedChat.id)) ===
        JSON.stringify(manyDirs.slice(0, MAX_PROJECT_DIRS)),
      JSON.stringify(resolveProjectDirs(cappedChat.id)),
    );

    // ── inheritance guards: cycle and depth cap ───────────────────────────
    const loopA = createChat("Harness project loop a", [0]);
    const loopB = createChat("Harness project loop b", [0], {
      fromChatId: loopA.id,
    });
    getDB()
      .prepare("UPDATE chats SET from_chat_id = ? WHERE id = ?")
      .run(loopB.id, loopA.id);
    check(
      "a cyclic from_chat_id chain terminates with no project folder",
      resolveProjectDirs(loopB.id).length === 0,
    );
    let deep = createChat("Harness project deep 0", [0], {
      projectDir: projectA,
    });
    for (let i = 1; i <= 11; i += 1) {
      deep = createChat(`Harness project deep ${i}`, [0], {
        fromChatId: deep.id,
      });
    }
    check(
      "inheritance stops after the ancestor depth cap",
      resolveProjectDirs(deep.id).length === 0,
      JSON.stringify(resolveProjectDirs(deep.id)),
    );

    // ── readProjectContextFiles: discovery, priority, limits ──────────────
    const fromProjectA = readProjectContextFiles([projectA]);
    check(
      "AGENTS.md in the project folder is read",
      fromProjectA.length === 1 &&
        fromProjectA[0].path === join(projectA, "AGENTS.md") &&
        fromProjectA[0].content === "# Project A rules\n",
      JSON.stringify(fromProjectA),
    );
    check(
      "a folder without any instruction file contributes nothing",
      readProjectContextFiles([projectB]).length === 0,
    );
    check(
      "the same folder listed twice is read once",
      readProjectContextFiles([projectA, projectA]).length === 1,
    );
    check(
      "a file already loaded as an agent-root context file is skipped",
      readProjectContextFiles(
        [projectA],
        new Set([canonicalPath(join(projectA, "AGENTS.md"))]),
      ).length === 0,
    );

    const priorityDir = join(root, "priority");
    mkdirSync(priorityDir);
    writeFileSync(join(priorityDir, "AGENTS.md"), "plain\n");
    writeFileSync(join(priorityDir, "AGENTS.override.md"), "override\n");
    writeFileSync(join(priorityDir, "CLAUDE.md"), "claude\n");
    check(
      "AGENTS.override.md wins over AGENTS.md and CLAUDE.md",
      readProjectContextFiles([priorityDir])[0]?.content === "override\n",
      JSON.stringify(readProjectContextFiles([priorityDir])),
    );

    const claudeDir = join(root, "claude-only");
    mkdirSync(claudeDir);
    writeFileSync(join(claudeDir, "CLAUDE.md"), "claude rules\n");
    check(
      "CLAUDE.md is read when no AGENTS file exists",
      readProjectContextFiles([claudeDir])[0]?.content === "claude rules\n",
      JSON.stringify(readProjectContextFiles([claudeDir])),
    );

    const dirCandidate = join(root, "dir-candidate");
    mkdirSync(join(dirCandidate, "AGENTS.md"), { recursive: true });
    writeFileSync(join(dirCandidate, "CLAUDE.md"), "fallback\n");
    check(
      "a directory named like a candidate file is skipped for the next candidate",
      readProjectContextFiles([dirCandidate])[0]?.content === "fallback\n",
      JSON.stringify(readProjectContextFiles([dirCandidate])),
    );

    const bomDir = join(root, "bom");
    mkdirSync(bomDir);
    writeFileSync(join(bomDir, "AGENTS.md"), "\uFEFFbom rules\n");
    check(
      "a UTF-8 BOM is stripped from the instruction file",
      readProjectContextFiles([bomDir])[0]?.content === "bom rules\n",
      JSON.stringify(readProjectContextFiles([bomDir])),
    );

    const exactDir = join(root, "exact-cap");
    mkdirSync(exactDir);
    const exactContent = "y".repeat(MAX_PROJECT_INSTRUCTION_BYTES);
    writeFileSync(join(exactDir, "AGENTS.md"), exactContent);
    check(
      "a file exactly at the byte cap is not truncated",
      readProjectContextFiles([exactDir])[0]?.content === exactContent,
    );

    const bigDir = join(root, "big");
    mkdirSync(bigDir);
    const bigContent = "x".repeat(MAX_PROJECT_INSTRUCTION_BYTES + 1000);
    writeFileSync(join(bigDir, "AGENTS.md"), bigContent);
    const big = readProjectContextFiles([bigDir])[0];
    check(
      "a file over the cap is truncated to the cap with a size note",
      big?.content ===
        `${bigContent.slice(0, MAX_PROJECT_INSTRUCTION_BYTES)}\n\n… (truncated: file is ${bigContent.length} bytes)`,
      `${big?.content.length} chars`,
    );

    const multiDir = join(root, "multibyte");
    mkdirSync(multiDir);
    const multiContent = `a${"é".repeat(40_000)}`;
    writeFileSync(join(multiDir, "AGENTS.md"), multiContent);
    const multi = readProjectContextFiles([multiDir])[0];
    check(
      "truncation drops a split multi-byte tail instead of leaving U+FFFD",
      multi !== undefined &&
        !multi.content.includes("\uFFFD") &&
        multi.content.startsWith(`a${"é".repeat(32_767)}`),
    );

    // ── tools: imb_create_chat.projectDir and imb_send_message folder ──────
    const toolRoot = createChat("Harness project tools root", [0, peer]);
    const tools = createTeamToolDefinitions({
      env: { rootDir: tmpdir() },
      employeeId: 0,
      chatId: toolRoot.id,
    });
    const pick = (name: string) => {
      const found = tools.find((candidate) => candidate.name === name);
      if (!found) throw new Error(`the assistant tool set is missing ${name}`);
      return found;
    };
    const createChatTool = pick("imb_create_chat");
    const sendMessageTool = pick("imb_send_message");

    const created = await callTeamTool(
      createChatTool,
      "harness-project-create",
      {
        title: "Harness project tool group",
        participants: [peer],
        projectDir: projectC,
      },
    );
    const toolGroupId = requireChatId(
      (toolResultJson(created) as { chatId?: number }).chatId,
    );
    check(
      "imb_create_chat stores projectDir and echoes it back",
      getChat(toolGroupId)?.projectDir === projectC &&
        (toolResultJson(created) as { projectDir?: string }).projectDir ===
          projectC,
      JSON.stringify(toolResultJson(created)),
    );
    check(
      "a session in that group resolves to the created chat's project folder",
      JSON.stringify(resolveProjectDirs(toolGroupId)) ===
        JSON.stringify([projectC]),
      JSON.stringify(resolveProjectDirs(toolGroupId)),
    );
    check(
      "imb_create_chat rejects a relative projectDir",
      await rejects(() =>
        callTeamTool(createChatTool, "harness-project-bad-rel", {
          title: "Harness bad rel",
          participants: [peer],
          projectDir: "relative/dir",
        }),
      ),
    );
    check(
      "imb_create_chat rejects a missing projectDir",
      await rejects(() =>
        callTeamTool(createChatTool, "harness-project-bad-missing", {
          title: "Harness bad missing",
          participants: [peer],
          projectDir: join(root, "missing-dir"),
        }),
      ),
    );
    check(
      "imb_create_chat rejects a projectDir that is a file",
      await rejects(() =>
        callTeamTool(createChatTool, "harness-project-bad-file", {
          title: "Harness bad file",
          participants: [peer],
          projectDir: notADir,
        }),
      ),
    );

    const attachGroup = createChat("Harness project attach group", [0, peer]);
    await callTeamTool(sendMessageTool, "harness-project-attach-a", {
      senderEmployeeId: 0,
      chatId: attachGroup.id,
      content: "project folder attached",
      attachments: [projectA],
      notify: null,
    });
    const attached = listMessages(attachGroup.id).at(-1)?.attachments ?? [];
    check(
      "imb_send_message attaches a directory as a folder attachment",
      attached.length === 1 &&
        attached[0].kind === "folder" &&
        attached[0].path === projectA &&
        attached[0].name === "project-a" &&
        attached[0].size === 0 &&
        attached[0].type === "folder",
      JSON.stringify(attached),
    );
    check(
      "that folder attachment is consumed as the chat's project folder",
      JSON.stringify(resolveProjectDirs(attachGroup.id)) ===
        JSON.stringify([projectA]),
      JSON.stringify(resolveProjectDirs(attachGroup.id)),
    );
    await callTeamTool(sendMessageTool, "harness-project-attach-b", {
      senderEmployeeId: 0,
      chatId: attachGroup.id,
      content: "newer project folder",
      attachments: [projectB],
      notify: null,
    });
    check(
      "a newer assistant folder attachment replaces the earlier one",
      JSON.stringify(resolveProjectDirs(attachGroup.id)) ===
        JSON.stringify([projectB]),
      JSON.stringify(resolveProjectDirs(attachGroup.id)),
    );
    const peerTools = createTeamToolDefinitions({
      env: { rootDir: tmpdir() },
      employeeId: peer,
      chatId: attachGroup.id,
    });
    const peerSend = peerTools.find(
      (candidate) => candidate.name === "imb_send_message",
    );
    if (!peerSend)
      throw new Error("the participant tool set lacks imb_send_message");
    await callTeamTool(peerSend, "harness-project-attach-peer", {
      senderEmployeeId: peer,
      chatId: attachGroup.id,
      content: "my output folder",
      attachments: [projectC],
      notify: null,
    });
    check(
      "a participant's newer folder attachment does not redesignate the project",
      JSON.stringify(resolveProjectDirs(attachGroup.id)) ===
        JSON.stringify([projectB]),
      JSON.stringify(resolveProjectDirs(attachGroup.id)),
    );
    check(
      "imb_send_message still rejects a missing attachment path",
      await rejects(() =>
        callTeamTool(sendMessageTool, "harness-project-attach-missing", {
          senderEmployeeId: 0,
          chatId: attachGroup.id,
          content: "missing",
          attachments: [join(root, "missing-attachment")],
          notify: null,
        }),
      ),
    );
    const plainFile = join(root, "note.txt");
    writeFileSync(plainFile, "hello\n");
    await callTeamTool(sendMessageTool, "harness-project-attach-file", {
      senderEmployeeId: 0,
      chatId: attachGroup.id,
      content: "a file",
      attachments: [plainFile],
      notify: null,
    });
    const fileAttached = listMessages(attachGroup.id).at(-1)?.attachments ?? [];
    check(
      "imb_send_message keeps attaching a regular file as before",
      fileAttached.length === 1 &&
        fileAttached[0].path === plainFile &&
        fileAttached[0].kind === undefined &&
        fileAttached[0].type === "text/plain",
      JSON.stringify(fileAttached),
    );

    // ── attachments: one message carries every file it attaches ───────────
    const manyFiles: string[] = [];
    for (let index = 0; index < MAX_TOOL_ATTACHMENTS; index += 1) {
      const file = join(root, `many-${index}.txt`);
      writeFileSync(file, `file ${index}\n`);
      manyFiles.push(file);
    }
    await callTeamTool(sendMessageTool, "harness-attach-many", {
      senderEmployeeId: 0,
      chatId: attachGroup.id,
      content: "sixteen attachments",
      attachments: manyFiles,
      notify: null,
    });
    const manyStored = listMessages(attachGroup.id).at(-1);
    check(
      "imb_send_message stores every attachment up to the 16-file cap",
      manyStored?.attachments?.length === MAX_TOOL_ATTACHMENTS &&
        MAX_TOOL_ATTACHMENTS === 16 &&
        manyStored?.attachmentsTotal === MAX_TOOL_ATTACHMENTS,
      `stored=${manyStored?.attachments?.length} total=${manyStored?.attachmentsTotal}`,
    );
    check(
      "imb_send_message rejects an attachment list over the cap instead of truncating",
      await rejects(() =>
        callTeamTool(sendMessageTool, "harness-attach-over", {
          senderEmployeeId: 0,
          chatId: attachGroup.id,
          content: "seventeen attachments",
          attachments: [...manyFiles, plainFile],
          notify: null,
        }),
      ),
    );
    const askTool = tools.find((candidate) => candidate.name === "imb_ask");
    const paramsOf = (
      tool: (typeof tools)[number] | undefined,
    ): Record<string, unknown> =>
      (tool?.parameters as { properties?: Record<string, unknown> } | undefined)
        ?.properties ?? {};
    check(
      "neither imb_send_message nor imb_ask accepts attachmentTotal any more",
      !("attachmentTotal" in paramsOf(sendMessageTool)) &&
        askTool !== undefined &&
        !("attachmentTotal" in paramsOf(askTool)),
    );
    if (manyStored !== undefined) {
      // A legacy row: 16 reported, only 5 stored (the old tool cut the list).
      const legacy = JSON.stringify({
        attachments: manyStored.attachments?.slice(0, 5) ?? [],
        total: 16,
      });
      getDB()
        .prepare("UPDATE messages SET attachments = ? WHERE id = ?")
        .run(legacy, manyStored.id);
      const readBack = getMessageById(manyStored.id);
      check(
        "a legacy truncated row still reads back its stored attachments and reported total",
        readBack?.attachments?.length === 5 &&
          readBack?.attachmentsTotal === 16,
        `stored=${readBack?.attachments?.length} total=${readBack?.attachmentsTotal}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Conversation memory: `imb_search_chats` (filters + paging) and the
 * `imb_read_chat` `full` read it feeds into (any conversation, cursor
 * untouched).
 */
async function runChatSearchChecks(): Promise<void> {
  const env = { rootDir: tmpdir() };
  const empA = createEmployee({
    name: "Harness Search Ada",
    role: "Engineer",
  }).id;
  const empB = createEmployee({
    name: "Harness Search Bee",
    role: "Designer",
  }).id;

  const root = createChat("Harness Search Root", [0]);
  const group1 = createChat("Harness Search Alpha", [0, empA], {
    fromChatId: root.id,
  });
  const group2 = createChat("Harness Search Beta", [0, empA, empB], {
    fromChatId: root.id,
  });
  const directB = createChat("Harness Search Direct", [empB], {
    directEmployeeId: empB,
  });
  const bridged = createChat("Harness Search Bridged", [0], {
    source: "wechat",
    sourceSession: `search-${randomUUID()}`,
  });
  const otherRoot = createChat("Harness Search Other Root", [0]);
  const otherGroup = createChat("Harness Search Other Group", [0], {
    fromChatId: otherRoot.id,
  });
  const nestedGroup = createChat("Harness Search Nested", [0], {
    fromChatId: group1.id,
  });

  const T1 = 1_700_000_000;
  const T2 = T1 + 100_000;
  const T3 = T2 + 100_000;
  const T4 = T3 + 100_000;
  const T5 = T4 + 100_000;
  const addMessage = (
    chatId: number,
    sender: number | null,
    content: string,
    at: number,
    options?: Parameters<typeof appendMessage>[3],
  ) => {
    const message = appendMessage(chatId, sender, content, options);
    getDB()
      .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
      .run(at, message.id);
    getDB()
      .prepare("UPDATE chats SET last_message_at = ? WHERE id = ?")
      .run(at, chatId);
    return message;
  };

  const rootMsg = addMessage(
    root.id,
    null,
    "HarnessSearchZephyr root note",
    T1,
  );
  const group1Msg = addMessage(
    group1.id,
    empA,
    "HarnessSearchZephyr group one note",
    T2,
  );
  const group1Ack = addMessage(group1.id, 0, "AckNoiseXyzz", T2, {
    kind: "ack",
  });
  const group2Msg1 = addMessage(
    group2.id,
    empA,
    "HarnessSearchZephyr group two note",
    T3,
  );
  const group2Msg2 = addMessage(group2.id, empB, "这里记录了秘密方案", T3);
  const directMsg = addMessage(
    directB.id,
    null,
    "HarnessSearchZephyr direct note",
    T4,
  );
  const directReply = addMessage(
    directB.id,
    empB,
    "HarnessSearchZephyr direct reply",
    T4,
  );
  const bridgedMsg = addMessage(
    bridged.id,
    null,
    "HarnessSearchZephyr bridged note",
    T5,
  );

  const toolsFor = (employeeId: number, chatId: number, directChat = false) =>
    createTeamToolDefinitions({ env, employeeId, chatId, directChat });
  const assistantTools = toolsFor(0, root.id);
  const employeeTools = toolsFor(empA, group1.id);
  const directTools = toolsFor(empB, directB.id, true);
  const toolNames = (tools: ReturnType<typeof toolsFor>) =>
    tools.map((tool) => tool.name).join(", ");
  check(
    "the assistant gets imb_search_chats",
    assistantTools.some((tool) => tool.name === "imb_search_chats"),
    toolNames(assistantTools),
  );
  check(
    "every employee gets imb_search_chats in a task group",
    employeeTools.some((tool) => tool.name === "imb_search_chats"),
    toolNames(employeeTools),
  );
  check(
    "every employee gets imb_search_chats in its direct chat",
    directTools.some((tool) => tool.name === "imb_search_chats"),
    toolNames(directTools),
  );

  const searchTool = employeeTools.find(
    (tool) => tool.name === "imb_search_chats",
  );
  if (!searchTool)
    throw new Error("the employee tool set lacks imb_search_chats");
  const search = async (params: unknown) =>
    toolResultJson(
      await callTeamTool(searchTool, "harness-search", params),
    ) as {
      now: { unix: number; iso: string };
      hasMore: boolean;
      chats: ChatSearchHit[];
    };
  const orderedIds = (result: { chats: ChatSearchHit[] }) =>
    result.chats.map((chat) => chat.chatId);
  const sortedIds = (result: { chats: ChatSearchHit[] }) =>
    orderedIds(result).sort((a, b) => a - b);
  const expectIds = (
    label: string,
    result: { chats: ChatSearchHit[] },
    expected: number[],
  ) =>
    check(
      label,
      JSON.stringify(sortedIds(result)) ===
        JSON.stringify([...expected].sort((a, b) => a - b)),
      JSON.stringify(orderedIds(result)),
    );

  const all = await search({ keyword: "HarnessSearchZephyr" });
  expectIds(
    "a keyword hit returns root, task group, direct and bridged conversations",
    all,
    [root.id, group1.id, group2.id, directB.id, bridged.id],
  );
  check(
    "search results are ordered by latest activity",
    JSON.stringify(orderedIds(all)) ===
      JSON.stringify([bridged.id, directB.id, group2.id, group1.id, root.id]),
    JSON.stringify(orderedIds(all)),
  );
  check(
    "the result carries the server's current time",
    Math.abs(all.now.unix - Math.floor(Date.now() / 1000)) < 60 &&
      !Number.isNaN(Date.parse(all.now.iso)),
    JSON.stringify(all.now),
  );

  const rootHit = all.chats.find((chat) => chat.chatId === root.id);
  const group2Hit = all.chats.find((chat) => chat.chatId === group2.id);
  const directHit = all.chats.find((chat) => chat.chatId === directB.id);
  const bridgedHit = all.chats.find((chat) => chat.chatId === bridged.id);
  check(
    "hits carry kind, nesting and source metadata",
    rootHit?.kind === "chat" &&
      rootHit.fromChatId === null &&
      rootHit.source === null &&
      group2Hit?.kind === "group" &&
      group2Hit.fromChatId === root.id &&
      directHit?.kind === "direct" &&
      directHit.source === null &&
      bridgedHit?.kind === "chat" &&
      bridgedHit.source === "wechat",
    JSON.stringify({ rootHit, group2Hit, directHit, bridgedHit }),
  );
  check(
    "hits carry resolved participant names",
    group2Hit?.participants.some(
      (participant) =>
        participant.id === empA && participant.name === "Harness Search Ada",
    ) === true &&
      group2Hit.participants.some(
        (participant) =>
          participant.id === empB && participant.name === "Harness Search Bee",
      ) === true,
    JSON.stringify(group2Hit?.participants),
  );
  check(
    "messageCount counts real messages and skips app acks",
    rootHit?.messageCount === 1 &&
      all.chats.find((chat) => chat.chatId === group1.id)?.messageCount === 1 &&
      group2Hit?.messageCount === 2,
    JSON.stringify(all.chats.map((chat) => [chat.chatId, chat.messageCount])),
  );
  check(
    "a content hit carries the matching message and snippet",
    group2Hit?.match?.messageId === group2Msg1.id &&
      group2Hit.match.snippet.includes("«HarnessSearchZephyr»"),
    JSON.stringify(group2Hit?.match),
  );
  check(
    "a content hit picks the latest matching message",
    directHit?.match?.messageId === directReply.id &&
      bridgedHit?.match?.messageId === bridgedMsg.id,
    JSON.stringify({ direct: directHit?.match, bridged: bridgedHit?.match }),
  );

  const titleOnly = await search({ keyword: "Alpha", kind: "group" });
  expectIds("a title keyword match is returned", titleOnly, [group1.id]);
  check(
    "a title-only match carries no message match",
    titleOnly.chats[0]?.match === undefined,
    JSON.stringify(titleOnly.chats[0]?.match),
  );

  const chineseShort = await search({ keyword: "秘密" });
  expectIds(
    "a 1-2 char Chinese keyword hits via the LIKE fallback",
    chineseShort,
    [group2.id],
  );
  check(
    "the short-keyword hit carries its message snippet",
    chineseShort.chats[0]?.match?.messageId === group2Msg2.id &&
      chineseShort.chats[0].match.snippet.includes("«秘密»"),
    JSON.stringify(chineseShort.chats[0]?.match),
  );

  const ackOnly = await search({ keyword: "AckNoiseXyzz" });
  expectIds("app acks are never matched by keyword", ackOnly, []);

  expectIds(
    "kind=chat returns only root chats",
    await search({ keyword: "HarnessSearchZephyr", kind: "chat" }),
    [root.id, bridged.id],
  );
  expectIds(
    "kind=group returns only task groups",
    await search({ keyword: "HarnessSearchZephyr", kind: "group" }),
    [group1.id, group2.id],
  );
  expectIds(
    "kind=direct returns only employee direct chats",
    await search({ keyword: "HarnessSearchZephyr", kind: "direct" }),
    [directB.id],
  );

  expectIds(
    "employeeId limits to conversations the employee takes part in",
    await search({ employeeId: empA }),
    [group1.id, group2.id],
  );
  expectIds(
    "employeeId also matches a direct-chat owner",
    await search({ employeeId: empB }),
    [group2.id, directB.id],
  );
  expectIds(
    "employeeId 0 is the assistant (root chats + task groups, not another employee's direct chat)",
    await search({ employeeId: 0, keyword: "HarnessSearchZephyr" }),
    [root.id, group1.id, group2.id, bridged.id],
  );

  expectIds(
    "a time window keeps only conversations with activity inside it",
    await search({ keyword: "HarnessSearchZephyr", from: T2, to: T3 }),
    [group1.id, group2.id],
  );
  expectIds(
    "a title hit needs a message inside the window too",
    await search({ keyword: "Alpha", from: T4, to: T5 }),
    [],
  );
  expectIds(
    "a title hit with activity inside the window matches",
    await search({ keyword: "Alpha", from: T1, to: T2 }),
    [group1.id],
  );
  expectIds(
    "without a keyword the window still requires message activity",
    await search({ from: T1, to: T1 }),
    [root.id],
  );
  expectIds(
    "ISO date-only bounds cover the local day",
    await search({
      from: localDate(T2),
      to: localDate(T2),
    }),
    [group1.id],
  );
  expectIds(
    "numeric-string UNIX bounds are accepted",
    await search({
      keyword: "HarnessSearchZephyr",
      from: String(T2),
      to: String(T3),
    }),
    [group1.id, group2.id],
  );

  const page1 = await search({ keyword: "HarnessSearchZephyr", limit: 2 });
  check(
    "limit caps a page and reports hasMore",
    JSON.stringify(orderedIds(page1)) ===
      JSON.stringify([bridged.id, directB.id]) && page1.hasMore === true,
    JSON.stringify({ ids: orderedIds(page1), hasMore: page1.hasMore }),
  );
  const page2 = await search({
    keyword: "HarnessSearchZephyr",
    limit: 2,
    offset: 2,
  });
  check(
    "offset pages through the result",
    JSON.stringify(orderedIds(page2)) ===
      JSON.stringify([group2.id, group1.id]) && page2.hasMore === true,
    JSON.stringify({ ids: orderedIds(page2), hasMore: page2.hasMore }),
  );
  const page3 = await search({
    keyword: "HarnessSearchZephyr",
    limit: 2,
    offset: 4,
  });
  check(
    "the final page reports hasMore=false",
    JSON.stringify(orderedIds(page3)) === JSON.stringify([root.id]) &&
      page3.hasMore === false,
    JSON.stringify({ ids: orderedIds(page3), hasMore: page3.hasMore }),
  );

  const searchThrows = async (params: unknown) =>
    rejects(() => callTeamTool(searchTool, "harness-search-bad", params));
  check(
    "an inverted time range is rejected",
    await searchThrows({ from: T3, to: T2 }),
  );
  check(
    "an unparseable date is rejected",
    await searchThrows({ from: "not-a-date" }),
  );
  check(
    "an impossible calendar date is rejected",
    await searchThrows({ from: "2023-02-30" }),
  );
  check("an out-of-range limit is rejected", await searchThrows({ limit: 51 }));
  check("an unknown kind is rejected", await searchThrows({ kind: "task" }));
  check(
    "a negative employeeId is rejected",
    await searchThrows({ employeeId: -1 }),
  );

  const underRoot = await search({ rootChatId: root.id });
  expectIds(
    "rootChatId returns only the task groups directly spawned by that root",
    underRoot,
    [group1.id, group2.id],
  );
  check(
    "rootChatId excludes the root itself and deeper descendants",
    !orderedIds(underRoot).includes(root.id) &&
      !orderedIds(underRoot).includes(nestedGroup.id),
    JSON.stringify(orderedIds(underRoot)),
  );
  check(
    "rootChatId orders its groups by latest activity",
    JSON.stringify(orderedIds(underRoot)) ===
      JSON.stringify([group2.id, group1.id]),
    JSON.stringify(orderedIds(underRoot)),
  );
  expectIds(
    "rootChatId of another root returns only that root's own groups",
    await search({ rootChatId: otherRoot.id }),
    [otherGroup.id],
  );
  expectIds(
    "rootChatId composes with employeeId",
    await search({ rootChatId: root.id, employeeId: empB }),
    [group2.id],
  );
  expectIds(
    "rootChatId composes with keyword and still excludes the root",
    await search({ rootChatId: root.id, keyword: "HarnessSearchZephyr" }),
    [group1.id, group2.id],
  );
  expectIds(
    "rootChatId composes with the time window",
    await search({ rootChatId: root.id, from: T2, to: T2 }),
    [group1.id],
  );
  const rootGroupKind = await search({ rootChatId: root.id, kind: "group" });
  check(
    "rootChatId with kind=group matches rootChatId alone",
    JSON.stringify(orderedIds(rootGroupKind)) ===
      JSON.stringify(orderedIds(underRoot)),
    JSON.stringify(orderedIds(rootGroupKind)),
  );
  const rootPage = await search({ rootChatId: root.id, limit: 1 });
  check(
    "rootChatId pages with limit/offset/hasMore",
    JSON.stringify(orderedIds(rootPage)) === JSON.stringify([group2.id]) &&
      rootPage.hasMore === true,
    JSON.stringify({ ids: orderedIds(rootPage), hasMore: rootPage.hasMore }),
  );
  const rootPage2 = await search({
    rootChatId: root.id,
    limit: 1,
    offset: 1,
  });
  check(
    "the second rootChatId page carries the remaining group",
    JSON.stringify(orderedIds(rootPage2)) === JSON.stringify([group1.id]) &&
      rootPage2.hasMore === false,
    JSON.stringify({ ids: orderedIds(rootPage2), hasMore: rootPage2.hasMore }),
  );
  check(
    "rootChatId with kind=chat is rejected",
    await searchThrows({ rootChatId: root.id, kind: "chat" }),
  );
  check(
    "rootChatId with kind=direct is rejected",
    await searchThrows({ rootChatId: root.id, kind: "direct" }),
  );
  check(
    "an unknown rootChatId is rejected",
    await searchThrows({ rootChatId: 99_999_999 }),
  );
  let nonRootMessage = "";
  try {
    await callTeamTool(searchTool, "harness-search-nonroot", {
      rootChatId: group1.id,
    });
  } catch (err) {
    nonRootMessage = err instanceof Error ? err.message : String(err);
  }
  check(
    "a task group id is rejected as rootChatId and the error names its root id",
    nonRootMessage.includes(String(root.id)),
    nonRootMessage,
  );

  const tempDel = createChat("Harness Search Deleted", [0]);
  addMessage(tempDel.id, null, "HarnessSearchDeleted marker", T5);
  expectIds(
    "a conversation is searchable before deletion",
    await search({ keyword: "HarnessSearchDeleted" }),
    [tempDel.id],
  );
  deleteChats([tempDel.id]);
  expectIds(
    "a deleted conversation (and its messages) is no longer searchable",
    await search({ keyword: "HarnessSearchDeleted" }),
    [],
  );

  const readTool = employeeTools.find((tool) => tool.name === "imb_read_chat");
  if (!readTool) throw new Error("the employee tool set lacks imb_read_chat");
  const read = async (params: unknown) =>
    toolResultJson(await callTeamTool(readTool, "harness-read", params)) as {
      from: number | null;
      full?: boolean;
      hasMore?: boolean;
      nextAfter?: number;
      messages: Array<{ id: number; kind: string }>;
    };

  const beforeRootCursor = getReadCursor(empA, root.id);
  const fullRoot = await read({ chatId: root.id, full: true });
  check(
    "an employee can full-read a conversation through the search path",
    fullRoot.full === true &&
      fullRoot.messages.some((message) => message.id === rootMsg.id),
    JSON.stringify(fullRoot),
  );
  check(
    "a full read does not touch the caller's read cursor",
    beforeRootCursor === 0 && getReadCursor(empA, root.id) === 0,
    `${beforeRootCursor} / ${getReadCursor(empA, root.id)}`,
  );
  const fullDirect = await read({ chatId: directB.id, full: true });
  check(
    "another employee can full-read a colleague's direct chat",
    fullDirect.messages.map((message) => message.id).join(",") ===
      [directMsg.id, directReply.id].join(","),
    JSON.stringify(fullDirect.messages),
  );
  const fullGroup1 = await read({ chatId: group1.id, full: true });
  check(
    "a full read skips app acks",
    fullGroup1.messages.map((message) => message.id).join(",") ===
      String(group1Msg.id),
    JSON.stringify(fullGroup1.messages),
  );
  check(
    "the ack row stays in the DB but is never returned",
    getMessageById(group1Ack.id)?.kind === "ack",
  );
  const pagedRead = await read({
    chatId: group2.id,
    full: true,
    after: group2Msg1.id,
  });
  check(
    "a full read pages with after",
    pagedRead.messages.map((message) => message.id).join(",") ===
      String(group2Msg2.id) && pagedRead.hasMore === false,
    JSON.stringify(pagedRead),
  );
  check(
    "after without full is still rejected",
    await rejects(() =>
      callTeamTool(readTool, "harness-read-bad", {
        chatId: group1.id,
        after: 1,
      }),
    ),
  );
  check(
    "a full read of an unknown chat is rejected",
    await rejects(() =>
      callTeamTool(readTool, "harness-read-bad", {
        chatId: 99_999_999,
        full: true,
      }),
    ),
  );
  check(
    "full-reading a conversation leaves every other cursor untouched",
    getReadCursor(empA, group2.id) === 0,
    String(getReadCursor(empA, group2.id)),
  );

  const bulk = createChat("Harness Search Bulk", [0, empA], {
    fromChatId: root.id,
  });
  const bulkIds: number[] = [];
  for (let index = 0; index < 105; index += 1) {
    bulkIds.push(appendMessage(bulk.id, empA, `bulk line ${index}`).id);
  }
  const bulkFirst = await read({ chatId: bulk.id, full: true });
  check(
    "a full read stops at one 100-message page and reports hasMore",
    bulkFirst.messages.length === 100 &&
      bulkFirst.hasMore === true &&
      bulkFirst.nextAfter === bulkIds[99],
    JSON.stringify({
      length: bulkFirst.messages.length,
      hasMore: bulkFirst.hasMore,
      nextAfter: bulkFirst.nextAfter,
    }),
  );
  const bulkRest = await read({
    chatId: bulk.id,
    full: true,
    after: bulkFirst.nextAfter,
  });
  check(
    "the next page continues after nextAfter and ends the conversation",
    bulkRest.messages.map((message) => message.id).join(",") ===
      bulkIds.slice(100).join(",") && bulkRest.hasMore === false,
    JSON.stringify({
      ids: bulkRest.messages.map((message) => message.id),
      hasMore: bulkRest.hasMore,
    }),
  );

  const promptBase = {
    personaParts: ["## Persona\n\nBe brief."],
    name: "Ada",
    role: "Researcher",
    employeeId: empA,
    chatId: group1.id,
    fromChatId: root.id,
    directChat: false,
    autoSkillEnabled: true,
    skillsDir: "/tmp/imboss-skills",
    toolEntries: [
      { name: "imb_search_chats", snippet: "search past conversations" },
    ],
    toolsGuidelines: ["Use bash for file operations"],
  };
  const employeePrompt = buildEmployeeSystemPrompt({
    ...promptBase,
    isAssistant: false,
  });
  const assistantPrompt = buildEmployeeSystemPrompt({
    ...promptBase,
    isAssistant: true,
  });
  check(
    "both roles are taught to recall past conversations across task groups",
    employeePrompt.includes("## Recalling Past Conversations") &&
      employeePrompt.includes("several related task group chats") &&
      employeePrompt.includes("imb_search_chats") &&
      employeePrompt.includes("rootChatId") &&
      assistantPrompt.includes("## Recalling Past Conversations") &&
      assistantPrompt.includes("several related task group chats") &&
      assistantPrompt.includes("rootChatId"),
  );
  check(
    "both roles are told to narrow with rootChatId first and widen only when it finds nothing",
    employeePrompt.includes("Start narrow: pass `rootChatId` first") &&
      employeePrompt.includes("Only widen when that returns no results") &&
      assistantPrompt.includes("Start narrow: pass `rootChatId` first") &&
      assistantPrompt.includes("Only widen when that returns no results"),
  );
  check(
    "imb_search_chats tells the model to prefer rootChatId before widening",
    String(searchTool.description).includes("narrow the search"),
    searchTool.description,
  );
}

function runImChatCommandChecks(): void {
  const db = getDB();
  const createdIds: number[] = [];
  const track = (id: number): number => {
    createdIds.push(id);
    return id;
  };
  const countMessages = (chatId: number): number =>
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?")
        .get(chatId) as { n: number }
    ).n;
  const rawBinding = (chatId: number) =>
    db
      .prepare(
        "SELECT source, source_session, source_context FROM chats WHERE id = ?",
      )
      .get(chatId) as {
      source: string | null;
      source_session: string | null;
      source_context: string | null;
    };

  try {
    // --- parseCommand: text rules ---------------------------------------
    const switchIndex = (text: string): number | null => {
      const command = parseCommand(text);
      return command?.name === "chat-switch" ? command.index : null;
    };
    check(
      "/chat, /chats and /对话 list the conversations",
      parseCommand("/chat")?.name === "chat-list" &&
        parseCommand("/chats")?.name === "chat-list" &&
        parseCommand("/对话")?.name === "chat-list",
    );
    check(
      "command matching is ASCII case-insensitive and tolerates padding",
      parseCommand("  /CHAT  ")?.name === "chat-list" &&
        parseCommand("/Chats 3")?.name === "chat-switch",
    );
    check(
      "/chat <n> parses the index across whitespace variants",
      switchIndex("/chat 3") === 3 &&
        switchIndex("/chats 12") === 12 &&
        switchIndex("/对话\t2") === 2 &&
        switchIndex("/chat\u300020") === 20,
    );
    check(
      "invalid /chat arguments become chat-invalid (never an ordinary message)",
      parseCommand("/chat abc")?.name === "chat-invalid" &&
        parseCommand("/chat 0")?.name === "chat-invalid" &&
        parseCommand("/chat 01")?.name === "chat-invalid" &&
        parseCommand("/chat 1 2")?.name === "chat-invalid" &&
        parseCommand("/chat 1000")?.name === "chat-invalid" &&
        parseCommand("/chat ３")?.name === "chat-invalid" &&
        parseCommand("/chat -1")?.name === "chat-invalid",
    );
    check(
      "/new is unchanged: no argument allowed",
      parseCommand("/new")?.name === "new" &&
        parseCommand("/新对话")?.name === "new" &&
        parseCommand("/new hello") === null,
    );
    check(
      "non-commands fall through untouched",
      parseCommand("/chat@bot") === null &&
        parseCommand("／chat") === null &&
        parseCommand("hello /chat") === null &&
        parseCommand("   ") === null,
    );

    // --- formatChatList: reply text -------------------------------------
    const emptyReply = formatChatList("", []);
    check(
      "an empty list still reports the bound conversation and no chats",
      emptyReply.startsWith(
        t("Current conversation: ${title}", { title: t("New Chat") }),
      ) &&
        emptyReply.includes(t("No conversations.")) &&
        !emptyReply.includes(t("Conversations:")),
      emptyReply,
    );
    const longTitle = "a".repeat(45);
    const listedReply = formatChatList("Bound", [
      { id: 1, title: longTitle, pinned: true },
      { id: 2, title: "", pinned: false },
      { id: 3, title: "Third", pinned: false },
    ]);
    check(
      "list entries are numbered, untitled chats fall back, long titles cut at 40 chars",
      listedReply.includes(t("Conversations:")) &&
        listedReply.includes(`1. ${"a".repeat(40)}…`) &&
        listedReply.includes(`2. ${t("New Chat")}`) &&
        listedReply.includes("3. Third"),
      listedReply,
    );
    const emojiReply = formatChatList("", [
      { id: 1, title: "😀".repeat(41), pinned: false },
    ]);
    check(
      "truncation never splits a surrogate pair",
      emojiReply.includes(`1. ${"😀".repeat(40)}…`),
      emojiReply,
    );

    // --- listRootChatsForCommand: scope, ordering, cap -------------------
    const empId = createEmployee({
      name: "Harness IM Direct Employee",
      role: "Tester",
    }).id;
    const rootPinned = createChat("Harness IM Pinned", [0]);
    const rootNew = createChat("Harness IM New", [0]);
    const rootOld = createChat("Harness IM Old", [0]);
    const rootUntitled = createChat("", [0]);
    const group = createChat("Harness IM Group", [0], {
      fromChatId: rootNew.id,
    });
    const direct = createChat("Harness IM Direct Chat", [empId], {
      directEmployeeId: empId,
    });
    for (const chat of [
      rootPinned,
      rootNew,
      rootOld,
      rootUntitled,
      group,
      direct,
    ]) {
      track(chat.id);
    }
    const setActivity = db.prepare(
      "UPDATE chats SET last_message_at = ?, pinned = ? WHERE id = ?",
    );
    setActivity.run(9_000_000_000, 1, rootPinned.id);
    setActivity.run(9_000_000_200, 0, rootUntitled.id);
    setActivity.run(9_000_000_100, 0, rootNew.id);
    setActivity.run(9_000_000_050, 0, rootOld.id);

    const listed = listRootChatsForCommand(50);
    const listedIds = listed.map((chat) => chat.id);
    const position = (id: number): number => listedIds.indexOf(id);
    check(
      "root chats sort pinned first, then newest activity, then newest id",
      position(rootPinned.id) >= 0 &&
        position(rootPinned.id) < position(rootUntitled.id) &&
        position(rootUntitled.id) < position(rootNew.id) &&
        position(rootNew.id) < position(rootOld.id),
      JSON.stringify(listed.map((chat) => chat.title)),
    );
    check(
      "task groups and employee direct chats are not offered",
      !listedIds.includes(group.id) && !listedIds.includes(direct.id),
    );
    check(
      "empty titles come back as empty strings (fallback happens in the reply)",
      listed.some((chat) => chat.id === rootUntitled.id && chat.title === ""),
    );
    const fillerIds: number[] = [];
    for (let i = 0; i < 21; i += 1) {
      const filler = createChat(`Harness IM Filler ${i}`, [0]);
      track(filler.id);
      setActivity.run(9_000_100_000 + i, 0, filler.id);
      fillerIds.push(filler.id);
    }
    const capped = listRootChatsForCommand();
    const wide = listRootChatsForCommand(50);
    check(
      "the /chat list stops at 20 entries",
      capped.length === 20 &&
        capped.every((chat, index) => chat.id === wide[index].id),
      String(capped.length),
    );
    deleteChats(fillerIds);

    // --- rebindChatSource: atomic move + conflicts -----------------------
    const bindA = createChat("Harness IM Bind A", [0]);
    const bindB = createChat("Harness IM Bind B", [0]);
    const bindC = createChat("Harness IM Bind C", [0]);
    const bindD = createChat("Harness IM Bind D", [0]);
    const bindE = createChat("Harness IM Bind E", [0]);
    for (const chat of [bindA, bindB, bindC, bindD, bindE]) track(chat.id);
    const session = `im-session-${randomUUID()}`;
    const otherSession = `im-session-${randomUUID()}`;

    const firstBind = rebindChatSource("telegram", session, bindA.id, "ctx-a");
    check(
      "rebinding an unbound root chat binds it and keeps the credential",
      firstBind.status === "switched" &&
        firstBind.previousChatId === null &&
        getChatSource(bindA.id)?.platform === "telegram" &&
        getChatSource(bindA.id)?.session === session &&
        getChatSource(bindA.id)?.context === "ctx-a",
    );
    const moveBind = rebindChatSource("telegram", session, bindB.id, "ctx-b");
    const rawA = rawBinding(bindA.id);
    check(
      "switching detaches the previous chat and binds the target",
      moveBind.status === "switched" &&
        moveBind.previousChatId === bindA.id &&
        getChatSource(bindA.id) === null &&
        rawA.source === null &&
        rawA.source_session === null &&
        rawA.source_context === null &&
        getChatSource(bindB.id)?.session === session &&
        getChatSource(bindB.id)?.context === "ctx-b",
      JSON.stringify(rawA),
    );
    check(
      "switching to the already bound chat is a no-op",
      rebindChatSource("telegram", session, bindB.id, "ctx-b").status ===
        "unchanged" && getChatSource(bindB.id)?.session === session,
    );
    setChatSource(bindC.id, "qq", otherSession, "ctx-c");
    const conflictOther = rebindChatSource("telegram", session, bindC.id, null);
    check(
      "a chat bound to another platform is refused, not stolen",
      conflictOther.status === "conflict" &&
        getChatSource(bindC.id)?.platform === "qq" &&
        getChatSource(bindC.id)?.session === otherSession &&
        getChatSource(bindB.id)?.session === session,
    );
    setChatSource(bindD.id, "telegram", otherSession, null);
    const conflictSession = rebindChatSource(
      "telegram",
      session,
      bindD.id,
      null,
    );
    check(
      "a chat bound to another IM conversation on the same platform is refused",
      conflictSession.status === "conflict" &&
        getChatSource(bindD.id)?.session === otherSession &&
        getChatSource(bindB.id)?.session === session,
    );
    check(
      "task groups, direct chats and missing ids are unavailable",
      rebindChatSource("telegram", session, group.id, null).status ===
        "unavailable" &&
        rebindChatSource("telegram", session, direct.id, null).status ===
          "unavailable" &&
        rebindChatSource("telegram", session, 999_999_999, null).status ===
          "unavailable" &&
        getChatSource(bindB.id)?.session === session,
    );
    const emptyCtx = rebindChatSource("telegram", session, bindE.id, "");
    check(
      "an empty reply credential is stored as null",
      emptyCtx.status === "switched" &&
        getChatSource(bindE.id)?.context === null,
      JSON.stringify(getChatSource(bindE.id)),
    );

    // --- handleCommand: the real command path ----------------------------
    const cmdSession = `im-cmd-${randomUUID()}`;
    const message = {
      sessionId: cmdSession,
      senderId: "owner-1",
      senderName: "Boss",
      text: "/chat",
      replyContext: "ctx-cmd",
      kind: "private" as const,
      media: [],
    };
    const replies: Array<{ text: string; context: string | null }> = [];
    const reply = (text: string, context: string | null): void => {
      replies.push({ text, context });
    };

    handleCommand("telegram", message, { name: "chat-list" }, reply);
    const boundId = findChatBySession("telegram", cmdSession);
    if (boundId !== null) track(boundId);
    check(
      "a first /chat binds a fresh conversation and replies straight to the platform",
      boundId !== null &&
        replies.length === 1 &&
        replies[0].context === "ctx-cmd" &&
        replies[0].text.startsWith(
          t("Current conversation: ${title}", { title: t("New Chat") }),
        ) &&
        replies[0].text.includes(t("Conversations:")) &&
        /^1\. /m.test(replies[0].text),
      replies[0]?.text,
    );
    check(
      "command replies are never stored as messages",
      boundId !== null && countMessages(boundId) === 0,
    );

    const top = listRootChatsForCommand()[0];
    const topTitle = top.title.trim() || t("New Chat");
    const topMessagesBefore = countMessages(top.id);
    replies.length = 0;
    handleCommand(
      "telegram",
      message,
      { name: "chat-switch", index: 1 },
      reply,
    );
    check(
      "switching moves the binding to the listed chat and replies with its title",
      replies.length === 1 &&
        replies[0].text ===
          t("Switched to conversation: ${title}", { title: topTitle }) &&
        replies[0].context === "ctx-cmd" &&
        findChatBySession("telegram", cmdSession) === top.id &&
        (boundId === null || getChatSource(boundId) === null) &&
        getChatSource(top.id)?.context === "ctx-cmd" &&
        countMessages(top.id) === topMessagesBefore,
      replies[0]?.text,
    );

    replies.length = 0;
    handleCommand(
      "telegram",
      message,
      { name: "chat-switch", index: 1 },
      reply,
    );
    check(
      "switching to the current conversation is a no-op reply",
      replies.length === 1 &&
        replies[0].text ===
          t("Already in that conversation: ${title}", { title: topTitle }) &&
        findChatBySession("telegram", cmdSession) === top.id,
      replies[0]?.text,
    );

    replies.length = 0;
    handleCommand(
      "telegram",
      message,
      { name: "chat-switch", index: 999 },
      reply,
    );
    check(
      "an out-of-range index replies with the hint and leaves the binding alone",
      replies.length === 1 &&
        replies[0].text ===
          t(
            "Conversation ${index} does not exist. Send /chat to list conversations.",
            {
              index: "999",
            },
          ) &&
        findChatBySession("telegram", cmdSession) === top.id,
      replies[0]?.text,
    );

    replies.length = 0;
    handleCommand("telegram", message, { name: "chat-invalid" }, reply);
    check(
      "a bad /chat argument replies with the usage hint",
      replies.length === 1 &&
        replies[0].text === t("Usage: /chat or /chat <number>"),
      replies[0]?.text,
    );

    replies.length = 0;
    handleCommand("telegram", message, { name: "new" }, reply);
    const newBoundId = findChatBySession("telegram", cmdSession);
    if (newBoundId !== null) track(newBoundId);
    check(
      "/new binds a fresh chat and replies without storing a message",
      replies.length === 1 &&
        replies[0].text === t("New conversation started.") &&
        replies[0].context === "ctx-cmd" &&
        newBoundId !== null &&
        newBoundId !== top.id &&
        getChatSource(top.id) === null &&
        countMessages(newBoundId) === 0,
      replies[0]?.text,
    );
  } finally {
    deleteChats(createdIds);
  }
}

function localDate(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function requireChatId(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`imb_create_chat returned no usable chat id: ${value}`);
  }
  return value;
}

/** What a team tool's `execute` returns: one JSON text part (see `toolResult`). */
type ToolResult = { content: Array<{ type: string; text?: string }> };

/**
 * Run one built-in team tool the way a session does.
 *
 * `signal`/`onUpdate`/`ctx` are part of the SDK's signature but the team tools
 * never touch them, so they are passed as `undefined` — the harness drives the
 * tool body (DB writes included) without a Pi session.
 */
async function callTeamTool(
  tool: ReturnType<typeof createTeamToolDefinitions>[number],
  toolCallId: string,
  params: unknown,
): Promise<ToolResult> {
  const execute = tool.execute as unknown as (
    toolCallId: string,
    params: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: undefined,
  ) => Promise<ToolResult>;
  return await execute(toolCallId, params, undefined, undefined, undefined);
}

/** The JSON payload of a tool result (see `toolResult` in `builtin-tools`). */
function toolResultJson(result: ToolResult): unknown {
  const text = result.content.find((part) => part.type === "text")?.text;
  return JSON.parse(text ?? "{}") as unknown;
}

function readSuite(): "all" | "handlers" | "events" | "transfer" | "api" {
  const value = process.argv[process.argv.indexOf("--suite") + 1];
  if (process.argv.includes("--suite")) {
    if (
      value === "handlers" ||
      value === "events" ||
      value === "transfer" ||
      value === "api" ||
      value === "all"
    ) {
      return value;
    }
    throw new Error(`unknown --suite value: ${value}`);
  }
  return "all";
}

/** A small, deterministic dataset so the read channels have something to show. */
async function seed(handlers: Map<string, Handler>): Promise<void> {
  const call = async (
    channel: string,
    ...args: unknown[]
  ): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`missing handler ${channel}`);
    return await handler(referenceContext(), ...args);
  };

  await call("employees:create", {
    name: "Harness Employee",
    role: "tester",
    systemPrompt: "You are a test employee.",
    skills: [],
    mcp: [],
  });
  const chat = (await call("chats:create", "Harness chat", [0])) as {
    id: number;
  };
  await call("messages:append", chat.id, null, "hello from the harness");
  await call("messages:append", chat.id, 0, "reply from the harness");
  await call("chats:setTags", chat.id, ["harness", "equivalence"]);
  await call("chats:setPinned", chat.id, true);
  await call("settings:set", "harness.key", "harness value");
}

/**
 * Read channels compared across both transports. Deliberately excludes:
 * - anything hitting the network (`providers:listModels`, `models:list`),
 * - anything time- or fs-mtime-dependent (`updater:*`, avatars),
 * - channels that are local-only by design.
 */
const READ_CASES: { channel: string; args: unknown[] }[] = [
  { channel: "chats:list", args: [] },
  { channel: "chats:summaries", args: [] },
  { channel: "chats:summariesPage", args: [{ limit: 50 }] },
  { channel: "tags:list", args: [] },
  { channel: "projects:list", args: [] },
  { channel: "employees:list", args: [] },
  { channel: "employees:listPage", args: [{ limit: 50 }] },
  { channel: "providers:list", args: [] },
  { channel: "providers:listPage", args: [{ limit: 50 }] },
  { channel: "skills:list", args: [] },
  { channel: "skills:listPage", args: [{ limit: 50 }] },
  { channel: "mcp:list", args: [] },
  { channel: "miniapps:list", args: [] },
  { channel: "cron:listAll", args: [] },
  { channel: "cron:listByEmployee", args: [0] },
  { channel: "settings:get", args: ["harness.key"] },
  { channel: "settings:get", args: ["harness.missing"] },
  { channel: "theme:get", args: [] },
  { channel: "workdir:get", args: [] },
  { channel: "network:getProxy", args: [] },
  { channel: "sessions:entries", args: [0, 1] },
  { channel: "sessions:get", args: [0, 1] },
  { channel: "messages:search", args: ["harness"] },
  { channel: "messages:list", args: [1] },
  { channel: "chats:summary", args: [1] },
  { channel: "chats:rootId", args: [1] },
  { channel: "spend:report", args: ["all"] },
];

/* ------------------------------------------------------------------ */
/* api suite: the local HTTP API server                                */
/* ------------------------------------------------------------------ */

interface SseFrame {
  event: string;
  data: unknown;
}

interface SseStream {
  next(timeoutMs?: number): Promise<SseFrame | null>;
  close(): void;
}

/** Open an SSE endpoint and expose its frames as a queue. */
async function openSse(
  url: string,
  headers: Record<string, string>,
): Promise<SseStream> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  if (res.status !== 200 || res.body === null) {
    throw new Error(`SSE open failed: ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let buffer = "";
  let waiters: Array<(frame: SseFrame | null) => void> = [];
  let closed = false;

  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n\n");
        while (index >= 0) {
          const raw = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          index = buffer.indexOf("\n\n");
          let event = "message";
          let data = "";
          for (const line of raw.split("\n")) {
            if (line.startsWith(":")) continue;
            if (line.startsWith("event:")) event = line.slice(6).trim();
            if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (data.length === 0) continue;
          const frame: SseFrame = { event, data: JSON.parse(data) };
          const waiter = waiters.shift();
          if (waiter) waiter(frame);
          else frames.push(frame);
        }
      }
    } catch {
      // Aborted by close().
    }
    closed = true;
    for (const waiter of waiters) waiter(null);
    waiters = [];
  })();
  void pump;

  return {
    next(timeoutMs = 4000) {
      const queued = frames.shift();
      if (queued) return Promise.resolve(queued);
      if (closed) return Promise.resolve(null);
      return new Promise<SseFrame | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        waiters.push((frame) => {
          clearTimeout(timer);
          resolve(frame);
        });
      });
    },
    close() {
      controller.abort();
    },
  };
}

interface HarnessSpeechRequest {
  method: string;
  path: string;
  authorization: string | null;
  body: Record<string, unknown> | null;
}

interface HarnessSpeechServer {
  baseUrl: string;
  requests: HarnessSpeechRequest[];
  speechRequests(): HarnessSpeechRequest[];
  failStatus: number;
  failBody: string;
  rejectMp3: boolean;
  delayMs: number;
  wavAudio: Buffer;
  close(): Promise<void>;
}

function silentWavBytes(seconds = 0.05, sampleRate = 8000): Buffer {
  const samples = Math.floor(seconds * sampleRate);
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

/** Minimal OpenAI-compatible speech upstream for the TTS HTTP checks. */
function startHarnessSpeechServer(): Promise<HarnessSpeechServer> {
  const requests: HarnessSpeechRequest[] = [];
  const state: HarnessSpeechServer = {
    baseUrl: "",
    requests,
    speechRequests: () => requests.filter((r) => r.path === "/v1/audio/speech"),
    failStatus: 0,
    failBody: "",
    rejectMp3: false,
    delayMs: 0,
    wavAudio: silentWavBytes(0.05),
    close: async () => {},
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | null = null;
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      const auth = request.headers["authorization"];
      requests.push({
        method: request.method ?? "GET",
        path: url.pathname,
        authorization: typeof auth === "string" ? auth : null,
        body,
      });
      const json = (status: number, payload: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "GET" && url.pathname === "/v1/models") {
        json(200, {
          object: "list",
          data: [
            { id: "mock-asr", model_type: "audio_stt" },
            { id: "mock-tts", model_type: "audio_tts" },
          ],
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/audio/voices") {
        json(200, { model: "mock-tts", voices: ["serena", "vivian"] });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/audio/speech") {
        const answer = (): void => {
          if (state.failStatus !== 0) {
            json(state.failStatus, {
              error: {
                message: state.failBody.length > 0 ? state.failBody : "failure",
              },
            });
            return;
          }
          const format = body?.["response_format"];
          if (state.rejectMp3 && format === "mp3") {
            json(400, {
              error: {
                message: "response_format 'mp3' is not supported; use wav",
              },
            });
            return;
          }
          if (format === "wav") {
            response.writeHead(200, {
              "content-type": "audio/wav",
              "content-length": String(state.wavAudio.length),
            });
            response.end(state.wavAudio);
            return;
          }
          const audio = Buffer.from(`MP3:${String(body?.["input"] ?? "")}`);
          response.writeHead(200, {
            "content-type": "audio/mpeg",
            "content-length": String(audio.length),
          });
          response.end(audio);
        };
        if (state.delayMs > 0) setTimeout(answer, state.delayMs);
        else answer();
        return;
      }
      json(404, { error: { message: "not found" } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      state.baseUrl = `http://127.0.0.1:${port}/v1`;
      state.close = async () => {
        await new Promise<void>((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        });
      };
      resolve(state);
    });
  });
}

async function runApiSuite(
  handlers: Map<string, Handler>,
  _dataRoot: string,
): Promise<void> {
  console.log("\n--- api: HTTP routes, auth, CORS, SSE ---");
  const token = "harness-http-api-token-0123456789";
  const api = await startApiServer({
    listen: "127.0.0.1:0",
    token,
    invoke: createLocalInvoker(handlers),
    appVersion: APP_VERSION,
  });
  const root = `http://${api.address}`;
  const base = `${root}/api/v1`;

  interface Reply {
    status: number;
    headers: Headers;
    body: any;
  }
  const call = async (
    method: string,
    path: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
      token?: string | null;
    } = {},
  ): Promise<Reply> => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const auth = options.token === undefined ? token : options.token;
    if (auth !== null) headers["authorization"] = `Bearer ${auth}`;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] ??= "application/json";
      body =
        typeof options.body === "string"
          ? options.body
          : JSON.stringify(options.body);
    }
    const res = await fetch(`${base}${path}`, { method, headers, body });
    let parsed: unknown = null;
    if (
      (res.headers.get("content-type") ?? "").startsWith("application/json")
    ) {
      parsed = await res.json();
    }
    return { status: res.status, headers: res.headers, body: parsed };
  };

  /** The reference path: call a channel directly against the same table. */
  const direct = async (channel: string, ...args: unknown[]): Promise<any> => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`missing handler ${channel}`);
    return await handler(referenceContext(), ...args);
  };

  try {
    // ── auth ────────────────────────────────────────────────────────────
    const noToken = await call("GET", "/info", { token: null });
    check(
      "a request without a token is 401 + WWW-Authenticate",
      noToken.status === 401 &&
        noToken.headers.get("www-authenticate") === "Bearer" &&
        noToken.body?.error?.type === "unauthorized",
      String(noToken.status),
    );
    const wrongToken = await call("GET", "/info", { token: "nope-nope-nope" });
    check("a wrong token is 401", wrongToken.status === 401);
    const queryTokenRejected = await call(
      "GET",
      `/info?token=${encodeURIComponent(token)}`,
      { token: null },
    );
    check(
      "?token= is refused on a non-SSE route",
      queryTokenRejected.status === 401,
      String(queryTokenRejected.status),
    );

    // ── CORS ────────────────────────────────────────────────────────────
    const preflight = await fetch(`${base}/chats`, {
      method: "OPTIONS",
      headers: {
        origin: "http://127.0.0.1:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });
    check(
      "a loopback preflight is answered without a token and echoes the origin",
      preflight.status === 204 &&
        preflight.headers.get("access-control-allow-origin") ===
          "http://127.0.0.1:5173" &&
        (preflight.headers.get("access-control-allow-headers") ?? "")
          .toLowerCase()
          .includes("authorization"),
      `${preflight.status} ${preflight.headers.get("access-control-allow-origin")}`,
    );
    const foreign = await fetch(`${base}/info`, {
      headers: {
        origin: "http://evil.example",
        authorization: `Bearer ${token}`,
      },
    });
    check(
      "a non-loopback origin is not echoed by a loopback listener",
      foreign.headers.get("access-control-allow-origin") === null,
      String(foreign.headers.get("access-control-allow-origin")),
    );
    check(
      "CORS never allows credentials",
      foreign.headers.get("access-control-allow-credentials") === null,
    );

    // ── info / routing / body rules ─────────────────────────────────────
    const info = await call("GET", "/info");
    check(
      "GET /info reports the API and app versions",
      info.status === 200 &&
        info.body?.apiVersion === 1 &&
        info.body?.appVersion === APP_VERSION,
      JSON.stringify(info.body),
    );
    const missing = await call("GET", "/nope");
    check(
      "an unknown path is 404 not_found",
      missing.status === 404 && missing.body?.error?.type === "not_found",
      String(missing.status),
    );
    const malformed = await call("POST", "/chats", {
      body: "not json",
      headers: { "content-type": "application/json" },
    });
    check(
      "a malformed JSON body is 400 invalid_request",
      malformed.status === 400 &&
        malformed.body?.error?.type === "invalid_request",
      `${malformed.status} ${JSON.stringify(malformed.body)}`,
    );
    const wrongType = await call("POST", "/chats", {
      body: "{}",
      headers: { "content-type": "text/plain" },
    });
    check(
      "a non-JSON content type is 415",
      wrongType.status === 415,
      String(wrongType.status),
    );
    const tooLarge = await call("POST", "/chats", {
      body: JSON.stringify({ title: "x".repeat(1024 * 1024 + 64) }),
    });
    check(
      "a body over the cap is 413 payload_too_large",
      tooLarge.status === 413 &&
        tooLarge.body?.error?.type === "payload_too_large",
      String(tooLarge.status),
    );

    // ── conversations ───────────────────────────────────────────────────
    const created = await call("POST", "/chats", {
      body: { title: "HTTP API harness chat", participants: [] },
    });
    const chatId = typeof created.body?.id === "number" ? created.body.id : 0;
    check(
      "POST /chats creates a conversation (201)",
      created.status === 201 &&
        chatId > 0 &&
        created.body?.title === "HTTP API harness chat",
      `${created.status} ${JSON.stringify(created.body)}`,
    );

    const listed = await call("GET", "/chats?limit=200");
    check(
      "GET /chats lists it on the first page",
      listed.status === 200 &&
        Array.isArray(listed.body?.items) &&
        listed.body.items.some((item: { id?: number }) => item.id === chatId) &&
        typeof listed.body?.hasMore === "boolean",
      JSON.stringify({ status: listed.status, hasMore: listed.body?.hasMore }),
    );
    const single = await call("GET", `/chats/${chatId}`);
    check(
      "GET /chats/{id} answers with its summary",
      single.status === 200 && single.body?.id === chatId,
      String(single.status),
    );
    const unknownChat = await call("GET", "/chats/999999");
    check(
      "an unknown conversation is 404 not_found",
      unknownChat.status === 404 &&
        unknownChat.body?.error?.type === "not_found",
      String(unknownChat.status),
    );
    const badId = await call("GET", "/chats/abc");
    check(
      "a non-numeric conversation id is 400 invalid_request",
      badId.status === 400 && badId.body?.error?.type === "invalid_request",
      String(badId.status),
    );

    // tags: replace then merge
    const tagged = await call("PUT", `/chats/${chatId}/tags`, {
      body: { tags: ["api", "api", "  "] },
    });
    check(
      "PUT /chats/{id}/tags replaces and normalizes the tags",
      tagged.status === 200 &&
        JSON.stringify(tagged.body?.tags) === JSON.stringify(["api"]),
      JSON.stringify(tagged.body?.tags),
    );
    const merged = await call("POST", `/chats/${chatId}/tags`, {
      body: { tags: ["more"] },
    });
    check(
      "POST /chats/{id}/tags merges into the existing tags",
      merged.status === 200 &&
        JSON.stringify(merged.body?.tags) === JSON.stringify(["api", "more"]),
      JSON.stringify(merged.body?.tags),
    );
    const badTags = await call("PUT", `/chats/${chatId}/tags`, {
      body: { tags: [1, 2] },
    });
    check(
      "a non-string tag list is 400",
      badTags.status === 400,
      String(badTags.status),
    );

    // messages: append through the channel, page through the API
    await direct("messages:append", chatId, null, "api harness m1");
    await direct("messages:append", chatId, null, "api harness m2");
    const all: Array<{ id: number; content: string }> = await direct(
      "messages:list",
      chatId,
    );
    const firstPage = await call("GET", `/chats/${chatId}/messages?limit=1`);
    check(
      "GET /chats/{id}/messages pages forward from the start",
      firstPage.status === 200 &&
        firstPage.body?.items?.length === 1 &&
        firstPage.body.items[0].id === all[0]?.id &&
        firstPage.body?.hasMore === true &&
        firstPage.body?.nextCursor === String(all[0]?.id),
      JSON.stringify({
        ids: firstPage.body?.items?.map((m: { id: number }) => m.id),
        cursor: firstPage.body?.nextCursor,
      }),
    );
    const restPage = await call(
      "GET",
      `/chats/${chatId}/messages?limit=200&after=${firstPage.body?.nextCursor}`,
    );
    check(
      "the next page continues after the cursor and ends cleanly",
      restPage.status === 200 &&
        restPage.body?.items?.length === all.length - 1 &&
        restPage.body?.hasMore === false &&
        restPage.body?.nextCursor === null,
      JSON.stringify({
        got: restPage.body?.items?.length,
        expected: all.length - 1,
        hasMore: restPage.body?.hasMore,
      }),
    );

    const sent = await call("POST", `/chats/${chatId}/messages`, {
      body: { content: "hello from the HTTP API" },
    });
    check(
      "POST /chats/{id}/messages stores a user message (201)",
      sent.status === 201 &&
        sent.body?.senderEmployeeId === null &&
        typeof sent.body?.content === "string" &&
        sent.body.content.includes("hello from the HTTP API"),
      `${sent.status} ${JSON.stringify(sent.body)}`,
    );
    const emptySend = await call("POST", `/chats/${chatId}/messages`, {
      body: { content: "   " },
    });
    check(
      "an empty message is 400",
      emptySend.status === 400,
      String(emptySend.status),
    );

    // ── SSE ─────────────────────────────────────────────────────────────
    const other = await direct("chats:create", "HTTP API harness other", [0]);
    const otherId: number = other.id;

    const stream = await openSse(`${base}/chats/${chatId}/events`, {
      authorization: `Bearer ${token}`,
    });
    const ready = await stream.next();
    check(
      "the SSE stream opens with a ready frame",
      ready?.event === "ready" &&
        (ready.data as { apiVersion?: number })?.apiVersion === 1,
      JSON.stringify(ready),
    );

    const appendedOther = await direct(
      "messages:append",
      otherId,
      null,
      "api harness hidden from this stream",
    );
    const appended = await direct(
      "messages:append",
      chatId,
      null,
      "api harness live message",
    );
    const liveFrame = await stream.next();
    check(
      "a new message arrives as a message event carrying the stored row",
      liveFrame?.event === "message" &&
        (liveFrame.data as { id?: number })?.id === appended.id &&
        (liveFrame.data as { content?: string })?.content ===
          "api harness live message",
      JSON.stringify(liveFrame),
    );
    check(
      "a per-conversation stream only sees its own conversation",
      (liveFrame?.data as { id?: number })?.id !== appendedOther.id,
    );

    await direct("chats:setTags", chatId, ["api", "more", "live"]);
    const changedFrame = await stream.next();
    const changedSummary = (
      changedFrame?.data as { summary?: { tags?: string[] } }
    )?.summary;
    check(
      "a tag change arrives as chat.changed with the fresh summary",
      changedFrame?.event === "chat.changed" &&
        (changedFrame.data as { chatId?: number })?.chatId === chatId &&
        (changedSummary?.tags ?? []).includes("live"),
      JSON.stringify(changedFrame),
    );

    const deletedMessage = deleteMessage(appended.id);
    const deletedFrame = await stream.next();
    check(
      "a withdrawn message arrives as message.deleted",
      deletedMessage === true &&
        deletedFrame?.event === "message.deleted" &&
        (deletedFrame.data as { messageId?: number })?.messageId ===
          appended.id,
      JSON.stringify(deletedFrame),
    );
    stream.close();

    // EventSource cannot send headers: ?token= is accepted on the SSE routes.
    const queryStream = await openSse(
      `${base}/chats/${chatId}/events?token=${encodeURIComponent(token)}`,
      {},
    );
    const queryReady = await queryStream.next();
    check(
      "the SSE route also accepts ?token=",
      queryReady?.event === "ready",
      JSON.stringify(queryReady),
    );
    queryStream.close();

    const streamCap = await openSse(`${base}/events`, {
      authorization: `Bearer ${token}`,
    });
    await streamCap.next();
    const openStreams: SseStream[] = [streamCap];
    for (let i = 0; i < 7; i += 1) {
      const extra = await openSse(`${base}/events`, {
        authorization: `Bearer ${token}`,
      });
      await extra.next();
      openStreams.push(extra);
    }
    const ninth = await fetch(`${base}/events`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const ninthStatus = ninth.status;
    // A stream that (wrongly) opened must not be left dangling.
    await ninth.body?.cancel().catch(() => undefined);
    check(
      "a ninth concurrent stream is refused with 429",
      ninthStatus === 429,
      String(ninthStatus),
    );
    for (const open of openStreams) open.close();
    await sleep(100);

    // ── delete ──────────────────────────────────────────────────────────
    const removed = await call("DELETE", `/chats/${chatId}`);
    check(
      "DELETE /chats/{id} removes it",
      removed.status === 200 && removed.body?.deleted === true,
      `${removed.status} ${JSON.stringify(removed.body)}`,
    );
    const goneAgain = await call("GET", `/chats/${chatId}`);
    check("the deleted conversation is gone (404)", goneAgain.status === 404);
    const tooBigAgain = await call("DELETE", "/chats/999999");
    check(
      "deleting an unknown conversation is 404",
      tooBigAgain.status === 404,
    );

    // ── TTS over HTTP ─────────────────────────────────────────────────
    const speech = await startHarnessSpeechServer();
    const speechPost = async (
      payload: unknown,
      options: { token?: string | null; query?: string } = {},
    ): Promise<{
      status: number;
      contentType: string;
      bytes: Buffer;
      body: any;
    }> => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      const auth = options.token === undefined ? token : options.token;
      if (auth !== null) headers["authorization"] = `Bearer ${auth}`;
      const res = await fetch(`${base}/tts/speech${options.query ?? ""}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const bytes = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get("content-type") ?? "";
      const body = contentType.startsWith("application/json")
        ? JSON.parse(bytes.toString("utf8"))
        : null;
      return { status: res.status, contentType, bytes, body };
    };
    try {
      const statusBefore = await call("GET", "/tts/status");
      const beforeJson = JSON.stringify(statusBefore.body ?? {});
      check(
        "GET /tts/status reports incomplete before setup and leaks no secrets",
        statusBefore.status === 200 &&
          statusBefore.body?.ready === false &&
          statusBefore.body?.reason === "incomplete" &&
          !beforeJson.includes("baseUrl") &&
          !beforeJson.includes("keyHint") &&
          !beforeJson.includes("apiKey"),
        beforeJson,
      );
      const speechBefore = await speechPost({ text: "你好。" });
      check(
        "POST /tts/speech before setup is 409 conflict",
        speechBefore.status === 409 &&
          speechBefore.body?.error?.type === "conflict",
        `${speechBefore.status} ${JSON.stringify(speechBefore.body)}`,
      );
      const refreshBefore = await call("POST", "/tts/refresh");
      check(
        "POST /tts/refresh before setup is 200 with ok:false",
        refreshBefore.status === 200 &&
          refreshBefore.body?.ok === false &&
          typeof refreshBefore.body?.error === "string",
        JSON.stringify(refreshBefore.body),
      );

      await direct("tts:updateConfig", {
        baseUrl: speech.baseUrl,
        model: "mock-tts",
        voice: "serena",
        format: "mp3",
      });
      const refreshed = await call("POST", "/tts/refresh");
      check(
        "POST /tts/refresh probes the speech service and returns its catalog",
        refreshed.status === 200 &&
          refreshed.body?.ok === true &&
          Array.isArray(refreshed.body?.models) &&
          refreshed.body.models.some(
            (model: { id?: unknown }) => model.id === "mock-tts",
          ) &&
          JSON.stringify(refreshed.body?.voices) ===
            JSON.stringify(["serena", "vivian"]) &&
          refreshed.body?.ready === true &&
          refreshed.body?.reason === "ok",
        JSON.stringify(refreshed.body),
      );
      const statusAfter = await call("GET", "/tts/status");
      const afterJson = JSON.stringify(statusAfter.body ?? {});
      check(
        "GET /tts/status reports readiness, parameters and limits",
        statusAfter.status === 200 &&
          statusAfter.body?.ready === true &&
          statusAfter.body?.reason === "ok" &&
          statusAfter.body?.model === "mock-tts" &&
          statusAfter.body?.voice === "serena" &&
          statusAfter.body?.format === "mp3" &&
          statusAfter.body?.rate === 1 &&
          statusAfter.body?.hasKey === false &&
          JSON.stringify(statusAfter.body?.voices) ===
            JSON.stringify(["serena", "vivian"]) &&
          statusAfter.body?.limits?.maxTextChars === 4000 &&
          statusAfter.body?.limits?.maxAudioBytes === 8 * 1024 * 1024 &&
          !afterJson.includes("baseUrl"),
        afterJson,
      );

      const beforeSingle = speech.speechRequests().length;
      const single = await speechPost({ text: "你好世界。" });
      const singleRequests = speech.speechRequests().slice(beforeSingle);
      const singleBody = singleRequests[0]?.body ?? {};
      check(
        "POST /tts/speech returns the synthesised audio",
        single.status === 200 &&
          single.contentType === "audio/mpeg" &&
          single.bytes.toString("utf8") === "MP3:你好世界。",
        `${single.status} ${single.contentType} ${single.bytes.toString("utf8").slice(0, 40)}`,
      );
      check(
        "the synthesis request matches the app's speech client (no speed, no key)",
        singleRequests.length === 1 &&
          singleBody["model"] === "mock-tts" &&
          singleBody["input"] === "你好世界。" &&
          singleBody["response_format"] === "mp3" &&
          singleBody["voice"] === "serena" &&
          !("speed" in singleBody) &&
          singleRequests[0]?.authorization === null,
        JSON.stringify(singleRequests),
      );

      const beforeMulti = speech.speechRequests().length;
      const multi = await speechPost({ text: "第一句。第二句！第三句？" });
      const multiRequests = speech.speechRequests().slice(beforeMulti);
      const expectedConcat = Buffer.concat(
        multiRequests.map((r) =>
          Buffer.from(`MP3:${String(r.body?.["input"] ?? "")}`),
        ),
      );
      check(
        "a multi-sentence text is synthesised sentence by sentence and joined into one mp3",
        multi.status === 200 &&
          multiRequests.length === 3 &&
          multiRequests
            .map((r) => String(r.body?.["input"] ?? ""))
            .join("|") === "第一句。|第二句！|第三句？" &&
          multi.bytes.equals(expectedConcat),
        `${multiRequests.length} ${multi.bytes.toString("utf8")}`,
      );

      const beforeWav = speech.speechRequests().length;
      const wavResponse = await speechPost({ text: "甲。乙。", format: "wav" });
      const wavRequests = speech.speechRequests().slice(beforeWav);
      const wavDataSize = speech.wavAudio.length - 44;
      const expectedWavLength = 44 + 2 * wavDataSize;
      const riffCount =
        wavResponse.bytes.toString("ascii").split("RIFF").length - 1;
      check(
        "wav segments are merged into a single RIFF payload",
        wavResponse.status === 200 &&
          wavResponse.contentType === "audio/wav" &&
          wavRequests.length === 2 &&
          wavResponse.bytes.toString("ascii", 0, 4) === "RIFF" &&
          wavResponse.bytes.length === expectedWavLength &&
          wavResponse.bytes.readUInt32LE(4) === expectedWavLength - 8 &&
          wavResponse.bytes.readUInt32LE(40) === 2 * wavDataSize &&
          riffCount === 1,
        `${wavResponse.status} ${wavResponse.contentType} len=${wavResponse.bytes.length} riff=${riffCount}`,
      );

      speech.rejectMp3 = true;
      try {
        const beforeFallback = speech.speechRequests().length;
        const fallback = await speechPost({ text: "你好。" });
        const fallbackRequests = speech.speechRequests().slice(beforeFallback);
        const stateAfterFallback = await direct("tts:getState");
        check(
          "a rejected mp3 format falls back to wav for this request only",
          fallback.status === 200 &&
            fallback.contentType === "audio/wav" &&
            fallbackRequests.length === 2 &&
            fallbackRequests[0]?.body?.["response_format"] === "mp3" &&
            fallbackRequests[1]?.body?.["response_format"] === "wav" &&
            stateAfterFallback?.config?.format === "mp3",
          `${fallback.status} ${fallback.contentType} ${fallbackRequests
            .map((r) => String(r.body?.["response_format"]))
            .join(",")} fmt=${stateAfterFallback?.config?.format}`,
        );
      } finally {
        speech.rejectMp3 = false;
      }

      const ttsEvents: string[] = [];
      const disposeSink = addEventSink((channel) => {
        if (channel.startsWith("tts:")) ttsEvents.push(channel);
      });
      let stateAfterFailure: any;
      let failureBody: any;
      let failureStatus = 0;
      try {
        const okWhileWatching = await speechPost({ text: "你好。" });
        check(
          "a successful HTTP synthesis announces no tts events",
          okWhileWatching.status === 200 && ttsEvents.length === 0,
          ttsEvents.join(","),
        );
        speech.failStatus = 500;
        speech.failBody = "boom upstream";
        const failed = await speechPost({ text: "你好。" });
        failureStatus = failed.status;
        failureBody = failed.body;
        stateAfterFailure = await direct("tts:getState");
      } finally {
        speech.failStatus = 0;
        speech.failBody = "";
        disposeSink();
      }
      check(
        "an upstream failure is 502 tts_upstream_error without touching the speaker state",
        failureStatus === 502 &&
          failureBody?.error?.type === "tts_upstream_error" &&
          typeof failureBody?.error?.message === "string" &&
          failureBody.error.message.includes("boom upstream") &&
          stateAfterFailure?.lastError === null &&
          stateAfterFailure?.reason === "ok",
        `${failureStatus} ${JSON.stringify(failureBody)} lastError=${stateAfterFailure?.lastError}`,
      );

      const beforeVivian = speech.speechRequests().length;
      const vivian = await speechPost({ text: "你好。", voice: "vivian" });
      const vivianRequest = speech.speechRequests()[beforeVivian]?.body;
      check(
        "voice can be overridden to a known voice of the configured model",
        vivian.status === 200 && vivianRequest?.["voice"] === "vivian",
        `${vivian.status} ${JSON.stringify(vivianRequest)}`,
      );

      const empty = await speechPost({ text: "   " });
      const tooLong = await speechPost({ text: "啊".repeat(4001) });
      const badFormat = await speechPost({ text: "你好。", format: "ogg" });
      const badVoice = await speechPost({ text: "你好。", voice: "nope" });
      const unspeakable = await speechPost({ text: "！！！" });
      check(
        "invalid speech requests are 400 invalid_request",
        [empty, badFormat, badVoice, unspeakable].every(
          (r) => r.status === 400 && r.body?.error?.type === "invalid_request",
        ) &&
          tooLong.status === 400 &&
          String(tooLong.body?.error?.message).includes("4000"),
        JSON.stringify({
          empty: empty.status,
          tooLong: tooLong.status,
          badFormat: badFormat.status,
          badVoice: badVoice.status,
          unspeakable: unspeakable.status,
        }),
      );

      const queryToken = await speechPost(
        { text: "你好。" },
        { token: null, query: `?token=${encodeURIComponent(token)}` },
      );
      const wrongQueryToken = await speechPost(
        { text: "你好。" },
        { token: null, query: "?token=wrong-token-0123456789" },
      );
      const headerless = await speechPost({ text: "你好。" }, { token: null });
      check(
        "POST /tts/speech accepts ?token= but still refuses a missing or wrong one",
        queryToken.status === 200 &&
          queryToken.contentType === "audio/mpeg" &&
          wrongQueryToken.status === 401 &&
          headerless.status === 401,
        `${queryToken.status} ${wrongQueryToken.status} ${headerless.status}`,
      );

      speech.delayMs = 250;
      try {
        const concurrent = await Promise.all([
          speechPost({ text: "一。" }),
          speechPost({ text: "二。" }),
          speechPost({ text: "三。" }),
        ]);
        const statuses = concurrent.map((r) => r.status).sort((a, b) => a - b);
        const busy = concurrent.find((r) => r.status === 429);
        check(
          "at most two speech requests run at once (the third is 429 too_many_requests)",
          statuses.join(",") === "200,200,429" &&
            busy?.body?.error?.type === "too_many_requests",
          statuses.join(","),
        );
      } finally {
        speech.delayMs = 0;
      }

      speech.wavAudio = silentWavBytes(196.6);
      try {
        const tooMuch = await speechPost({
          text: "一。二。三。",
          format: "wav",
        });
        check(
          "audio over the 8 MiB response cap is 413 payload_too_large",
          tooMuch.status === 413 &&
            tooMuch.body?.error?.type === "payload_too_large",
          `${tooMuch.status} ${JSON.stringify(tooMuch.body)}`,
        );
      } finally {
        speech.wavAudio = silentWavBytes(0.05);
      }

      const wavA = silentWavBytes(0.01);
      const wavB = silentWavBytes(0.03);
      const merged = concatWav([wavA, wavB]);
      const badFmt = Buffer.from(wavA);
      badFmt.writeUInt16LE(2, 22);
      check(
        "concatWav merges matching segments and refuses mismatched or malformed input",
        merged !== null &&
          merged.length === 44 + (wavA.length - 44) + (wavB.length - 44) &&
          merged.toString("ascii", 0, 4) === "RIFF" &&
          merged.readUInt32LE(4) === merged.length - 8 &&
          concatWav([wavA, badFmt]) === null &&
          concatWav([wavA, Buffer.from("not-a-wav")]) === null &&
          concatWav([]) === null,
      );

      // ── per-employee read-aloud voice ─────────────────────────────────
      await direct("tts:updateConfig", { voice: "" });
      const noVoiceReply = await speechPost({ text: "你好。" });
      const noVoiceState = await direct("tts:getState");
      check(
        "an unusable default voice answers 409 while status stays ready",
        noVoiceReply.status === 409 &&
          noVoiceReply.body?.error?.type === "conflict" &&
          noVoiceState?.reason === "ok" &&
          noVoiceState?.ready === true &&
          noVoiceState?.configured === true &&
          JSON.stringify(noVoiceState?.voices) ===
            JSON.stringify(["serena", "vivian"]),
        `${noVoiceReply.status} ${JSON.stringify(noVoiceReply.body)} reason=${noVoiceState?.reason}`,
      );
      await direct("tts:updateConfig", { voice: "serena" });

      const voiceConfig: TtsConfig = {
        enabled: false,
        baseUrl: "http://127.0.0.1:9212/v1",
        model: "mock-tts",
        voice: "",
        rate: 1,
        kinds: ["report", "ask", "text"],
        maxChars: 800,
        format: "mp3",
        privacyAcknowledged: false,
      };
      check(
        "ttsReadyReason no longer treats an empty voice as incomplete",
        ttsReadyReason(voiceConfig, { authFailed: false }) === "ok" &&
          ttsReadyReason(
            { ...voiceConfig, model: "" },
            { authFailed: false },
          ) === "incomplete",
      );
      check(
        "ttsConfigured requires a valid URL and a non-empty model",
        ttsConfigured(voiceConfig) &&
          !ttsConfigured({ ...voiceConfig, model: "   " }) &&
          !ttsConfigured({ ...voiceConfig, baseUrl: "not-a-url" }),
      );
      check(
        "voiceMismatch flags empty/unknown only when the voice list is known",
        voiceMismatch("", ["serena"]) &&
          voiceMismatch("nope", ["serena"]) &&
          !voiceMismatch("serena", ["serena"]) &&
          !voiceMismatch("", null),
      );

      const voiceCreate = await direct("employees:create", {
        name: "Voice Tester",
        voice: "  vivian  ",
      });
      check(
        "employees:create stores a trimmed per-employee voice",
        voiceCreate?.voice === "vivian",
        JSON.stringify(voiceCreate),
      );
      const voiceKept = await direct("employees:update", voiceCreate.id, {
        role: "tester with voice",
      });
      check(
        "employees:update without a voice keeps the stored one",
        voiceKept?.voice === "vivian" &&
          voiceKept?.role === "tester with voice",
        JSON.stringify(voiceKept),
      );
      const voiceCleared = await direct("employees:update", voiceCreate.id, {
        voice: "   ",
      });
      check(
        "employees:update clears the voice with a blank value",
        voiceCleared?.voice === "",
        JSON.stringify(voiceCleared?.voice),
      );
      check(
        "employees:update rejects a non-string or too-long voice",
        (await rejects(() =>
          direct("employees:update", voiceCreate.id, { voice: 42 }),
        )) &&
          (await rejects(() =>
            direct("employees:update", voiceCreate.id, {
              voice: "v".repeat(129),
            }),
          )),
      );
      const assistantVoice = await direct("employees:update", 0, {
        voice: "serena",
      });
      check(
        "the built-in assistant (id 0) accepts a per-employee voice",
        assistantVoice?.voice === "serena",
        JSON.stringify(assistantVoice?.voice),
      );

      const teamTools = createTeamToolDefinitions({
        env: { rootDir: tmpdir() },
        employeeId: 0,
        chatId: 1,
      });
      const setEmployeesTool = teamTools.find(
        (tool) => tool.name === "imb_set_employees",
      );
      if (!setEmployeesTool) throw new Error("missing imb_set_employees");
      const toolVoice = await callTeamTool(setEmployeesTool, "voice-ok", {
        employees: [{ id: voiceCreate.id, voice: "vivian" }],
      });
      check(
        "imb_set_employees stores a known voice from the configured model's list",
        (
          (await direct("employees:list")) as Array<{
            id: number;
            voice: string;
          }>
        ).some(
          (employee) =>
            employee.id === voiceCreate.id && employee.voice === "vivian",
        ),
        JSON.stringify(toolResultJson(toolVoice)),
      );
      check(
        "imb_set_employees rejects a voice the configured model does not offer",
        await rejects(() =>
          callTeamTool(setEmployeesTool, "voice-bad", {
            employees: [{ id: voiceCreate.id, voice: "nope" }],
          }),
        ),
      );
    } finally {
      await speech.close();
    }
  } finally {
    await api.close();
    await disposeAll();
  }

  // ── the mini-app fragment contract ───────────────────────────────────
  const entry = "http://127.0.0.1:5173/app?id=1#view=chat";
  const framed = withApiFragment(entry, {
    origin: "http://127.0.0.1:47811",
    token: "tok-0123456789",
  });
  const parsed = new URL(framed);
  check(
    "the API bridge rides in the URL fragment, not the query",
    parsed.search === "?id=1" &&
      parsed.hash.includes("imb-api=http%3A%2F%2F127.0.0.1%3A47811") &&
      parsed.hash.includes("imb-token=tok-0123456789") &&
      parsed.hash.includes("view=chat"),
    framed,
  );
  check(
    "readApiFragment round-trips what withApiFragment wrote",
    JSON.stringify(readApiFragment(parsed.hash)) ===
      JSON.stringify({
        origin: "http://127.0.0.1:47811",
        token: "tok-0123456789",
      }),
    JSON.stringify(readApiFragment(parsed.hash)),
  );
  check(
    "withApiFragment leaves the entry alone without a bridge",
    withApiFragment(entry, null) === entry,
  );
  check(
    "readApiFragment is null when either half is missing",
    readApiFragment("#imb-api=http%3A%2F%2F127.0.0.1%3A47811") === null &&
      readApiFragment("") === null,
  );

  // ── config file rules ────────────────────────────────────────────────
  check(
    "resolveApiListen accepts localhost, loopback, wildcard and a free port",
    resolveApiListen("localhost:47811") === "localhost:47811" &&
      resolveApiListen(" 127.0.0.1:47811 ") === "127.0.0.1:47811" &&
      resolveApiListen("0.0.0.0:9000") === "0.0.0.0:9000" &&
      resolveApiListen("127.0.0.1:0") === "127.0.0.1:0" &&
      resolveApiListen("[::1]:47811") === "[::1]:47811",
  );
  check(
    "resolveApiListen rejects a hostname, a missing port and a bad port",
    throws(() => resolveApiListen("example.com:47811")) &&
      throws(() => resolveApiListen("127.0.0.1")) &&
      throws(() => resolveApiListen("127.0.0.1:70000")) &&
      throws(() => resolveApiListen("")),
  );
  check(
    "validateApiToken rejects a short token and one with whitespace",
    throws(() => validateApiToken("short")) &&
      throws(() => validateApiToken("has space inside it 1234")) &&
      validateApiToken("  0123456789abcdef  ") === "0123456789abcdef",
  );

  const configPath = join(
    mkdtempSync(join(tmpdir(), "imboss-api-config-")),
    "api-server.json",
  );
  try {
    const defaults = loadApiServerConfig(configPath);
    check(
      "a missing config file means disabled, loopback, no token",
      defaults.enabled === false &&
        defaults.listen === "127.0.0.1:47811" &&
        defaults.token === null,
      JSON.stringify(defaults),
    );
    saveApiServerConfig(
      {
        enabled: true,
        listen: "0.0.0.0:47999",
        token: "config-token-1234567890",
      },
      configPath,
    );
    const roundTrip = loadApiServerConfig(configPath);
    check(
      "the config file round-trips",
      roundTrip.enabled === true &&
        roundTrip.listen === "0.0.0.0:47999" &&
        roundTrip.token === "config-token-1234567890",
      JSON.stringify(roundTrip),
    );
    if (process.platform !== "win32") {
      const mode = statSync(configPath).mode & 0o777;
      check(
        "the config file is owner-only (0600)",
        mode === 0o600,
        mode.toString(8),
      );
    }
    writeFileSync(configPath, "{ not json", "utf8");
    const corrupt = loadApiServerConfig(configPath);
    check(
      "a corrupt config file degrades to the defaults instead of throwing",
      corrupt.enabled === false && corrupt.token === null,
    );
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        listen: "example.com:1",
        token: "short",
      }),
      "utf8",
    );
    const invalid = loadApiServerConfig(configPath);
    check(
      "invalid stored values fall back instead of starting with them",
      invalid.listen === "127.0.0.1:47811" && invalid.token === null,
      JSON.stringify(invalid),
    );
  } finally {
    rmSync(dirname(configPath), { recursive: true, force: true });
  }
}

async function runHandlersSuite(
  handlers: Map<string, Handler>,
  address: string,
): Promise<void> {
  console.log("\n--- handlers: in-process vs gRPC ---");
  const client = new RemoteClient({
    target: address,
    token: TOKEN,
    clientId: randomUUID(),
    appVersion: APP_VERSION,
  });

  try {
    const info = await client.info();
    check(
      "the backend serves every registered channel",
      info.channels.length === handlers.size,
      `${info.channels.length} vs ${handlers.size}`,
    );

    for (const testCase of READ_CASES) {
      const handler = handlers.get(testCase.channel);
      if (!handler) {
        check(`${testCase.channel} registered`, false);
        continue;
      }
      let reference: unknown;
      let remote: unknown;
      try {
        reference = await handler(referenceContext(), ...testCase.args);
      } catch (error) {
        check(`${testCase.channel} responds in-process`, false, message(error));
        continue;
      }
      try {
        remote = await client.invoke(testCase.channel, testCase.args);
      } catch (error) {
        check(`${testCase.channel} responds over gRPC`, false, message(error));
        continue;
      }
      const diff = firstDifference(reference, remote);
      check(
        `${testCase.channel}(${describeArgs(testCase.args)}) matches`,
        diff === null,
        diff ?? summarize(reference),
      );
    }
  } finally {
    client.close();
  }
}

async function runEventsSuite(address: string): Promise<void> {
  console.log("\n--- events: coalescing, sequence, replay, resync ---");

  const clientId = randomUUID();
  const first = await connectEvents(address, clientId, 0);

  // 1. Coalescing + contiguous sequence for streamed deltas.
  const deltaCount = 240;
  for (let index = 0; index < deltaCount; index += 1) {
    pushDelta(0);
  }
  await sleep(200);
  const deltaEvents = first.events.filter(
    (event) => event.channel === "agentSession:event",
  );
  const coalescedText = deltaEvents
    .map(
      (event) =>
        (event.payload as { event?: { delta?: string } })?.event?.delta ?? "",
    )
    .join("");
  check(
    "streamed deltas are coalesced",
    deltaEvents.length > 0 && deltaEvents.length < deltaCount / 2,
    `${deltaCount} pushes → ${deltaEvents.length} events`,
  );
  check(
    "coalescing loses no text",
    coalescedText.length === deltaCount,
    `${coalescedText.length} chars`,
  );
  check(
    "sequence numbers are contiguous",
    isContiguous(first.events),
    first.events.map((event) => event.seq).join(","),
  );

  // 2. Reconnect resumes: events pushed while detached are replayed.
  const lastSeq = first.events.at(-1)?.seq ?? 0;
  await first.close();
  await waitForDetach();
  pushBroadcast("chats:changed", { chatId: 1 });
  pushBroadcast("chats:changed", { chatId: 2 });
  pushBroadcast("chats:deleted", { chatIds: [2] });

  const second = await connectEvents(address, clientId, lastSeq);
  await sleep(200);
  check(
    "reconnect replays what was missed",
    second.events.filter((event) => event.channel === "chats:changed")
      .length === 2 &&
      second.events.some((event) => event.channel === "chats:deleted"),
    `${second.events.length} replayed`,
  );
  check(
    "replayed events continue the sequence",
    isContiguous([...first.events, ...second.events]),
  );
  check("replay reports no resync", second.resyncReason === null);
  await second.close();

  // 3. Backpressure: a burst of non-mergeable events must report `dropped`.
  const third = await connectEvents(address, clientId, second.lastSeq);
  for (let index = 0; index < 1200; index += 1) {
    // Distinct coalesce keys (contentIndex) → 1200 distinct events in one tick.
    pushDelta(index);
  }
  await sleep(300);
  const dropped = third.events.reduce(
    (total, event) => total + event.dropped,
    0,
  );
  check(
    "backpressure drops deltas and reports it",
    dropped > 0,
    `${dropped} dropped of 1200 pushed`,
  );
  check("dropped events clear the queue", third.events.length > 0);
  const lastAfterBurst = third.lastSeq;
  await third.close();
  await waitForDetach();
  // One more event so the resync must report a position the client does not
  // have (its own resume point is far behind).
  pushBroadcast("chats:changed", { chatId: 3 });
  await sleep(120);

  // 4. History lost: while detached, more events arrive than the ring buffer
  //    holds, so the oldest resume point can no longer be filled.
  for (let index = 0; index < 1300; index += 1) pushDelta(index);
  const fourth = await connectEvents(address, clientId, 1);
  await sleep(200);
  check(
    "an unfillable gap asks the client to resync",
    fourth.resyncReason === "history-lost",
    fourth.resyncReason ?? "no resync received",
  );
  check(
    "the resync carries the current position",
    fourth.lastSeq > lastAfterBurst,
    `lastSeq=${fourth.lastSeq}`,
  );
  await fourth.close();
  await waitForDetach();

  // 5. A resume point ahead of the backend's history means the backend restarted
  //    (its sequence started over) — also a resync, not a silent hole.
  const fifth = await connectEvents(address, clientId, 999_999);
  await sleep(200);
  check(
    "a resume point from a previous backend instance also resyncs",
    fifth.resyncReason === "server-restarted",
    fifth.resyncReason ?? "no resync received",
  );
  await fifth.close();
}

/**
 * File transfer: the closed loop P2 is judged by.
 *
 * Upload a "picked local file" → the attachment carries a backend path whose
 * bytes are exactly what was sent → download it back → same bytes. Then the
 * guards: what may not be downloaded, what may not be uploaded.
 */
async function runTransferSuite(
  handlers: Map<string, Handler>,
  address: string,
  dataRoot: string,
): Promise<void> {
  console.log("\n--- transfer: upload, download, guards ---");
  const client = new RemoteClient({
    target: address,
    token: TOKEN,
    clientId: randomUUID(),
    appVersion: APP_VERSION,
  });

  try {
    // A deliberately binary payload (every byte value, incl. NUL) so a text-ish
    // encode/decode slip cannot pass.
    const payload = Buffer.alloc(64 * 1024);
    for (let index = 0; index < payload.length; index += 1) {
      payload[index] = index % 256;
    }

    const attached = (await client.upload(
      "files:uploadAttachment",
      [1, "report.pdf", "application/pdf"],
      payload,
      "report.pdf",
    )) as { name?: string; size?: number; type?: string; path?: string };

    check(
      "upload returns the user's own name",
      attached.name === "report.pdf",
      String(attached.name),
    );
    check(
      "upload returns the byte size",
      attached.size === payload.length,
      `${attached.size} vs ${payload.length}`,
    );
    check(
      "upload returns a backend path inside the data folder",
      typeof attached.path === "string" &&
        attached.path.startsWith(dataRoot) &&
        attached.path.includes("upload-"),
      String(attached.path),
    );

    if (typeof attached.path === "string") {
      const roundTrip = await readDownload(client, attached.path);
      check(
        "download returns the exact bytes",
        roundTrip.equals(payload),
        `${roundTrip.length} bytes`,
      );
    }

    // Regression guard for a real bug found here: a failed server-streaming call
    // used to hang the client forever (grpc-js never sends the trailing status
    // after `destroy()`). A raw gRPC client — no app code involved — must see the
    // status promptly.
    const rawMissing = await rawMissingDownloadStatus(
      address,
      join(tmpdir(), "nope-not-here.png"),
    );
    check(
      "a failed download reports its status instead of hanging",
      rawMissing === grpc.status.NOT_FOUND,
      String(rawMissing),
    );

    // `imb-file:` only ever asks for previewable images; a PDF is not one, so the
    // protocol gate refuses it before the backend is bothered.
    check(
      "the imb-file path gate rejects non-images",
      !isPreviewableImagePath("/tmp/report.pdf"),
    );

    // Download guard: a file outside the data folder that is not an image.
    const outside = join(tmpdir(), `imboss-outside-${randomUUID()}.txt`);
    writeFileSync(outside, "should not be readable");
    const denied = await tryDownload(client, outside);
    check(
      "downloading an unrelated file is refused",
      "error" in denied &&
        errorCode(denied.error) === grpc.status.PERMISSION_DENIED,
      "error" in denied ? describeError(denied.error) : "no error",
    );
    rmSync(outside, { force: true });

    const missing = await tryDownload(client, join(dataRoot, "nope.png"));
    check(
      "downloading a missing file reports NOT_FOUND",
      "error" in missing && errorCode(missing.error) === grpc.status.NOT_FOUND,
      "error" in missing ? describeError(missing.error) : "no error",
    );

    // A lying metadata size must be stopped before the data arrives.
    const oversized = await expectGrpcError(() =>
      claimOversizedUpload(address),
    );
    check(
      "an oversized upload is refused up front",
      oversized?.code === grpc.status.RESOURCE_EXHAUSTED,
      oversized ? describeStatus(oversized) : "no error",
    );

    // Path browser.
    const listing = (await client.invoke("files:listDir", [dataRoot])) as {
      path?: string;
      entries?: { name: string; path: string }[];
      roots?: unknown[];
    };
    check(
      "files:listDir lists the data folder",
      listing.path === dataRoot && Array.isArray(listing.entries),
      `${listing.entries?.length ?? 0} entries`,
    );
    const roots = (await client.invoke("files:listDir", [])) as {
      roots?: { name: string; path: string }[];
    };
    check(
      "files:listDir with no path offers starting points",
      Array.isArray(roots.roots) && (roots.roots?.length ?? 0) > 0,
      (roots.roots ?? []).map((root) => root.name).join(", "),
    );

    const created = (await client.invoke("files:createDirectory", [
      dataRoot,
      "harness-folder",
    ])) as string;
    check(
      "files:createDirectory makes the folder",
      typeof created === "string" && existsSync(created),
      created,
    );

    // Export staging: a temp path the backend may write to, then downloadable.
    const tempPath = (await client.invoke("files:tempPath", [
      "export-test.zip",
    ])) as string;
    check(
      "files:tempPath stays inside the data folder",
      typeof tempPath === "string" && tempPath.startsWith(dataRoot),
      tempPath,
    );
    writeFileSync(tempPath, "exported bytes");
    const exported = await readDownload(client, tempPath);
    check(
      "an export written to the temp path downloads intact",
      exported.toString("utf8") === "exported bytes",
    );

    // Stage upload (import flow): local bytes → backend path.
    const staged = (await client.upload(
      "files:stageUpload",
      ["package.zip"],
      Buffer.from("staged bytes"),
      "package.zip",
    )) as { path?: string };
    check(
      "files:stageUpload returns a backend path",
      typeof staged.path === "string" && existsSync(staged.path),
      String(staged.path),
    );

    // Streamed upload (P3): a local file goes to the backend's temp folder
    // without ever being buffered, and the channel receives its path.
    const localFile = join(tmpdir(), `imboss-local-${randomUUID()}.zip`);
    writeFileSync(localFile, Buffer.alloc(1024 * 1024, 7));
    const streamed = (await client.uploadFile(
      "files:stageUpload",
      ["large-import.zip"],
      localFile,
    )) as { path?: string; size?: number };
    check(
      "a streamed upload lands in the backend temp folder",
      typeof streamed.path === "string" &&
        streamed.path.startsWith(join(dataRoot, "tmp")) &&
        streamed.size === 1024 * 1024,
      String(streamed.path),
    );
    if (typeof streamed.path === "string") {
      const roundTrip = await readDownload(client, streamed.path);
      check(
        "the streamed file round-trips byte for byte",
        roundTrip.length === 1024 * 1024 &&
          roundTrip.every((byte) => byte === 7),
        `${roundTrip.length} bytes`,
      );
      check(
        "no .partial file is left after a completed upload",
        !existsSync(`${streamed.path}.partial`),
      );
    }
    rmSync(localFile, { force: true });

    // Attachment record lookup (P3): "reveal" in remote mode means "download it
    // here", so the path must be resolvable for a stored message.
    const attachmentPath = (attached.path ?? "") as string;
    const stored = appendMessage(1, null, "attachment test", {
      attachments: [
        {
          name: "report.pdf",
          size: payload.length,
          type: "application/pdf",
          path: attachmentPath,
        },
      ],
    });
    const record = (await client.invoke("messages:attachmentFile", [
      stored.id,
      0,
    ])) as { name?: string; path?: string | null; kind?: string };
    check(
      "messages:attachmentFile resolves the stored path",
      record.path === attachmentPath && record.kind === "file",
      `${record.name} → ${String(record.path)}`,
    );
    const missingRecord = await expectGrpcError(() =>
      client.invoke("messages:attachmentFile", [stored.id, 5]),
    );
    check(
      "an out-of-range attachment index is rejected",
      missingRecord !== null &&
        /attachment does not exist/i.test(missingRecord.message),
      missingRecord?.message ?? "no error",
    );

    // Temp sweep (P3): stale export folders and abandoned .partial uploads go.
    const staleExport = (await client.invoke("files:tempPath", [
      "stale.zip",
    ])) as string;
    writeFileSync(staleExport, "stale");
    const staleDir = dirname(staleExport);
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(staleExport, old, old);
    utimesSync(staleDir, old, old);
    const partialDir = join(dataRoot, "tmp", "uploads");
    mkdirSync(partialDir, { recursive: true });
    const partialFile = join(partialDir, "abandoned.partial");
    writeFileSync(partialFile, "half");
    utimesSync(
      partialFile,
      new Date(Date.now() - 2 * 60 * 60 * 1000),
      new Date(Date.now() - 2 * 60 * 60 * 1000),
    );
    const swept = sweepTransferTempRoot();
    check(
      "the startup sweep removes stale exports and .partial files",
      swept.removedDirs >= 1 &&
        swept.removedPartials >= 1 &&
        !existsSync(staleDir) &&
        !existsSync(partialFile),
      `${swept.removedDirs} dir(s), ${swept.removedPartials} partial(s)`,
    );

    // Workdir: set from a browsed path (and restored afterwards).
    const before = (await client.invoke("workdir:get", [])) as {
      effective?: string;
    };
    const newWorkdir = join(dataRoot, "harness-workdir");
    const after = (await client.invoke("workdir:set", [newWorkdir])) as {
      effective?: string;
    };
    check(
      "workdir:set applies a browsed path",
      after.effective === newWorkdir && existsSync(newWorkdir),
      String(after.effective),
    );
    if (typeof before.effective === "string") {
      await client.invoke("workdir:set", [before.effective]);
    }
    void handlers;
  } finally {
    client.close();
  }
}

/** Raw download of a missing file: resolves with the status the client saw. */
async function rawMissingDownloadStatus(
  address: string,
  path: string,
): Promise<number> {
  const stub = makeStub(address) as unknown as {
    Download(
      request: { path: string; version: string },
      metadata: grpc.Metadata,
      options: grpc.CallOptions,
    ): grpc.ClientReadableStream<unknown>;
    close(): void;
  };
  const metadata = new grpc.Metadata();
  metadata.set("authorization", `Bearer ${TOKEN}`);
  metadata.set("x-imboss-client", randomUUID());
  const call = stub.Download({ path, version: "" }, metadata, {});
  return await new Promise<number>((resolve) => {
    call.on("data", () => {
      /* none expected */
    });
    call.on("error", (error: grpc.ServiceError) => {
      stub.close();
      resolve(error.code);
    });
    call.on("status", (status) => {
      if (status.code !== grpc.status.OK) {
        stub.close();
        resolve(status.code);
      }
    });
    call.on("end", () => {
      stub.close();
      resolve(-1);
    });
    // A hang is the failure mode this guards against.
    setTimeout(() => resolve(-2), 8000);
  });
}

/**
 * Download one file through the client's production path
 * (`downloadToFile`) and report either its bytes or the failure.
 */
async function tryDownload(
  client: RemoteClient,
  path: string,
): Promise<{ bytes: Buffer } | { error: Error }> {
  const target = join(tmpdir(), `imboss-download-${randomUUID()}.bin`);
  try {
    await client.downloadToFile(path, target);
    return { bytes: readFileSync(target) };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  } finally {
    rmSync(target, { force: true });
  }
}

async function readDownload(
  client: RemoteClient,
  path: string,
): Promise<Buffer> {
  const result = await tryDownload(client, path);
  if ("error" in result) throw result.error;
  return result.bytes;
}

/** Push one streamed delta through the real business broadcast path. */
function pushDelta(contentIndex: number): void {
  sendToRenderer("agentSession:event", {
    employeeId: 0,
    chatId: 1,
    event: {
      type: "message_update",
      subType: "text_delta",
      delta: "x",
      contentIndex,
    },
  });
}

function pushBroadcast(channel: string, payload: unknown): void {
  sendToRenderer(channel, payload);
}

interface EventSession {
  events: CollectedEvent[];
  lastSeq: number;
  resyncReason: string | null;
  close: () => Promise<void>;
}

/** Raw client, so the harness controls `resumeFromSeq` and the socket. */
async function connectEvents(
  address: string,
  clientId: string,
  resumeFromSeq: number,
): Promise<EventSession> {
  const stub = makeStub(address);
  const metadata = new grpc.Metadata();
  metadata.set("authorization", `Bearer ${TOKEN}`);
  metadata.set("x-imboss-client", clientId);

  const events: CollectedEvent[] = [];
  let resyncReason: string | null = null;
  let lastSeq = 0;
  let subscribed = false;

  const stream = stub.Subscribe({ channels: [], resumeFromSeq }, metadata, {});

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("subscribe timeout")),
      5000,
    );
    stream.on("data", (value: unknown) => {
      const event = value as {
        channel?: string;
        payloadJson?: Uint8Array;
        hasPayload?: boolean;
        seq?: number;
        dropped?: number;
      };
      const channel = typeof event.channel === "string" ? event.channel : "";
      const payload =
        event.hasPayload === true && event.payloadJson
          ? (JSON.parse(
              Buffer.from(event.payloadJson).toString("utf8"),
            ) as unknown)
          : undefined;
      if (channel === "server:subscribed") {
        const reported = (payload as { lastSeq?: number } | undefined)?.lastSeq;
        if (typeof reported === "number") lastSeq = reported;
        subscribed = true;
        clearTimeout(timer);
        resolve();
        return;
      }
      if (channel === "server:resync") {
        const reported = payload as
          { lastSeq?: number; reason?: string } | undefined;
        if (typeof reported?.lastSeq === "number") lastSeq = reported.lastSeq;
        resyncReason = reported?.reason ?? "unknown";
        subscribed = true;
        clearTimeout(timer);
        resolve();
        return;
      }
      const seq = typeof event.seq === "number" ? event.seq : 0;
      if (seq > 0 && seq <= lastSeq) return; // stale
      if (seq > 0) lastSeq = seq;
      events.push({
        channel,
        payload,
        seq,
        dropped: typeof event.dropped === "number" ? event.dropped : 0,
      });
    });
    stream.on("error", (error: grpc.ServiceError) => {
      clearTimeout(timer);
      reject(new Error(error.details ?? error.message));
    });
  });

  if (!subscribed) throw new Error("subscription was not acknowledged");

  return {
    events,
    get lastSeq() {
      return lastSeq;
    },
    get resyncReason() {
      return resyncReason;
    },
    close: () =>
      new Promise<void>((resolve) => {
        stream.cancel();
        stub.close();
        setTimeout(resolve, 20);
      }),
  };
}

function describeStatus(error: grpc.ServiceError): string {
  return `${grpc.status[error.code] ?? error.code}: ${error.details ?? ""}`.trim();
}

/** One event as the events suite collects it. */
interface CollectedEvent {
  channel: string;
  payload: unknown;
  seq: number;
  dropped: number;
}

/** Minimal raw stub (protobufjs reflection + grpc-js), used by the suites that
 *  must not depend on the app's own client. */
function makeStub(address: string): {
  Subscribe(
    request: { channels: string[]; resumeFromSeq?: number },
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
  ): grpc.ClientReadableStream<unknown>;
  Download(
    request: { path: string; version: string },
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
  ): grpc.ClientReadableStream<unknown>;
  close(): void;
} {
  const root = protobuf.parse(protoSource).root;
  root.resolveAll();
  const service = root.lookupService("imboss.v1.Imboss");
  const definition: Record<string, unknown> = {};
  for (const [name, method] of Object.entries(service.methods)) {
    const request = method.resolvedRequestType;
    const response = method.resolvedResponseType;
    if (!request || !response) throw new Error(`unresolved type for ${name}`);
    const options = {
      defaults: true,
      arrays: true,
      longs: Number,
      bytes: Buffer,
    } as const;
    definition[name] = {
      path: `/${service.fullName.replace(/^\./, "")}/${name}`,
      requestStream: Boolean(method.requestStream),
      responseStream: Boolean(method.responseStream),
      requestSerialize: (value: unknown): Buffer =>
        Buffer.from(
          request
            .encode(
              request.fromObject((value ?? {}) as Record<string, unknown>),
            )
            .finish(),
        ),
      requestDeserialize: (bytes: Buffer): unknown =>
        request.toObject(request.decode(bytes), options),
      responseSerialize: (value: unknown): Buffer =>
        Buffer.from(
          response
            .encode(
              response.fromObject((value ?? {}) as Record<string, unknown>),
            )
            .finish(),
        ),
      responseDeserialize: (bytes: Buffer): unknown =>
        response.toObject(response.decode(bytes), options),
    };
  }
  const Stub = grpc.makeGenericClientConstructor(
    definition as unknown as grpc.ServiceDefinition,
    "Imboss",
  );
  return new Stub(address, grpc.credentials.createInsecure()) as never;
}

/** Craft an upload that claims to be far larger than the cap. */
function claimOversizedUpload(address: string): Promise<void> {
  const root = protobuf.parse(protoSource).root;
  root.resolveAll();
  const service = root.lookupService("imboss.v1.Imboss");
  const UploadChunk = root.lookupType("imboss.v1.UploadChunk");
  const UploadReply = root.lookupType("imboss.v1.UploadReply");
  const definition = {
    Upload: {
      path: `/${service.fullName.replace(/^\./, "")}/Upload`,
      requestStream: true,
      responseStream: false,
      requestSerialize: (value: unknown): Buffer =>
        Buffer.from(
          UploadChunk.encode(UploadChunk.fromObject(value as never)).finish(),
        ),
      requestDeserialize: (bytes: Buffer): unknown => UploadChunk.decode(bytes),
      responseSerialize: (value: unknown): Buffer =>
        Buffer.from(
          UploadReply.encode(UploadReply.fromObject(value as never)).finish(),
        ),
      responseDeserialize: (bytes: Buffer): unknown =>
        UploadReply.decode(bytes),
    },
  } as unknown as grpc.ServiceDefinition;
  const Stub = grpc.makeGenericClientConstructor(definition, "Imboss");
  const stub = new Stub(address, grpc.credentials.createInsecure());
  const metadata = new grpc.Metadata();
  metadata.set("authorization", `Bearer ${TOKEN}`);
  metadata.set("x-imboss-client", randomUUID());

  return new Promise<void>((resolve, reject) => {
    const call = stub.Upload(
      metadata,
      {},
      (error: grpc.ServiceError | null) => {
        stub.close();
        if (error) reject(error);
        else resolve();
      },
    );
    call.write({
      meta: {
        channel: "files:uploadAttachment",
        argsJson: Buffer.from(
          JSON.stringify([1, "big.pdf", "application/pdf"]),
        ),
        totalBytes: 1024 * 1024 * 1024,
        uploadId: "oversized",
        fileName: "big.pdf",
      },
    });
    call.end();
  });
}

async function expectGrpcError(
  run: () => Promise<unknown>,
): Promise<grpc.ServiceError | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return error as grpc.ServiceError;
  }
}

function describeError(error: Error): string {
  const code = errorCode(error);
  return code === undefined
    ? error.message
    : `${grpc.status[code] ?? code}: ${error.message}`;
}

/** `Error` may carry the gRPC status (the client copies it onto the wrapper). */
function errorCode(error: Error): number | undefined {
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === "number" ? code : undefined;
}

function isContiguous(events: CollectedEvent[]): boolean {
  const seqs = events.map((event) => event.seq).filter((seq) => seq > 0);
  return seqs.every((seq, index) => index === 0 || seq === seqs[index - 1] + 1);
}

/**
 * Fields that legitimately differ between two reads of the same data.
 *
 * Only `generatedAt` (the spend report's "computed at" stamp) is time-varying in
 * the compared set; everything else must match exactly, which is the point of
 * this suite.
 */
const VOLATILE_KEYS = new Set(["generatedAt"]);

/** First path where two values differ, or `null` when deeply equal. */
function firstDifference(a: unknown, b: unknown, path = ""): string | null {
  if (a === b) return null;
  if (typeof a !== typeof b) {
    return `${path}: type ${typeof a} vs ${typeof b}`;
  }
  if (a === null || b === null) {
    return `${JSON.stringify(a)} vs ${JSON.stringify(b)} at ${path || "<root>"}`;
  }
  if (typeof a !== "object") {
    return `${JSON.stringify(a)} vs ${JSON.stringify(b)} at ${path || "<root>"}`;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      return `array vs object at ${path || "<root>"}`;
    }
    if (a.length !== b.length) {
      return `length ${a.length} vs ${b.length} at ${path || "<root>"}`;
    }
    for (let index = 0; index < a.length; index += 1) {
      const diff = firstDifference(a[index], b[index], `${path}[${index}]`);
      if (diff !== null) return diff;
    }
    return null;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (VOLATILE_KEYS.has(key)) continue;
    const hasLeft = Object.hasOwn(left, key);
    const hasRight = Object.hasOwn(right, key);
    if (hasLeft !== hasRight) {
      return `key "${key}" present on ${hasLeft ? "reference" : "remote"} only at ${path || "<root>"}`;
    }
    const diff = firstDifference(
      left[key],
      right[key],
      path === "" ? key : `${path}.${key}`,
    );
    if (diff !== null) return diff;
  }
  return null;
}

function summarize(value: unknown): string {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.slice(0, 80);
}

function describeArgs(args: unknown[]): string {
  return args.map((arg) => JSON.stringify(arg) ?? "undefined").join(", ");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait until the backend noticed a stream is gone. Events pushed before that
 * would race with the closing writer.
 */
async function waitForDetach(): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (subscribers.attachedCount === 0) return;
    await sleep(20);
  }
  throw new Error("the backend did not release the previous stream");
}

void main().catch((error: unknown) => {
  console.error(
    `\nharness failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
  process.exitCode = 1;
});
