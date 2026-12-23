import type { ServerDeps } from "../deps.js";
import { EMPTY_CATALOG, type SkillCatalog } from "./catalog.js";

/** MEMBER_SKILLS (D84). */
export const memberSkillsOn = (deps: Pick<ServerDeps, "config">): boolean =>
  deps.config.mcp?.memberSkills === true;

/** The desktop reads org skills only through the cloud tools, so with MCP off it gets none. */
export const orgSkills = (
  deps: Pick<ServerDeps, "config" | "skills">,
): SkillCatalog =>
  (deps.config.mcp === undefined ? undefined : deps.skills?.current()) ??
  EMPTY_CATALOG;
