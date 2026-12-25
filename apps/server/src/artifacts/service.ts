import { createHash, randomUUID } from "node:crypto";
import { isServableMcpAppHtml } from "@open-cowork/contract";
import { appendAudit, type Db, sql, type Tx, withTx } from "@open-cowork/core";
import { z } from "zod";
import { auditedWrite } from "../admin/audit-write.js";
import { storable } from "../agents/view.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import type { ArtifactQuery } from "./query.js";
import { servedHtml } from "./shim.js";
import type { ArtifactRecord, ArtifactRow } from "./view.js";

export const ARTIFACT_HTML_MAX_BYTES = 512 * 1024;
export const ARTIFACT_DATA_MAX_BYTES = 256 * 1024;
export const ARTIFACT_LIMIT_PER_MEMBER = 50;
export const ARTIFACT_RETENTION_DAYS = 30;
const RETIRED_KEPT = 50;

export const PIN_FORBIDDEN = "Only administrators can pin artifacts.";

export type ArtifactViewer = {
  userId: string;
  isAdmin: boolean;
  ip?: string;
  /** The browser workspace serves no artifact writes; this keeps Delete from being offered there. */
  readOnly?: boolean;
};

type Deps = Pick<ServerDeps, "db" | "now" | "log">;

const ROW_COLUMNS = [
  "id",
  "owner_id",
  "title",
  "description",
  "revision_id",
  "source",
  "on_dashboard",
  "retired_at",
  "created_at",
  "updated_at",
] as const;
const RECORD_COLUMNS = [...ROW_COLUMNS, "html", "data", "query"] as const;

const notFound = () => new HttpError(404, "artifact_not_found");
const noTitle = (title: string) =>
  new HttpError(
    404,
    "artifact_not_found",
    `You have no artifact titled "${title}".`,
  );

type Cond = ReturnType<typeof sql<boolean>>;

const sameTitle = (title: string): Cond =>
  sql<boolean>`lower(title) = lower(${title})`;

const lockOwner = (trx: Tx, ownerId: string) =>
  sql`select pg_advisory_xact_lock(hashtext('artifacts.publish'), hashtext(${ownerId}))`.execute(
    trx,
  );

