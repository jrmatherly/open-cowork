import { createHash, timingSafeEqual } from "node:crypto";
import { appendAudit, type Db, sql, withTx } from "@open-cowork/core";
import { type Context, Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { COWORK_FILES_AUDIENCE } from "../direct/files-backend.js";
import { accessOf } from "../identity/access.js";
import { findActiveMcpToken } from "../mcp/tokens.js";
import { MEMBER_TOOLS_AUDIENCE } from "../member-tools/mcp.js";
import { REMOTE_SESSION_AUDIENCE } from "../remote-sessions/mcp.js";
import { HELPER_AUDIENCE } from "../skills/private.js";
import { type ProviderId, providerFromAudience } from "./providers.js";
import { storeDepsOf, tokenForUse } from "./store.js";

const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN = "urn:ietf:params:oauth:token-type:access_token";
const SUBJECT_TYPES = new Set(["access_token", ACCESS_TOKEN]);
const MAX_EXPIRES_IN = 300;
const DENIAL_EVERY_MS = 3_600_000;

export type ExchangeOk = {
  access_token: string;
  issued_token_type: typeof ACCESS_TOKEN;
  token_type: "Bearer";
  expires_in: number;
};

type Answer =
  | { status: 200; body: ExchangeOk }
  | { status: 400 | 401 | 503; body: { error: string } };

const refuse = (status: 400 | 401 | 503, error: string): Answer => ({
  status,
  body: { error },
});

/**
 * True when some permit grant matches the user (directly, by a group, or `all`)
 * on one of the provider's vMCP backends. Automation allow-list entries grant
 * nothing, so they are skipped. A coarse re-check: Cedar stays authoritative.
 */
export async function userMayUseProvider(
  db: Db,
  userId: string,
  groups: string[],
  p: ProviderId,
): Promise<boolean> {
  const provider = await db.kysely
    .selectFrom("app.upstream_providers")
    .select("vmcp_backends")
    .where("id", "=", p)
    .executeTakeFirst();
  if (provider === undefined || provider.vmcp_backends.length === 0)
    return false;
  const rows = await db.kysely
    .selectFrom("app.mcp_grants")
    .select(["subject_type", "subject", "conditions"])
    .where("effect", "=", "permit")
    .where("backend", "in", provider.vmcp_backends)
    .execute();
  return rows.some((r) => {
    const conditions = (r.conditions ?? {}) as { clientKind?: string };
    if (conditions.clientKind === "automation") return false;
    if (r.subject_type === "all") return true;
    if (r.subject_type === "user") return r.subject === userId;
    return r.subject !== null && groups.includes(r.subject);
  });
}

/** One `upstream.exchange_denied` row per user and provider per hour: vMCP retries on every request. */
async function auditDenial(
  deps: ServerDeps,
  userId: string,
  p: ProviderId,
  reason: string,
): Promise<void> {
  const now = new Date(deps.now());
  const since = new Date(now.getTime() - DENIAL_EVERY_MS);
  const line = await withTx(deps.db, async (t) => {
    const recent = await sql<{ n: number }>`
      select count(*)::int as n from app.audit_log
      where action = 'upstream.exchange_denied' and target_id = ${userId}
        and after->>'provider' = ${p} and ts > ${since}`.execute(t);
    if ((recent.rows[0]?.n ?? 0) > 0) return null;
    return appendAudit(t, {
      actorSub: null,
      actorKind: "system",
      action: "upstream.exchange_denied",
      targetType: "user",
      targetId: userId,
      after: { provider: p, reason },
      result: "denied",
    });
  });
  if (line !== null) deps.log(line);
}

/** RFC 8693 for vMCP: the subject token's user gets their own provider token, never anyone else's. */
export async function exchangeForUpstream(
  deps: ServerDeps,
  input: { subjectToken: string; audience: string },
): Promise<Answer> {
  const now = new Date(deps.now());
  const row = await findActiveMcpToken(deps.db, input.subjectToken, now);
  // A page credential reads the helper's index and reaches no service (D108).
  if (row === null || row.client_kind === "app-host")
    return refuse(400, "invalid_grant");
  const access = await accessOf(deps.db, deps.config, row.user_id);
  if (access === null || !access.isMember) return refuse(400, "invalid_grant");
  const p = providerFromAudience(input.audience);
  if (p === null) return refuse(400, "invalid_target");
  // A disabled provider is off for everyone, connected or not.
  const provider = await deps.db.kysely
    .selectFrom("app.upstream_providers")
    .select("enabled")
    .where("id", "=", p)
    .executeTakeFirst();
  if (provider?.enabled !== true) return refuse(400, "invalid_grant");
  if (!(await userMayUseProvider(deps.db, row.user_id, access.groups, p))) {
    await auditDenial(deps, row.user_id, p, "no_grant");
    return refuse(400, "invalid_grant");
  }
  if (row.client_kind === "automation") {
    const optedIn = await deps.db.kysely
      .selectFrom("app.upstream_connections")
      .select("allow_automations")
      .where("user_id", "=", row.user_id)
      .where("provider", "=", p)
      .executeTakeFirst();
    if (optedIn !== undefined && !optedIn.allow_automations) {
      await auditDenial(deps, row.user_id, p, "automation_not_opted_in");
      return refuse(400, "invalid_grant");
    }
    if (optedIn === undefined) return refuse(400, "invalid_grant");
  }
  const t = await tokenForUse(storeDepsOf(deps), row.user_id, p);
  if (!t.ok) {
    return t.reason === "transient"
      ? refuse(503, "temporarily_unavailable")
      : refuse(400, "invalid_grant");
  }
  const left =
    t.expiresAt === null
      ? MAX_EXPIRES_IN
      : // Read again: a failed early refresh may have taken seconds.
        Math.floor((t.expiresAt.getTime() - deps.now()) / 1000);
  return {
    status: 200,
    body: {
      access_token: t.accessToken,
      issued_token_type: ACCESS_TOKEN,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.min(MAX_EXPIRES_IN, left)),
    },
  };
}

