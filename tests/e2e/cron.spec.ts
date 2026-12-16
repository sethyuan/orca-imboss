import { expect, test, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchApp, type LaunchedApp } from "./helpers/app";
import { cronSessionFile, seedCronJob } from "./helpers/cron-fixtures";
import {
  createChat,
  createDirectChat,
  createEmployee,
  readMessages,
} from "./helpers/fixtures";
import {
  configureMockProvider,
  startMockModel,
  type MockModel,
  type MockModelOptions,
} from "./helpers/mock-provider";
import { seedSessionTranscript } from "./helpers/session-fixture";
import { seedTaskGroup } from "./helpers/work-status-fixtures";

/**
 * Scheduled (cron) runs, driven through the real app and a local mock model.
 *
 * What these cases pin down (the boss's decisions):
 * - a tick runs in the job's **own** session, never the `(employee, chat)`
 *   conversation session — the conversation transcript is untouched and its
 *   content never reaches the model during a cron run;
 * - every tick starts from a **clean context** (the previous tick's output is
 *   not sent again), while the job's **cost accumulates** — a reset carries the
 *   previous runs' usage records into the fresh file, so the spend report sums
 *   every run the job ever made;
 * - the run still posts where the job lives (an employee direct chat mirrors
 *   the reply into the conversation like any other answer);
 * - an assistant job on a task group delivers its own content (plus the group
 *   id) instead of the generic "read chat X" wake;
 * - halting a chat does not interrupt a cron run;
 * - deleting the job removes its session file.
 */

let app: LaunchedApp | undefined;
let mock: MockModel | undefined;

test.beforeEach(async () => {
  app = await launchApp();
});

test.afterEach(async () => {
  await mock?.close();
  mock = undefined;
  await app?.close();
});

/** The part of `spend:report`'s payload these cases assert on. */
interface SpendTotalsLite {
  calls: number;
  input: number;
  output: number;
}

interface SpendReportLite {
  totals: SpendTotalsLite;
  employees: Array<{ employeeId: number; totals: SpendTotalsLite }>;
  chats: Array<{ chatId: number; totals: SpendTotalsLite }>;
}

/** Start the mock model, register it and reload the window (fresh caches). */
async function useModel(
  session: LaunchedApp,
  options: MockModelOptions = {},
): Promise<MockModel> {
  mock = await startMockModel({
    tokens: 2,
    delayMs: 10,
    emitUsage: true,
    ...options,
  });
  await configureMockProvider(session.window, mock.port);
  await session.reload();
  return mock;
}

async function runNow(window: Page, jobId: string): Promise<void> {
  await window.evaluate(async (id: string) => {
    await (
      window as unknown as {
        imb: { cron: { runNow(id: string): Promise<boolean> } };
      }
    ).imb.cron.runNow(id);
  }, jobId);
}

async function removeJob(window: Page, jobId: string): Promise<boolean> {
  return await window.evaluate(
    async (id: string) =>
      await (
        window as unknown as {
          imb: { cron: { remove(id: string): Promise<boolean> } };
        }
      ).imb.cron.remove(id),
    jobId,
  );
}

async function spendReport(window: Page): Promise<SpendReportLite> {
  const report = await window.evaluate(
    async () =>
      await (
        window as unknown as {
          imb: {
            spend: {
              report(
                range: "all",
                chatTags: string[],
              ): Promise<SpendReportLite>;
            };
          };
        }
      ).imb.spend.report("all", []),
  );
  return report as unknown as SpendReportLite;
}

function sessionPathOf(
  session: LaunchedApp,
  employeeId: number,
  chatId: number,
): string {
  return join(
    session.dataRoot,
    "agent",
    "sessions",
    "chats",
    String(chatId),
    `${employeeId}.jsonl`,
  );
}

