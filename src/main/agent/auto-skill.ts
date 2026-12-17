import { SettingKeys } from "@shared/constants/settings";
import { AUTO_SKILL_OFF } from "@shared/constants/skills";
import { getSetting } from "../db/settings";

/**
 * Whether sessions receive the "Accumulating Skills" prompt block.
 *
 * Only the exact `"off"` value disables it: an absent row means enabled (the
 * default), and a corrupt/unknown value must not silently turn the feature
 * off. The value is read on every session compose and lands in `SessionSpec`,
 * so toggling the setting rebuilds each session on its next turn.
 */
export function isAutoSkillEnabled(): boolean {
  return getSetting(SettingKeys.AutoSkill) !== AUTO_SKILL_OFF;
}
