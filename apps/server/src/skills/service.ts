import { randomUUID } from "node:crypto";
import { type AuditEvent, sql, type Tx } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import { storable } from "../agents/view.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import type { Principal } from "../http/principal.js";
import {
  descriptionOf,
  digestOf,
  frontmatterField,
  validName,
} from "./catalog.js";
import { orgSkills } from "./current.js";

/** A member's private skills (D85): one skill each, readable by its owner alone. */

export type Writer = { userId: string; ip: AuditEvent["ip"] };

/**
 * Who writes a skill; never a workspace session. A script in agent-made content on the pod's
 * page holds that bearer, and a skill it wrote would load into the member's desktop agent.
 */
export function writerOf(
  { userId, via }: Pick<Principal, "userId" | "via">,
  ip: Writer["ip"],
): Writer {
  if (via === "workspace")
    throw new HttpError(
      403,
      "desktop_only",
      "Create skills in the OpenWork desktop app. Your agent here can read them with get_skill.",
    );
  return { userId, ip };
}

const MAX_BYTES = 64 * 1024;
const MAX_ACTIVE = 50;
/** Archived skills stay for the client's Undo; the newest this many are kept. */
const ARCHIVED_KEPT = 50;

/** The same for an unknown skill and for someone else's. */
export const notFound = () =>
  new HttpError(404, "skill_not_found", "This skill does not exist.");
const invalid = (message: string) =>
  new HttpError(400, "invalid_request", message);
const nameTaken = (name: string, whose: string) =>
  new HttpError(
    409,
    "name_taken",
    `${whose} already has a skill named "${name}". Choose another name.`,
  );

const hexId = (prefix: "plg" | "cob") =>
  `${prefix}_${randomUUID().replaceAll("-", "")}`;

/** One writer at a time per member, so the name, the limit and the newest version hold. */
const lockOwner = (trx: Tx, ownerId: string) =>
  sql`select pg_advisory_xact_lock(hashtext('member_skills.write'), hashtext(${ownerId}))`.execute(
    trx,
  );

type Version = {
  markdown: string;
  description: string;
  sha256: string;
  size: number;
};

/** The stored form of `markdown`, or a refusal the client shows. */
function versionOf(name: string, markdown: string): Version {
  if (!storable(markdown))
    throw invalid(
      "Remove the NUL and unpaired surrogate characters from the skill.",
    );
  const bytes = Buffer.from(markdown);
  if (bytes.length > MAX_BYTES)
    throw new HttpError(
      413,
      "skill_too_large",
      `The skill is over ${MAX_BYTES / 1024} KiB.`,
    );
  if (frontmatterField(markdown, "name") !== name)
    throw invalid(
      `The skill's text must start with a header that names it "${name}".`,
    );
  return {
    markdown,
    // The cap may cut a surrogate pair, and half of one is stored as U+FFFD.
    description: descriptionOf(markdown).replace(/[\ud800-\udbff]$/, ""),
    sha256: digestOf(bytes).slice("sha256:".length),
    size: bytes.length,
  };
}

const sizeAndDigest = ({ size, sha256 }: Version) => ({ size, sha256 });

/** One audited write in the member's lock. */
export const write = <T>(
  deps: ServerDeps,
  by: Writer,
  action: string,
  id: string,
  after: Record<string, unknown> | undefined,
  fn: (trx: Tx) => Promise<T>,
) =>
  auditedWrite(
    deps,
    {
      actorSub: by.userId,
      actorKind: "user",
      action: `member_skill.${action}`,
      targetType: "member_skill",
      targetId: id,
      after,
      ip: by.ip,
    },
    async (trx) => {
      await lockOwner(trx, by.userId);
      return fn(trx);
    },
  );

/** Refuses a taken name and a full list. */
async function checkRoom(
  trx: Tx,
  ownerId: string,
  name: string,
): Promise<void> {
  const active = await trx
    .selectFrom("app.member_skills")
    .select("name")
    .where("owner_id", "=", ownerId)
    .where("archived_at", "is", null)
    .execute();
  if (active.some((s) => s.name === name))
    throw nameTaken(name, "Your Library");
  if (active.length >= MAX_ACTIVE)
    throw new HttpError(
      409,
      "skill_limit",
      `You have reached the limit of ${MAX_ACTIVE} skills. Delete one first.`,
    );
}

/** The caller's skill by either id, archived ones included; 404 for anyone else's. */
export async function ownSkill(
  deps: ServerDeps,
  ownerId: string,
  by: "id" | "object_id",
  id: string,
) {
  const row = await deps.db.kysely
    .selectFrom("app.member_skills")
    .select(["id", "name", "archived_at"])
    .where(by, "=", id)
    .where("owner_id", "=", ownerId)
    .executeTakeFirst();
  if (row === undefined) throw notFound();
  return row;
}

