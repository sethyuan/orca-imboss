/**
 * The in-app notification sounds the boss can choose from
 * (`SettingKeys.NotificationSound`).
 *
 * The stored value is one of these ids, `NOTIFICATION_SOUND_OFF`, or absent
 * (absent = the default, which is the sound the app always had). The audio
 * files themselves live in `renderer/assets/` and are mapped to ids in
 * `renderer/sound.ts` — the single place that plays them.
 */
export interface NotificationSoundOption {
  id: string;
  /** Translation key of the name shown in the picker. */
  labelKey: string;
}

export const NOTIFICATION_SOUND_OFF = "off";
export const DEFAULT_NOTIFICATION_SOUND = "classic";

export const NOTIFICATION_SOUND_OPTIONS: readonly NotificationSoundOption[] = [
  { id: "classic", labelKey: "Classic" },
  { id: "bell", labelKey: "Soft Bell" },
  { id: "chime", labelKey: "Chime" },
  { id: "pop", labelKey: "Bubble Pop" },
  { id: "knock", labelKey: "Woodblock" },
  { id: "pulse", labelKey: "Double Pulse" },
];

const SOUND_IDS: ReadonlySet<string> = new Set(
  NOTIFICATION_SOUND_OPTIONS.map((option) => option.id),
);

/**
 * Resolve a stored value to something playable. Absent, unknown and malformed
 * values fall back to the default — a corrupt setting must never silence the
 * beep — while `"off"` is a real choice and stays `"off"`.
 */
export function sanitizeNotificationSound(
  value: string | null | undefined,
): string {
  if (typeof value !== "string") return DEFAULT_NOTIFICATION_SOUND;
  if (value === NOTIFICATION_SOUND_OFF) return NOTIFICATION_SOUND_OFF;
  return SOUND_IDS.has(value) ? value : DEFAULT_NOTIFICATION_SOUND;
}
