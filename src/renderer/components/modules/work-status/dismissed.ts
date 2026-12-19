import type { WorkRoom } from "../../../../shared/types/work_status";

/**
 * Rooms the boss closed by hand from the board, hidden until new work starts in
 * them.
 *
 * Renderer-only and in-memory on purpose: this is a presentation preference for
 * the window, not data. The main process keeps its own linger window in memory
 * too (`main/work-status-linger.ts`), so after a restart only rooms someone is
 * working in right now remain anyway — there is nothing a persisted dismissal
 * would still be hiding.
 *
 * Semantics — a dismissal suppresses the room's *current appearance* only:
 *
 * - the room disappears at once and stays hidden while the runs it was closed
 *   with continue, and through the linger window after they end (a message or
 *   progress update never brings it back);
 * - **new work** brings it back: a member who was not running when it was closed
 *   starts running, or (once the dismissed runs were seen idle) any run starts —
 *   even inside the linger window;
 * - a room closed while nobody was working (lingering) reappears as soon as
 *   someone starts working in it again;
 * - once the snapshot no longer carries the room (it left the board on its own)
 *   the dismissal is forgotten, so a later room for that chat is a normal one.
 *
 * Pure and state-in/state-out, like `linger.ts` and `room-order.ts`, so the rule
 * can be asserted without a renderer; the caller owns the state across snapshots
 * (`use-work-rooms.ts`).
 */

export interface DismissedRoom {
  /** Members that were running in the room at the moment it was closed. */
  running: number[];
  /** Whether the room has been seen idle since it was closed. */
  idle: boolean;
}

export type DismissedState = ReadonlyMap<number, DismissedRoom>;

export interface DismissedApply {
  /** State to pass to the next call. */
  dismissals: DismissedState;
  /** The snapshot's rooms with the still-dismissed ones removed. */
  rooms: WorkRoom[];
}

function runningIds(room: WorkRoom): number[] {
  return room.members
    .filter((member) => member.running)
    .map((member) => member.employeeId);
}

/** Close one room: hide it until new work starts in it. */
export function dismissRoom(
  previous: DismissedState,
  room: WorkRoom,
): DismissedState {
  const running = runningIds(room);
  const next = new Map(previous);
  next.set(room.chatId, { running, idle: running.length === 0 });
  return next;
}

/**
 * Reconcile the dismissals with a fresh snapshot and return the rooms the board
 * may show.
 */
export function applyDismissals(
  previous: DismissedState,
  snapshotRooms: readonly WorkRoom[],
): DismissedApply {
  if (previous.size === 0) {
    return { dismissals: previous, rooms: [...snapshotRooms] };
  }
  const byId = new Map(
    snapshotRooms.map((room) => [room.chatId, room] as const),
  );
  const dismissals = new Map<number, DismissedRoom>();
  for (const [chatId, entry] of previous) {
    const room = byId.get(chatId);
    // The room left the board on its own (its runs ended and the window closed):
    // the dismissal has nothing left to hide.
    if (room === undefined) continue;
    const running = runningIds(room);
    const newMember = running.some((id) => !entry.running.includes(id));
    const workStarted = entry.idle && running.length > 0;
    if (newMember || workStarted) continue;
    dismissals.set(chatId, {
      running: entry.running,
      idle: entry.idle || running.length === 0,
    });
  }
  return {
    dismissals,
    rooms: snapshotRooms.filter((room) => !dismissals.has(room.chatId)),
  };
}
