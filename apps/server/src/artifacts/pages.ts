import { appendAudit, type Tx, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import type { LiveArtifactRow } from "../http/pages.js";
import { isUuid } from "../http/uuid.js";
import type { ArtifactQuery } from "./query.js";
import type { ArtifactRow } from "./view.js";

/** A viewer's yes to one revision of someone else's live artifact (D106 L6). */

type By = { userId: string; ip?: string };

/** Whether the artifact may read this viewer's data: it is theirs, or they allowed this revision. */
export async function mayRun(
  deps: Pick<ServerDeps, "db">,
  viewerId: string,
  row: Pick<ArtifactRow, "id" | "owner_id" | "revision_id">,
): Promise<boolean> {
  if (row.owner_id === viewerId) return true;
  const allow = await deps.db.kysely
    .selectFrom("app.artifact_allows")
    .select("revision_id")
    .where("artifact_id", "=", row.id)
    .where("user_id", "=", viewerId)
    .where("revision_id", "=", row.revision_id)
    .executeTakeFirst();
  return allow !== undefined;
}

/** Every pinned live artifact of others, newest first. */
export async function pinnedLive(
  deps: Pick<ServerDeps, "db">,
  viewerId: string,
): Promise<LiveArtifactRow[]> {
  const rows = await deps.db.kysely
    .selectFrom("app.artifacts as a")
    .innerJoin("app.users as u", "u.id", "a.owner_id")
    .leftJoin("app.artifact_allows as l", (j) =>
      j
        .onRef("l.artifact_id", "=", "a.id")
        .onRef("l.revision_id", "=", "a.revision_id")
        .on("l.user_id", "=", viewerId),
    )
    .select([
      "a.id",
      "a.title",
      "a.revision_id",
      "a.query",
      "u.email",
      "l.user_id as allowed_by",
    ])
    .where("a.on_dashboard", "=", true)
    .where("a.retired_at", "is", null)
    .where("a.query", "is not", null)
    .where("a.owner_id", "<>", viewerId)
    .orderBy("a.updated_at", "desc")
    .orderBy("a.id")
    .execute();
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    revisionId: r.revision_id,
    author: r.email,
    calls: (JSON.parse(r.query as string) as ArtifactQuery).calls,
    allowed: r.allowed_by !== null,
  }));
}

/** Runs `change` and audits what it changed, if anything. */
async function audited(
  deps: ServerDeps,
  by: By,
  action: "artifact.allow" | "artifact.disallow",
  id: string,
  change: (
    trx: Tx,
  ) => Promise<{ title: string; revision_id: string } | undefined>,
): Promise<void> {
  const line = await withTx(deps.db, async (trx) => {
    const changed = await change(trx);
    if (changed === undefined) return null;
    return appendAudit(trx, {
      actorSub: by.userId,
      actorKind: "user",
      action,
      targetType: "artifact",
      targetId: id,
      after: { title: changed.title, revisionId: changed.revision_id },
      ip: by.ip,
      result: "ok",
    });
  });
  if (line !== null) deps.log(line);
}

/** Allows the revision the viewer was shown. Stores nothing and answers false when the artifact is no longer that one. */
export async function allowArtifact(
  deps: ServerDeps,
  by: By,
  id: string,
  revisionId: string,
): Promise<boolean> {
  if (!isUuid(id) || !isUuid(revisionId)) return false;
  let current = false;
  await audited(deps, by, "artifact.allow", id, async (trx) => {
    const shown = await trx
      .selectFrom("app.artifacts")
      .select(["title", "revision_id"])
      .where("id", "=", id)
      .where("revision_id", "=", revisionId)
      .where("on_dashboard", "=", true)
      .where("retired_at", "is", null)
      .where("query", "is not", null)
      .where("owner_id", "<>", by.userId)
      // A republish or unpin waits until this is stored.
      .forShare()
      .executeTakeFirst();
    if (shown === undefined) return undefined;
    current = true;
    const stored = await trx
      .insertInto("app.artifact_allows")
      .values({
        artifact_id: id,
        user_id: by.userId,
        revision_id: revisionId,
        allowed_at: new Date(deps.now()),
      })
      .onConflict((oc) =>
        oc
          .columns(["artifact_id", "user_id"])
          .doUpdateSet((eb) => ({
            revision_id: eb.ref("excluded.revision_id"),
            allowed_at: eb.ref("excluded.allowed_at"),
          }))
          // Allowed already: nothing changes, so nothing is audited.
          .whereRef(
            "app.artifact_allows.revision_id",
            "<>",
            "excluded.revision_id",
          ),
      )
      .returning("revision_id")
      .executeTakeFirst();
    return stored && shown;
  });
  return current;
}

export async function disallowArtifact(
  deps: ServerDeps,
  by: By,
  id: string,
): Promise<void> {
  if (!isUuid(id)) return;
  await audited(deps, by, "artifact.disallow", id, (trx) =>
    trx
      .deleteFrom("app.artifact_allows as l")
      .using("app.artifacts as a")
      .whereRef("a.id", "=", "l.artifact_id")
      .where("l.artifact_id", "=", id)
      .where("l.user_id", "=", by.userId)
      .returning(["a.title", "l.revision_id"])
      .executeTakeFirst(),
  );
}
