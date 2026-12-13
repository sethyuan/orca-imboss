import { expect, test } from "@playwright/test";
import {
  resolveAskGroup,
  type AskGroupFacts,
} from "../../src/main/agent/ask-group";

/**
 * Which task group a question card belongs to — the link the work-status board
 * shows "waiting for the boss" from. Asserted directly, without a database or a
 * queue: the rule decides whether the wait appears on the right room, on every
 * sibling room, or nowhere.
 */

const wake = { wakeGroupChatId: 576, wakeGroupRootId: 575 };

test("a card posted inside a task group reports on that group", () => {
  expect(
    resolveAskGroup({
      postedChatId: 576,
      postedChatIsGroup: true,
      postedChatRootId: 575,
      ...wake,
    }),
  ).toBe(576);
});

test("a card posted in the boss's chat reports on the group whose wake started the run", () => {
  expect(
    resolveAskGroup({
      postedChatId: 575,
      postedChatIsGroup: false,
      postedChatRootId: 575,
      ...wake,
    }),
  ).toBe(576);
});

test("a wake from another conversation does not attach the card to a foreign group", () => {
  const facts: AskGroupFacts = {
    postedChatId: 575,
    postedChatIsGroup: false,
    postedChatRootId: 575,
    wakeGroupChatId: 610,
    wakeGroupRootId: 600,
  };
  expect(resolveAskGroup(facts)).toBeNull();
});

test("a question about the conversation itself has no room (nothing is guessed)", () => {
  expect(
    resolveAskGroup({
      postedChatId: 575,
      postedChatIsGroup: false,
      postedChatRootId: 575,
      wakeGroupChatId: null,
      wakeGroupRootId: null,
    }),
  ).toBeNull();
});

test("a malformed wake group is dropped rather than used as a link", () => {
  expect(
    resolveAskGroup({
      postedChatId: 575,
      postedChatIsGroup: false,
      postedChatRootId: 575,
      wakeGroupChatId: 0,
      wakeGroupRootId: 575,
    }),
  ).toBeNull();
});
