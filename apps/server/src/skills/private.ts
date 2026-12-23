import type { ServerDeps } from "../deps.js";
import { accessOf } from "../identity/access.js";
import { type ClientKind, findActiveMcpToken } from "../mcp/tokens.js";
import { EMPTY_CATALOG, type OrgSkill, type SkillCatalog } from "./catalog.js";

/** Members' private skills behind the helper (D84). */

export const HELPER_AUDIENCE = "urn:open-cowork:helper";

/** An agent's reply or a routine's result can reach other people, so `automation` is left out. */
const OWN_AGENT: ReadonlySet<ClientKind> = new Set([
  "desktop",
  "cli",
  "workspace",
]);

/**
 * vMCP answers "not found" for a new address until its 30 s view expires, and the desktop then
 * waits 10 minutes to try a listed skill again. So the index names a skill only after that.
 */
const INDEXED_AFTER_MS = 35_000;

/** The database pool has no query timeout, so a lock would hold the helper open. */
const LOOKUP_MS = 2_000;

const logFailure = (deps: ServerDeps, what: string, e: unknown) =>
  deps.log(`error: helper ${what} ${e instanceof Error ? e.name : "unknown"}`);

/** Who called the helper, whatever `MEMBER_SKILLS` says. Null for no bearer, the probe, the canary, a dead token, a non-member or a failed lookup. Never rejects. */
export async function helperCaller(
  deps: ServerDeps,
  bearer: string | undefined,
): Promise<{ userId: string; groups: string[]; kind: ClientKind } | null> {
  if (bearer === undefined) return null;
  try {
    const row = await findActiveMcpToken(deps.db, bearer, new Date(deps.now()));
    if (row === null) return null;
    const access = await accessOf(deps.db, deps.config, row.user_id);
    return access?.isMember === true
      ? { userId: row.user_id, groups: access.groups, kind: row.client_kind }
      : null;
  } catch (e) {
    logFailure(deps, "caller lookup", e);
    return null;
  }
}

async function privateSkills(
  deps: ServerDeps,
  ownerId: string,
  org: SkillCatalog,
): Promise<OrgSkill[]> {
  const rows = await deps.db.kysely
    .selectFrom("app.member_skills as s")
    .innerJoin("app.member_skill_versions as v", "v.skill_id", "s.id")
    .distinctOn("s.id")
    .select([
      "s.id",
      "s.object_id",
      "s.name",
      "s.title",
      "s.listed_at",
      "v.markdown",
      "v.description",
      "v.sha256",
      "v.size",
    ])
    .where("s.owner_id", "=", ownerId)
    .where("s.archived_at", "is", null)
    .orderBy("s.id")
    .orderBy("v.seq", "desc")
    .execute();
  const taken = new Set(org.skills.map((s) => s.name));
  return rows
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((r) => ({
      name: r.name,
      capability: `plugin:${r.id}:${r.object_id}`,
      // vMCP caches a resource list per member, not per token, so an automation may see this address and name.
      url: `skill://private-${r.id}/SKILL.md`,
      resourceName: "private-skill",
      pluginName: r.title,
      description: r.description,
      markdown: r.markdown,
      digest: `sha256:${r.sha256}`,
      size: r.size,
      files: [],
      // The client keeps one skill per name, and the organization's wins it (M5).
      ...((taken.has(r.name) ||
        deps.now() - r.listed_at.getTime() < INDEXED_AFTER_MS) && {
        indexed: false as const,
      }),
    }));
}

async function ownSkills(
  deps: ServerDeps,
  bearer: string | undefined,
  org: SkillCatalog,
): Promise<OrgSkill[]> {
  const caller = await helperCaller(deps, bearer);
  if (caller === null || !OWN_AGENT.has(caller.kind)) return [];
  try {
    return await privateSkills(deps, caller.userId, org);
  } catch (e) {
    logFailure(deps, "private skills", e);
    return [];
  }
}

/**
 * The catalogue `bearer` may see: the org's, plus the member's own private skills.
 * Never rejects, and answers within `LOOKUP_MS`: a helper that fails or hangs would
 * take the composite tools from every desktop (M2).
 */
export async function catalogFor(
  deps: ServerDeps,
  bearer: string | undefined,
): Promise<SkillCatalog> {
  const org = deps.skills?.current() ?? EMPTY_CATALOG;
  if (deps.config.mcp?.memberSkills !== true) return org;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<OrgSkill[]>((resolve) => {
    timer = setTimeout(() => {
      deps.log("error: helper private skills timeout");
      resolve([]);
    }, LOOKUP_MS);
  });
  const own = await Promise.race([ownSkills(deps, bearer, org), late]).finally(
    () => clearTimeout(timer),
  );
  // The org's come first: a bare name finds the first match.
  return own.length === 0 ? org : { ...org, skills: [...org.skills, ...own] };
}
