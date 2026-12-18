import { createHash } from "node:crypto";
import { isObj, OCW_DESKTOP_MCP_ID } from "./validate.js";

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

type Rule = { action: string; effect: "ask"; resource: string };
type Policy = { action: "tool.use"; effect: "deny"; resource: string };

export type DesktopManagedConfig = {
  name: "org-config";
  hash: string;
  version: number;
  source: "Open CoWork org config";
  locked: true;
  config: { permissions?: Rule[]; policies?: Policy[] };
};

/**
 * The desktop's managed OpenCode config from a published org config (D58), or
 * undefined when it has no org-tool rule. Pass only a config
 * `getValidPublished` returned. A deny goes out as a `tool.use` policy: a deny
 * rule would hide the tool, while a policy refuses the call visibly and no
 * later rule or saved approval lifts it.
 */
export function desktopManagedConfig(
  published: object | null,
  version: number,
): DesktopManagedConfig | undefined {
  const perm = isObj(published) ? published.permission : undefined;
  if (!isObj(perm)) return undefined;
  const permissions: Rule[] = [];
  const policies: Policy[] = [];
  // Asks keep published order because OpenCode applies the last matching rule.
  for (const [key, value] of Object.entries(perm)) {
    if (!key.startsWith("tools_")) continue;
    const action = `${OCW_DESKTOP_MCP_ID}_${key.slice(6)}`;
    const patterns: [string, unknown][] = isObj(value)
      ? Object.entries(value)
      : [["*", value]];
    for (const [pattern, effect] of patterns) {
      if (effect === "ask")
        permissions.push({ action, effect, resource: pattern });
      if (effect === "deny")
        policies.push({
          action: "tool.use",
          effect,
          resource: `${action}:${pattern}`,
        });
    }
  }
  if (permissions.length === 0 && policies.length === 0) return undefined;
  const config = {
    ...(permissions.length > 0 && { permissions }),
    ...(policies.length > 0 && { policies }),
  };
  return {
    name: "org-config",
    // Keys are built in sorted order, so this is the client's canonical JSON.
    hash: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
    version,
    source: "Open CoWork org config",
    locked: true,
    config,
  };
}
