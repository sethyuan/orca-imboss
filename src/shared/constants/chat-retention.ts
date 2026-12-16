/**
 * Retention windows for the "delete old conversations automatically" setting
 * (`SettingKeys.OldChatRetention`).
 *
 * The stored values are opaque ids; `days` is what the sweep compares against,
 * fixed rather than calendar-based so a window never shifts with month length
 * or the local timezone. The empty value (see the setting) means "off".
 */
export interface ChatRetentionOption {
  value: string;
  /** Inactivity window in days. */
  days: number;
  /** Translation key of the human label (Windows/quarters, not day counts). */
  labelKey: string;
}

export const CHAT_RETENTION_OPTIONS: readonly ChatRetentionOption[] = [
  { value: "1w", days: 7, labelKey: "1 week ago" },
  { value: "1m", days: 30, labelKey: "1 month ago" },
  { value: "3m", days: 90, labelKey: "1 quarter ago" },
  { value: "6m", days: 180, labelKey: "6 months ago" },
  { value: "1y", days: 365, labelKey: "1 year ago" },
];

/**
 * Days of inactivity that make a conversation eligible for deletion, or `null`
 * when cleanup is off. Unknown/blank values are treated as off (a corrupt
 * setting must never turn into an aggressive deletion).
 */
export function chatRetentionDays(
  value: string | null | undefined,
): number | null {
  if (typeof value !== "string") return null;
  const option = CHAT_RETENTION_OPTIONS.find((item) => item.value === value);
  return option ? option.days : null;
}