/** A2: a member keeps at most the newest 50 retired rows. */
const trimRetired = (trx: Tx, ownerId: string) =>
  sql`delete from app.artifacts where id in (
    select id from app.artifacts where owner_id = ${ownerId} and retired_at is not null
    order by retired_at desc, created_at desc, id offset ${RETIRED_KEPT})`.execute(
    trx,
  );

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export async function publishArtifact(
  deps: Deps,
  input: {
    userId: string;
    title: string;
    html: string;
    description?: string;
    data?: unknown;
    /** Makes it live. The caller has checked its tools. */
    query?: ArtifactQuery;
    source: "manual" | "scheduled";
    /** F1: only an admin's replace keeps a pin, and only between snapshots (D106 L7). */
    isAdmin: boolean;
  },
): Promise<{
  id: string;
  title: string;
  revisionId: string;
  replaced: boolean;
  unpinned: boolean;
  /** The replaced version had a query. */
  wasLive: boolean;
}> {
  const { userId, html, source } = input;
  const title = input.title.trim();
  const description = input.description?.trim() || null;
  if (![title, html, description ?? ""].every(storable)) {
    throw new HttpError(
      400,
      "invalid_request",
      "Remove the NUL and unpaired surrogate characters from the title, description and page.",
    );
  }
  const htmlBytes = Buffer.byteLength(html, "utf8");
  if (htmlBytes > ARTIFACT_HTML_MAX_BYTES) {
    throw new HttpError(
      413,
      "artifact_too_large",
      `The page is over ${ARTIFACT_HTML_MAX_BYTES / 1024} KiB.`,
    );
  }
  let data: string | null;
  try {
    data =
      input.data === undefined ? null : (JSON.stringify(input.data) ?? null);
  } catch (e) {
    // JSON.stringify throws RangeError only when deep nesting exhausts the stack.
    if (!(e instanceof RangeError)) throw e;
    throw new HttpError(
      400,
      "invalid_request",
      "The data is nested too deeply. Flatten it and publish again.",
    );
  }
  if (
    data !== null &&
    Buffer.byteLength(data, "utf8") > ARTIFACT_DATA_MAX_BYTES
  ) {
    throw new HttpError(
      413,
      "artifact_too_large",
      `The data is over ${ARTIFACT_DATA_MAX_BYTES / 1024} KiB.`,
    );
  }
  // Cannot fire under the fixed head; a refusal means the client copy changed, a server bug.
  if (!isServableMcpAppHtml(servedHtml(html, data))) {
    throw new HttpError(500, "artifact_unservable");
  }
  const query = input.query === undefined ? null : JSON.stringify(input.query);
  const revisionId = randomUUID();
  let line = "";
  const out = await withTx(deps.db, async (trx) => {
    await lockOwner(trx, userId);
    const now = new Date(deps.now());
    const fields = {
      title,
      description,
      html,
      data,
      query,
      revision_id: revisionId,
      source,
      updated_at: now,
    };
    const old = await trx
      .selectFrom("app.artifacts")
      .select(["on_dashboard", "query"])
      .where("owner_id", "=", userId)
      .where(sameTitle(title))
      .where("retired_at", "is", null)
      // A pin takes no owner lock; one that lands now would be dropped without a word.
      .forUpdate()
      .executeTakeFirst();
    const wasLive = old?.query != null;
    const keepsPin = input.isAdmin && query === null && !wasLive;
    const updated = await trx
      .updateTable("app.artifacts")
      .set(keepsPin ? fields : { ...fields, on_dashboard: false })
      .where("owner_id", "=", userId)
      .where(sameTitle(title))
      .where("retired_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    let id = updated?.id;
    const replaced = id !== undefined;
    const unpinned = !keepsPin && old?.on_dashboard === true;
    if (id === undefined) {
      const live = await trx
        .selectFrom("app.artifacts")
        .select((eb) => eb.fn.countAll().as("n"))
        .where("owner_id", "=", userId)
        .where("retired_at", "is", null)
        .executeTakeFirstOrThrow();
      if (Number(live.n) >= ARTIFACT_LIMIT_PER_MEMBER) {
        throw new HttpError(
          409,
          "artifact_limit_reached",
          `You have reached the limit of ${ARTIFACT_LIMIT_PER_MEMBER} artifacts. Publish over an existing title or delete one.`,
        );
      }
      id = randomUUID();
      await trx
        .insertInto("app.artifacts")
        .values({ ...fields, id, owner_id: userId, created_at: now })
        .execute();
    }
    line = await appendAudit(trx, {
      actorSub: userId,
      actorKind: "user",
      action: "artifact.publish",
      targetType: "artifact",
      targetId: id,
      after: {
        title,
        replaced,
        htmlBytes,
        htmlSha256: sha256(html),
        source,
        ...(input.query && {
          live: true,
          tools: input.query.calls.map((c) => c.tool),
          querySha256: sha256(JSON.stringify(input.query)),
        }),
        ...(unpinned && { unpinned: true }),
      },
      result: "ok",
    });
    return { id, title, revisionId, replaced, unpinned, wasLive };
  });
  deps.log(line);
  return out;
}

/** Sets `retired_at` and clears the pin on the owner's unretired rows that match, then trims. */
async function retire(
  trx: Tx,
  deps: Deps,
  ownerId: string,
  match: Cond,
): Promise<{ id: string; title: string }[]> {
  const rows = await trx
    .updateTable("app.artifacts")
    .set({ retired_at: new Date(deps.now()), on_dashboard: false })
    .where("owner_id", "=", ownerId)
    .where("retired_at", "is", null)
    .where(match)
    .returning(["id", "title"])
    .execute();
  if (rows.length > 0) await trimRetired(trx, ownerId);
  return rows;
}

export async function deleteOwnArtifact(
  deps: Deps,
  userId: string,
  title: string,
): Promise<void> {
  const t = title.trim();
  if (!storable(t)) throw noTitle(t);
  const line = await withTx(deps.db, async (trx) => {
    await lockOwner(trx, userId);
    const [row] = await retire(trx, deps, userId, sameTitle(t));
    if (row === undefined) throw noTitle(t);
    return appendAudit(trx, {
      actorSub: userId,
      actorKind: "user",
      action: "artifact.delete",
      targetType: "artifact",
      targetId: row.id,
      after: { title: row.title },
      result: "ok",
    });
  });
  deps.log(line);
}

export async function readOwnArtifact(
  deps: Pick<Deps, "db">,
  userId: string,
  title: string,
): Promise<ArtifactRecord> {
  const t = title.trim();
  if (!storable(t)) throw noTitle(t);
  const row = await deps.db.kysely
    .selectFrom("app.artifacts")
    .select([...RECORD_COLUMNS])
    .where("owner_id", "=", userId)
    .where(sameTitle(t))
    .where("retired_at", "is", null)
    .executeTakeFirst();
  if (row === undefined) throw noTitle(t);
  return row;
}

/** The caller's own unretired artifacts and every pinned one, newest first. */
export function listArtifacts(
  deps: Pick<Deps, "db">,
  userId: string,
): Promise<ArtifactRow[]> {
  return deps.db.kysely
    .selectFrom("app.artifacts")
    .select([...ROW_COLUMNS])
    .where("retired_at", "is", null)
    .where((eb) =>
      eb.or([eb("owner_id", "=", userId), eb("on_dashboard", "=", true)]),
    )
    .orderBy("updated_at", "desc")
    .orderBy("id")
    .execute();
}

/** Null for a non-UUID id, a retired row, or a row neither the caller's nor pinned. */
export async function getArtifact(
  deps: Pick<Deps, "db">,
  userId: string,
  id: string,
): Promise<ArtifactRecord | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const row = await deps.db.kysely
    .selectFrom("app.artifacts")
    .select([...RECORD_COLUMNS])
    .where("id", "=", id)
    .where("retired_at", "is", null)
    .where((eb) =>
      eb.or([eb("owner_id", "=", userId), eb("on_dashboard", "=", true)]),
    )
    .executeTakeFirst();
  return row ?? null;
}