export async function createSkill(
  deps: ServerDeps,
  by: Writer,
  input: { title: string; name: string; markdown: string },
): Promise<string> {
  const { title, name } = input;
  if (!storable(title))
    throw invalid(
      "Remove the NUL and unpaired surrogate characters from the name.",
    );
  if (!validName(name))
    throw invalid(
      "A skill's name has at most 64 lowercase letters, digits and single dashes.",
    );
  const version = versionOf(name, input.markdown);
  if (orgSkills(deps).skills.some((s) => s.name === name))
    throw nameTaken(name, "Your organization");
  const id = hexId("plg");
  await write(deps, by, "create", id, sizeAndDigest(version), async (trx) => {
    await checkRoom(trx, by.userId, name);
    const now = new Date(deps.now());
    await trx
      .insertInto("app.member_skills")
      .values({
        id,
        object_id: hexId("cob"),
        owner_id: by.userId,
        name,
        title,
        created_at: now,
        updated_at: now,
        listed_at: now,
      })
      .execute();
    await trx
      .insertInto("app.member_skill_versions")
      .values({ ...version, id: randomUUID(), skill_id: id, created_at: now })
      .execute();
  });
  return id;
}

/** Saves a new text and drops the old ones, except any a share request names. */
export async function saveSkill(
  deps: ServerDeps,
  by: Writer,
  objectId: string,
  input: { name: string; markdown: string },
): Promise<string> {
  const skill = await ownSkill(deps, by.userId, "object_id", objectId);
  if (input.name !== skill.name)
    throw invalid(`A skill keeps its name, "${skill.name}".`);
  const version = versionOf(skill.name, input.markdown);
  const versionId = randomUUID();
  await write(
    deps,
    by,
    "save",
    skill.id,
    sizeAndDigest(version),
    async (trx) => {
      const now = new Date(deps.now());
      const saved = await trx
        .updateTable("app.member_skills")
        .set({ updated_at: now })
        .where("id", "=", skill.id)
        .where("archived_at", "is", null)
        .returning("id")
        .executeTakeFirst();
      if (saved === undefined) throw notFound();
      await trx
        .insertInto("app.member_skill_versions")
        .values({
          ...version,
          id: versionId,
          skill_id: skill.id,
          created_at: now,
        })
        .execute();
      await trx
        .deleteFrom("app.member_skill_versions")
        .where("skill_id", "=", skill.id)
        .where("id", "!=", versionId)
        .where("id", "not in", (q) =>
          q
            .selectFrom("app.skill_share_requests")
            .select("version_id")
            .where("skill_id", "=", skill.id),
        )
        .execute();
    },
  );
  return versionId;
}

export async function archiveSkill(
  deps: ServerDeps,
  by: Writer,
  id: string,
): Promise<void> {
  if ((await ownSkill(deps, by.userId, "id", id)).archived_at !== null) return;
  await write(deps, by, "archive", id, undefined, async (trx) => {
    await trx
      .updateTable("app.member_skills")
      .set({ archived_at: new Date(deps.now()) })
      .where("id", "=", id)
      .where("archived_at", "is", null)
      .execute();
    await trx
      .deleteFrom("app.skill_share_requests")
      .where("skill_id", "=", id)
      .where("status", "=", "pending")
      .execute();
    // A skill with an approved request stays, so its text can still be published.
    await sql`delete from app.member_skills where id in (
      select s.id from app.member_skills s
      where s.owner_id = ${by.userId} and s.archived_at is not null
        and not exists (select 1 from app.skill_share_requests r where r.skill_id = s.id and r.status = 'approved')
      order by s.archived_at desc, s.id offset ${ARCHIVED_KEPT})`.execute(trx);
  });
}

/** Undoes an archive. A name the organization has since published is no bar: the copy stays out of the index only. */
export async function restoreSkill(
  deps: ServerDeps,
  by: Writer,
  id: string,
): Promise<void> {
  const skill = await ownSkill(deps, by.userId, "id", id);
  if (skill.archived_at === null) return;
  await write(deps, by, "restore", id, undefined, async (trx) => {
    // Read again under the lock: another restore, or the trim, may have run since.
    const now = await trx
      .selectFrom("app.member_skills")
      .select("archived_at")
      .where("id", "=", id)
      .executeTakeFirst();
    if (now === undefined) throw notFound();
    if (now.archived_at === null) return;
    await checkRoom(trx, by.userId, skill.name);
    const at = new Date(deps.now());
    await trx
      .updateTable("app.member_skills")
      .set({ archived_at: null, listed_at: at, updated_at: at })
      .where("id", "=", id)
      .execute();
  });
}
