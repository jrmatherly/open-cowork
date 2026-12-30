import { randomBytes } from "node:crypto";
import {
  type AuditRow,
  type Db,
  hashToken,
  listAudit,
  mintToken,
  randomUserCode,
  sql,
} from "@open-cowork/core";
import { testConfig } from "@open-cowork/core/testing";
import { Context, type Hono } from "hono";
import type { Auth } from "../auth/auth.js";
import type { AppEnv } from "../deps.js";
import type { PocketClaims } from "../identity/claims.js";
import {
  type PocketIdAdmin,
  PocketIdError,
  type PocketUser,
} from "../identity/pocket-id.js";
import { request, unreachablePocket } from "./kit.js";
import { type MockIdp, runLogin } from "./mock-idp.js";

const DAY_MS = 86_400_000;
const later = () => new Date(Date.now() + DAY_MS);

export const U1 = "00000000-0000-4000-8000-000000000001";
export const U2 = "00000000-0000-4000-8000-000000000002";
export const U3 = "00000000-0000-4000-8000-000000000003";
export const U4 = "00000000-0000-4000-8000-000000000004";
export const U5 = "00000000-0000-4000-8000-000000000005";
export const U6 = "00000000-0000-4000-8000-000000000006";

export const PUBLIC = new URL(testConfig.publicUrl).host;
export const ADMIN = new URL(testConfig.adminUrl).host;
export const WS = "ws-0123456789.test";

/** Claims for `sub` as a member of `groups`. */
export function member(
  sub: string,
  groups: string[] = ["cowork_users"],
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

/** The newest audit row for `action`. */
export async function lastAuditOf(
  db: Db,
  action: string,
): Promise<AuditRow | undefined> {
  return (await listAudit(db, { limit: 1, action }))[0];
}

/** How many audit rows exist. */
export async function auditCount(db: Db): Promise<number> {
  const r = await sql<{
    n: number;
  }>`select count(*)::int as n from app.audit_log`.execute(db.kysely);
  return r.rows[0]?.n ?? 0;
}

/** A Hono context whose request carries `xff` as `x-forwarded-for`, or none. */
export function ctxWith(xff: string | undefined): Context {
  const headers = new Headers();
  if (xff !== undefined) headers.set("x-forwarded-for", xff);
  return new Context(new Request("http://x.test/", { headers }));
}

export const ISS = testConfig.pocketId.issuer;

/** A fetch that records each request and answers page n with `pages[n - 1]`. */
export function fakeFetch(calls: Request[], pages: unknown[]): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    calls.push(req);
    const n = Number(new URL(req.url).searchParams.get("pagination[page]"));
    return Response.json(pages[n - 1]);
  };
}

/** A Pocket ID that lists and reads `users` (404 for any other id); its writes time out. */
export function fakePocket(users: PocketUser[]): PocketIdAdmin {
  return {
    ...unreachablePocket(),
    listUsers: async () => users,
    getUser: async (id) => {
      const u = users.find((x) => x.id === id);
      if (u === undefined) throw new PocketIdError(404);
      return u;
    },
  };
}

/** A Pocket user in the groups named `groups` (id `g-<name>`) plus `extra`. */
export function pocketUser(
  id: string,
  opts: {
    email?: string | null;
    disabled?: boolean;
    groups?: string[];
    extra?: PocketUser["groups"];
  } = {},
): PocketUser {
  const named = (opts.groups ?? []).map((name) => ({
    id: `g-${name}`,
    name,
    friendlyName: name,
  }));
  return {
    id,
    email: opts.email === undefined ? `${id}@x.test` : opts.email,
    username: id,
    name: id,
    disabled: opts.disabled ?? false,
    groups: [...named, ...(opts.extra ?? [])],
  };
}

/** A user (active unless `status` is given) with `groups`, written directly, with no login audit row. */
/** An active model-key row for `userId` with placeholder bytes: CLI MCP tokens live only while their owner has one. */
export async function seedModelKey(db: Db, userId: string): Promise<void> {
  await db.kysely
    .insertInto("app.llm_keys")
    .values({
      user_id: userId,
      prefix: "ocw_k_test",
      sha256: randomBytes(32),
      ciphertext: randomBytes(16),
      nonce: randomBytes(12),
      key_id: "k1",
    })
    .execute();
}

export async function seedUser(
  db: Db,
  id: string,
  opts: { groups?: string[]; status?: "active" | "disabled" | "removed" } = {},
): Promise<void> {
  const groups = opts.groups ?? ["cowork_users"];
  await db.kysely
    .insertInto("app.users")
    .values({ id, email: `${id}@x.test`, name: id, status: opts.status })
    .execute();
  if (groups.length === 0) return;
  await db.kysely
    .insertInto("app.groups")
    .values(groups.map((name) => ({ name, friendly_name: name })))
    .onConflict((oc) => oc.column("name").doNothing())
    .execute();
  await db.kysely
    .insertInto("app.user_groups")
    .values(groups.map((group_name) => ({ user_id: id, group_name })))
    .execute();
}

/** Gives a seeded user the administrator role. */
export async function makeAdmin(db: Db, userId: string): Promise<void> {
  const name = "cowork_admins";
  await db.kysely
    .insertInto("app.groups")
    .values({ name, friendly_name: name })
    .onConflict((oc) => oc.column("name").doNothing())
    .execute();
  await db.kysely
    .insertInto("app.user_groups")
    .values({ user_id: userId, group_name: name })
    .execute();
}

