import { expect, test } from "@playwright/test";
import {
  buildCronSessionFile,
  collectCarriedUsage,
  cronSessionPathFor,
  mergeCarriedUsage,
} from "../../src/main/agent/cron-session";

/**
 * A cron job's run session file: every tick starts from a clean context (the
 * previous conversation is dropped) while the job's cost ledger survives the
 * reset — **one** merged `cron_carry` entry, stamped with the newest call's
 * timestamp, however many runs the job has made.
 */

const NOW = "2026-01-02T03:04:05.000Z";
const CWD = "/tmp/workdir";

type Entries = Parameters<typeof collectCarriedUsage>[0];

function entries(items: unknown[]): Entries {
  return items as unknown as Entries;
}

function usage(
  input: number,
  output: number,
  costTotal: number,
  fromProvider: boolean,
): Record<string, unknown> {
  return {
    input,
    output,
    cacheRead: 3,
    cacheWrite: 0,
    totalTokens: input + output + 3,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: costTotal,
      totalFromProvider: fromProvider,
    },
  };
}

function userEntry(id: string, text: string): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function assistantEntry(
  id: string,
  at: string,
  counters: Record<string, unknown>,
  provider = "mock",
  model = "mock-model",
): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: at,
    message: {
      role: "assistant",
      provider,
      model,
      usage: counters,
      content: [{ type: "text", text: `answer ${id}` }],
    },
  };
}

test("every usage-carrying entry is collected once, with its own timestamp and model", () => {
  const carried = collectCarriedUsage(
    entries([
      {
        type: "model_change",
        id: "m",
        parentId: null,
        timestamp: NOW,
        provider: "mock",
        modelId: "mock-model",
      },
      userEntry("u1", "do the thing"),
      assistantEntry("a1", "2026-01-01T10:00:00.000Z", usage(10, 5, 1.5, true)),
      {
        type: "message",
        id: "t1",
        parentId: null,
        timestamp: "2026-01-01T10:00:01.000Z",
        message: { role: "toolResult", content: [] },
      },
      // An assistant message without a usage object carries nothing.
      {
        type: "message",
        id: "a2",
        parentId: null,
        timestamp: "2026-01-01T10:00:02.000Z",
        message: { role: "assistant", content: [] },
      },
      // A carried ledger entry from an earlier reset keeps its own model and
      // its stored call count.
      {
        type: "usage",
        id: "c1",
        parentId: null,
        timestamp: "2025-12-31T08:00:00.000Z",
        kind: "cron_carry",
        provider: "other",
        model: "other-model",
        usage: usage(7, 2, 0.5, false),
        calls: 4,
        costFromProvider: 0,
      },
      // A compaction summary's own LLM call inherits the model in effect.
      {
        type: "compaction",
        id: "k1",
        parentId: null,
        timestamp: "2026-01-01T11:00:00.000Z",
        summary: "s",
        firstKeptEntryId: "a1",
        tokensBefore: 100,
        usage: usage(100, 20, 0.25, false),
      },
    ]),
    NOW,
  );

  expect(carried).toEqual([
    {
      timestamp: "2026-01-01T10:00:00.000Z",
      provider: "mock",
      model: "mock-model",
      usage: usage(10, 5, 1.5, true),
      calls: 1,
      costFromProvider: 1.5,
    },
    {
      timestamp: "2025-12-31T08:00:00.000Z",
      provider: "other",
      model: "other-model",
      usage: usage(7, 2, 0.5, false),
      calls: 4,
      costFromProvider: 0,
    },
    {
      timestamp: "2026-01-01T11:00:00.000Z",
      provider: "mock",
      model: "mock-model",
      usage: usage(100, 20, 0.25, false),
      calls: 1,
      costFromProvider: 0,
    },
  ]);
});

test("merging folds many calls into one ledger record: sums, newest timestamp and model", () => {
  const merged = mergeCarriedUsage([
    {
      timestamp: "2026-01-01T10:00:00.000Z",
      provider: "mock",
      model: "model-a",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 3,
        cacheWrite: 0,
        totalTokens: 18,
        cost: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          total: 2,
          totalFromProvider: true,
        },
      },
      calls: 1,
      costFromProvider: 2,
    },
    {
      timestamp: "2026-01-01T11:00:00.000Z",
      provider: "other",
      model: "model-b",
      usage: {
        input: 7,
        output: 2,
        cacheRead: 1,
        cacheWrite: 4,
        totalTokens: 14,
        cost: {
          input: 0.2,
          output: 0.2,
          cacheRead: 0.05,
          cacheWrite: 0.05,
          total: 0.5,
          totalFromProvider: false,
        },
      },
      calls: 3,
      costFromProvider: 0,
    },
  ]);

  expect(merged).toEqual({
    // The newest call names the entry.
    timestamp: "2026-01-01T11:00:00.000Z",
    provider: "other",
    model: "model-b",
    usage: {
      input: 17,
      output: 7,
      cacheRead: 4,
      cacheWrite: 4,
      totalTokens: 32,
      cost: {
        input: 1.2,
        output: 1.2,
        cacheRead: 0.05,
        cacheWrite: 0.05,
        total: 2.5,
        // Not every merged call was provider-reported: the entry's own
        // `costFromProvider` carries the mixed sum.
        totalFromProvider: false,
      },
    },
    calls: 4,
    costFromProvider: 2,
  });
});