/** The JSON lines of a session file, without its header. */
async function readSessionFile(
  path: string,
): Promise<Array<Record<string, unknown>>> {
  const content = await readFile(path, "utf8");
  return content
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("a cron tick runs in its own session, clean context, accumulating cost", async () => {
  const session = app!;
  const { window } = session;
  await useModel(session);

  const employeeId = await createEmployee(window, "Ada", "Builder");
  const chatId = await createDirectChat(window, employeeId);
  // The conversation already has a transcript: a tick must neither read it nor
  // append to it.
  await seedSessionTranscript(session, employeeId, chatId, [
    { role: "user", text: "CONVERSATION-ONLY question" },
    { role: "assistant", text: "CONVERSATION-ONLY answer" },
  ]);
  const conversationFile = sessionPathOf(session, employeeId, chatId);
  const conversationBefore = await readFile(conversationFile, "utf8");

  const jobId = seedCronJob({
    dataRoot: session.dataRoot,
    chatId,
    employeeId,
    jobId: "daily",
    content: "CRON-TICK check the build",
  });
  const cronFile = cronSessionFile(session.dataRoot, jobId, chatId);

  // --- Tick 1 ---------------------------------------------------------------
  await runNow(window, jobId);
  await expect
    .poll(async () =>
      (await readMessages(window, chatId)).some((message) =>
        message.content.includes("chunk1"),
      ),
    )
    .toBe(true);

  // The run lives in the job's own file; the conversation file is untouched and
  // still the one recorded for the pair.
  expect(existsSync(cronFile)).toBe(true);
  expect(await readFile(conversationFile, "utf8")).toBe(conversationBefore);
  const recorded = await window.evaluate(
    async (input: { employeeId: number; chatId: number }) =>
      await (
        window as unknown as {
          imb: {
            sessions: {
              get(
                employeeId: number,
                chatId: number,
              ): Promise<{ session: string } | null>;
            };
          };
        }
      ).imb.sessions.get(input.employeeId, input.chatId),
    { employeeId, chatId },
  );
  expect(recorded?.session).toBe(conversationFile);

  // The first model request carried the job content and nothing of the
  // conversation transcript.
  expect(mock!.requestBodies[0]).toContain("CRON-TICK check the build");
  expect(mock!.requestBodies[0]).not.toContain("CONVERSATION-ONLY");

  const afterFirstTick = await readSessionFile(cronFile);
  const firstAssistant = afterFirstTick.find(
    (entry) =>
      entry["type"] === "message" &&
      (entry["message"] as { role?: string } | undefined)?.role === "assistant",
  );
  expect(firstAssistant).toBeDefined();
  const firstAssistantAt = firstAssistant!["timestamp"];
  expect(typeof firstAssistantAt).toBe("string");

  const roleOf = (entry: Record<string, unknown>): string | undefined =>
    entry["type"] === "message"
      ? (entry["message"] as { role?: string } | undefined)?.role
      : undefined;

  // --- Tick 2 ---------------------------------------------------------------
  await runNow(window, jobId);
  await expect
    .poll(
      async () =>
        (await readMessages(window, chatId)).filter((message) =>
          message.content.includes("chunk1"),
        ).length,
    )
    .toBe(2);

  // A clean context: the second request does not carry the first tick's output.
  expect(mock!.requestBodies.length).toBeGreaterThanOrEqual(2);
  const secondRequest = mock!.requestBodies[mock!.requestBodies.length - 1];
  expect(secondRequest).toContain("CRON-TICK check the build");
  expect(secondRequest).not.toContain("chunk1");

  // The reset carried tick 1's usage into the fresh file (same timestamp) and
  // only tick 2's conversation remains.
  const afterSecondTick = await readSessionFile(cronFile);
  const firstCarry = afterSecondTick.filter(
    (entry) => entry["type"] === "usage",
  );
  expect(firstCarry).toHaveLength(1);
  expect(firstCarry[0]).toMatchObject({
    kind: "cron_carry",
    provider: "mock",
    model: "mock-model",
    timestamp: firstAssistantAt,
    calls: 1,
  });
  // Only tick 2's own conversation is in the file: tick 1's prompt and answer
  // were dropped by the reset.
  expect(
    afterSecondTick.filter((entry) => roleOf(entry) === "user"),
  ).toHaveLength(1);
  const secondAssistant = afterSecondTick.filter(
    (entry) => roleOf(entry) === "assistant",
  );
  expect(secondAssistant).toHaveLength(1);
  const secondAssistantAt = String(secondAssistant[0]!["timestamp"]);
  expect(secondAssistantAt > String(firstAssistantAt)).toBe(true);

  // --- Tick 3 ---------------------------------------------------------------
  await runNow(window, jobId);
  await expect
    .poll(
      async () =>
        (await readMessages(window, chatId)).filter((message) =>
          message.content.includes("chunk1"),
        ).length,
    )
    .toBe(3);

  // The ledger is **merged, not appended**: still one `cron_carry` entry, now
  // summing ticks 1+2 (calls 2, token counters doubled), stamped with tick 2's
  // timestamp — the number of entries never grows with the number of runs.
  const afterThirdTick = await readSessionFile(cronFile);
  const mergedCarry = afterThirdTick.filter(
    (entry) => entry["type"] === "usage",
  );
  expect(mergedCarry).toHaveLength(1);
  expect(mergedCarry[0]).toMatchObject({
    kind: "cron_carry",
    provider: "mock",
    model: "mock-model",
    timestamp: secondAssistantAt,
    calls: 2,
    costFromProvider: 0,
  });
  expect(mergedCarry[0]!["usage"]).toMatchObject({
    // Each mock call reports 100 input / 20 output tokens.
    input: 200,
    output: 40,
    totalTokens: 240,
  });
  expect(
    afterThirdTick.filter((entry) => roleOf(entry) === "assistant"),
  ).toHaveLength(1);
  expect(
    afterThirdTick.filter((entry) => roleOf(entry) === "user"),
  ).toHaveLength(1);

  // The spend report still counts every call exactly: the seeded conversation
  // call plus one call per tick (the merged ledger counts as its `calls`, not
  // as one).
  const report = await spendReport(window);
  const employeeRow = report.employees.find(
    (row) => row.employeeId === employeeId,
  );
  expect(employeeRow?.totals.calls).toBe(4);
  expect(employeeRow?.totals.input).toBe(301);
  expect(employeeRow?.totals.output).toBe(60);
  const chatRow = report.chats.find((row) => row.chatId === chatId);
  expect(chatRow?.totals.calls).toBe(4);

  // --- Deleting the job removes its session file -----------------------------
  expect(await removeJob(window, jobId)).toBe(true);
  await expect.poll(() => existsSync(cronFile)).toBe(false);
  expect(
    existsSync(
      join(session.dataRoot, "agent", "sessions", "cron", String(chatId)),
    ),
  ).toBe(false);
  const afterRemoval = await spendReport(window);
  expect(
    afterRemoval.employees.find((row) => row.employeeId === employeeId)?.totals
      .calls,
  ).toBe(1);
  // The conversation transcript is still untouched.
  expect(await readFile(conversationFile, "utf8")).toBe(conversationBefore);
});

test("an assistant job on a task group delivers its content and names the group", async () => {
  const session = app!;
  const { window } = session;
  await useModel(session, { tokens: 2, delayMs: 10 });

  const employeeId = await createEmployee(window, "Ben", "Reviewer");
  const rootChatId = await createChat(window, "Boss chat");
  const group = seedTaskGroup({
    dataRoot: session.dataRoot,
    rootChatId,
    title: "Release group",
    participants: [0, employeeId],
    progressTitle: "Release progress",
    steps: [
      {
        name: "Ben",
        task: "review the change",
        status: "busy",
        employeeId,
      },
    ],
  });
  const jobId = seedCronJob({
    dataRoot: session.dataRoot,
    chatId: group.chatId,
    employeeId: 0,
    jobId: "review",
    content: "CRON-GROUP review the group",
  });
  const cronFile = cronSessionFile(session.dataRoot, jobId, group.chatId);

  await runNow(window, jobId);
  await expect
    .poll(async () => {
      if (!existsSync(cronFile)) return false;
      const entries = await readSessionFile(cronFile);
      return entries.some(
        (entry) =>
          (entry["message"] as { role?: string } | undefined)?.role ===
          "assistant",
      );
    })
    .toBe(true);

  const entries = await readSessionFile(cronFile);
  const userPrompt = entries
    .filter(
      (entry) =>
        (entry["message"] as { role?: string } | undefined)?.role === "user",
    )
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  // The job's own content arrives, and the prompt names the task group (the
  // assistant runs in its root chat, so nothing else would identify the group).
  expect(userPrompt).toContain("CRON-GROUP review the group");
  expect(userPrompt).toContain(`task group chat ${group.chatId}`);

  // The assistant's orchestration session (root chat) stayed out of it.
  expect(existsSync(sessionPathOf(session, 0, rootChatId))).toBe(false);
  expect(mock!.requestBodies[0]).toContain("CRON-GROUP review the group");
  expect(mock!.requestBodies[0]).toContain(String(group.chatId));
});

test("halting a chat does not interrupt a cron run", async () => {
  const session = app!;
  const { window } = session;
  // Slow enough that the halt lands while the tick is still streaming.
  await useModel(session, { tokens: 30, delayMs: 60 });

  const employeeId = await createEmployee(window, "Cleo", "Monitor");
  const rootChatId = await createChat(window, "Boss chat");
  const group = seedTaskGroup({
    dataRoot: session.dataRoot,
    rootChatId,
    title: "Nightly checks",
    participants: [0, employeeId],
    progressTitle: "Nightly progress",
    steps: [
      {
        name: "Cleo",
        task: "check the dashboard",
        status: "busy",
        employeeId,
      },
    ],
  });
  const jobId = seedCronJob({
    dataRoot: session.dataRoot,
    chatId: group.chatId,
    employeeId,
    jobId: "nightly",
    content: "CRON-HALT check the dashboard",
  });
  const cronFile = cronSessionFile(session.dataRoot, jobId, group.chatId);

  await runNow(window, jobId);
  // Wait until the tick is really running (its session file exists and holds
  // the prompt), then halt the group.
  await expect
    .poll(async () =>
      existsSync(cronFile)
        ? (await readFile(cronFile, "utf8")).includes("CRON-HALT")
        : false,
    )
    .toBe(true);
  const interrupted = await window.evaluate(
    async (chatId: number) =>
      await (
        window as unknown as {
          imb: {
            agentSession: { interruptChat(chatId: number): Promise<number> };
          };
        }
      ).imb.agentSession.interruptChat(chatId),
    group.chatId,
  );
  expect(interrupted).toBe(0);

  // The run was not aborted: it finishes and its reply is recorded in the file.
  await expect
    .poll(async () => {
      if (!existsSync(cronFile)) return false;
      const entries = await readSessionFile(cronFile);
      return entries.some((entry) => {
        const message = entry["message"] as
          { role?: string; stopReason?: string } | undefined;
        return message?.role === "assistant" && message.stopReason === "stop";
      });
    })
    .toBe(true);
});

test("clicking the assistant working on a task-group cron job opens the job's run session in its root chat", async () => {
  const session = app!;
  const { window } = session;
  await useModel(session, { tokens: 60, delayMs: 120 });

  const employeeId = await createEmployee(window, "Ben", "Reviewer");
  const rootChatId = await createChat(window, "Boss chat");
  const group = seedTaskGroup({
    dataRoot: session.dataRoot,
    rootChatId,
    title: "Release group",
    participants: [0, employeeId],
    progressTitle: "Release progress",
    steps: [
      { name: "Ben", task: "review the change", status: "busy", employeeId },
    ],
  });
  // An assistant job defined in the task group: its tick runs in the root-chat
  // session, about that group.
  const jobId = seedCronJob({
    dataRoot: session.dataRoot,
    chatId: group.chatId,
    employeeId: 0,
    jobId: "review",
    content: "CRON-GROUP-ROOM review the group",
  });

  const nav = window.getByRole("navigation", { name: "Modules" });
  await nav.getByRole("button", { name: "Work status" }).click();
  await expect(workStatusBoard(window)).toBeVisible();

  await runNow(window, jobId);
  await expect
    .poll(async () => (await rooms(window)).map((room) => room.chatId))
    .toContain(group.chatId);
  test.skip(
    (await workStatusBoard(window).getAttribute("data-ws-mode")) === "2d",
    "no usable WebGL in this environment",
  );

  await focusOnlyRoom(window);
  await clickPersonInRoom(window);

  // The assistant's job run session opens in its root chat, read-only.
  const detail = window.locator('[aria-label="Content"]');
  await expect(detail.locator(".imb-session-cron-tag")).toHaveText(
    "Scheduled task",
  );
  await expect
    .poll(async () => await detail.innerText(), { timeout: 10_000 })
    .toContain("CRON-GROUP-ROOM review the group");
  // The prompt names the task group the job belongs to.
  await expect
    .poll(async () => await detail.innerText(), { timeout: 10_000 })
    .toContain(`task group chat ${group.chatId}`);

  // The assistant's conversation session in its root chat was not touched.
  const assistantSession = await window.evaluate(
    async (rootId: number) =>
      await (
        window as unknown as {
          imb: {
            sessions: {
              get(
                employeeId: number,
                chatId: number,
              ): Promise<{ session: string } | null>;
            };
          };
        }
      ).imb.sessions.get(0, rootId),
    rootChatId,
  );
  expect(assistantSession).toBeNull();
});

/** The rooms the main process currently reports (and who works in them). */
async function rooms(window: Page): Promise<
  Array<{
    chatId: number;
    members: Array<{
      employeeId: number;
      running: boolean;
      cronJobId: string | null;
    }>;
  }>
> {
  return await window.evaluate(async () => {
    const payload = await (
      window as unknown as {
        imb: {
          workStatus: {
            rooms(): Promise<{
              rooms: Array<{
                chatId: number;
                members: Array<{
                  employeeId: number;
                  running: boolean;
                  cronJobId: string | null;
                }>;
              }>;
            }>;
          };
        };
      }
    ).imb.workStatus.rooms();
    return payload.rooms;
  });
}

function workStatusBoard(window: Page) {
  return window.locator('.imb-ws-module[data-module="work-status"]');
}

/** Focus the only room on the board by clicking its floor (3D board). */
async function focusOnlyRoom(window: Page): Promise<void> {
  const canvas = window.locator("canvas.imb-ws-canvas");
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  for (const [fx, fy] of [
    [0.5, 0.62],
    [0.5, 0.7],
    [0.42, 0.66],
    [0.58, 0.66],
  ] as const) {
    await window.keyboard.press("Escape");
    await window.mouse.click(
      box!.x + box!.width * fx,
      box!.y + box!.height * fy,
    );
    await window.waitForTimeout(900);
    if ((await window.locator(".imb-ws-screen").count()) > 0) return;
  }
  throw new Error("clicking the room did not focus it");
}

/**
 * Click a person seated in the focused room. The pointer walks down from the
 * bubble host's bottom edge (a bubble hangs right above the member's head)
 * until the hover chip says a person is under it — exactly what the boss does.
 */
async function clickPersonInRoom(window: Page): Promise<void> {
  const anchors = window.locator(".imb-ws-bubble-anchor");
  const chip = window.locator(".imb-ws-hover");
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const count = await anchors.count();
    for (let index = 0; index < count; index += 1) {
      const box = await anchors.nth(index).boundingBox();
      if (box === null) continue;
      for (const dy of [6, 10, 14, 4, 8, 12, 16, 18, 20]) {
        const x = box.x + box.width / 2;
        const y = box.y + box.height + dy;
        await window.mouse.move(x, y);
        await window.waitForTimeout(60);
        if (await chip.isVisible()) {
          await window.mouse.click(x, y);
          return;
        }
      }
    }
    await window.waitForTimeout(100);
  }
  throw new Error("no member of the focused room answered the pointer");
}

