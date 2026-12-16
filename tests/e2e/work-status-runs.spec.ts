import { expect, test } from "@playwright/test";
import {
  assistantCronJobByRoot,
  assistantGroupByRoot,
} from "../../src/main/work-status-runs";

/**
 * Which group an assistant run is "working for" — the rule that keeps one wake from
 * putting a whole root chat's groups on the board.
 *
 * It used to be "the assistant streams in the root chat, so every group of that root
 * is in progress", which produced boards full of sibling rooms with nothing in them
 * and made a card on one wall look like it had jumped from another room. Now only the
 * group whose message woke the run counts.
 */

test("a group wake maps its root to that group", () => {
  const byRoot = assistantGroupByRoot([
    { employeeId: 0, chatId: 575, wakeGroupChatId: 577 },
  ]);
  expect([...byRoot]).toEqual([[575, 577]]);
});

test("an assistant run that no group woke maps nothing", () => {
  // The boss typing in the root chat, a cron tick, a redirect: no group is implied.
  expect(
    assistantGroupByRoot([
      { employeeId: 0, chatId: 575, wakeGroupChatId: null },
    ]).size,
  ).toBe(0);
  expect(assistantGroupByRoot([{ employeeId: 0, chatId: 575 }]).size).toBe(0);
});

test("an employee's own run never stands for a group of its root", () => {
  const byRoot = assistantGroupByRoot([
    { employeeId: 3, chatId: 577, wakeGroupChatId: 576 },
    { employeeId: 4, chatId: 579, wakeGroupChatId: null },
  ]);
  expect(byRoot.size).toBe(0);
});

test("an unusable group id is ignored rather than mapped", () => {
  const byRoot = assistantGroupByRoot([
    { employeeId: 0, chatId: 575, wakeGroupChatId: 0 },
    { employeeId: 0, chatId: 578, wakeGroupChatId: -3 },
    { employeeId: 0, chatId: 580, wakeGroupChatId: 1.5 },
  ]);
  expect(byRoot.size).toBe(0);
});

/**
 * Which cron job an assistant run in a room is a tick of — the room's
 * orchestrator click opens that job's own run session instead of the
 * conversation session.
 */

test("a group-centred assistant cron tick maps its root to the job", () => {
  const byRoot = assistantCronJobByRoot([
    {
      employeeId: 0,
      chatId: 575,
      wakeGroupChatId: 577,
      cronJobId: "577/0/nightly",
    },
  ]);
  expect([...byRoot]).toEqual([[575, "577/0/nightly"]]);
});

test("a non-cron assistant run maps to null (its conversation session)", () => {
  const byRoot = assistantCronJobByRoot([
    { employeeId: 0, chatId: 575, wakeGroupChatId: 577, cronJobId: null },
    { employeeId: 0, chatId: 576, wakeGroupChatId: 578 },
  ]);
  expect(byRoot.get(575)).toBeNull();
  expect(byRoot.get(576)).toBeNull();
});

test("an assistant cron tick that is not about a group maps nothing", () => {
  // A root-chat job (no wake group) puts no room on the board at all.
  expect(
    assistantCronJobByRoot([
      { employeeId: 0, chatId: 575, cronJobId: "575/0/daily" },
    ]).size,
  ).toBe(0);
});
