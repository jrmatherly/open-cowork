import { randomBytes } from "node:crypto";
import { appendAudit, hashToken, open, seal, withTx } from "@open-cowork/core";
import { type Context, Hono } from "hono";
import * as oauth from "oauth4webapi";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError } from "../http/errors.js";
import { memberAccess } from "../http/member-access.js";
import {
  type ConnectionRow,
  connectCancelledPage,
  connectedPage,
  connectFailedPage,
  connectionsPage,
  notMemberPage,
} from "../http/pages.js";
import { type Principal, requireBrowser } from "../http/principal.js";
import { createStartTicket, usableConnections } from "./connections-route.js";
import {
  buildAuthorizeUrl,
  exchangeCode,
  validateCallback,
} from "./oauth-client.js";
import { isProviderId, loadProvider, redirectUriFor } from "./providers.js";
import {
  disconnect,
  saveConnection,
  setAutomationOptIn,
  storeDepsOf,
} from "./store.js";

const pkceAad = (stateId: string) => Buffer.from(`upstream-pkce:${stateId}`);

/**
 * The browser half of connecting an account: the one-time start link, the
 * provider's callback, and `/connections` for the CLI and workspaces.
 */
export function browserRoutes(deps: ServerDeps): Hono<AppEnv> {
  const { config } = deps;
  const app = new Hono<AppEnv>();
  const now = () => new Date(deps.now());
  const noStore = (c: Context) => c.header("cache-control", "no-store");

  /** Signed out → sign-in and back; not a member → the no-access page; else the user. */
  const member = async (c: Context) => {
    const access = await memberAccess(deps, deps.config, c);
    if (access === "signed_out") {
      const back = new URL(c.req.url);
      return {
        page: c.redirect(
          `/auth/sign-in?next=${encodeURIComponent(back.pathname + back.search)}`,
        ),
      };
    }
    if (access === "not_member") {
      return {
        page: c.html(notMemberPage(deps.config.pocketId.usersGroup), 403),
      };
    }
    return { access };
  };

  // Hono runs GET handlers for HEAD; a link preview must neither use a ticket nor mint one.
  for (const path of ["/oauth/upstream/start", "/connections"]) {
    app.use(path, async (c, next) => {
      if (c.req.method !== "HEAD") return next();
      return c.body(null, 405, { allow: "GET" });
    });
  }

  app.get("/oauth/upstream/start", async (c) => {
    noStore(c);
    // The ticket must not leak to the provider through Referer.
    c.header("referrer-policy", "no-referrer");
    const m = await member(c);
    if ("page" in m) return m.page;
    const ticket = c.req.query("t") ?? "";
    const row = await deps.db.kysely
      .selectFrom("app.upstream_connect_states")
      .selectAll()
      .where("start_ticket_sha256", "=", hashToken(ticket))
      .where("ticket_used_at", "is", null)
      .where("expires_at", ">", now())
      .executeTakeFirst();
    if (row === undefined) return c.json({ error: "invalid_ticket" }, 400);
    if (row.user_id !== m.access.user.id)
      return c.json({ error: "forbidden" }, 403);
    if (!isProviderId(row.provider))
      return c.json({ error: "invalid_ticket" }, 400);
    const provider = await loadProvider(deps.db, deps.config, row.provider);
    if (!provider.enabled || provider.client === null) {
      return c.json({ error: "provider_unavailable" }, 400);
    }
    const state = randomBytes(32).toString("base64url");
    const verifier = provider.pkce ? oauth.generateRandomCodeVerifier() : null;
    const sealed =
      verifier === null
        ? null
        : await seal(
            config.keyring,
            Buffer.from(verifier, "utf8"),
            pkceAad(row.id),
          );
    const used = await deps.db.kysely
      .updateTable("app.upstream_connect_states")
      .set({
        ticket_used_at: now(),
        state_sha256: hashToken(state),
        pkce_verifier_enc: sealed?.ciphertext ?? null,
        pkce_verifier_nonce: sealed?.nonce ?? null,
        pkce_verifier_key_id: sealed?.keyId ?? null,
        requested_scopes: provider.scopes,
      })
      .where("id", "=", row.id)
      .where("ticket_used_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    if (used === undefined) return c.json({ error: "invalid_ticket" }, 400);
    const url = buildAuthorizeUrl(provider, {
      state,
      codeChallenge:
        verifier === null
          ? null
          : await oauth.calculatePKCECodeChallenge(verifier),
      redirectUri: row.redirect_uri,
    });
    return c.redirect(url.href);
  });

  app.get(
    "/oauth/upstream/callback/:provider",
    async (c, next) => {
      noStore(c);
      await next();
    },
    requireBrowser(deps, "public"),
    async (c) => {
      const principal = c.var.principal as Principal;
      const id = c.req.param("provider") ?? "";
      if (!isProviderId(id)) throw new HttpError(404, "not_found");
      const params = new URL(c.req.url).searchParams;
      const provider = await loadProvider(deps.db, deps.config, id);
      if (provider.client === null)
        return c.json({ error: "provider_unavailable" }, 400);
      const checked = validateCallback(
        provider,
        params,
        params.get("state") ?? "",
      );
      const state = params.get("state") ?? "";
      const row = await deps.db.kysely
        .selectFrom("app.upstream_connect_states")
        .selectAll()
        .where("state_sha256", "=", hashToken(state))
        .where("provider", "=", id)
        .executeTakeFirst();
      if (!checked.ok && checked.error === "invalid_callback") {
        return c.json({ error: "invalid_callback" }, 400);
      }
      if (
        row === undefined ||
        row.consumed_at !== null ||
        row.expires_at <= now()
      ) {
        return c.json({ error: "invalid_state" }, 400);
      }
      if (row.user_id !== principal.userId)
        return c.json({ error: "forbidden" }, 403);
      // Single use, even when the provider reported an error.
      const consumed = await deps.db.kysely
        .updateTable("app.upstream_connect_states")
        .set({ consumed_at: now() })
        .where("id", "=", row.id)
        .where("consumed_at", "is", null)
        .returning("id")
        .executeTakeFirst();
      if (consumed === undefined)
        return c.json({ error: "invalid_state" }, 400);
      if (!checked.ok) return c.html(connectCancelledPage(), 400);
      const verifier =
        row.pkce_verifier_enc === null ||
        row.pkce_verifier_nonce === null ||
        row.pkce_verifier_key_id === null
          ? null
          : (
              await open(
                config.keyring,
                {
                  ciphertext: Buffer.from(row.pkce_verifier_enc),
                  nonce: Buffer.from(row.pkce_verifier_nonce),
                  keyId: row.pkce_verifier_key_id,
                },
                pkceAad(row.id),
              )
            ).toString("utf8");
      let tokens: Awaited<ReturnType<typeof exchangeCode>>;
      try {
        tokens = await exchangeCode(
          provider,
          {
            code: checked.code,
            codeVerifier: verifier,
            redirectUri: row.redirect_uri,
          },
          deps.fetch ?? fetch,
          { now: now() },
        );
      } catch (e) {
        // The name only: a message can carry provider text.
        deps.log(
          `upstream: ${id} code exchange failed (${e instanceof Error ? e.name : "error"})`,
        );
        return c.html(connectFailedPage(), 502);
      }
      await saveConnection(
        storeDepsOf(deps),
        principal.userId,
        id,
        tokens,
        row.requested_scopes,
      );
      deps.log(
        await withTx(deps.db, (t) =>
          appendAudit(t, {
            actorSub: principal.userId,
            actorKind: "user",
            action: "upstream.connected",
            targetType: "upstream_provider",
            targetId: id,
            after: { scopes: tokens.scopes, account: tokens.account.label },
            ip: clientIp(c, deps.config),
            result: "ok",
          }),
        ),
      );
      return c.html(connectedPage(provider.displayName));
    },
  );

  app.get("/connections", async (c) => {
    noStore(c);
    // Under no-referrer a browser posts this page's forms with `Origin: null`, which the origin check refuses.
    c.header("referrer-policy", "same-origin");
    const m = await member(c);
    if ("page" in m) return m.page;
    const items = await usableConnections(deps, {
      userId: m.access.user.id,
      groups: m.access.groups,
    } as Principal);
    const mine = await deps.db.kysely
      .selectFrom("app.upstream_connections")
      .select(["provider", "allow_automations", "external_account_label"])
      .where("user_id", "=", m.access.user.id)
      .execute();
    const keepsGrant = new Set(
      (
        await deps.db.kysely
          .selectFrom("app.upstream_providers")
          .select("id")
          .where("revoke_url", "is", null)
          .execute()
      ).map((r) => r.id),
    );
    const rows: ConnectionRow[] = [];
    for (const item of items) {
      const own = mine.find((r) => r.provider === item.id);
      const status = item.needsReconnect
        ? item.connectedForMe
          ? "new_permissions"
          : "reconnect_required"
        : item.connectedForMe
          ? "connected"
          : "not_connected";
      const ticket =
        status === "connected"
          ? null
          : await createStartTicket(
              deps.db,
              m.access.user.id,
              item.id,
              redirectUriFor(config.publicUrl, item.id),
              now(),
            );
      rows.push({
        id: item.id,
        name: item.name,
        status,
        label: own?.external_account_label ?? null,
        connectUrl:
          ticket === null ? null : `/oauth/upstream/start?t=${ticket}`,
        allowAutomations: own?.allow_automations ?? false,
        keepsGrant: keepsGrant.has(item.id),
      });
    }
    return c.html(connectionsPage(rows));
  });

  const browser = requireBrowser(deps, "public");
  app.post("/connections/:provider/disconnect", browser, async (c) => {
    const p = c.var.principal as Principal;
    const id = c.req.param("provider");
    if (!isProviderId(id)) throw new HttpError(404, "not_found");
    await disconnect(storeDepsOf(deps), p.userId, id, {
      sub: p.userId,
      kind: "user",
      via: "self",
    });
    return c.redirect("/connections", 303);
  });

  app.post("/connections/:provider/automations", browser, async (c) => {
    const p = c.var.principal as Principal;
    const id = c.req.param("provider");
    if (!isProviderId(id)) throw new HttpError(404, "not_found");
    const form = new URLSearchParams(await c.req.text());
    await setAutomationOptIn(deps.db, p.userId, id, form.get("allow") === "on");
    return c.redirect("/connections", 303);
  });

  return app;
}
