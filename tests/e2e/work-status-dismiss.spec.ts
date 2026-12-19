import { expect, test } from "@playwright/test";
import {
  applyDismissals,
  dismissRoom,
  type DismissedState,
} from "../../src/renderer/components/modules/work-status/dismissed";
import type { WorkRoom } from "../../src/shared/types/work_status";

/**
 * Closing a room by hand, asserted on the pure dismissal rule: it hides the
 * room until someone starts working in it again.
 *
 * Pure and state-in/state-out, so no renderer or clock is involved; the E2E in
 * `work-status.spec.ts` only proves the visible consequence (the plate's close
 * button hides the room and a new run brings it back).
 */

function room(chatId: number, running: number[]): WorkRoom {
  return {
    chatId,
    kind: "group",
    directEmployeeId: null,
    title: `Room ${chatId}`,
    lastActiveAt: 100,
    members: [1, 2, 3].map((employeeId) => ({
      employeeId,
      name: `Employee ${employeeId}`,
      avatar: null,
      avatarVersion: null,
      running: running.includes(employeeId),
      cronJobId: null,
      orchestrator: false,
    })),
    progress: null,
    latestMessage: null,
    bubbles: [],
  };
}

function apply(
  dismissals: DismissedState,
  snapshot: WorkRoom[],
): { dismissals: DismissedState; ids: number[] } {
  const result = applyDismissals(dismissals, snapshot);
  return {
    dismissals: result.dismissals,
    ids: result.rooms.map((entry) => entry.chatId),
  };
}

test("a closed idle room stays hidden until someone works in it again", () => {
  const closed = dismissRoom(new Map(), room(7, []));

  const idle = apply(closed, [room(7, [])]);
  expect(idle.ids).toEqual([]);
  expect(idle.dismissals.has(7)).toBe(true);

  // New work: the room comes back, even inside the linger window.
  const working = apply(idle.dismissals, [room(7, [2])]);
  expect(working.ids).toEqual([7]);
  expect(working.dismissals.size).toBe(0);
});

test("a closed running room stays hidden while that run continues and after it ends", () => {
  const closed = dismissRoom(new Map(), room(7, [1]));

  // The same run keeps going: still hidden.
  const still = apply(closed, [room(7, [1])]);
  expect(still.ids).toEqual([]);
  expect(still.dismissals.has(7)).toBe(true);

  // The run ended, the room lingers (idle): still hidden.
  const ended = apply(still.dismissals, [room(7, [])]);
  expect(ended.ids).toEqual([]);
  expect(ended.dismissals.has(7)).toBe(true);

  // A new run started: back, and the dismissal is forgotten.
  const again = apply(ended.dismissals, [room(7, [1])]);
  expect(again.ids).toEqual([7]);
  expect(again.dismissals.size).toBe(0);
});

test("a message or progress update never brings a closed room back", () => {
  const closed = dismissRoom(new Map(), room(7, [1]));
  // A snapshot of the same run (a new bubble / card changed the room, nobody
  // else started working): the room stays hidden.
  const updated = apply(closed, [
    { ...room(7, [1]), lastActiveAt: 999, title: "Room 7 (new card)" },
  ]);
  expect(updated.ids).toEqual([]);
  expect(updated.dismissals.has(7)).toBe(true);
});

test("another member starting while the dismissed run continues brings it back", () => {
  const closed = dismissRoom(new Map(), room(7, [1]));
  const added = apply(closed, [room(7, [1, 3])]);
  expect(added.ids).toEqual([7]);
  expect(added.dismissals.size).toBe(0);
});

test("a dismissed room that leaves the snapshot forgets its dismissal", () => {
  const closed = dismissRoom(new Map(), room(7, [1]));
  // The room left the board on its own (all its work ended and the window closed).
  const gone = apply(closed, []);
  expect(gone.ids).toEqual([]);
  expect(gone.dismissals.size).toBe(0);

  // A later room for that chat is a normal, visible room.
  const later = apply(gone.dismissals, [room(7, [1])]);
  expect(later.ids).toEqual([7]);
});

test("closing one room leaves the other rooms on the board", () => {
  const closed = dismissRoom(new Map(), room(7, [1]));
  const both = apply(closed, [room(7, [1]), room(9, [2])]);
  expect(both.ids).toEqual([9]);
  expect(both.dismissals.has(7)).toBe(true);
  expect(both.dismissals.has(9)).toBe(false);
});
