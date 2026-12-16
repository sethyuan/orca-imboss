import { expect, test } from "@playwright/test";
import {
  type LingeringRoom,
  mergeRoomsWithLinger,
} from "../../src/renderer/components/modules/work-status/linger";
import {
  MAX_LINGERING_ROOMS,
  ROOM_LINGER_MS,
} from "../../src/shared/constants/work-status";
import type { WorkRoom } from "../../src/shared/types/work_status";

/**
 * The linger rule, asserted on the pure merge function: a room stays for
 * `ROOM_LINGER_MS` after its last run ended, then disappears.
 *
 * Pure and clock-injected so the half-hour window costs no wall-clock time here; the
 * E2E only proves the visible consequence (the room does *not* vanish the moment
 * the run settles).
 *
 * The merge decides *which* rooms are on the board, never their order — the board's
 * order is `room-order.spec.ts`.
 */

const LINGER = ROOM_LINGER_MS;

function room(chatId: number, lastActiveAt = 100): WorkRoom {
  return {
    chatId,
    kind: "group",
    directEmployeeId: null,
    title: `Room ${chatId}`,
    lastActiveAt,
    members: [
      {
        employeeId: 1,
        name: "Anna",
        avatar: null,
        avatarVersion: null,
        running: true,
        cronJobId: null,
        orchestrator: false,
      },
      {
        employeeId: 2,
        name: "Ben",
        avatar: null,
        avatarVersion: null,
        running: false,
        cronJobId: null,
        orchestrator: false,
      },
    ],
    progress: null,
    latestMessage: null,
    bubbles: [],
  };
}

function merge(
  previous: Map<number, LingeringRoom>,
  incoming: WorkRoom[],
  now: number,
): ReturnType<typeof mergeRoomsWithLinger> {
  return mergeRoomsWithLinger(previous, incoming, now, LINGER);
}

test("a room stays for the whole window after its last run and then goes", () => {
  const first = merge(new Map(), [room(7)], 1_000);
  expect(first.rooms.map((entry) => entry.chatId)).toEqual([7]);
  expect(first.nextExpiryInMs).toBeNull();

  // The run settles at t=1.5s: nobody works here any more, but the room stays and
  // is shown as such (no stale running flag, the bubble is kept as the last word).
  const ended = merge(first.lingering, [], 1_500);
  expect(ended.rooms.map((entry) => entry.chatId)).toEqual([7]);
  expect(ended.rooms[0]!.members.every((member) => !member.running)).toBe(true);
  expect(ended.rooms[0]!.members[1]!.running).toBe(false);
  expect(ended.nextExpiryInMs).toBe(LINGER);

  // The countdown runs from the end of the work, not from the last tick.
  const late = merge(ended.lingering, [], 1_500 + LINGER - 1);
  expect(late.rooms).toHaveLength(1);
  expect(late.nextExpiryInMs).toBe(1);

  // One millisecond later the window is over.
  const gone = merge(late.lingering, [], 1_500 + LINGER);
  expect(gone.rooms).toEqual([]);
  expect(gone.lingering.size).toBe(0);
  expect(gone.nextExpiryInMs).toBeNull();
});

test("a room that arrives already idle does not restart its window", () => {
  const live = merge(new Map(), [room(7)], 0);
  const idle = room(7);
  idle.members = idle.members.map((member) => ({ ...member, running: false }));

  // The snapshot keeps sending it (it is inside main's own window) with nobody
  // running: the fallback window still counts from the moment the work ended, so
  // these refreshes must not push it forward.
  const refreshed = merge(live.lingering, [idle], LINGER - 1);
  expect(refreshed.rooms[0]!.members.every((member) => !member.running)).toBe(
    true,
  );
  expect(refreshed.lingering.get(7)!.lastRunningAt).toBe(0);

  // Main drops it (its window closed), and the board drops it right away instead of
  // showing a frozen copy for another half hour.
  expect(merge(refreshed.lingering, [], LINGER).rooms).toEqual([]);
});

