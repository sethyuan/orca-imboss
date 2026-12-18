import type { Message } from "@shared/types";
import { speechTextForMessage } from "@shared/tts-text";

/**
 * The spoken text of a message when its row offers "Read this message", or
 * `null` when it does not.
 *
 * Rules mirror `markdownCopySource` on purpose: interactive (root) chat only —
 * the read-only task-group mirror offers no actions — and only kinds that
 * produce spoken text (`report` / `text` / `ask`). Deliberately independent of
 * whether automatic reading is on, the chat's mute flag or who sent it: the boss
 * clicking the button is explicit consent.
 */
export function speechSource(
  message: Message,
  readonly: boolean,
): string | null {
  if (readonly) return null;
  if (typeof message.content !== "string") return null;
  return speechTextForMessage(message.kind, message.content);
}