test("clicking a member working through a cron run opens the job's own run session", async () => {
  const session = app!;
  const { window } = session;
  // A slow tick keeps the member "working" while the board is focused and clicked.
  await useModel(session, { tokens: 60, delayMs: 120 });

  const employeeId = await createEmployee(window, "Ada", "Monitor");
  const chatId = await createDirectChat(window, employeeId);
  const jobId = seedCronJob({
    dataRoot: session.dataRoot,
    chatId,
    employeeId,
    jobId: "board",
    content: "CRON-ROOM check the dashboard",
  });

  const nav = window.getByRole("navigation", { name: "Modules" });
  await nav.getByRole("button", { name: "Work status" }).click();
  await expect(workStatusBoard(window)).toBeVisible();

  await runNow(window, jobId);
  await expect
    .poll(async () => (await rooms(window)).map((room) => room.chatId))
    .toContain(chatId);
  test.skip(
    (await workStatusBoard(window).getAttribute("data-ws-mode")) === "2d",
    "no usable WebGL in this environment",
  );

  await focusOnlyRoom(window);
  await clickPersonInRoom(window);

  // The click opened the cron job's own run session — read-only (no composer),
  // tagged as a scheduled task — not the (empty) conversation session.
  const detail = window.locator('[aria-label="Content"]');
  await expect(detail.locator(".imb-session-cron-tag")).toHaveText(
    "Scheduled task",
  );
  await expect(detail.locator(".imb-session-readonly")).toBeVisible();
  await expect(detail.locator("textarea")).toHaveCount(0);
  await expect
    .poll(async () => await detail.innerText(), { timeout: 10_000 })
    .toContain("CRON-ROOM check the dashboard");
  // The Nav entry names the run session as such.
  await expect(
    nav.getByRole("button", { name: /Ada · .* · Scheduled task/ }),
  ).toBeVisible();

  // The conversation session of (Ada, chat) was never created by the click.
  const conversationRecord = await window.evaluate(
    async (input: { employeeId: number; chatId: number }) =>
      await (
        window as unknown as {
          imb: {
            sessions: {
              get(
                employeeId: number,
                chatId: number,
              ): Promise<{ session: string } | null>;
            };
          };
        }
      ).imb.sessions.get(input.employeeId, input.chatId),
    { employeeId, chatId },
  );
  expect(conversationRecord).toBeNull();

  // The tick finishes while its run session is open: the live thread shows the
  // output as it settles, and the direct chat still gets its mirrored reply.
  await expect
    .poll(async () => await detail.innerText(), { timeout: 20_000 })
    .toContain("chunk1");
  await expect
    .poll(
      async () =>
        (await readMessages(window, chatId)).some((message) =>
          message.content.includes("chunk1"),
        ),
      { timeout: 10_000 },
    )
    .toBe(true);

  // Back on the board the room lingers (its work ended): the member keeps the
  // run's scope, so a click in the lingering room still opens the run session.
  await nav.getByRole("button", { name: "Work status" }).click();
  await expect(workStatusBoard(window)).toBeVisible();
  const lingeringRoom = (await rooms(window)).find(
    (room) => room.chatId === chatId,
  );
  expect(lingeringRoom).toBeDefined();
  const lingeringMember = lingeringRoom!.members.find(
    (member) => member.employeeId === employeeId,
  );
  expect(lingeringMember?.running).toBe(false);
  expect(lingeringMember?.cronJobId).toBe(jobId);

  // The lingering room keeps showing the reply as its bubble: clicking the now
  // idle member still opens the run session (not the empty conversation one).
  if ((await window.locator(".imb-ws-screen").count()) === 0) {
    await focusOnlyRoom(window);
  }
  await clickPersonInRoom(window);
  await expect(
    window.locator('[aria-label="Content"] .imb-session-cron-tag'),
  ).toHaveText("Scheduled task");
});
