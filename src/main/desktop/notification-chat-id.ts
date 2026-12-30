/**
 * Notification identifiers that name the chat a notification belongs to.
 *
 * macOS hands the clicked notification's identifier back to a **newly launched**
 * app (`app.on("ready")` → `launchInfo`), so encoding the chat id in the
 * notification `id` is what lets a cold launch (the app was quit, the click
 * relaunches it) land on that chat. Windows uses the same value as the toast
 * tag; the live-app click path sends `chat:focus` directly either way.
 */
const PREFIX = "imboss:chat:";

export function chatNotificationId(chatId: number): string {
  return `${PREFIX}${chatId}`;
}

/** Chat id encoded by a notification identifier, or `null` for anything else. */
export function chatIdFromNotificationId(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.startsWith(PREFIX)) return null;
  const tail = raw.slice(PREFIX.length);
  if (!/^[0-9]+$/.test(tail)) return null;
  const chatId = Number(tail);
  return Number.isSafeInteger(chatId) && chatId > 0 ? chatId : null;
}
