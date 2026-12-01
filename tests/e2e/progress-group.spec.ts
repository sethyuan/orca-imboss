import { expect, test } from "@playwright/test";
import { resolveProgressGroup } from "../../src/main/agent/progress-group";

/**
 * Which task group a progress card reports on.
 *
 * This is the rule the wrong-room bug lived in: the id used to be whatever the
 * model repeated, and it kept naming the first group of a root chat for every card
 * that followed. The three states below are the whole contract — an explicit id
 * wins, an omitted one means "the group that woke this run", and with neither there
 * is nothing honest to attach the card to.
 */

test("an explicit group is used as given", () => {
  expect(resolveProgressGroup(577, 576)).toEqual({ groupChatId: 577 });
  expect(resolveProgressGroup(577, null)).toEqual({ groupChatId: 577 });
});

test("an omitted group falls back to the group that woke the run", () => {
  expect(resolveProgressGroup(undefined, 579)).toEqual({ groupChatId: 579 });
  // `null` is how an absent column reads; both spellings mean "omitted".
  expect(resolveProgressGroup(null, 579)).toEqual({ groupChatId: 579 });
});

test("without a wake group the omission is refused, with something to act on", () => {
  const result = resolveProgressGroup(undefined, null);
  expect("error" in result).toBe(true);
  if ("error" in result) {
    expect(result.error).toContain("groupChatId");
    expect(result.error).toContain("task group");
  }
});

test("an unusable id is refused instead of being coerced", () => {
  for (const id of [0, -1, 1.5, Number.NaN]) {
    const result = resolveProgressGroup(id, 576);
    expect("error" in result).toBe(true);
  }
  // A bogus explicit id never silently becomes the wake group.
  const result = resolveProgressGroup(0, 576);
  expect("error" in result && result.error).toContain("Invalid");
});
