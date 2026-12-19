import type { Message } from "@shared/types";
import { speechTextForMessage } from "@shared/tts-text";

/**
 * The spoken text of a message when its row offers "Read this message", or
 * `null` when it does not.
 *
 * Rules mirror `markdownCopySource` on purpose: every chat view that renders
 * the row offers manual reading (root chat, task group and session transcript),
 * and only kinds that produce spoken text (`report` / `text` / `ask`) qualify.
 * Deliberately independent of whether automatic reading is on, the chat's mute
 * flag or who sent it: the boss clicking the button is explicit consent.
 */
export function speechSource(message: Message): string | null {
  if (typeof message.content !== "string") return null;
  return speechTextForMessage(message.kind, message.content);
}
