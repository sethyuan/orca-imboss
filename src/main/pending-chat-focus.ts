/**
 * The chat a notification click asked the app to open before the renderer
 * existed.
 *
 * A cold launch from Notification Center (macOS starts a fresh process and hands
 * the clicked notification's response to `app.on("ready")`) has no renderer to
 * send `chat:focus` to yet. The chat id is parked here and the renderer pulls it
 * once during `initAppStore` through the local `chats:takePendingFocus` channel
 * — a pull instead of a push, so there is no race with listener registration.
 */
let pendingChatId: number | null = null;

export function setPendingChatFocus(chatId: number): void {
  if (!Number.isSafeInteger(chatId) || chatId <= 0) return;
  pendingChatId = chatId;
}

/** Read and clear the pending chat (`null` when there is none). */
export function takePendingChatFocus(): number | null {
  const chatId = pendingChatId;
  pendingChatId = null;
  return chatId;
}
