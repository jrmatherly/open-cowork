import { appendAudit, type Config, type Db, withTx } from "@open-cowork/core";
import { Hono } from "hono";
import * as oauth from "oauth4webapi";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { registerDcrClient } from "./dcr.js";
import {
  type ConnectionStatus,
  checkScopeOverride,
  effectiveScopes,
  isProviderId,
  loadProvider,
  missingScopes,
  type ProviderId,
  scopeRuleOf,
} from "./providers.js";
import { disconnect, type StoreDeps } from "./store.js";

export type UpstreamConnectionAdminView = {
  id: string;
  userId: string;
  userEmail: string;
  provider: ProviderId;
  status: ConnectionStatus;
  externalAccountLabel: string | null;
  scopes: string[];
  /** Effective provider scopes the connection never requested: the user must reconnect to get them. */
  missingScopes: string[];
  allowAutomations: boolean;
  connectedAt: Date;
  accessExpiresAt: Date | null;
  refreshExpiresAt: Date | null;
  lastUsedAt: Date | null;
  lastError: string | null;
};

export type ProviderAdminView = {
  id: ProviderId;
  displayName: string;
  kind: "static" | "mcp_dcr";
  enabled: boolean;
  allowAutomationsDefault: boolean;
  /** The override when one is set, else the catalogue default. */
  scopes: string[];
  defaultScopes: string[];
  scopesOverridden: boolean;
  scopesEditable: boolean;
  /** null: any scope; else the only scopes an override may hold. */
  allowedScopes: string[] | null;
  /** Every override must hold these. */
  requiredScopes: string[];
  /** The catalogue default moved after the override was saved. */
  defaultChangedSinceOverride: boolean;
  vmcpBackends: string[];
  /** Static: `config.upstream` has the client; DCR: a client is registered. Secrets are never reported. */
  clientConfigured: boolean;
  dcrRegisteredAt: Date | null;
  refreshWindowDays: number | null;
  refreshMaxDays: number | null;
};

/** For P6's connections page; no token field ever leaves this function. */
export async function listUpstreamConnections(
  db: Db,
  filter: { userId?: string; provider?: ProviderId },
): Promise<UpstreamConnectionAdminView[]> {
  let q = db.kysely
    .selectFrom("app.upstream_connections as c")
    .innerJoin("app.users as u", "u.id", "c.user_id")
    .innerJoin("app.upstream_providers as p", "p.id", "c.provider")
    .select([
      "p.scopes",
      "p.scopes_override",
      "c.id",
      "c.user_id",
      "u.email",
      "c.provider",
      "c.status",
      "c.external_account_label",
      "c.granted_scopes",
      "c.requested_scopes",
      "c.allow_automations",
      "c.connected_at",
      "c.access_expires_at",
      "c.refresh_expires_at",
      "c.last_used_at",
      "c.last_error",
    ])
    .orderBy("c.provider")
    .orderBy("c.user_id");
  if (filter.userId !== undefined) q = q.where("c.user_id", "=", filter.userId);
  if (filter.provider !== undefined)
    q = q.where("c.provider", "=", filter.provider);
  return (await q.execute()).map((r) => ({
    id: r.id,
    userId: r.user_id,
    userEmail: r.email,
    provider: r.provider as ProviderId,
    status: r.status,
    externalAccountLabel: r.external_account_label,
    scopes: r.granted_scopes,
    missingScopes:
      r.status === "connected"
        ? missingScopes(effectiveScopes(r), r.requested_scopes)
        : [],
    allowAutomations: r.allow_automations,
    connectedAt: r.connected_at,
    accessExpiresAt: r.access_expires_at,
    refreshExpiresAt: r.refresh_expires_at,
    lastUsedAt: r.last_used_at,
    lastError: r.last_error,
  }));
}

/** Admin revoke: the row stays as `revoked`, both token pairs cleared. A leaver's pending row is left to `revokePending`. */
export async function revokeUpstreamConnection(
  deps: StoreDeps,
  id: string,
  actorSub: string,
): Promise<void> {
  const row = await deps.db.kysely
    .selectFrom("app.upstream_connections")
    .select(["user_id", "provider"])
    .where("id", "=", id)
    .executeTakeFirst();
  if (row === undefined || !isProviderId(row.provider)) {
    throw new HttpError(404, "not_found");
  }
  await disconnect(deps, row.user_id, row.provider, {
    sub: actorSub,
    via: "admin",
  });
}

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const s = new Set(a);
  return s.size === new Set(b).size && b.every((x) => s.has(x));
};

export function listUpstreamProviders(
  db: Db,
  config: Config,
): Promise<ProviderAdminView[]> {
  return providerViews(db.kysely, config);
}

