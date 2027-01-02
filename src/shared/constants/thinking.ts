import type { ProviderApiType } from "../types/providers";

/**
 * Thinking (reasoning) strength levels shared by renderer and main.
 *
 * This is Pi's `ModelThinkingLevel` order
 * (`off | minimal | low | medium | high | xhigh | max`). Which of these a
 * given model actually accepts comes from that model's `thinkingLevelMap`
 * (`null` drops the level; `xhigh` and `max` count only when the map names
 * them). The SDK still clamps a stored value onto the model at request time.
 */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Fallback when nothing is configured (matches the SDK default). */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

/**
 * i18n dictionary keys for each level's display label (English key =
 * dictionary key, see `src/shared/l10n.ts`). Kept here so every thinking-level
 * select renders identical wording.
 */
export const THINKING_LEVEL_LABEL_KEYS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

/**
 * `thinkingLevelMap` written for a custom-provider model the user marked as
 * supporting thinking. Every level stays offered (`xhigh` and `max` count only
 * when the map names them) so the user decides what the endpoint accepts;
 * `off` maps to the explicit "none" value so choosing Off really disables
 * thinking instead of silently omitting the parameter. The SDK renders
 * disabled thinking in each other API's own wire format (Anthropic
 * `thinking: disabled`, Google budget 0, ...).
 *
 * Google's API has no `max` wire level (its highest is `xhigh`), so Google
 * providers send `xhigh` for Max instead of a value the SDK rejects.
 */
const CUSTOM_MODEL_THINKING_LEVEL_MAP: Partial<
  Record<ThinkingLevel, string | null>
> = {
  off: "none",
  xhigh: "xhigh",
  max: "max",
};

const CUSTOM_MODEL_GOOGLE_THINKING_LEVEL_MAP: Partial<
  Record<ThinkingLevel, string | null>
> = {
  off: "none",
  xhigh: "xhigh",
  max: "xhigh",
};

/**
 * What builds before the 7-level map wrote: it hid `minimal` and named neither
 * `xhigh` nor `max`. Recognised as app-generated so models saved by those
 * builds get upgraded instead of keeping a map that cannot offer every level.
 */
const CUSTOM_MODEL_LEGACY_THINKING_LEVEL_MAP: Partial<
  Record<ThinkingLevel, string | null>
> = {
  minimal: null,
  off: "none",
};

/** The app-generated thinking level map for a custom provider's API type. */
export function customThinkingLevelMap(
  apiType: ProviderApiType,
): Partial<Record<ThinkingLevel, string | null>> {
  return {
    ...(apiType === "google-generative-ai"
      ? CUSTOM_MODEL_GOOGLE_THINKING_LEVEL_MAP
      : CUSTOM_MODEL_THINKING_LEVEL_MAP),
  };
}

/** True when both values are the same string-to-string|null map. */
export function sameThinkingLevelMap(a: unknown, b: unknown): boolean {
  const plain = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!plain(a) || !plain(b)) return false;
  const keys = Object.keys(a);
  return (
    Object.keys(b).length === keys.length &&
    keys.every((key) => a[key] === b[key])
  );
}

/** True when `map` is one of the maps this app generates (not hand-written). */
export function isDefaultCustomThinkingLevelMap(map: unknown): boolean {
  return [
    CUSTOM_MODEL_THINKING_LEVEL_MAP,
    CUSTOM_MODEL_GOOGLE_THINKING_LEVEL_MAP,
    CUSTOM_MODEL_LEGACY_THINKING_LEVEL_MAP,
  ].some((known) => sameThinkingLevelMap(map, known));
}

/**
 * Type guard for persisted values (settings KV / `employees.thinking_level`).
 * Unknown or corrupt values must fall back to "unset" instead of throwing.
 */
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return (
    typeof value === "string" &&
    (THINKING_LEVELS as readonly string[]).includes(value)
  );
}
