import { appendAudit, sql, type Tx, withTx } from "@open-cowork/core";
import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError } from "../http/errors.js";
import { ended, type Principal, requireUser } from "../http/principal.js";
import { pageBackends } from "./cedar/compile.js";
import { appHostForbidIsLive } from "./policy/versions.js";
import {
  MCP_SCOPES,
  type McpScope,
  mintAppHostToken,
  mintDesktopToken,
} from "./tokens.js";

const isScope = (s: unknown): s is McpScope =>
  MCP_SCOPES.includes(s as McpScope);

/** `{}`, no body or `{scopes}`; anything else is 400 invalid_scope. */
async function requestedScopes(req: {
  text(): Promise<string>;
}): Promise<McpScope[]> {
  const text = await req.text();
  let raw: unknown = {};
  if (text.trim() !== "") {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HttpError(400, "invalid_request", "The body is not JSON");
    }
  }
  const scopes =
    typeof raw === "object" && raw !== null
      ? (raw as { scopes?: unknown }).scopes
      : undefined;
  if (scopes === undefined) return [...MCP_SCOPES];
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(isScope)) {
    throw new HttpError(400, "invalid_scope");
  }
  return MCP_SCOPES.filter((s) => scopes.includes(s));
}

/**
 * Holds the caller's session row until the mint commits, and answers a desktop session's expiry. A sign-out
 * waits for this transaction and then revokes its tokens; one that came first is a 401 here.
 */
async function holdSession(t: Tx, p: Principal): Promise<Date | null> {
  if (p.via === "browser") {
    const { rows } =
      await sql`select 1 from auth.session where id = ${p.sessionId} for share`.execute(
        t,
      );
    if (rows.length === 0) throw ended("unauthorized");
    return null;
  }
  const session = await t
    .selectFrom("app.sessions_desktop")
    .select("expires_at")
    .where("id", "=", p.sessionId)
    .where("revoked_at", "is", null)
    .forShare()
    .executeTakeFirst();
  if (session === undefined) throw ended("session_revoked");
  return session.expires_at;
}

/** `POST /v1/mcp/token`: the desktop's and plugin's org MCP token, keyed to the caller's session. */
export function tokenRoute(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.post("/v1/mcp/token", requireUser(deps), async (c) => {
    const p = c.var.principal as Principal;
    const scopes = await requestedScopes(c.req);
    const now = new Date(deps.now());
    // Only a desktop opens app pages, and only while one is vetted.
    const pages =
      p.via === "desktop" &&
      pageBackends(deps.config.mcp?.appResources).length > 0;
    const { minted, page, line } = await withTx(deps.db, async (t) => {
      const expiresAt = await holdSession(t, p);
      const minted = await mintDesktopToken(
        t,
        p.userId,
        p.sessionId,
        scopes,
        now,
      );
      const page =
        pages && expiresAt !== null
          ? await mintAppHostToken(t, p.userId, p.sessionId, expiresAt, now)
          : null;
      const line = await appendAudit(t, {
        actorSub: p.userId,
        actorKind: "user",
        action: "mcp.token.mint",
        targetType: "mcp_token",
        targetId: minted.tokenId,
        after: {
          clientKind: "desktop",
          scopes,
          ...(page !== null && { appHostTokenId: page.tokenId }),
        },
        ip: clientIp(c, deps.config),
        result: "ok",
      });
      return { minted, page, line };
    });
    deps.log(line);
    // Until then introspection answers inactive for the page credential, and the member only sees that no page opens.
    if (page !== null && !(await appHostForbidIsLive(deps.db)))
      deps.log("warn: app pages not_ready: publish the tool policy");
    return c.json({
      token: minted.token,
      expiresAt: minted.expiresAt.toISOString(),
      organizationId: p.orgId,
      resource: `${new URL(deps.config.publicUrl).origin}/mcp`,
      scopes,
      tokenType: "Bearer",
      // The client drops one without the other.
      ...(page !== null && {
        appHostToken: page.token,
        appHostExpiresAt: page.expiresAt.toISOString(),
      }),
    });
  });
  return app;
}