/** Takes a transaction too, so the PATCH audits the view it just wrote. */
async function providerViews(
  k: Db["kysely"],
  config: Config,
  id?: ProviderId,
): Promise<ProviderAdminView[]> {
  let q = k.selectFrom("app.upstream_providers").selectAll().orderBy("id");
  if (id !== undefined) q = q.where("id", "=", id);
  const rows = await q.execute();
  return rows
    .filter((r) => isProviderId(r.id))
    .map((r) => ({
      id: r.id as ProviderId,
      displayName: r.display_name,
      kind: r.kind,
      enabled: r.enabled,
      allowAutomationsDefault: r.allow_automations_default,
      scopes: effectiveScopes(r),
      defaultScopes: r.scopes,
      scopesOverridden: r.scopes_override !== null,
      ...scopeRuleOf(r.id as ProviderId),
      defaultChangedSinceOverride:
        r.scopes_override !== null &&
        !sameSet(r.scopes_override_base ?? [], r.scopes),
      vmcpBackends: r.vmcp_backends,
      clientConfigured:
        r.kind === "static"
          ? config.upstream?.[r.id as keyof NonNullable<Config["upstream"]>] !==
            undefined
          : r.dcr_client_id !== null,
      dcrRegisteredAt: r.dcr_registered_at,
      refreshWindowDays: r.refresh_window_days,
      refreshMaxDays: r.refresh_max_days,
    }));
}

const PATCH = z
  .object({
    enabled: z.boolean().optional(),
    allowAutomationsDefault: z.boolean().optional(),
    scopes: z.array(z.string().min(1).max(200)).max(100).nullable().optional(),
    requireReconnect: z.literal(true).optional(),
  })
  .strict();

/** The stored override columns for a requested list: null when it resets or equals the default. */
function overrideColumns(scopes: string[] | null, defaults: string[]) {
  if (scopes === null || sameSet(scopes, defaults))
    return { scopes_override: null, scopes_override_base: null };
  return { scopes_override: scopes, scopes_override_base: defaults };
}

/** The audited fields: the body's keys, with `scopes` as the effective list beside `scopesOverridden`. */
function auditFields(
  keys: string[],
  v: ProviderAdminView,
): Record<string, unknown> {
  return Object.fromEntries(
    keys.flatMap((k) =>
      k === "scopes"
        ? [
            ["scopes", v.scopes],
            ["scopesOverridden", v.scopesOverridden],
          ]
        : [[k, v[k as keyof ProviderAdminView]]],
    ),
  );
}

/** Can the provider's metadata (DCR) or endpoints (static) be reached? Answers a reason, never a secret. */
async function reachability(
  deps: ServerDeps,
  id: ProviderId,
): Promise<{ ok: boolean; detail: string }> {
  const p = await loadProvider(deps.db, deps.config, id);
  const fetchImpl = deps.fetch ?? fetch;
  const signal = AbortSignal.timeout(10_000);
  try {
    if (p.kind === "mcp_dcr" && p.mcpResourceUrl !== null) {
      const resource = new URL(
        p.mcpResourceUrl.split("?")[0] ?? p.mcpResourceUrl,
      );
      const rs = await oauth.processResourceDiscoveryResponse(
        resource,
        await oauth.resourceDiscoveryRequest(resource, {
          [oauth.customFetch]: fetchImpl,
          signal,
        }),
      );
      const issuer = rs.authorization_servers?.[0];
      if (issuer === undefined)
        return {
          ok: false,
          detail: "no authorization server in the resource metadata",
        };
      await oauth.processDiscoveryResponse(
        new URL(issuer),
        await oauth.discoveryRequest(new URL(issuer), {
          [oauth.customFetch]: fetchImpl,
          signal,
          algorithm: "oauth2",
        }),
      );
      return {
        ok: true,
        detail:
          p.client === null
            ? "metadata reachable; not registered yet"
            : "metadata reachable; registered",
      };
    }
    if (p.client === null)
      return { ok: false, detail: "client not configured" };
    if (p.authorizeUrl === null)
      return { ok: false, detail: "no authorize URL" };
    const res = await fetchImpl(p.authorizeUrl, {
      method: "GET",
      redirect: "manual",
      signal,
    });
    return res.status < 500
      ? { ok: true, detail: `authorize endpoint answered ${res.status}` }
      : { ok: false, detail: `authorize endpoint answered ${res.status}` };
  } catch (e) {
    return {
      ok: false,
      detail: `unreachable (${e instanceof Error ? e.name : "error"})`,
    };
  }
}

