import { type Db, sql } from "@open-cowork/core";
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
