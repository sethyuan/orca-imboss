import { ASSISTANT_ID } from "@shared/constants/employees";
import {
  MAX_BUBBLE_LENGTH,
  MAX_DIRECT_ROOMS,
  MAX_ROOM_BUBBLES,
  MAX_ROOM_MEMBERS,
  MAX_ROOM_STEPS,
  MAX_WORK_ROOMS,
} from "@shared/constants/work-status";
import type {
  WorkRoom,
  WorkRoomAsk,
  WorkRoomBubble,
  WorkRoomKind,
  WorkRoomLatest,
  WorkRoomMember,
  WorkRoomsPayload,
} from "@shared/types";
import { listRunningSessions } from "./agent/session-queue";
import * as dbEmployees from "./db/employees";
import { parseAskQuestionText } from "./db/message-payload";
import {
  listLatestMessageByChat,
  listLatestNotifyBySender,
  listLatestProgressByGroup,
  listPendingAsks,
  listRoomChatCandidates,
  type RoomAskRow,
  type RoomBubbleRow,
  type RoomChatRow,
  type RoomLatestRow,
} from "./db/work-status";
import {
  recentlyWorkedChatIds,
  rememberWorkedRuns,
  rememberedCronJobOf,
  type WorkedRun,
} from "./work-status-linger";
import {
  assistantCronJobByRoot,
  assistantGroupByRoot,
  type RunningSessionRef,
} from "./work-status-runs";

/**
 * Snapshot behind the work-status (3D room) view.
 *
 * Composition only: the rooms (task groups and the boss's direct chats with an
 * employee), their progress cards, their message content come from `db/work-status`,
 * the roster from the employee store, and "who is working right now" from the
 * session queue. Keeping the live half here (and not in `db/`) is what stops the
 * data layer from importing the agent layer.
 *
 * A chat is *in progress* — and therefore gets a room — **only while someone is
 * actually working in it** (a live agent run). The progress card is no longer a
 * criterion: it still feeds the room's screen, but a card with open steps and no
 * run means "nobody is on this now", which is exactly the board's point. The one
 * addition is the orchestrator: the assistant never runs *inside* a task group, it
 * runs in the root chat that spawned it — so the group its run *is about* (the group
 * whose message woke it) counts as working too. Its orchestration never stands for
 * that root's other groups: a wake from one group puts that group on the board, not
 * every sibling (see `work-status-runs.ts`).
 *
 * A **direct chat** (`chats.direct_employee_id`) is a room of its own kind: the
 * employee the boss talks to runs *in* that chat, so its own run is the only thing
 * that puts it on the board. It has no progress card (only the assistant posts
 * those) and no notifying messages (its employee answers in its final text), so its
 * screen and bubble come from the conversation's newest message instead.
 *
 * The candidate selection therefore starts from the live runs: idle chats are
 * never even fetched, so a long history cannot crowd a working room out of the
 * bounded payload (see `listRoomChatCandidates`).
 */

/**
 * Live streaming sessions, indexed as `chatId → employeeId → cronJobId` (`null`
 * for a conversation run). Read once per snapshot so a session that starts
 * between two rooms cannot be seen twice.
 *
 * The same employee can be streaming both a conversation run and a cron job's
 * run in one chat: the conversation run is what their click opens then, so a
 * `null` wins over a cron job id.
 */
function readRunningByChat(
  running: readonly RunningSessionRef[],
): Map<number, Map<number, string | null>> {
  const byChat = new Map<number, Map<number, string | null>>();
  for (const session of running) {
    let byEmployee = byChat.get(session.chatId);
    if (!byEmployee) {
      byEmployee = new Map<number, string | null>();
      byChat.set(session.chatId, byEmployee);
    }
    const previous = byEmployee.get(session.employeeId);
    byEmployee.set(
      session.employeeId,
      previous === null ? null : (session.cronJobId ?? null),
    );
  }
  return byChat;
}

/**
 * The cron job a member's click opens the run session of: the run in flight
 * (`null` = the conversation session), or — once it ended — what they last ran
 * in this room while its window is open.
 */
function memberCronJob(
  chatId: number,
  employeeId: number,
  running: Map<number, string | null> | undefined,
): string | null {
  const current = running?.get(employeeId);
  if (current !== undefined) return current;
  return rememberedCronJobOf(chatId, employeeId) ?? null;
}

