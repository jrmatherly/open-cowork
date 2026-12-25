import type { Db } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { accessOf } from "../identity/access.js";
import { type ClientKind, findActiveMcpToken } from "../mcp/tokens.js";
import { EMPTY_CATALOG, type OrgSkill, type SkillCatalog } from "./catalog.js";
import { memberSkillsOn } from "./current.js";

/** Members' private skills behind the helper (D84). */

export const HELPER_AUDIENCE = "urn:open-cowork:helper";

/** An agent's reply or a routine's result can reach other people, so `automation` is left out; `artifact` only calls a page's own tools. */
const OWN_AGENT: ReadonlySet<ClientKind> = new Set([
  "desktop",
  "cli",
  "workspace",
]);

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

/** A member's active skills with their newest text, by name. */
export async function activeSkills(db: Db, ownerId: string) {
  const rows = await db.kysely
    .selectFrom("app.member_skills as s")
    .innerJoin("app.member_skill_versions as v", "v.skill_id", "s.id")
    .distinctOn("s.id")
    .select([
      "s.id",
      "s.object_id",
      "s.name",
      "s.title",
      "s.updated_at",
      "v.id as version_id",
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
  return rows.sort((a, b) => (a.name < b.name ? -1 : 1));
}
type ActiveSkill = Awaited<ReturnType<typeof activeSkills>>[number];

/** The client's config object for a skill. It reads the name from the path. */
export const configObjectOf = (s: ActiveSkill, version: object = {}) => ({
  id: s.object_id,
  objectType: "skill",
  title: s.name,
  description: s.description,
  currentFileName: "SKILL.md",
  currentFileExtension: "md",
  currentRelativePath: `skills/${s.name}/SKILL.md`,
  status: "active",
  updatedAt: s.updated_at.toISOString(),
  latestVersion: { id: s.version_id, ...version },
});

async function privateSkills(
  deps: ServerDeps,
  ownerId: string,
  org: SkillCatalog,
): Promise<OrgSkill[]> {
  const taken = new Set(org.skills.map((s) => s.name));
  return (await activeSkills(deps.db, ownerId)).map((r) => ({
    name: r.name,
    capability: `plugin:${r.id}:${r.object_id}`,
    url: `skill://private-${r.id}/SKILL.md`,
    pluginName: r.title,
    description: r.description,
    markdown: r.markdown,
    digest: `sha256:${r.sha256}`,
    size: r.size,
    files: [],
    // The client keeps one skill per name, and the organization's wins it (M5).
    ...(taken.has(r.name) && { indexed: false as const }),
  }));
}

async function ownSkills(
  deps: ServerDeps,
  bearer: string | undefined,
  org: SkillCatalog,
): Promise<OrgSkill[]> {
  const caller = await helperCaller(deps, bearer);
  if (caller === null || !OWN_AGENT.has(caller.kind)) return [];
  return privateSkills(deps, caller.userId, org);
}

/**
 * What `work` finds, or `fallback`. Never rejects, and answers within `LOOKUP_MS`: a
 * helper that fails or hangs would take the composite tools from every desktop (M2).
 */
export async function boundedLookup<T>(
  deps: ServerDeps,
  what: string,
  fallback: T,
  work: () => Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      deps.log(`error: helper ${what} timeout`);
      resolve(fallback);
    }, LOOKUP_MS);
  });
  const found = work().catch((e) => {
    logFailure(deps, what, e);
    return fallback;
  });
  return Promise.race([found, late]).finally(() => clearTimeout(timer));
}

/** The catalogue `bearer` may see: the org's, plus the member's own private skills. */
export async function catalogFor(
  deps: ServerDeps,
  bearer: string | undefined,
): Promise<SkillCatalog> {
  const org = deps.skills?.current() ?? EMPTY_CATALOG;
  if (!memberSkillsOn(deps)) return org;
  const own = await boundedLookup(deps, "private skills", [], () =>
    ownSkills(deps, bearer, org),
  );
  // The org's come first: a bare name finds the first match.
  return own.length === 0 ? org : { ...org, skills: [...org.skills, ...own] };
}