export async function retireArtifact(
  deps: Deps,
  viewer: ArtifactViewer,
  id: string,
): Promise<void> {
  const found = await getArtifact(deps, viewer.userId, id);
  if (found === null) throw notFound();
  if (found.owner_id !== viewer.userId && !viewer.isAdmin) {
    throw new HttpError(
      403,
      "forbidden",
      "Only the artifact's owner or an administrator can delete it.",
    );
  }
  const line = await withTx(deps.db, async (trx) => {
    await lockOwner(trx, found.owner_id);
    const [row] = await retire(
      trx,
      deps,
      found.owner_id,
      sql<boolean>`id = ${id} and (owner_id = ${viewer.userId} or on_dashboard)`,
    );
    if (row === undefined) throw notFound();
    return appendAudit(trx, {
      actorSub: viewer.userId,
      actorKind: "user",
      action: "artifact.retire",
      targetType: "artifact",
      targetId: id,
      after: { title: row.title },
      ip: viewer.ip,
      result: "ok",
    });
  });
  deps.log(line);
}

export async function setArtifactPinned(
  deps: Deps,
  viewer: ArtifactViewer,
  id: string,
  added: boolean,
): Promise<void> {
  const found = await getArtifact(deps, viewer.userId, id);
  if (found === null) throw notFound();
  if (!viewer.isAdmin) throw new HttpError(403, "forbidden", PIN_FORBIDDEN);
  await auditedWrite(
    deps,
    {
      actorSub: viewer.userId,
      actorKind: "user",
      action: added ? "artifact.pin" : "artifact.unpin",
      targetType: "artifact",
      targetId: id,
      after: { title: found.title },
      ip: viewer.ip,
    },
    async (trx) => {
      const row = await trx
        .updateTable("app.artifacts")
        .set({ on_dashboard: added })
        .where("id", "=", id)
        .where("retired_at", "is", null)
        .where((eb) =>
          eb.or([
            eb("owner_id", "=", viewer.userId),
            eb("on_dashboard", "=", true),
          ]),
        )
        .returning("id")
        .executeTakeFirst();
      if (row === undefined) throw notFound();
    },
  );
}

/** For `deps.accessRevoked`: retires all the member's artifacts and their pins. */
export async function retireMemberArtifacts(
  deps: Deps,
  userId: string,
): Promise<void> {
  const line = await withTx(deps.db, async (trx) => {
    await lockOwner(trx, userId);
    const rows = await retire(trx, deps, userId, sql<boolean>`true`);
    if (rows.length === 0) return null;
    return appendAudit(trx, {
      actorSub: null,
      actorKind: "system",
      action: "artifact.retire",
      targetType: "user",
      targetId: userId,
      after: { reason: "access_ended" },
      result: "ok",
    });
  });
  if (line !== null) deps.log(line);
}

/**
 * F2: the nightly backstop for a failed `retireMemberArtifacts` handler. Retires all
 * artifacts of every owner who is not an active member of `usersGroup`; returns how many owners it retired.
 */
export async function retireNonMemberArtifacts(
  deps: Deps,
  usersGroup: string,
): Promise<number> {
  const owners = await deps.db.kysely
    .selectFrom("app.artifacts as a")
    .innerJoin("app.users as u", "u.id", "a.owner_id")
    .select("a.owner_id")
    .distinct()
    .where("a.retired_at", "is", null)
    .where((eb) =>
      eb.or([
        eb("u.status", "<>", "active"),
        eb.not(
          eb.exists(
            eb
              .selectFrom("app.user_groups as g")
              .select("g.user_id")
              .whereRef("g.user_id", "=", "a.owner_id")
              .where("g.group_name", "=", usersGroup),
          ),
        ),
      ]),
    )
    .execute();
  let retired = 0;
  for (const { owner_id } of owners) {
    // One owner's failure must not leave the rest live until the next night.
    try {
      await retireMemberArtifacts(deps, owner_id);
      retired += 1;
    } catch (e) {
      deps.log(
        `error: artifact backstop ${owner_id} ${e instanceof Error ? e.name : "error"}`,
      );
    }
  }
  return retired;
}

/** A12: hard-deletes rows retired more than 30 days before `now`. */
export async function purgeRetiredArtifacts(
  db: Db,
  now: Date,
): Promise<number> {
  const r = await db.kysely
    .deleteFrom("app.artifacts")
    .where(
      "retired_at",
      "<",
      new Date(now.getTime() - ARTIFACT_RETENTION_DAYS * 86_400_000),
    )
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}