/** One-line bubble label: whitespace collapsed, then clamped by the constant. */
function bubbleLabel(content: string): string {
  // Newlines are kept: the bubble body is rendered as Markdown (the CSS clamps it
  // to two lines visually), and collapsing whitespace turns a table or a code
  // block into one broken line before the parser ever sees it.
  const body = content.replace(/\r\n/gu, "\n").trim();
  if (body.length <= MAX_BUBBLE_LENGTH) return body;
  const head = Array.from(body).slice(0, MAX_BUBBLE_LENGTH).join("");
  // Markdown blocks are paragraph-delimited, so cutting at a blank line keeps the
  // paragraphs before it whole (a table or code block that starts earlier still
  // renders). Only when there is no such break in range do we fall back to a
  // line, a sentence or a word boundary — never mid-token.
  const boundary = Math.max(
    head.lastIndexOf("\n\n"),
    head.lastIndexOf("\n"),
    head.lastIndexOf("。"),
    head.lastIndexOf(". "),
    head.lastIndexOf(" "),
  );
  const cut =
    boundary > MAX_BUBBLE_LENGTH * 0.5 ? head.slice(0, boundary) : head;
  return `${cut.trimEnd()}…`;
}

interface EmployeeLookup {
  name: string;
  avatar: string | null;
  avatarVersion: number | null;
  disabled: boolean;
}

function toMembers(
  chat: RoomChatRow,
  running: Map<number, string | null> | undefined,
  assistantRunning: boolean,
  assistantCronJobId: string | null,
  employees: Map<number, EmployeeLookup>,
): WorkRoomMember[] {
  const directEmployeeId = chat.directEmployeeId;
  if (directEmployeeId !== null) {
    // One-to-one: that employee alone, and no orchestrator — the assistant has no
    // role in a direct chat (it never runs there, see `chats:createDirect`).
    const employee = employees.get(directEmployeeId);
    if (!employee || employee.disabled) return [];
    return [
      {
        employeeId: directEmployeeId,
        name: employee.name,
        avatar: employee.avatar,
        avatarVersion: employee.avatarVersion,
        running: running?.has(directEmployeeId) === true,
        cronJobId: memberCronJob(chat.chatId, directEmployeeId, running),
        orchestrator: false,
      },
    ];
  }

  const participants = chat.participants;
  const members: WorkRoomMember[] = [];
  for (const employeeId of participants) {
    const employee = employees.get(employeeId);
    if (!employee || employee.disabled) continue;
    const orchestrator = employeeId === ASSISTANT_ID;
    members.push({
      employeeId,
      name: employee.name,
      avatar: employee.avatar,
      avatarVersion: employee.avatarVersion,
      // The assistant never runs *inside* a task group: it orchestrates from its
      // own session in the root chat that spawned the group.
      running: orchestrator
        ? assistantRunning
        : running?.has(employeeId) === true,
      cronJobId: orchestrator
        ? assistantRunning
          ? assistantCronJobId
          : (rememberedCronJobOf(chat.chatId, ASSISTANT_ID) ?? null)
        : memberCronJob(chat.chatId, employeeId, running),
      orchestrator,
    });
    if (members.length >= MAX_ROOM_MEMBERS) break;
  }
  // The orchestrator is the room's anchor (its desk defines the layout), so it
  // must never be the member that the cap drops.
  if (!members.some((member) => member.orchestrator)) {
    const assistant = employees.get(ASSISTANT_ID);
    if (assistant) {
      members.unshift({
        employeeId: ASSISTANT_ID,
        name: assistant.name,
        avatar: assistant.avatar,
        avatarVersion: assistant.avatarVersion,
        running: assistantRunning,
        cronJobId: assistantRunning
          ? assistantCronJobId
          : (rememberedCronJobOf(chat.chatId, ASSISTANT_ID) ?? null),
        orchestrator: true,
      });
    }
  }
  return members;
}

function toBubbles(rows: RoomBubbleRow[]): WorkRoomBubble[] {
  const bubbles: WorkRoomBubble[] = [];
  for (const row of rows) {
    if (bubbles.length >= MAX_ROOM_BUBBLES) break;
    // Same rule as `toLatest`: a whitespace-only body speaks no bubble.
    const content = bubbleLabel(row.content);
    if (content.length === 0) continue;
    bubbles.push({
      employeeId: row.employeeId,
      messageId: row.messageId,
      kind: row.kind,
      content,
      at: row.at,
    });
  }
  return bubbles;
}

/** The cards the assistant is still waiting on, as the payload carries them. */
function toPendingAsks(rows: RoomAskRow[]): WorkRoomAsk[] {
  return rows.map((row) => ({
    groupChatId: row.groupChatId,
    chatId: row.chatId,
    messageId: row.messageId,
    at: row.at,
  }));
}

