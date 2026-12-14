import { t } from "@shared/l10n";
import type { WorkRoom, WorkRoomAsk } from "@shared/types";
import { cls } from "reactutils";
import { appStore } from "../../../app-store";
import { EmployeeAvatar } from "../../employee-avatar";
import { Markdown } from "../../markdown";
import { useMentionResolver } from "../../markdown/use-mention";
import { ProgressCard } from "../chat/progress-card";

/**
 * The 2D board: the whole work-status view as cards, with no WebGL at all.
 *
 * This is not only a safety net for machines without a usable GPU — it is also
 * the shape the E2E suite can assert on (a hidden window has no reliable WebGL),
 * and the shape a screen reader can read. It therefore has to carry the same
 * information as the rooms: which chats are in progress (a task group or a direct
 * chat), who is working, what the wall screen says, and who last woke whom.
 */

export interface RoomBoardProps {
  rooms: WorkRoom[];
  /** Unanswered question cards by task group (the room shows the wait). */
  pendingAskByGroup: ReadonlyMap<number, WorkRoomAsk>;
}

export function RoomBoard({
  rooms,
  pendingAskByGroup,
}: RoomBoardProps): React.JSX.Element {
  return (
    <div className="imb-ws-board">
      {rooms.map((room) => (
        <RoomCard
          key={room.chatId}
          room={room}
          asked={pendingAskByGroup.get(room.chatId) ?? null}
        />
      ))}
    </div>
  );
}

/** The author of a direct room's newest message (the boss writes as "You"). */
function latestAuthor(room: WorkRoom): string {
  const latest = room.latestMessage;
  if (latest === null) return "";
  if (latest.employeeId === null) return t("You");
  return (
    room.members.find((member) => member.employeeId === latest.employeeId)
      ?.name ?? ""
  );
}

function RoomCard({
  room,
  asked,
}: {
  room: WorkRoom;
  asked: WorkRoomAsk | null;
}): React.JSX.Element {
  const working = room.members.filter((member) => member.running).length;
  const bubbles = new Map(
    room.bubbles.map((bubble) => [bubble.employeeId, bubble] as const),
  );
  // Same rendering as a thread bubble: Markdown with `@id` mentions resolved.
  const { resolveMention } = useMentionResolver(room.chatId, false);

  return (
    <article className="imb-ws-card" data-room={room.chatId}>
      <header className="imb-ws-card-head">
        {room.kind === "direct" ? (
          <span className="imb-ws-card-kind">{t("Direct chat")}</span>
        ) : null}
        <button
          type="button"
          className="imb-ws-card-title"
          onClick={() => {
            void appStore.openChatById(room.chatId);
          }}
        >
          {room.title}
        </button>
        <span className="imb-ws-card-state">
          {working > 0
            ? t("${count} working").replace("${count}", String(working))
            : t("Idle")}
        </span>
      </header>

      <div className="imb-ws-card-roster">
        {room.members.map((member) => {
          const bubble = bubbles.get(member.employeeId);
          return (
            <div
              key={member.employeeId}
              className={cls(
                "imb-ws-card-person",
                member.running && "imb-is-working",
                member.orchestrator && asked !== null && "imb-is-waiting",
              )}
            >
              <EmployeeAvatar employeeId={member.employeeId} size={22} />
              <span className="imb-ws-card-name">{member.name}</span>
              <span className="imb-ws-card-task">
                {bubble !== undefined ? (
                  <Markdown
                    content={bubble.content}
                    inline
                    resolveMention={resolveMention}
                  />
                ) : member.running ? (
                  t("Working…")
                ) : member.orchestrator && asked !== null ? (
                  t("Waiting for the boss to decide…")
                ) : (
                  ""
                )}
              </span>
            </div>
          );
        })}
      </div>

      {room.kind === "direct" ? (
        // A direct chat has no progress card: its body is the newest message, the
        // same thing its room's wall screen shows.
        <div className="imb-ws-card-latest">
          {room.latestMessage === null ? (
            t("No message yet")
          ) : (
            <>
              <span className="imb-ws-card-latest-author">
                {latestAuthor(room)}
              </span>
              <Markdown
                content={room.latestMessage.content}
                inline
                resolveMention={resolveMention}
              />
            </>
          )}
        </div>
      ) : room.progress !== null ? (
        <ProgressCard
          title={room.progress.title}
          steps={room.progress.steps}
          groupChatId={room.chatId}
          showHalt={false}
          showTime={false}
        />
      ) : (
        <div className="imb-ws-card-empty">{t("No progress yet")}</div>
      )}
    </article>
  );
}
