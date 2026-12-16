import type { MessageKind, StepStatus } from "./messages";

/**
 * One employee seated in a work-status room. Avatars travel as a path plus a
 * version (same convention as `Employee.avatar` / `avatarVersion`) so the
 * renderer can build an `imb-file:` URL and bust the image cache on re-upload.
 */
export interface WorkRoomMember {
  employeeId: number;
  name: string;
  avatar: string | null;
  avatarVersion: number | null;
  /** The employee is streaming an agent run in this room right now. */
  running: boolean;
  /**
   * Cron job whose own run session this member's work in the room belongs to:
   * the run in flight now, or — once it ended and the room lingers — the last
   * run they did here. `null` when that work was an ordinary conversation run,
   * which is also the answer for a member who never ran here. Clicking the
   * member opens the session of that work: the job's run session when this is
   * set, the `(employee, chat)` conversation session otherwise.
   */
  cronJobId: string | null;
  /**
   * *This employee is the room's orchestrator.* Seated at the assistant desk
   * instead of the meeting table. Always employee 0 (the assistant).
   */
  orchestrator: boolean;
}

/** One step of the room's progress screen — the same rows a `progress` card has. */
export interface WorkRoomStep {
  name: string;
  task: string;
  status: StepStatus;
  employeeId: number | null;
}

/** The room's progress screen: the group's latest `progress` card. */
export interface WorkRoomProgress {
  /** Message row the screen was built from (lets the UI link back to the card). */
  messageId: number;
  title: string;
  steps: WorkRoomStep[];
  /** UNIX timestamp in seconds. */
  at: number;
}

/** The last message one employee posted in the room while notifying others. */
export interface WorkRoomBubble {
  employeeId: number;
  messageId: number;
  kind: MessageKind;
  /** Message body, clamped for a bubble-sized label (see `MAX_BUBBLE_LENGTH`). */
  content: string;
  /** UNIX timestamp in seconds. */
  at: number;
}

/**
 * What a room stands for: a task group, or the boss's own conversation with one
 * employee (`chats.direct_employee_id`).
 *
 * The two behave differently in exactly three ways: a direct room never has a
 * progress card, its screen shows the conversation's newest message instead, and
 * only its employee sits in it (no orchestrator desk).
 */
export type WorkRoomKind = "group" | "direct";

/**
 * The newest message of a chat, as a direct room's screen shows it.
 *
 * A task group's screen is its progress card; a direct chat has no cards, so the
 * screen shows what the conversation is on right now.
 */
export interface WorkRoomLatest {
  messageId: number;
  /** Author, or `null` when the boss wrote it. */
  employeeId: number | null;
  kind: MessageKind;
  /** Body, clamped for a screen-sized label (see `MAX_BUBBLE_LENGTH`). */
  content: string;
  /** UNIX timestamp in seconds. */
  at: number;
}

/** One room of the work-status view: a task group, or an employee direct chat. */
export interface WorkRoom {
  /**
   * The chat the room stands for: the task group, or the direct chat (never the
   * root chat a progress card lives in).
   */
  chatId: number;
  kind: WorkRoomKind;
  /** The employee a direct room belongs to; `null` for a task group. */
  directEmployeeId: number | null;
  title: string;
  /**
   * The group's latest observed activity — its last message or the moment its most
   * recent run started, whichever is later.
   *
   * Reported, not ordered by: the board keeps a room where it first appeared
   * (`room-order.ts`), because an activity-driven order makes rooms jump while the
   * boss is looking at them.
   */
  lastActiveAt: number;
  members: WorkRoomMember[];
  /** `null` when the group has no progress card yet (always for a direct room). */
  progress: WorkRoomProgress | null;
  /** The chat's newest message: a direct room's screen. `null` for a group. */
  latestMessage: WorkRoomLatest | null;
  bubbles: WorkRoomBubble[];
}

/** Payload of `workStatus:rooms`. */
export interface WorkRoomsPayload {
  /**
   * Rooms by creation order, oldest first: the baseline the renderer's
   * first-appearance order starts from (a fresh window has no history to remember).
   */
  rooms: WorkRoom[];
  /** More in-progress task groups exist than were returned. */
  truncated: boolean;
  /**
   * Question cards the assistant is still waiting on, keyed by the task group they
   * report on (see `WorkRoomAsk`). Deliberately **not** part of a room: a wait lasts
   * longer than the room it is shown in, and the renderer keeps a finished room on
   * the board for a while (`linger.ts`), so the fact has to arrive with every
   * snapshot instead of riding on the room that may not be in it any more.
   */
  pendingAsks: WorkRoomAsk[];
}

/**
 * One unanswered question card: the assistant posted it and the boss has not
 * answered yet, so the room of `groupChatId` shows "waiting for the boss".
 */
export interface WorkRoomAsk {
  /** The task group this card reports on — the room the wait is shown in. */
  groupChatId: number;
  /** The chat the card lives in (usually the boss's chat): where a click lands. */
  chatId: number;
  /** The `ask` message to reveal. */
  messageId: number;
  /** UNIX timestamp in seconds. */
  at: number;
}

/**
 * Payload of the `workStatus:changed` push: "the snapshot you hold is stale".
 * It deliberately carries no room data — the renderer re-reads `rooms`, so the
 * push can be coalesced without losing anything.
 */
export interface WorkStatusChangedPayload {
  /** What triggered the refresh; informational (used for diagnostics only). */
  reason: "message" | "chat" | "activity";
}