test("a fully provider-reported merge keeps the reported flag", () => {
  const merged = mergeCarriedUsage([
    {
      timestamp: "2026-01-01T10:00:00.000Z",
      provider: "mock",
      model: "mock-model",
      usage: usage(10, 5, 1.5, true),
      calls: 1,
      costFromProvider: 1.5,
    },
    {
      timestamp: "2026-01-01T11:00:00.000Z",
      provider: "mock",
      model: "mock-model",
      usage: usage(20, 5, 2.5, true),
      calls: 1,
      costFromProvider: 2.5,
    },
  ]);
  expect(merged?.usage).toMatchObject({
    input: 30,
    output: 10,
    totalTokens: 46,
    cost: { total: 4, totalFromProvider: true },
  });
  expect(merged?.calls).toBe(2);
  expect(merged?.costFromProvider).toBe(4);
});

test("the fresh file keeps only the header and the merged ledger, never the conversation", () => {
  const content = buildCronSessionFile({
    entries: entries([
      userEntry("u1", "SECRET-CONVERSATION-TEXT"),
      assistantEntry("a1", "2026-01-01T10:00:00.000Z", usage(10, 5, 1.5, true)),
    ]),
    version: 3,
    sessionId: "session-1",
    now: NOW,
    cwd: CWD,
  });

  expect(content).not.toContain("SECRET-CONVERSATION-TEXT");
  expect(content).not.toContain("answer a1");

  const lines = content
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines[0]).toEqual({
    type: "session",
    version: 3,
    id: "session-1",
    timestamp: NOW,
    cwd: CWD,
  });
  expect(lines.slice(1)).toHaveLength(1);
  expect(lines[1]).toMatchObject({
    type: "usage",
    parentId: null,
    timestamp: "2026-01-01T10:00:00.000Z",
    kind: "cron_carry",
    provider: "mock",
    model: "mock-model",
    usage: usage(10, 5, 1.5, true),
    calls: 1,
    costFromProvider: 1.5,
  });
});

test("a carried ledger stays one entry however many resets it survives", () => {
  const readEntries = (content: string): Entries =>
    entries(
      content
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    );

  // Tick 1's transcript → reset for tick 2.
  const first = buildCronSessionFile({
    entries: entries([
      userEntry("u1", "tick one"),
      assistantEntry("a1", "2026-01-01T10:00:00.000Z", usage(10, 5, 1.5, true)),
    ]),
    version: 3,
    sessionId: "session-1",
    now: NOW,
    cwd: CWD,
  });
  // …whose file then holds tick 2's own run → reset for tick 3.
  const second = buildCronSessionFile({
    entries: [
      ...readEntries(first),
      userEntry("u2", "tick two"),
      assistantEntry("a2", "2026-01-02T10:00:00.000Z", usage(20, 6, 2.5, true)),
    ] as unknown as Entries,
    version: 3,
    sessionId: "session-2",
    now: "2026-01-03T00:00:00.000Z",
    cwd: CWD,
  });
  const ledgerLines = second
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(ledgerLines).toHaveLength(1);
  expect(ledgerLines[0]).toMatchObject({
    type: "usage",
    kind: "cron_carry",
    // The newest merged call's timestamp, not the reset's.
    timestamp: "2026-01-02T10:00:00.000Z",
    calls: 2,
    costFromProvider: 4,
  });
  expect(ledgerLines[0]!["usage"]).toMatchObject({
    input: 30,
    output: 11,
    totalTokens: 47,
    cost: { total: 4, totalFromProvider: true },
  });
  expect(second).not.toContain("tick one");
  expect(second).not.toContain("tick two");
});

test("the file path is a per-chat hash of the job id", () => {
  const path = cronSessionPathFor("7/3/每日检查");
  expect(path).toContain(`/cron/7/`);
  expect(path.endsWith(".jsonl")).toBe(true);
  // The user-chosen job id segment never reaches the path verbatim.
  expect(path).not.toContain("每日检查");
  expect(cronSessionPathFor("7/3/a")).not.toBe(cronSessionPathFor("7/3/b"));
  expect(() => cronSessionPathFor("not-a-composite-id")).toThrow();
});