/**
 * What a direct room shows for its newest message.
 *
 * A question card's body is the question-set JSON, so the card is reduced to the
 * question it asks — the screen and the bubble show sentences, and an employee's
 * card is the employee talking (`db/work-status.listPendingAsks` marks that
 * same card as the room's wait).
 */
function toLatest(row: RoomLatestRow | undefined): WorkRoomLatest | null {
  if (row === undefined) return null;
  const content =
    row.kind === "ask"
      ? (parseAskQuestionText(row.content) ?? "")
      : row.content;
  if (content.trim().length === 0) return null;
  return {
    messageId: row.messageId,
    employeeId: row.employeeId,
    kind: row.kind,
    content: bubbleLabel(content),
    at: row.at,
  };
}

/**
 * A direct room's bubble: the employee's own newest message, when that is the
 * newest message of the conversation.
 *
 * A direct chat has no notifying messages (its employee answers in its final text,
 * see `session-queue.recordDirectChatReply`), so this is what makes its turn show up
 * as a bubble like a task group's report does.
 *
 * A **question card** is that room's *wait*, not its news: the board already shows
 * "waiting for the boss" (and that bubble is the way to the card), so repeating the
 * question as a message bubble would cover the actionable one for its lifetime.
 */
function directBubbles(
  directEmployeeId: number,
  latestMessage: WorkRoomLatest | null,
): WorkRoomBubble[] {
  if (latestMessage === null || latestMessage.employeeId !== directEmployeeId) {
    return [];
  }
  if (latestMessage.kind === "ask") return [];
  return [
    {
      employeeId: directEmployeeId,
      messageId: latestMessage.messageId,
      kind: latestMessage.kind,
      content: latestMessage.content,
      at: latestMessage.at,
    },
  ];
}

/**
 * Build the full snapshot.
 *
 * A room is on it while someone works in its chat **and** for `ROOM_LINGER_MS`
 * after the last run there ended (`work-status-linger.ts`): the window has to be on
 * this side, because a run's own output can be written as it settles — a direct
 * chat's answer is — and a snapshot that had already dropped the room could never
 * show it.
 *
 * `truncated` is true only when rooms did not fit — a board that says "most recent
 * only" while showing nothing must never happen.
 *
 * `running` and `now` are parameters (defaulting to the live session queue and the
 * clock) so the rules above can be exercised without a model provider: the snapshot
 * is a pure function of the database, the set of live runs and the time.
 */
