import { randomUUID } from "node:crypto";
import type { Db } from "@open-cowork/core";
import { iso, storable } from "../agents/view.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import type { SkillRow } from "../http/pages.js";
import { orgSkills } from "./current.js";
import { activeSkills } from "./private.js";
import { notFound, ownSkill, type Writer, write } from "./service.js";

/** A member's requests to share one version of a private skill with everyone (D86). */

const MAX_REASON = 2_000;

type Kysely = Db["kysely"];

/** The folder approved skills are committed to; undefined when the server has no skills repository. */
export const skillsPath = (deps: Pick<ServerDeps, "config">) =>
  deps.config.workspaces?.skills?.path;

const orgSkill = (deps: ServerDeps, name: string) =>
  orgSkills(deps).skills.find((s) => s.name === name);
/** A configured repository the server has not read yet: what is published is unknown. */
export const skillsLoading = (deps: ServerDeps) =>
  skillsPath(deps) !== undefined && orgSkills(deps).revision === null;
/** What the organization has under this name, compared with this text; "same" is published. */
function inOrg(
  deps: ServerDeps,
  name: string,
  sha256: string,
): "unknown" | "absent" | "same" | "different" {
  if (skillsLoading(deps)) return "unknown";
  const org = orgSkill(deps, name);
  if (org === undefined) return "absent";
  return org.digest === `sha256:${sha256}` ? "same" : "different";
}

/** The owner's active skills as `/skills` shows them. */
export async function sharedView(
  deps: ServerDeps,
  ownerId: string,
): Promise<SkillRow[]> {
  const skills = await activeSkills(deps.db, ownerId);
  if (skills.length === 0) return [];
  const standing = await standingApprovals(
    deps,
    deps.db.kysely,
    skills.map((s) => s.name),
  );
  const requests = await deps.db.kysely
    .selectFrom("app.skill_share_requests as r")
    .innerJoin("app.member_skills as s", "s.id", "r.skill_id")
    .innerJoin("app.member_skill_versions as v", "v.id", "r.version_id")
    .select(["r.skill_id", "r.status", "r.reason", "v.sha256"])
    .where("s.owner_id", "=", ownerId)
    .orderBy("r.reviewed_at")
    .execute();
  return skills.map(({ id, name, title, sha256 }) => {
    const all = requests.filter((r) => r.skill_id === id);
    // By digest: a decision covers these bytes, also after an edit and its undo.
    const decided = all.findLast(
      (r) => r.sha256 === sha256 && r.status !== "pending",
    );
    const pending = all.find((r) => r.status === "pending");
    const org = inOrg(deps, name, sha256);
    const state =
      org === "same"
        ? "published"
        : stands(standing, id, sha256)
          ? org === "different"
            ? "differs"
            : "approved"
          : pending?.sha256 === sha256
            ? "pending"
            : decided?.status === "denied"
              ? "denied"
              : "private";
    return {
      id,
      name,
      title,
      state,
      asked:
        pending === undefined
          ? null
          : { reason: pending.reason, earlier: pending.sha256 !== sha256 },
      earlierApproved: all.some(
        (r) => r.status === "approved" && r.sha256 !== sha256,
      ),
    };
  });
}

/** The skill's newest version, or null when a request or the catalogue already covers it. */
async function versionToAsk(
  deps: ServerDeps,
  q: Kysely,
  ownerId: string,
  id: string,
) {
  const newest = await q
    .selectFrom("app.member_skills as s")
    .innerJoin("app.member_skill_versions as v", "v.skill_id", "s.id")
    .select(["s.name", "v.id", "v.sha256", "v.size"])
    .where("s.id", "=", id)
    .where("s.owner_id", "=", ownerId)
    .where("s.archived_at", "is", null)
    .orderBy("v.seq", "desc")
    .limit(1)
    .executeTakeFirst();
  if (newest === undefined) throw notFound();
  if (inOrg(deps, newest.name, newest.sha256) === "same") return null;
  const pending = await q
    .selectFrom("app.skill_share_requests as r")
    .select("r.id")
    .where("r.skill_id", "=", id)
    .where("r.status", "=", "pending")
    .executeTakeFirst();
  if (pending !== undefined) return null;
  const standing = await standingApprovals(deps, q, [newest.name]);
  return stands(standing, id, newest.sha256) ? null : newest;
}

/** Asks for the newest version. Harmless when a request is waiting or this text is already approved. */
export async function askToShare(
  deps: ServerDeps,
  by: Writer,
  id: string,
  input: string,
): Promise<void> {
  if (skillsPath(deps) === undefined)
    throw new HttpError(
      409,
      "sharing_unavailable",
      "Skills can't be shared here: this server has no skills repository.",
    );
  if (skillsLoading(deps))
    throw new HttpError(
      503,
      "skills_loading",
      "The organization's skills are still loading. Try again in a few minutes.",
    );
  const reason = input.trim();
  if (reason.length > MAX_REASON || !storable(reason))
    throw new HttpError(
      400,
      "invalid_request",
      `A reason has at most ${MAX_REASON} characters, none of them NUL.`,
    );
  if ((await versionToAsk(deps, deps.db.kysely, by.userId, id)) === null)
    return;
  const after: Record<string, unknown> = {};
  await write(deps, by, "ask", id, after, async (trx) => {
    // Read again under the lock: a save, an archive or another ask may have run since.
    const version = await versionToAsk(deps, trx, by.userId, id);
    if (version === null) {
      after.unchanged = true;
      return;
    }
    const requestId = randomUUID();
    await trx
      .insertInto("app.skill_share_requests")
      .values({
        id: requestId,
        skill_id: id,
        version_id: version.id,
        reason: reason === "" ? null : reason,
        status: "pending",
        created_at: new Date(deps.now()),
      })
      .execute();
    Object.assign(after, {
      requestId,
      versionId: version.id,
      size: version.size,
      sha256: version.sha256,
    });
  });
}

