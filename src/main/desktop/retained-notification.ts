import { Notification } from "electron";

/**
 * Show one OS notification and keep its JS wrapper alive until the user is
 * done with it.
 *
 * Electron holds only a **weak** reference to a main-process `Notification`:
 * once the wrapper is garbage collected, its native delegate is cleared and the
 * `click` handler never runs again — on macOS a click still activates the app
 * (electron/electron#16922). That is the bug where clicking a notification
 * brings the app forward but stays on whatever page it was left on, so every
 * notification with a click action must go through here.
 *
 * A notification is released on `click`, `close` or `failed`, or when `show()`
 * throws synchronously. If no native terminal event ever arrives it stays until
 * the cap evicts the oldest (defensive only: entries are tiny).
 */
export interface RetainedNotificationOptions {
  title: string;
  body: string;
  /** Stable identifier; see `notification-chat-id.ts` for why chat ids live here. */
  id?: string;
}

const MAX_LIVE_NOTIFICATIONS = 64;
const liveNotifications = new Set<Notification>();

export function showRetainedNotification(
  options: RetainedNotificationOptions,
  onClick: () => void,
): void {
  const notification = new Notification(options);
  liveNotifications.add(notification);
  while (liveNotifications.size > MAX_LIVE_NOTIFICATIONS) {
    const oldest = liveNotifications.values().next().value;
    if (oldest === undefined) break;
    liveNotifications.delete(oldest);
  }
  const release = (): void => {
    liveNotifications.delete(notification);
  };
  notification.on("click", () => {
    try {
      onClick();
    } finally {
      release();
    }
  });
  notification.on("close", release);
  notification.on("failed", release);
  try {
    notification.show();
  } catch (error) {
    release();
    console.error(
      "[notification] failed to show:",
      error instanceof Error ? error.message : error,
    );
  }
}
