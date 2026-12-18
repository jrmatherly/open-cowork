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

type Effect = "ask" | "deny";

export type DesktopManagedConfig = {
  name: "org-config";
  hash: string;
  version: number;
  source: "Open CoWork org config";
  locked: true;
  config: {
    permissions: { action: string; effect: Effect; resource: string }[];
  };
};

const isEffect = (v: unknown): v is Effect => v === "ask" || v === "deny";

/**
 * The desktop's managed OpenCode config from a published org config (D58), or
 * undefined when it has no org-tool rule. Pass only a config
 * `getValidPublished` returned.
 */
export function desktopManagedConfig(
  published: object | null,
  version: number,
): DesktopManagedConfig | undefined {
  const perm = isObj(published) ? published.permission : undefined;
  if (!isObj(perm)) return undefined;
  const permissions: DesktopManagedConfig["config"]["permissions"] = [];
  // Published order is kept: OpenCode applies the last matching rule.
  for (const [key, value] of Object.entries(perm)) {
    if (!key.startsWith("tools_")) continue;
    const action = `${OCW_DESKTOP_MCP_ID}_${key.slice(6)}`;
    const patterns: [string, unknown][] = isObj(value)
      ? Object.entries(value)
      : [["*", value]];
    for (const [resource, effect] of patterns) {
      if (isEffect(effect)) permissions.push({ action, effect, resource });
    }
  }
  if (permissions.length === 0) return undefined;
  const config = { permissions };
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
