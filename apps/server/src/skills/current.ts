import type { ServerDeps } from "../deps.js";
import { EMPTY_CATALOG, type SkillCatalog } from "./catalog.js";

/** The desktop reads org skills only through the cloud tools, so with MCP off it gets none. */
export const orgSkills = (
  deps: Pick<ServerDeps, "config" | "skills">,
): SkillCatalog =>
  (deps.config.mcp === undefined ? undefined : deps.skills?.current()) ??
  EMPTY_CATALOG;
