import { type AuditRow, type Db, listAudit, sql } from "@open-cowork/core";
import { testConfig } from "@open-cowork/core/testing";
import type { Auth } from "../auth/auth.js";
import type { PocketClaims } from "../identity/claims.js";

export const U1 = "00000000-0000-4000-8000-000000000001";
export const U2 = "00000000-0000-4000-8000-000000000002";
export const U3 = "00000000-0000-4000-8000-000000000003";
export const U4 = "00000000-0000-4000-8000-000000000004";
export const U5 = "00000000-0000-4000-8000-000000000005";

export const PUBLIC = new URL(testConfig.publicUrl).host;
export const ADMIN = new URL(testConfig.adminUrl).host;
export const WS = "ws-0123456789.test";

/** Claims for `sub` as a member of `groups`. */
export function member(
  sub: string,
  groups: string[] = ["cowork-users"],
): PocketClaims {
  return { sub, email: `${sub}@x.test`, name: sub, groups };
}

/** The Better Auth session `cookie` carries, or null. */
export function sessionOf(auth: Auth, cookie: string) {
  return auth.api.getSession({ headers: new Headers({ cookie }) });
}

/** How many Better Auth sessions exist. */
export async function authSessions(db: Db): Promise<number> {
  const r = await sql<{
    n: number;
  }>`select count(*)::int as n from auth.session`.execute(db.kysely);
  return r.rows[0]?.n ?? 0;
}

/** The `app.users` row with id `id`, or undefined. */
export function rowOf(db: Db, _table: "users", id: string) {
  return db.kysely
    .selectFrom("app.users")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
}

/** The group names `userId` belongs to, sorted. */
export async function groupsOf(db: Db, userId: string): Promise<string[]> {
  const rows = await db.kysely
    .selectFrom("app.user_groups")
    .select("group_name")
    .where("user_id", "=", userId)
    .orderBy("group_name")
    .execute();
  return rows.map((r) => r.group_name);
}

/** The user's role in `orgId`, or undefined. */
export async function roleOf(db: Db, userId: string, orgId: string) {
  const r = await db.kysely
    .selectFrom("app.memberships")
    .select("role")
    .where("user_id", "=", userId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  return r?.role;
}

/** The newest audit row. */
export async function lastAudit(db: Db): Promise<AuditRow | undefined> {
  return (await listAudit(db, { limit: 1 }))[0];
}