export function readWorkRooms(
  running: readonly RunningSessionRef[] = listRunningSessions(),
  now: number = Date.now(),
): WorkRoomsPayload {
  const progressByGroup = listLatestProgressByGroup();
  const runningByChat = readRunningByChat(running);
  // Root chat → the group its assistant run is about. Nothing else makes the
  // assistant's orchestration count as work in a group (see `work-status-runs.ts`).
  const assistantGroups = assistantGroupByRoot(running);
  // Root chat → the cron job that assistant run is a tick of (`null` for any
  // other run), so the room's orchestrator opens the job's own run session.
  const assistantCronByRoot = assistantCronJobByRoot(running);

  // A live run can be in a group (an employee), in a direct chat (its employee), or
  // in a root chat (the assistant).
  const runningChatIds = [...runningByChat.keys()];
  // Rooms whose window is still open are candidates too — even though nobody works
  // in them any more, their content may have changed as their run ended.
  const lingeringChatIds = new Set(recentlyWorkedChatIds(now));
  const chats = listRoomChatCandidates(
    [...new Set([...runningChatIds, ...lingeringChatIds])],
    runningChatIds,
  );

  const bubblesByGroup = new Map<number, RoomBubbleRow[]>();
  for (const row of listLatestNotifyBySender(
    chats.map((chat) => chat.chatId),
  )) {
    const list = bubblesByGroup.get(row.chatId) ?? [];
    list.push(row);
    bubblesByGroup.set(row.chatId, list);
  }

  const latestByChat = new Map(
    listLatestMessageByChat(
      chats
        .filter((chat) => chat.directEmployeeId !== null)
        .map((chat) => chat.chatId),
    ).map((row) => [row.chatId, row] as const),
  );

  const employees = new Map(
    dbEmployees
      .listEmployees()
      .map((employee) => [employee.id, employee] as const),
  );

  const rooms: WorkRoom[] = [];
  const workedRuns: WorkedRun[] = [];
  for (const chat of chats) {
    const directEmployeeId = chat.directEmployeeId;
    const kind: WorkRoomKind = directEmployeeId === null ? "group" : "direct";
    const running = runningByChat.get(chat.chatId);
    // A direct chat's employee runs *in* the chat, so nothing else can stand for it.
    const assistantRunning =
      kind === "group" &&
      chat.fromChatId !== null &&
      assistantGroups.get(chat.fromChatId) === chat.chatId;
    const assistantCronJobId = assistantRunning
      ? (assistantCronByRoot.get(chat.fromChatId ?? -1) ?? null)
      : null;
    // Nobody working → not in progress, whatever the card says. A room whose window
    // is still open keeps its place with nobody running in it (see
    // `work-status-linger.ts`), which is also how a finished run's own output still
    // reaches its screen.
    const anyoneRunning = (running?.size ?? 0) > 0 || assistantRunning;
    if (!anyoneRunning && !lingeringChatIds.has(chat.chatId)) continue;

    const members = toMembers(
      chat,
      running,
      assistantRunning,
      assistantCronJobId,
      employees,
    );
    // A direct room whose employee is gone (deleted or disabled) has nobody to show:
    // an empty room would claim the boss is talking to someone.
    if (kind === "direct" && members.length === 0) continue;

    // This room's window is open (again), and the runs that worked in it are
    // what a click on the member opens while the room lingers.
    if (running) {
      for (const [employeeId, cronJobId] of running) {
        workedRuns.push({ chatId: chat.chatId, employeeId, cronJobId });
      }
    }
    if (assistantRunning) {
      workedRuns.push({
        chatId: chat.chatId,
        employeeId: ASSISTANT_ID,
        cronJobId: assistantCronJobId,
      });
    }

    const latestMessage =
      kind === "direct" ? toLatest(latestByChat.get(chat.chatId)) : null;
    const progressRow = progressByGroup.get(chat.chatId) ?? null;
    const bubbles =
      directEmployeeId === null
        ? toBubbles(bubblesByGroup.get(chat.chatId) ?? [])
        : directBubbles(directEmployeeId, latestMessage);
    // "Recently active" is still reported, but it no longer decides the order: the
    // board keeps each room where it first appeared (`room-order.ts`), and the snapshot
    // is creation-ordered so a fresh window starts out old-to-new.
    const lastBubbleAt = bubbles.reduce(
      (latest, bubble) => Math.max(latest, bubble.at),
      0,
    );
    rooms.push({
      chatId: chat.chatId,
      kind,
      directEmployeeId,
      // A direct chat is untitled until its first message names it, and a room with no
      // name reads as a bug: fall back to the employee the boss is talking to.
      title:
        directEmployeeId === null
          ? chat.title
          : chat.title.trim() || (employees.get(directEmployeeId)?.name ?? ""),
      lastActiveAt: Math.max(
        chat.lastMessageAt,
        lastBubbleAt,
        latestMessage?.at ?? 0,
      ),
      members,
      progress:
        progressRow === null
          ? null
          : {
              messageId: progressRow.messageId,
              title: progressRow.title,
              steps: progressRow.steps.slice(0, MAX_ROOM_STEPS),
              at: progressRow.at,
            },
      latestMessage,
      bubbles,
    });
  }

  // Windows opened this round are remembered for the next one (a chat that is worked
  // in again restarts its own window), with what each member last ran in it.
  rememberWorkedRuns(workedRuns, now);

  // Each kind is capped on its own, and a room someone works in outranks a room whose
  // work already ended — the cap must never drop the live room in favour of a finished
  // one, and among equals the newest is kept. A burst of direct chats must not crowd
  // the task groups out either. Whatever a cap drops is reported as `truncated`.
  const capOrder = (a: WorkRoom, b: WorkRoom): number => {
    const liveA = a.members.some((member) => member.running) ? 1 : 0;
    const liveB = b.members.some((member) => member.running) ? 1 : 0;
    return liveB - liveA || b.chatId - a.chatId;
  };
  const groups = rooms.filter((room) => room.kind === "group").sort(capOrder);
  const directs = rooms.filter((room) => room.kind === "direct").sort(capOrder);
  const kept = [
    ...groups.slice(0, MAX_WORK_ROOMS),
    ...directs.slice(0, MAX_DIRECT_ROOMS),
  ];
  // Back to the creation-ordered baseline the renderer's first-appearance order
  // starts from.
  kept.sort((a, b) => a.chatId - b.chatId);
  return {
    rooms: kept,
    truncated: kept.length < rooms.length,
    pendingAsks: toPendingAsks(listPendingAsks()),
  };
}