/** A live `sessions_desktop` row for `userId`; returns its token. */
export async function createDesktopSessionRow(
  db: Db,
  userId: string,
  via: "handoff" | "workspace" = "handoff",
): Promise<string> {
  const { token, sha256 } = mintToken("session");
  await db.kysely
    .insertInto("app.sessions_desktop")
    .values({ sha256, user_id: userId, via, expires_at: later() })
    .execute();
  return token;
}

/** The `sessions_desktop` row for `token`. */
export function sessionRow(db: Db, token: string) {
  return db.kysely
    .selectFrom("app.sessions_desktop")
    .selectAll()
    .where("sha256", "=", hashToken(token))
    .executeTakeFirstOrThrow();
}

/** A live desktop session for `userId`; returns its id, which a desktop token needs as its subject. */
export const seedDesktopSession = async (db: Db, userId: string) =>
  (await sessionRow(db, await createDesktopSessionRow(db, userId))).id;

/** How many unrevoked desktop sessions `userId` has. */
export async function liveDesktopSessions(
  db: Db,
  userId: string,
): Promise<number> {
  const r = await db.kysely
    .selectFrom("app.sessions_desktop")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

/** An unrevoked MCP token for `userId`; returns the token. */
export async function insertMcpToken(db: Db, userId: string): Promise<string> {
  const { token, sha256 } = mintToken("mcp");
  await db.kysely
    .insertInto("app.mcp_tokens")
    .values({
      sha256,
      user_id: userId,
      client_kind: "desktop",
      client_id: "openwork-desktop",
      subject_ref: null,
      expires_at: later(),
    })
    .execute();
  return token;
}

/** How many unrevoked MCP tokens `userId` has. */
export async function liveMcpTokens(db: Db, userId: string): Promise<number> {
  const r = await db.kysely
    .selectFrom("app.mcp_tokens")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

/** How many Better Auth sessions belong to `userId`'s linked Better Auth user. */
export async function betterAuthSessions(
  db: Db,
  userId: string,
): Promise<number> {
  const r = await sql<{ n: number }>`
    select count(*)::int as n from auth.session s
    join app.users u on u.ba_user_id = s."userId"
    where u.id = ${userId}`.execute(db.kysely);
  return r.rows[0]?.n ?? 0;
}

/** An unused handoff grant for `userId` in the test org; returns the grant. */
export async function insertGrant(db: Db, userId: string): Promise<string> {
  const { token, sha256 } = mintToken("grant");
  await db.kysely
    .insertInto("app.handoff_grants")
    .values({
      sha256,
      user_id: userId,
      org_id: testConfig.org.id,
      desktop_scheme: "openwork",
      expires_at: later(),
    })
    .execute();
  return token;
}

/** Posts the handoff exchange for `grant` on the public host. */
export function exchange(
  app: Hono<AppEnv>,
  grant: string,
  headers?: Record<string, string>,
): Promise<Response> {
  return request(app, "POST", "/v1/auth/desktop-handoff/exchange", {
    body: { grant },
    host: PUBLIC,
    headers,
  });
}

/** A device code; `userId` is set only when given. Returns the user code. */
export async function insertDeviceCode(
  db: Db,
  opts: {
    userId?: string;
    status?: "pending" | "approved" | "denied" | "consumed";
  } = {},
): Promise<string> {
  const userCode = randomUserCode();
  await db.kysely
    .insertInto("app.device_codes")
    .values({
      device_sha256: randomBytes(32),
      user_code: userCode,
      client_id: "openwork-desktop-device",
      status: opts.status,
      user_id: opts.userId ?? null,
      org_id: opts.userId === undefined ? null : testConfig.org.id,
      expires_at: later(),
    })
    .execute();
  return userCode;
}

export type DeviceStart = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};

/** Starts a device sign-in on the public host; fails unless it answers 200. */
export async function startBody(app: Hono<AppEnv>): Promise<DeviceStart> {
  const r = await request(app, "POST", "/api/auth/device/code", {
    body: { client_id: "openwork-desktop-device" },
    host: PUBLIC,
  });
  if (r.status !== 200) throw new Error(`device start returned ${r.status}`);
  return (await r.json()) as DeviceStart;
}

/** One token poll for `s` on the public host; `override` replaces body fields. */
export async function poll(
  app: Hono<AppEnv>,
  s: Pick<DeviceStart, "device_code">,
  override: Record<string, string> = {},
  headers?: Record<string, string>,
): Promise<{
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: tests read either body shape.
  body: any;
}> {
  const r = await request(app, "POST", "/api/auth/device/token", {
    body: {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: s.device_code,
      client_id: "openwork-desktop-device",
      ...override,
    },
    host: PUBLIC,
    headers,
  });
  return { status: r.status, body: await r.json() };
}

/** Signs `sub` in and approves `userCode` on the verification page. */
export async function approveAs(
  app: Hono<AppEnv>,
  idp: MockIdp,
  sub: string,
  userCode: string,
): Promise<Response> {
  const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub });
  if (cookie === null) throw new Error(`${sub} did not sign in`);
  return request(app, "POST", "/device", {
    host: PUBLIC,
    cookie,
    form: { user_code: userCode, decision: "approve" },
  });
}

/** The `device_codes` row for `deviceCode`. */
export function deviceRow(db: Db, deviceCode: string) {
  return db.kysely
    .selectFrom("app.device_codes")
    .selectAll()
    .where("device_sha256", "=", hashToken(deviceCode))
    .executeTakeFirstOrThrow();
}
