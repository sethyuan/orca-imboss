import { MAX_LINGERING_ROOMS } from "../../../../shared/constants/work-status";
import type { WorkRoom } from "../../../../shared/types/work_status";

/**
 * The board's own memory of the rooms it showed, and the "a room stays for a while
 * after the work ended" rule as one pure function.
 *
 * The real window now lives in the snapshot (`main/work-status-linger.ts`): keeping
 * a room there is what lets its content stay fresh after its run ended, which a
 * frozen copy here could never do (a direct chat's answer is written as its run
 * settles). This module is the fallback for the moments the snapshot has already
 * dropped a room — a main-process restart, or the module being hidden while a room's
 * window elapsed — so the board never makes a room vanish the instant it stopped
 * being worked in.
 *
 * A room that arrives **already idle** does not restart its window: its
 * `lastRunningAt` stays at the moment the board first saw it idle, so the snapshot's
 * window and this fallback expire together instead of adding up.
 *
 * Behaviour that follows from it:
 * - a run that starts inside the window keeps the room (its own window then
 *   restarts when that run ends);
 * - a lingering room is shown with every member **not** running (nobody works in
 *   it any more — the bubbles and rest animations must not claim otherwise);
 * - once the window is over the room is dropped, which is also what resets the
 *   bubble baseline: a group that comes back later is a fresh first presentation;
 * - at most `MAX_LINGERING_ROOMS` rooms linger at once (the window is half an hour),
 *   and the ones that ended longest ago are the ones dropped.
 *
 * This function decides *which* rooms are on the board, never their order: that is
 * `room-order.ts`, so a merge cannot move a room.
 */

export interface LingeringRoom {
  room: WorkRoom;
  /** When the room's work ended: the moment it was first seen *not* running. */
  lastRunningAt: number;
  /** Whether the previous merge still saw someone working in it. */
  running: boolean;
}

export interface LingerMerge {
  /**
   * What the board holds: running rooms first, then lingering ones. Order is not
   * the board's order — `room-order.ts` decides that.
   */
  rooms: WorkRoom[];
  /** State to carry into the next merge. */
  lingering: Map<number, LingeringRoom>;
  /**
   * How long until the next room expires (`null` when nothing is lingering), so
   * the caller can schedule exactly one timer instead of polling.
   */
  nextExpiryInMs: number | null;
}

/** A lingering room with nobody working in it any more. */
function staleCopy(room: WorkRoom): WorkRoom {
  return {
    ...room,
    members: room.members.map((member) =>
      member.running ? { ...member, running: false } : member,
    ),
  };
}

export function mergeRoomsWithLinger(
  previous: ReadonlyMap<number, LingeringRoom>,
  incoming: readonly WorkRoom[],
  now: number,
  lingerMs: number,
  /**
   * When the snapshot used here was actually read. Normally `now`; after the module
   * was hidden it stays at the last read *before* hiding, so the time spent hidden
   * counts against the window — a room whose window already elapsed while the user
   * was elsewhere is dropped instead of getting a fresh one.
   */
  snapshotAt: number = now,
): LingerMerge {
  const next = new Map<number, LingeringRoom>();
  const running = new Map<number, WorkRoom>();

  for (const room of incoming) {
    running.set(room.chatId, room);
    const working = room.members.some((member) => member.running);
    next.set(room.chatId, {
      room,
      lastRunningAt: working
        ? snapshotAt
        : (previous.get(room.chatId)?.lastRunningAt ?? snapshotAt),
      running: working,
    });
  }

  const stale: LingeringRoom[] = [];
  for (const [chatId, entry] of previous) {
    if (running.has(chatId)) continue;
    // Not in the snapshot any more: nobody works here. The window is measured from
    // the moment the work *ended* — i.e. the first merge that no longer saw the
    // room running — so a run that started inside the window gets its own full
    // window after it settles.
    const ended = entry.running
      ? { room: entry.room, lastRunningAt: snapshotAt, running: false }
      : entry;
    if (now - ended.lastRunningAt >= lingerMs) continue;
    stale.push(ended);
  }
  // The window is long enough for finished groups to pile up, so the lingering set is
  // capped: the ones idle longest go first (`chatId` only to make ties stable).
  stale.sort(
    (a, b) =>
      b.lastRunningAt - a.lastRunningAt || a.room.chatId - b.room.chatId,
  );
  const kept = stale.slice(0, MAX_LINGERING_ROOMS);

  const rooms: WorkRoom[] = [...incoming];
  let nextExpiryInMs: number | null = null;
  for (const entry of kept) {
    rooms.push(staleCopy(entry.room));
    next.set(entry.room.chatId, entry);
    const remaining = lingerMs - (now - entry.lastRunningAt);
    nextExpiryInMs =
      nextExpiryInMs === null ? remaining : Math.min(nextExpiryInMs, remaining);
  }

  return { rooms, lingering: next, nextExpiryInMs };
}
