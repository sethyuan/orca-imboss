import { expect, test } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchApp, type LaunchedApp } from "./helpers/app";
import { createDirectChat, createEmployee } from "./helpers/fixtures";
import {
  configureMockProvider,
  settleRun,
  startMockModel,
} from "./helpers/mock-provider";

/**
 * Project-level `AGENTS.md`: a folder attached to a conversation (here a direct
 * chat with an employee) is that conversation's project folder, and its
 * `AGENTS.md` must reach the model's system prompt — the one end-to-end claim
 * the headless harness cannot assert (it has no Pi session).
 */

let app: LaunchedApp | undefined;

test.beforeEach(async () => {
  app = await launchApp();
});

test.afterEach(async () => {
  await app?.close();
});

test("a folder attached to a chat injects its AGENTS.md into the employee's system prompt", async () => {
  const session = app!;
  const { window } = session;
  const projectDir = mkdtempSync(join(tmpdir(), "imboss-e2e-project-"));
  const marker = "PROJECT-RULE-MARKER-7f3a";
  try {
    writeFileSync(
      join(projectDir, "AGENTS.md"),
      `# E2E project rules\n\n${marker}\n`,
    );
    const mock = await startMockModel({ tokens: 6, delayMs: 10 });
    await configureMockProvider(window, mock.port);
    const employeeId = await createEmployee(window, "Ada");
    const chatId = await createDirectChat(window, employeeId);

    await window.evaluate(
      async (input: { chatId: number; projectDir: string }) => {
        const imb = (
          window as unknown as {
            imb: {
              chat: {
                send: (
                  chatId: number,
                  content: string,
                  attachments: Array<Record<string, unknown>>,
                ) => Promise<unknown>;
              };
            };
          }
        ).imb;
        await imb.chat.send(input.chatId, "please work on this project", [
          {
            name: "project",
            size: 0,
            type: "folder",
            path: input.projectDir,
            kind: "folder",
          },
        ]);
      },
      { chatId, projectDir },
    );

    // The title generator also talks to the mock; the first request alone is not
    // the employee's run, so poll until the marker shows up in any request.
    await expect
      .poll(() => mock.requestBodies.join("\n"), { timeout: 15_000 })
      .toContain(marker);
    const body = mock.requestBodies.join("\n");
    expect(body).toContain("AGENTS.md");

    await settleRun(window, employeeId, chatId);
    await mock.close();
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
});
