import { isObj } from "./validate.js";

export type DesktopSettings = {
  prompt?: string;
  onboardingPrompts?: string[];
  onboardingPromptDescriptions?: string[];
};

/**
 * The desktop's settings from a published org config (D33). Pass only a
 * config that `getValidPublished` returned, which already checked each field.
 */
export function desktopSettingsOf(published: object | null): DesktopSettings {
  const d = isObj(published) ? published.ocw_desktop : undefined;
  return isObj(d) ? (d as DesktopSettings) : {};
}
