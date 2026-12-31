// Setting keys
export const SettingKeys = {
  Locale: "app.locale",
  DefaultModel: "agent.defaultModel",
  /**
   * `"<provider>/<modelId>"` of the model that generates chat images (empty =
   * not configured, and `imb_generate_image` then reports that clearly).
   */
  ImageModel: "agent.imageModel",
  DefaultThinkingLevel: "agent.defaultThinkingLevel",
  UserEnv: "agent.userEnv",
  /**
   * Whether sessions get the "Accumulating Skills" prompt block: `"on"` (also
   * the absent default) or `"off"`. Off only stops the prompt injection —
   * existing `a-` skills stay usable and assignable. See
   * `src/shared/constants/skills.ts` and `src/main/agent/auto-skill.ts`.
   */
  AutoSkill: "agent.autoSkill",
  WorkDir: "agent.workdir",
  /** Shortlisted projects (folder + tags) applied from the attach menu. */
  CommonProjects: "app.commonProjects",
  /**
   * Automatic deletion of old conversations: one of the
   * `CHAT_RETENTION_OPTIONS` values, empty/absent = off. See
   * `src/shared/constants/chat-retention.ts` and `src/main/chat-retention.ts`.
   */
  OldChatRetention: "app.oldChatRetention",
  /** Outbound HTTP(S) proxy URL for model/provider traffic (empty = direct). */
  HttpProxy: "network.httpProxy",
  /**
   * Read-aloud configuration, stored as JSON (`TtsConfig` in
   * `shared/types/tts.ts`). The API key lives in `tts.json`, never here.
   */
  TtsConfig: "app.tts.config",
  /**
   * In-app notification sound: one of the `NOTIFICATION_SOUND_OPTIONS` ids,
   * `NOTIFICATION_SOUND_OFF`, or absent (= the default sound). See
   * `src/shared/constants/notification-sound.ts` and `renderer/sound.ts`.
   */
  NotificationSound: "ui.notificationSound",
  ThemeMode: "ui.theme.mode",
  ThemeColor: "ui.theme.color",
  Module: "ui.module",
  WindowState: "ui.window",
  /** Folder id of the last opened mini app (restored on next launch). */
  MiniAppActive: "ui.miniAppActive",
  /**
   * Global accelerator that shows / hides the main window. A missing row means
   * "never configured" (the platform default applies); an empty string means
   * the user turned the shortcut off. See `src/shared/shortcut.ts`.
   */
  WindowShortcut: "app.windowShortcut",
  UpdateNotifiedVersion: "app.updateNotifiedVersion",
};