/** Deletes the pending request; harmless when there is none. */
export async function withdrawShare(
  deps: ServerDeps,
  by: Writer,
  id: string,
): Promise<void> {
  await ownSkill(deps, by.userId, "id", id);
  const pending = await deps.db.kysely
    .selectFrom("app.skill_share_requests")
    .select("id")
    .where("skill_id", "=", id)
    .where("status", "=", "pending")
    .executeTakeFirst();
  if (pending === undefined) return;
  const after: Record<string, unknown> = {};
  await write(deps, by, "withdraw", id, after, async (trx) => {
    const gone = await trx
      .deleteFrom("app.skill_share_requests")
      .where("id", "=", pending.id)
      .where("status", "=", "pending")
      .returning(["id", "version_id"])
      .executeTakeFirst();
    // An admin may have decided it since; then nothing was withdrawn.
    Object.assign(
      after,
      gone === undefined
        ? { unchanged: true }
        : { requestId: gone.id, versionId: gone.version_id },
    );
  });
}

/** Current members' requests; the same rule as `accessOf`. */
const requestRows = (deps: ServerDeps, q: Kysely) =>
  q
    .selectFrom("app.skill_share_requests as r")
    .innerJoin("app.member_skills as s", "s.id", "r.skill_id")
    .innerJoin("app.member_skill_versions as v", "v.id", "r.version_id")
    .innerJoin("app.users as u", "u.id", "s.owner_id")
    .innerJoin("app.user_groups as g", "g.user_id", "u.id")
    .leftJoin("app.users as a", "a.id", "r.reviewed_by")
    .where("u.status", "=", "active")
    .where("g.group_name", "=", deps.config.pocketId.usersGroup)
    .select([
      "r.id",
      "r.skill_id",
      "r.version_id",
      "r.reason",
      "r.status",
      "r.created_at",
      "r.reviewed_at",
      "s.owner_id",
      "s.name",
      "s.title",
      "v.sha256",
      "v.size",
      "u.email",
      "a.email as reviewer",
    ]);

/**
 * The latest approval of each name, whoever asked: all go to the same file, so an
 * earlier one no longer counts. The portal's list says the same of it.
 */
const standingApprovals = (deps: ServerDeps, q: Kysely, names: string[]) =>
  requestRows(deps, q)
    .distinctOn("s.name")
    .where("r.status", "=", "approved")
    .where("s.name", "in", names)
    .orderBy("s.name")
    .orderBy("r.reviewed_at", "desc")
    .execute();
const stands = (standing: RequestRow[], skillId: string, sha256: string) =>
  standing.some((r) => r.skill_id === skillId && r.sha256 === sha256);

export const shareRequest = (deps: ServerDeps, q: Kysely, id: string) =>
  requestRows(deps, q).where("r.id", "=", id).executeTakeFirst();
type RequestRow = NonNullable<Awaited<ReturnType<typeof shareRequest>>>;

const viewOf = (deps: ServerDeps, r: RequestRow) => ({
  id: r.id,
  userId: r.owner_id,
  email: r.email,
  name: r.name,
  title: r.title,
  reason: r.reason,
  status: r.status,
  inOrg: inOrg(deps, r.name, r.sha256),
  sha256: r.sha256,
  size: r.size,
  createdAt: iso(r.created_at),
  reviewedBy: r.reviewer,
  reviewedAt: r.reviewed_at === null ? null : iso(r.reviewed_at),
});

/** The portal's list: every pending request, oldest first, then the 50 latest reviewed. */
export async function listShareRequests(deps: ServerDeps) {
  const base = requestRows(deps, deps.db.kysely);
  const rows = [
    ...(await base
      .where("r.status", "=", "pending")
      .orderBy("r.created_at")
      .execute()),
    ...(await base
      .where("r.status", "in", ["approved", "denied"])
      .orderBy("r.reviewed_at", "desc")
      .limit(50)
      .execute()),
  ];
  return rows.map((r) => viewOf(deps, r));
}

/** One request with the exact text asked for; undefined unless it is pending or approved. */
export async function shareRequestDetail(deps: ServerDeps, id: string) {
  const row = await requestRows(deps, deps.db.kysely)
    .select("v.markdown")
    .where("r.id", "=", id)
    .where("r.status", "in", ["pending", "approved"])
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const org = orgSkill(deps, row.name);
  const path = skillsPath(deps);
  return {
    ...viewOf(deps, row),
    text: row.markdown,
    current:
      org === undefined
        ? null
        : { text: org.markdown, sha256: org.digest.slice("sha256:".length) },
    path: path === undefined ? null : `${path}/${row.name}/SKILL.md`,
  };
}
