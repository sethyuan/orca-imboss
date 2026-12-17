/**
 * Skills that the app's employees distil from finished tasks ("auto-accumulated
 * skills") carry this prefix. It is the only marker: a name starting with `a-`
 * is an auto-accumulated skill, anything else is an ordinary (user-installed)
 * skill the automatic accumulation must never touch.
 *
 * `a-` is a legal skill name under the Agent Skills spec (`^[a-z0-9-]+$`), so
 * these skills load and list exactly like any other; the prefix only reserves
 * the namespace.
 */
export const AUTO_SKILL_PREFIX = "a-";

/** Whether `name` is an auto-accumulated skill's name. */
export function isAutoSkillName(name: string): boolean {
  return name.startsWith(AUTO_SKILL_PREFIX);
}

/** Stored values of `SettingKeys.AutoSkill` (`"on"` is also the absent default). */
export const AUTO_SKILL_ON = "on";
export const AUTO_SKILL_OFF = "off";
