import { randomBytes, randomUUID } from "node:crypto";
import { type Db, hashToken } from "@open-cowork/core";
import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import {
  effectiveScopes,
  isProviderId,
  missingScopes,
  type ProviderId,
  redirectUriFor,
} from "./providers.js";
import { disconnect, listConnectionsForUser, storeDepsOf } from "./store.js";
import { userMayUseProvider } from "./sts-route.js";

const TICKET_TTL_MS = 10 * 60_000;

/** One item of the MIT client's `/v1/mcp-connections` list. Always `oauth`: the desktop opens its API-key dialog only for `apikey`. */
export type McpConnectionItem = {
  id: ProviderId;
  name: string;
  url: string;
  authType: "oauth";
  credentialMode: "per_member";
  exposeDirectly: false;
  connected: true;
  connectedForMe: boolean;
  connectedAt: string | null;
  needsReconnect: boolean;
  credentialHealth: "ready" | "reconnect_required" | "unknown";
  reconnectActionOwner: "member";
  grantedScopes: string[];
  externalAccountId: string | null;
};

/**
 * A one-time connect ticket for `/oauth/upstream/start`: 32 random bytes,
 * stored only as its sha256, valid for 10 minutes.
 */
export async function createStartTicket(
  db: Db,
  userId: string,
  p: ProviderId,
  redirectUri: string,
  now: Date = new Date(),
): Promise<string> {
  const ticket = randomBytes(32).toString("base64url");
  await db.kysely
    .insertInto("app.upstream_connect_states")
    .values({
      id: randomUUID(),
      start_ticket_sha256: hashToken(ticket),
      user_id: userId,
      provider: p,
      redirect_uri: redirectUri,
      created_at: now,
      expires_at: new Date(now.getTime() + TICKET_TTL_MS),
    })
    .execute();
  return ticket;
}

/** Enabled providers this user holds a grant on, with their own connection state. */
export async function usableConnections(
  deps: ServerDeps,
  p: Pick<Principal, "userId" | "groups">,
): Promise<McpConnectionItem[]> {
  const providers = await deps.db.kysely
    .selectFrom("app.upstream_providers")
    .select(["id", "display_name", "display_url", "scopes", "scopes_override"])
    .where("enabled", "=", true)
    .orderBy("id")
    .execute();
  const mine = new Map(
    (await listConnectionsForUser(deps.db, p.userId)).map((c) => [
      c.provider,
      c,
    ]),
  );
  const items: McpConnectionItem[] = [];
  for (const row of providers) {
    if (!isProviderId(row.id)) continue;
    if (!(await userMayUseProvider(deps.db, p.userId, p.groups, row.id)))
      continue;
    const c = mine.get(row.id);
    // A grant made before the admin widened the scopes still works, so it stays connectedForMe.
    const reconnect =
      c !== undefined &&
      (c.status !== "connected" ||
        missingScopes(effectiveScopes(row), c.requestedScopes).length > 0);
    items.push({
      id: row.id,
      name: row.display_name,
      url: row.display_url,
      authType: "oauth",
      credentialMode: "per_member",
      exposeDirectly: false,
      connected: true,
      connectedForMe: c?.status === "connected",
      connectedAt: c?.connectedAt?.toISOString() ?? null,
      needsReconnect: reconnect,
      credentialHealth:
        c === undefined
          ? "unknown"
          : reconnect
            ? "reconnect_required"
            : "ready",
      reconnectActionOwner: "member",
      grantedScopes: c?.grantedScopes ?? [],
      externalAccountId: c?.externalAccountId ?? null,
    });
  }
  return items;
}

/** The MIT client's "connect your account" contract. No `my-credential` route: no API-key fallback at launch (D22). */
export function connectionsRoute(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const user = requireUser(deps);

  const usable = async (
    p: Principal,
    id: string,
  ): Promise<McpConnectionItem> => {
    const item = (await usableConnections(deps, p)).find((c) => c.id === id);
    if (item === undefined) throw new HttpError(404, "not_found");
    return item;
  };

  app.get("/v1/mcp-connections", user, async (c) => {
    const p = c.var.principal as Principal;
    return c.json({ connections: await usableConnections(deps, p) });
  });

  app.get("/v1/mcp-connections/presets", user, (c) => c.json({ presets: [] }));

  // The desktop shows the create call's message, so "Add connector" says where to go instead of a bare 404. It shows its own text when discover fails, then lets the member go on to create.
  app.on(
    "POST",
    ["/v1/mcp-connections", "/v1/mcp-connections/discover"],
    user,
    () => {
      throw new HttpError(
        404,
        "feature_disabled",
        "Connectors are managed by your administrator in the admin portal.",
      );
    },
  );

  app.get("/v1/mcp-connections/:id/connect/start", user, async (c) => {
    const p = c.var.principal as Principal;
    const item = await usable(p, c.req.param("id"));
    if (item.connectedForMe && !item.needsReconnect)
      return c.json({ status: "connected", authorizeUrl: null });
    const ticket = await createStartTicket(
      deps.db,
      p.userId,
      item.id,
      redirectUriFor(deps.config.publicUrl, item.id),
      new Date(deps.now()),
    );
    const url = new URL("/oauth/upstream/start", deps.config.publicUrl);
    url.searchParams.set("t", ticket);
    return c.json({ status: "needs_auth", authorizeUrl: url.href });
  });

  const selfDisconnect = async (p: Principal, id: string) => {
    if (!isProviderId(id)) throw new HttpError(404, "not_found");
    await disconnect(storeDepsOf(deps), p.userId, id, {
      sub: p.userId,
      via: "self",
    });
  };
  for (const path of [
    "/v1/mcp-connections/:id/disconnect-my-account",
    "/v1/oauth-providers/:id/disconnect",
  ]) {
    app.post(path, user, async (c) => {
      await selfDisconnect(
        c.var.principal as Principal,
        c.req.param("id") ?? "",
      );
      return c.json({ ok: true });
    });
  }

  return app;
}