test("a run inside the window keeps the room, and its own end restarts the window", () => {
  const first = merge(new Map(), [room(7)], 0);
  const stillThere = merge(first.lingering, [], 20_000);
  expect(stillThere.rooms).toHaveLength(1);

  // Someone starts again at t=20s: the room is running again…
  const running = merge(stillThere.lingering, [room(7)], 20_000);
  expect(running.rooms[0]!.members[0]!.running).toBe(true);
  // …and when *that* run ends the window starts over from t=25s.
  const ended = merge(running.lingering, [], 25_000);
  expect(merge(ended.lingering, [], 25_000 + LINGER - 1).rooms).toHaveLength(1);
  expect(merge(ended.lingering, [], 25_000 + LINGER).rooms).toHaveLength(0);
});

test("several lingering rooms expire on their own windows", () => {
  // Rooms keep the order they were handed in; the merge does not re-sort them.
  const seed = merge(new Map(), [room(7, 500), room(9, 900)], 0);
  expect(seed.rooms.map((entry) => entry.chatId)).toEqual([7, 9]);
  expect(seed.nextExpiryInMs).toBeNull();

  // Both stop at t=1s: two windows, both a full one.
  const ended = merge(seed.lingering, [], 1_000);
  expect(ended.rooms.map((entry) => entry.chatId)).toEqual([7, 9]);
  expect(ended.nextExpiryInMs).toBe(LINGER);

  // Room 9 works again at t=10s; room 7 (stopped at t=1s) keeps its own countdown.
  const mixed = merge(ended.lingering, [room(9, 1_000)], 10_000);
  expect(mixed.rooms[0]!.chatId).toBe(9);
  expect(mixed.rooms[0]!.members[0]!.running).toBe(true);
  expect(mixed.rooms[1]!.chatId).toBe(7);
  expect(mixed.rooms[1]!.members[0]!.running).toBe(false);
  expect(mixed.nextExpiryInMs).toBe(LINGER - 9_000);

  // A window later room 7 is dropped; room 9 stopped at that moment, so *its* window
  // starts over instead of inheriting the old one.
  const partial = merge(mixed.lingering, [], 10_000 + LINGER - 1);
  expect(partial.rooms.map((entry) => entry.chatId)).toEqual([9]);
  expect(partial.rooms[0]!.members[0]!.running).toBe(false);
  expect(partial.nextExpiryInMs).toBe(LINGER);
});

test("only a bounded number of rooms lingers, the ones idle longest go first", () => {
  const total = MAX_LINGERING_ROOMS + 3;
  // Each group works for a moment and then stops, one after the other, so every
  // room's window starts at a different time.
  let state = new Map<number, LingeringRoom>();
  for (let index = 0; index < total; index += 1) {
    const started = merge(state, [room(index + 1)], 1_000 + index * 100);
    state = merge(started.lingering, [], 2_000 + index * 100).lingering;
  }

  // The cap is what the board holds, not a post-filter: the three rooms that stopped
  // first were already dropped when the later ones finished.
  expect(state.size).toBe(MAX_LINGERING_ROOMS);
  const kept = merge(state, [], 2_000 + (total - 1) * 100 + 10);
  expect(kept.rooms).toHaveLength(MAX_LINGERING_ROOMS);
  expect(
    [...kept.rooms.map((entry) => entry.chatId)].sort((a, b) => a - b),
  ).toEqual(
    Array.from({ length: MAX_LINGERING_ROOMS }, (_, index) => index + 4),
  );
  // A dropped room is gone for good: a later merge cannot bring it back.
  expect(
    merge(kept.lingering, [], 2_000 + (total - 1) * 100 + 20).rooms,
  ).toHaveLength(MAX_LINGERING_ROOMS);
});

test("time spent with the module hidden counts against the window", () => {
  const live = merge(new Map(), [room(7)], 0);

  // The user leaves the board; the run settles; they come back a window later. The
  // snapshot read on return no longer lists the room, and the merge is told that
  // snapshot is from t=0, so the window elapsed while they were away: the room is
  // dropped instead of being granted a fresh one.
  const back = mergeRoomsWithLinger(live.lingering, [], LINGER, LINGER, 0);
  expect(back.rooms).toEqual([]);

  // Away for only 5s: the window keeps running, 5s of it gone.
  const soon = mergeRoomsWithLinger(live.lingering, [], 5_000, LINGER, 0);
  expect(soon.rooms).toHaveLength(1);
  expect(soon.nextExpiryInMs).toBe(LINGER - 5_000);
});