/** `/api/admin/upstream-providers*`: P6's upstream page builds on these. */
export function upstreamAdminRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);
  const providerId = (raw: string | undefined): ProviderId => {
    if (raw === undefined || !isProviderId(raw))
      throw new HttpError(404, "not_found");
    return raw;
  };
  const view = async (id: ProviderId, k = deps.db.kysely) =>
    (await providerViews(k, deps.config, id))[0];

  app.get("/api/admin/upstream-providers", admin, async (c) =>
    c.json({ providers: await listUpstreamProviders(deps.db, deps.config) }),
  );

  app.patch("/api/admin/upstream-providers/:id", admin, async (c) => {
    const p = c.var.principal as Principal;
    const id = providerId(c.req.param("id"));
    const { requireReconnect, ...body } = await readBody(c, PATCH);
    const scopes =
      body.scopes === undefined || body.scopes === null
        ? body.scopes
        : [...new Set(body.scopes)];
    if (requireReconnect && scopes === undefined)
      throw new HttpError(
        400,
        "invalid_request",
        "requireReconnect is accepted only with scopes",
      );
    if (scopes !== undefined) {
      const refused = checkScopeOverride(id, scopes);
      if (refused !== null)
        throw new HttpError(400, refused.error, refused.message);
    }
    const now = new Date(deps.now());
    const line = await withTx(deps.db, async (t) => {
      // Locked, so a seed landing mid-request can't change the default the override is based on.
      await t
        .selectFrom("app.upstream_providers")
        .select("id")
        .where("id", "=", id)
        .forUpdate()
        .execute();
      const before = await view(id, t);
      if (before === undefined) throw new HttpError(404, "not_found");
      await t
        .updateTable("app.upstream_providers")
        .set({
          ...(body.enabled !== undefined && { enabled: body.enabled }),
          ...(body.allowAutomationsDefault !== undefined && {
            allow_automations_default: body.allowAutomationsDefault,
          }),
          ...(scopes !== undefined &&
            overrideColumns(scopes, before.defaultScopes)),
          updated_at: now,
        })
        .where("id", "=", id)
        .execute();
      const reset = requireReconnect
        ? Number(
            (
              await t
                .updateTable("app.upstream_connections")
                .set({
                  status: "reconnect_required",
                  last_error: "scopes_changed",
                  updated_at: now,
                })
                .where("provider", "=", id)
                .where("status", "=", "connected")
                .executeTakeFirst()
            ).numUpdatedRows,
          )
        : undefined;
      const after = await view(id, t);
      if (after === undefined) throw new HttpError(404, "not_found");
      const keys = Object.keys(body);
      return appendAudit(t, {
        actorSub: p.userId,
        actorKind: "user",
        action: "upstream.provider.updated",
        targetType: "upstream_provider",
        targetId: id,
        before: auditFields(keys, before),
        after: {
          ...auditFields(keys, after),
          ...(reset !== undefined && { connectionsReset: reset }),
        },
        ip: clientIp(c, deps.config),
        result: "ok",
      });
    });
    deps.log(line);
    return c.json(await view(id));
  });

  app.post("/api/admin/upstream-providers/:id/register", admin, async (c) => {
    const p = c.var.principal as Principal;
    const id = providerId(c.req.param("id"));
    const force = c.req.query("force") === "1";
    const provider = await loadProvider(deps.db, deps.config, id);
    if (provider.kind !== "mcp_dcr") return c.json({ error: "not_dcr" }, 400);
    if (provider.client !== null && !force)
      return c.json({ error: "already_registered" }, 409);
    try {
      await registerDcrClient(
        deps.db,
        deps.config.keyring,
        provider,
        deps.fetch ?? fetch,
        { force: true },
      );
    } catch (e) {
      deps.log(
        `upstream: ${id} registration failed (${e instanceof Error ? e.name : "error"})`,
      );
      return c.json({ error: "registration_failed" }, 502);
    }
    // A new client orphans every user's grant with the old one.
    const reset = force
      ? Number(
          (
            await deps.db.kysely
              .updateTable("app.upstream_connections")
              .set({
                status: "reconnect_required",
                last_error: "client_reregistered",
                updated_at: new Date(deps.now()),
              })
              .where("provider", "=", id)
              .where("status", "=", "connected")
              .executeTakeFirst()
          ).numUpdatedRows,
        )
      : 0;
    deps.log(
      await withTx(deps.db, (t) =>
        appendAudit(t, {
          actorSub: p.userId,
          actorKind: "user",
          action: "upstream.provider.registered",
          targetType: "upstream_provider",
          targetId: id,
          after: { force, connectionsReset: reset },
          ip: clientIp(c, deps.config),
          result: "ok",
        }),
      ),
    );
    return c.json(await view(id));
  });

  app.post("/api/admin/upstream-providers/:id/test", admin, async (c) =>
    c.json(await reachability(deps, providerId(c.req.param("id")))),
  );

  return app;
}
