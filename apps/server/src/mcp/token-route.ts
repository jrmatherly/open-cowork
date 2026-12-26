import { appendAudit, withTx } from "@open-cowork/core";
import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { pageBackends } from "./cedar/compile.js";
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

/** The page credential of a desktop's sign-in, or null while no page is vetted and for any other session. */
async function pageCredential(deps: ServerDeps, p: Principal, now: Date) {
  if (
    p.via !== "desktop" ||
    pageBackends(deps.config.mcp?.appResources).length === 0
  )
    return null;
  const session = await deps.db.kysely
    .selectFrom("app.sessions_desktop")
    .select("expires_at")
    .where("id", "=", p.sessionId)
    .executeTakeFirstOrThrow();
  return mintAppHostToken(
    deps.db,
    p.userId,
    p.sessionId,
    session.expires_at,
    now,
  );
}

/** `POST /v1/mcp/token`: the desktop's and plugin's org MCP token, keyed to the caller's session. */
export function tokenRoute(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.post("/v1/mcp/token", requireUser(deps), async (c) => {
    const p = c.var.principal as Principal;
    const scopes = await requestedScopes(c.req);
    const now = new Date(deps.now());
    const minted = await mintDesktopToken(
      deps.db,
      p.userId,
      p.sessionId,
      scopes,
      now,
    );
    const page = await pageCredential(deps, p, now);
    const line = await withTx(deps.db, (t) =>
      appendAudit(t, {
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
      }),
    );
    deps.log(line);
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
