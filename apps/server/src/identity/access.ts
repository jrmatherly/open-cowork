import {
  appendAudit,
  type Config,
  type Db,
  sql,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import type { CoworkUser } from "./login.js";

export type Access = {
  user: CoworkUser;
  groups: string[];
  isMember: boolean;
  isAdmin: boolean;
};

/** The user's group names, sorted; the introspection `groups` claim. */
export async function liveGroups(db: Db, userId: string): Promise<string[]> {
  const rows = await db.kysely
    .selectFrom("app.user_groups")
    .select("group_name")
    .where("user_id", "=", userId)
    .orderBy("group_name")
    .execute();
  return rows.map((r) => r.group_name);
}

/** What `userId` may do now, from the synced rows; null for an unknown user. */
export async function accessOf(
  db: Db,
  config: Config,
  userId: string,
): Promise<Access | null> {
  const row = await db.kysely
    .selectFrom("app.users")
    .select(["id", "email", "name", "status", "is_admin"])
    .where("id", "=", userId)
    .executeTakeFirst();
  if (row === undefined) return null;
  const groups = await liveGroups(db, userId);
  const isMember =
    row.status === "active" && groups.includes(config.pocketId.usersGroup);
  return {
    user: {
      id: row.id,
      email: row.email,
      name: row.name,
      status: row.status,
      isAdmin: row.is_admin,
    },
    groups,
    isMember,
    isAdmin: isMember && groups.includes(config.pocketId.adminsGroup),
  };
}

/**
 * Revokes every session, token, grant and approved device code the user holds,
 * then runs the `accessRevoked` handlers once the revocation has committed.
 */
export async function endAccess(
  deps: ServerDeps,
  userId: string,
  reason: "removed" | "disabled" | "not_member",
): Promise<void> {
  const { db, log } = deps;
  const now = new Date(deps.now());
  const line = await withTx(db, async (t) => {
    await t
      .updateTable("app.sessions_desktop")
      .set({ revoked_at: now })
      .where("user_id", "=", userId)
      .where("revoked_at", "is", null)
      .execute();
    // A user never linked to Better Auth has a null ba_user_id, which matches no row.
    await sql`
      delete from auth.session
      where "userId" = (select ba_user_id from app.users where id = ${userId})`.execute(
      t,
    );
    await t
      .updateTable("app.mcp_tokens")
      .set({ revoked_at: now })
      .where("user_id", "=", userId)
      .where("revoked_at", "is", null)
      .execute();
    await t
      .deleteFrom("app.handoff_grants")
      .where("user_id", "=", userId)
      .where("used_at", "is", null)
      .execute();
    await t
      .deleteFrom("app.device_codes")
      .where("user_id", "=", userId)
      .where("status", "=", "approved")
      .execute();
    return appendAudit(t, {
      actorSub: null,
      actorKind: "system",
      action: "identity.access_ended",
      targetType: "user",
      targetId: userId,
      after: { reason },
      result: "ok",
    });
  });
  log(line);
  for (const handler of deps.accessRevoked) {
    try {
      await handler(userId);
    } catch (e) {
      const name = e instanceof Error ? e.name : "unknown";
      log(`error: accessRevoked ${handler.name || "anonymous"} ${name}`);
    }
  }
}
