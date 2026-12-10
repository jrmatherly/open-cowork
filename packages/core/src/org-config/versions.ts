import type { Db } from "../db/connect.js";
import type { Tx } from "../db/tx.js";
import { validateOrgConfig } from "./validate.js";

export type OrgConfigVersion = {
  version: number;
  published: boolean;
  createdBy: string;
  createdAt: Date;
  publishedAt: Date | null;
};

/** Stores `config` as a new unpublished version. Validate it first. */
export async function saveDraft(
  trx: Tx,
  orgId: string,
  config: object,
  actorSub: string,
): Promise<{ version: number }> {
  return trx
    .insertInto("app.org_config_versions")
    .values({
      org_id: orgId,
      config: JSON.stringify(config),
      created_by: actorSub,
    })
    .returning("version")
    .executeTakeFirstOrThrow();
}

export type OrgConfigRow = { version: number; config: object };

/**
 * Makes `version` the one published row, in the caller's transaction.
 * Concurrent publishes queue on the org row's lock, so the partial unique
 * index `(org_id) where published` never sees two, and the last one wins.
 */
export async function publish(
  trx: Tx,
  orgId: string,
  version: number,
  actorSub: string,
): Promise<void> {
  await trx
    .selectFrom("app.orgs")
    .select("id")
    .where("id", "=", orgId)
    .forUpdate()
    .execute();
  await trx
    .updateTable("app.org_config_versions")
    .set({ published: false })
    .where("org_id", "=", orgId)
    .where("published", "=", true)
    .where("version", "!=", version)
    .execute();
  const r = await trx
    .updateTable("app.org_config_versions")
    .set({ published: true, published_by: actorSub, published_at: new Date() })
    .where("org_id", "=", orgId)
    .where("version", "=", version)
    .executeTakeFirst();
  if (r.numUpdatedRows === 0n) {
    throw new Error(`no version ${version} for org ${orgId}`);
  }
}

async function getRow(
  db: Db,
  orgId: string,
  which: number | "published",
): Promise<OrgConfigRow | null> {
  const q = db.kysely
    .selectFrom("app.org_config_versions")
    .select(["version", "config"])
    .where("org_id", "=", orgId);
  const r = await (which === "published"
    ? q.where("published", "=", true)
    : q.where("version", "=", which)
  ).executeTakeFirst();
  return r === undefined
    ? null
    : { version: r.version, config: r.config as object };
}

/** One version's config, or null when the org has no such version. */
export const getVersion = (db: Db, orgId: string, version: number) =>
  getRow(db, orgId, version);

export const getPublished = (db: Db, orgId: string) =>
  getRow(db, orgId, "published");

/**
 * The published version, or null when none is. `config` is null when the row
 * no longer passes `validateOrgConfig`: re-checked on read, so a rule added
 * after a publish still keeps the row from users.
 */
export async function getValidPublished(
  db: Db,
  orgId: string,
  o: { origin: string },
): Promise<{ version: number; config: object | null } | null> {
  const row = await getPublished(db, orgId);
  if (row === null) return null;
  const valid = validateOrgConfig(row.config, o).ok;
  return { version: row.version, config: valid ? row.config : null };
}

/** Newest first. */
export async function listVersions(
  db: Db,
  orgId: string,
): Promise<OrgConfigVersion[]> {
  const rows = await db.kysely
    .selectFrom("app.org_config_versions")
    .select([
      "version",
      "published",
      "created_by",
      "created_at",
      "published_at",
    ])
    .where("org_id", "=", orgId)
    .orderBy("version", "desc")
    .execute();
  return rows.map((r) => ({
    version: r.version,
    published: r.published,
    createdBy: r.created_by,
    createdAt: r.created_at,
    publishedAt: r.published_at,
  }));
}