/** Our own backends on :8081, which take the member's token itself and refuse a wrong client kind there. */
const ECHO_AUDIENCES = new Set([
  REMOTE_SESSION_AUDIENCE,
  COWORK_FILES_AUDIENCE,
  MEMBER_TOOLS_AUDIENCE,
]);

/** The token goes only from vMCP to our own :8081 endpoint, so echoing it adds no holder. */
const echo = (subjectToken: string, expiresIn: number): Answer => ({
  status: 200,
  body: {
    access_token: subjectToken,
    issued_token_type: ACCESS_TOKEN,
    token_type: "Bearer",
    expires_in: expiresIn,
  },
});

/**
 * S1, S2: any live member token but a page credential, answered back with at most 300 s left. A refusal here
 * would hide the backend from the member's desktop for stock vMCP's shared cache window.
 */
async function echoMemberToken(
  deps: ServerDeps,
  subjectToken: string,
): Promise<Answer> {
  const now = deps.now();
  const row = await findActiveMcpToken(deps.db, subjectToken, new Date(now));
  if (row === null || row.client_kind === "app-host")
    return refuse(400, "invalid_grant");
  const access = await accessOf(deps.db, deps.config, row.user_id);
  if (access === null || !access.isMember) return refuse(400, "invalid_grant");
  const left = Math.floor((row.expires_at.getTime() - now) / 1000);
  return echo(subjectToken, Math.max(1, Math.min(MAX_EXPIRES_IN, left)));
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/** HTTP Basic with each half URL-decoded (RFC 6749 §2.3.1), or form `client_id`/`client_secret`. */
function clientOf(
  header: string | undefined,
  form: URLSearchParams,
): { id: string; secret: string } | null {
  const m = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header ?? "");
  if (m !== null) {
    const pair = Buffer.from(m[1] as string, "base64").toString("utf8");
    const colon = pair.indexOf(":");
    if (colon < 0) return null;
    try {
      return {
        id: decodeURIComponent(pair.slice(0, colon)),
        secret: decodeURIComponent(pair.slice(colon + 1)),
      };
    } catch {
      return null;
    }
  }
  const id = form.get("client_id");
  const secret = form.get("client_secret");
  return id !== null && secret !== null ? { id, secret } : null;
}

/** `POST /oauth/token` on the internal listener. */
export function stsRoute(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const send = (c: Context<AppEnv>, a: Answer) => {
    c.header("cache-control", "no-store");
    c.header("pragma", "no-cache");
    return c.json(a.body, a.status);
  };
  app.post("/oauth/token", async (c) => {
    const mcp = deps.config.mcp;
    const form = new URLSearchParams(await c.req.text());
    const creds = clientOf(c.req.header("authorization"), form);
    const authed =
      mcp?.exchangeClientSecret !== undefined &&
      creds !== null &&
      [
        same(creds.id, mcp.introspection.clientId),
        same(creds.secret, mcp.exchangeClientSecret),
      ].every(Boolean);
    if (!authed) return send(c, refuse(401, "invalid_client"));
    const grantType = form.get("grant_type");
    // vMCP's health probe: it must always succeed, or the backend is marked unhealthy for every session.
    if (grantType === "client_credentials") {
      c.header("cache-control", "no-store");
      return c.json({
        access_token: "ocw-probe",
        token_type: "Bearer",
        expires_in: 60,
      });
    }
    if (grantType !== TOKEN_EXCHANGE)
      return send(c, refuse(400, "unsupported_grant_type"));
    const subjectToken = form.get("subject_token");
    const audience = form.get("audience");
    const requested = form.get("requested_token_type");
    if (
      subjectToken === null ||
      audience === null ||
      !SUBJECT_TYPES.has(form.get("subject_token_type") ?? "") ||
      (requested !== null && requested !== ACCESS_TOKEN)
    ) {
      return send(c, refuse(400, "invalid_request"));
    }
    // vMCP has introspected this token already, and the helper's `catalogFor` and `connectCard` decide what it may see. A refusal would hide the composite tools.
    if (audience === HELPER_AUDIENCE)
      return send(c, echo(subjectToken, MAX_EXPIRES_IN));
    if (ECHO_AUDIENCES.has(audience))
      return send(c, await echoMemberToken(deps, subjectToken));
    return send(c, await exchangeForUpstream(deps, { subjectToken, audience }));
  });
  return app;
}
