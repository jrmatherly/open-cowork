import {
  type AuditEvent,
  appendAudit,
  type Config,
  type Db,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import type { PocketClaims } from "./claims.js";

export type CoworkUser = {
  id: string;
  email: string;
  name: string | null;
  status: "active" | "disabled" | "removed";
  isAdmin: boolean;
};

/** Creates the single org row, or renames it to match config. */
export async function ensureOrg(db: Db, org: Config["org"]): Promise<void> {
  await db.kysely
    .insertInto("app.orgs")
    .values({ id: org.id, slug: org.slug, name: org.name })
    .onConflict((oc) =>
      oc.column("id").doUpdateSet({ slug: org.slug, name: org.name }),
    )
    .execute();
}

/**
 * Records a Pocket ID sign-in: a member's user row, groups and org membership
 * are brought in line with the claims; a non-member gets only a denied audit row.
 */
export async function recordLogin(
  deps: Pick<ServerDeps, "db" | "config" | "now" | "log">,
  c: PocketClaims,
): Promise<"ok" | "not_member"> {
  const { db, config, log } = deps;
  const now = new Date(deps.now());
  const audit = (result: AuditEvent["result"]): AuditEvent => ({
    actorSub: c.sub,
    actorKind: "user",
    action: "identity.login",
    result,
  });

  if (!c.groups.includes(config.pocketId.usersGroup)) {
    log(await withTx(db, (t) => appendAudit(t, audit("denied"))));
    return "not_member";
  }

  const groups = [...new Set(c.groups)];
  const isAdmin = groups.includes(config.pocketId.adminsGroup);
  const line = await withTx(db, async (t) => {
    await t
      .insertInto("app.users")
      .values({
        id: c.sub,
        email: c.email,
        name: c.name,
        status: "active",
        is_admin: isAdmin,
        last_login_at: now,
        synced_at: now,
        created_at: now,
      })
      .onConflict((oc) =>
        oc.column("id").doUpdateSet({
          email: c.email,
          name: c.name,
          status: "active",
          is_admin: isAdmin,
          last_login_at: now,
          synced_at: now,
        }),
      )
      .execute();
    await t
      .insertInto("app.groups")
      .values(
        groups.map((name) => ({
          name,
          friendly_name: name,
          pocket_id: null,
          synced_at: now,
        })),
      )
      .onConflict((oc) => oc.column("name").doNothing())
      .execute();
    await t
      .deleteFrom("app.user_groups")
      .where("user_id", "=", c.sub)
      .execute();
    await t
      .insertInto("app.user_groups")
      .values(groups.map((group_name) => ({ user_id: c.sub, group_name })))
      .execute();
    const role = isAdmin ? "admin" : "member";
    await t
      .insertInto("app.memberships")
      .values({
        user_id: c.sub,
        org_id: config.org.id,
        role,
        created_at: now,
      })
      .onConflict((oc) =>
        oc.columns(["user_id", "org_id"]).doUpdateSet({ role }),
      )
      .execute();
    return appendAudit(t, audit("ok"));
  });
  log(line);
  return "ok";
}

/** Points the user `sub` at its Better Auth user. */
export async function linkAccount(
  db: Db,
  sub: string,
  baUserId: string,
): Promise<void> {
  await db.kysely
    .updateTable("app.users")
    .set({ ba_user_id: baUserId })
    .where("id", "=", sub)
    .execute();
}
