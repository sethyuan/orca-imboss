import { app, ipcMain } from "electron";
import { takePendingChatFocus } from "../pending-chat-focus";
import { registerApiServerHandlers } from "./api-server";
import { registerUpdaterHandlers } from "./updater";
import { registerWindowHandlers } from "./window";

/**
 * Channels that only make sense in the desktop shell and therefore stay in this
 * process in **both** modes: window controls, the app's own updater and the app
 * version the user is looking at.
 *
 * Split from `./index` on purpose — `./index` is the backend's channel table and
 * must never reach Electron, while these are Electron by definition
 * (`BrowserWindow`, `electron-updater`, `app.getVersion`).
 */
export function registerLocalHandlers(): void {
  registerWindowHandlers();
  registerUpdaterHandlers();
  registerAppInfoHandlers();
  // The local HTTP API server runs in this process in both modes (its listener
  // must be reachable from the mini-app iframe on this machine), so its controls
  // are local channels too.
  registerApiServerHandlers();
  registerPendingFocusHandler();
}

/**
 * One-shot pull of the chat a notification click asked for before the renderer
 * existed (cold launch from Notification Center). Local in both modes: the
 * click happened on this machine, so the pending id lives in this process.
 */
export function registerPendingFocusHandler(): void {
  ipcMain.handle("chats:takePendingFocus", () => takePendingChatFocus());
}

/**
 * The version of the app the user is looking at.
 *
 * Deliberately **local**, not remote: Settings › About reports the desktop shell
 * the window belongs to, while the backend's own version arrives through the gRPC
 * `Info` call.
 */
export function registerAppInfoHandlers(): void {
  ipcMain.handle("app:getVersion", () => app.getVersion());
}
