import { BrowserWindow, Notification } from "electron";
import { getMainWindow, showMainWindow } from "../main-window";
import type { OsNotification, OsNotifier } from "../platform";
import { chatNotificationId } from "./notification-chat-id";
import { showRetainedNotification } from "./retained-notification";

/**
 * Desktop OS notifications — the host half of `notifyAlert`.
 *
 * Policy (kept from the original inline implementation):
 * - only notify when the app is not genuinely in the foreground (a focused main
 *   window means the user is already looking at the conversation),
 * - never notify when the platform cannot show notifications,
 * - a click brings the window back (whatever state it is in) and jumps to the
 *   chat. The notification is retained by `showRetainedNotification` until then:
 *   Electron only weakly references it, and a collected wrapper silently drops
 *   the click handler (see that module).
 *
 * The chat id also travels in the notification `id`, so a click that *launches*
 * the app (after it was quit) can still land on the chat — see
 * `notification-chat-id.ts`.
 *
 * On Windows / Linux a notification only exists while the app keeps a window, so
 * the "no window at all" case stays silent too — same as before.
 */
export const desktopOsNotifier: OsNotifier = {
  notify(notification: OsNotification): void {
    const target = getMainWindow();
    const focused = BrowserWindow.getFocusedWindow();
    if (target && focused && focused === target) return;
    if (!target || !Notification.isSupported()) return;

    showRetainedNotification(
      {
        id: chatNotificationId(notification.chatId),
        title: notification.title,
        body: notification.body,
      },
      () => {
        // The window may be hidden (or minimized) when the notification is
        // clicked: `showMainWindow()` covers every state, plain `show()` does not.
        showMainWindow();
        getMainWindow()?.webContents.send("chat:focus", notification.chatId);
      },
    );
  },
};
