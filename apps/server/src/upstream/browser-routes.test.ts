import { hashToken } from "@open-cowork/core";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { lastAuditOf, PUBLIC, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { fakeAs } from "../testing/upstream.js";
import { listUpstreamProviders } from "./admin.js";
import { createStartTicket } from "./connections-route.js";
import {
  PROVIDER_CATALOGUE,
  PROVIDER_IDS,
  type ProviderId,
  redirectUriFor,
  seedProviders,
} from "./providers.js";
import { saveConnection, storeDepsOf } from "./store.js";

const TEN_MIN = 600_000;

forEachServerEngine(
  "upstream browser connect flow",
  ({ db, deps, config, app, idp, clock }) => {
    let alice: string;
    let bob: string;
    const provider = fakeAs((as) =>
      as.post("/login/oauth/access_token", (c) =>
        c.json({
          access_token: "ghu_live",
          token_type: "bearer",
          expires_in: 28800,
          refresh_token: "ghr_live",
          refresh_token_expires_in: 15811200,
          scope: "",
        }),
      ),
    );

    beforeAll(async () => {
      deps.config = {
        ...config,
        upstream: {
          github: { clientId: "gh-client", clientSecret: "gh-secret" },
          slack: { clientId: "sl-client", clientSecret: "sl-secret" },
        },
      };
      deps.fetch = provider.fetch;
      alice =
        (await runLogin(app, idp, { host: PUBLIC, sub: U1 })).cookie ?? "";
      bob = (await runLogin(app, idp, { host: PUBLIC, sub: U2 })).cookie ?? "";
    });

    beforeEach(async () => {
      for (const t of [
        "app.upstream_connect_states",
        "app.upstream_connections",
        "app.mcp_grants",
      ] as const)
        await db.kysely.deleteFrom(t).execute();
      await db.kysely.deleteFrom("app.upstream_providers").execute();
      await seedProviders(db, deps.config);
      await db.kysely
        .updateTable("app.upstream_providers")
        .set({ enabled: true })
        .where("id", "in", ["github", "slack"])
        .execute();
      for (const backend of ["github", "slack"]) {
        await db.kysely
          .insertInto("app.mcp_grants")
          .values({
            subject_type: "group",
            subject: "cowork_users",
            backend,
            effect: "permit",
            actions: ["call"],
            created_by: "admin",
          })
          .execute();
      }
      provider.seen.length = 0;
    });

    const ticket = (userId = U1, p: ProviderId = "github") =>
      createStartTicket(
        db,
        userId,
        p,
        redirectUriFor(config.publicUrl, p),
        new Date(deps.now()),
      );
    const start = (t: string, cookie = alice) =>
      request(app, "GET", `/oauth/upstream/start?t=${t}`, { cookie });
    const states = () =>
      db.kysely.selectFrom("app.upstream_connect_states").selectAll().execute();
    /** Runs start and returns the state the provider would send back. */
    async function started(cookie = alice, p: "github" | "slack" = "github") {
      const res = await start(
        await ticket(cookie === alice ? U1 : U2, p),
        cookie,
      );
      expect(res.status).toBe(302);
      return new URL(res.headers.get("location") ?? "");
    }
    const callback = (
      p: string,
      params: Record<string, string>,
      cookie = alice,
    ) =>
      request(
        app,
        "GET",
        `/oauth/upstream/callback/${p}?${new URLSearchParams(params)}`,
        { cookie },
      );

    test("start_without_session_redirects_to_sign_in_with_next", async () => {
      const t = await ticket();
      const res = await request(app, "GET", `/oauth/upstream/start?t=${t}`);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        `/auth/sign-in?next=${encodeURIComponent(`/oauth/upstream/start?t=${t}`)}`,
      );
    });

    test("start_non_member_gets_not_member_page_403", async () => {
      await db.kysely
        .deleteFrom("app.user_groups")
        .where("user_id", "=", U2)
        .execute();
      try {
        const res = await start(await ticket(U2), bob);
        expect(res.status).toBe(403);
        expect(await res.text()).toContain("cowork_users");
      } finally {
        await db.kysely
          .insertInto("app.user_groups")
          .values({ user_id: U2, group_name: "cowork_users" })
          .execute();
      }
    });

    test("start_rejects_other_session_user", async () => {
      const res = await start(await ticket(U1), bob);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
      expect((await states())[0]?.state_sha256).toBeNull();
    });

    test("start_ticket_is_single_use", async () => {
      const t = await ticket();
      expect((await start(t)).status).toBe(302);
      const again = await start(t);
      expect(again.status).toBe(400);
      expect(await again.json()).toEqual({ error: "invalid_ticket" });
      const expired = await ticket();
      clock.advance(TEN_MIN + 1);
      expect((await start(expired)).status).toBe(400);
      expect((await start("not-a-ticket")).status).toBe(400);
    });

    test("head_neither_uses_a_ticket_nor_mints_one", async () => {
      const t = await ticket();
      expect(
        (
          await request(app, "HEAD", `/oauth/upstream/start?t=${t}`, {
            cookie: alice,
          })
        ).status,
      ).toBe(405);
      expect(
        (await request(app, "HEAD", "/connections", { cookie: alice })).status,
      ).toBe(405);
      expect(await states()).toHaveLength(1);
      expect((await start(t)).status).toBe(302);
    });

    test.each(
      PROVIDER_IDS.filter((id) => PROVIDER_CATALOGUE[id].kind === "static"),
    )("a_static_provider_without_a_client_is_unavailable %s", async (id) => {
      await db.kysely
        .updateTable("app.upstream_providers")
        .set({ enabled: true })
        .where("id", "=", id)
        .execute();
      const configured = deps.config;
      deps.config = { ...configured, upstream: undefined };
      try {
        const res = await start(await ticket(U1, id));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "provider_unavailable" });
        const views = await listUpstreamProviders(db, deps.config);
        expect(views.find((v) => v.id === id)).toMatchObject({
          enabled: true,
          clientConfigured: false,
        });
      } finally {
        deps.config = configured;
      }
    });

    test("start_redirects_with_pkce_and_state", async () => {
      const url = await started();
      expect(url.origin + url.pathname).toBe(
        "https://github.com/login/oauth/authorize",
      );
      expect(url.searchParams.get("client_id")).toBe("gh-client");
      expect(url.searchParams.get("redirect_uri")).toBe(
        `${config.publicUrl}/oauth/upstream/callback/github`,
      );
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      const state = url.searchParams.get("state") ?? "";
      const row = (await states())[0];
      expect(
        Buffer.from(row?.state_sha256 ?? []).equals(hashToken(state)),
      ).toBe(true);
      expect(row?.pkce_verifier_enc).not.toBeNull();
      expect(row?.ticket_used_at).not.toBeNull();
      const slack = await started(alice, "slack");
      expect(slack.searchParams.has("code_challenge")).toBe(false);
    });

    test("callback_success_saves_and_bumps_connectedAt", async () => {
      const state = (await started()).searchParams.get("state") ?? "";
      const res = await callback("github", { code: "c1", state });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Return to OpenWork");
      const token = provider.seen.find(
        (s) => s.url.pathname === "/login/oauth/access_token",
      );
      expect(token?.form.get("code")).toBe("c1");
      expect(token?.form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      const conn = await db.kysely
        .selectFrom("app.upstream_connections")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(conn).toMatchObject({
        user_id: U1,
        provider: "github",
        status: "connected",
      });
      expect((await lastAuditOf(db, "upstream.connected"))?.actorSub).toBe(U1);
      clock.advance(1000);
      const second = (await started()).searchParams.get("state") ?? "";
      await callback("github", { code: "c2", state: second });
      const again = await db.kysely
        .selectFrom("app.upstream_connections")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(again.connected_at.getTime()).toBeGreaterThan(
        conn.connected_at.getTime(),
      );
    });

    test("callback_rejects_replayed_state", async () => {
      const state = (await started()).searchParams.get("state") ?? "";
      expect((await callback("github", { code: "c", state })).status).toBe(200);
      const replay = await callback("github", { code: "c", state });
      expect(replay.status).toBe(400);
      expect(await replay.json()).toEqual({ error: "invalid_state" });
    });

    test("callback_rejects_expired_state_after_10_min", async () => {
      const state = (await started()).searchParams.get("state") ?? "";
      clock.advance(TEN_MIN + 1);
      const res = await callback("github", { code: "c", state });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_state" });
    });

    test("callback_rejects_other_session_user", async () => {
      const state = (await started()).searchParams.get("state") ?? "";
      expect((await callback("github", { code: "c", state }, bob)).status).toBe(
        403,
      );
      expect(
        await db.kysely
          .selectFrom("app.upstream_connections")
          .selectAll()
          .execute(),
      ).toHaveLength(0);
    });

    test("callback_rejects_wrong_iss", async () => {
      const state = (await started()).searchParams.get("state") ?? "";
      const res = await callback("github", {
        code: "c",
        state,
        iss: "https://evil.example.test",
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_callback" });
      expect(
        await db.kysely
          .selectFrom("app.upstream_connections")
          .selectAll()
          .execute(),
      ).toHaveLength(0);
    });

    test("callback_provider_error_writes_nothing", async () => {
      const state = (await started()).searchParams.get("state") ?? "";
      const res = await callback("github", { error: "access_denied", state });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Connection cancelled");
      expect(
        await db.kysely
          .selectFrom("app.upstream_connections")
          .selectAll()
          .execute(),
      ).toHaveLength(0);
    });

    test("connections_page_lists_only_usable_providers_and_escapes_labels", async () => {
      await db.kysely
        .updateTable("app.upstream_providers")
        .set({ display_name: "<script>x</script>" })
        .where("id", "=", "slack")
        .execute();
      const res = await request(app, "GET", "/connections", { cookie: alice });
      expect(res.status).toBe(200);
      const page = await res.text();
      expect(page).toContain("&lt;script&gt;x&lt;/script&gt;");
      expect(page).not.toContain("<script>");
      expect(page).not.toContain("<style");
      expect(page).toContain("/oauth/upstream/start?t=");
      expect(page).not.toContain("Notion");
      expect(res.headers.get("referrer-policy")).toBe("same-origin");
    });

    const overrideGithub = (scopes: string[]) =>
      db.kysely
        .updateTable("app.upstream_providers")
        .set({ scopes_override: scopes })
        .where("id", "=", "github")
        .execute();

    test("start_and_callback_record_requested_scopes", async () => {
      await overrideGithub(["repo"]);
      const state = (await started()).searchParams.get("state") ?? "";
      expect((await states())[0]?.requested_scopes).toEqual(["repo"]);
      await callback("github", { code: "c", state });
      const conn = await db.kysely
        .selectFrom("app.upstream_connections")
        .select(["requested_scopes", "granted_scopes"])
        .executeTakeFirstOrThrow();
      expect(conn).toEqual({ requested_scopes: ["repo"], granted_scopes: [] });
    });

    test("connections_page_offers_reconnect_after_scopes_widen", async () => {
      await overrideGithub(["repo"]);
      const state = (await started()).searchParams.get("state") ?? "";
      await callback("github", { code: "c", state });
      const github = async () => {
        const page = await (
          await request(app, "GET", "/connections", { cookie: alice })
        ).text();
        return page.slice(page.indexOf("GitHub"));
      };
      expect(await github()).not.toContain("new permissions");
      await overrideGithub(["repo", "read:org"]);
      const after = await github();
      // Still working, so not worded like a dead connection.
      expect(after).toContain("Connected; reconnect for new permissions");
      expect(after).not.toContain("Needs reconnecting");
      expect(after).toMatch(
        /<a href="\/oauth\/upstream\/start\?t=[^"]+">Reconnect<\/a>/,
      );
    });

    test("connections_page_says_which_vendors_keep_the_grant", async () => {
      await db.kysely
        .updateTable("app.upstream_providers")
        .set({ enabled: true })
        .where("id", "=", "microsoft")
        .execute();
      await db.kysely
        .insertInto("app.mcp_grants")
        .values({
          subject_type: "group",
          subject: "cowork_users",
          backend: "ms365",
          effect: "permit",
          actions: ["call"],
          created_by: "admin",
        })
        .execute();
      const item = async (name: string) => {
        const page = await (
          await request(app, "GET", "/connections", { cookie: alice })
        ).text();
        return (
          page.split("<li>").find((li) => li.includes(`<h2>${name}</h2>`)) ?? ""
        );
      };
      const keeps = (name: string) =>
        `Disconnecting removes our copy. ${name} keeps the access you granted until you remove it in your account there.`;
      const before = await item("Microsoft 365");
      expect(before).toContain("Not connected");
      expect(before).not.toContain(keeps("Microsoft 365"));

      for (const p of ["microsoft", "slack"] as const)
        await saveConnection(
          storeDepsOf(deps),
          U1,
          p,
          {
            accessToken: "a",
            accessExpiresAt: null,
            refreshToken: null,
            refreshExpiresAt: null,
            scopes: [],
            account: { id: null, label: null },
          },
          PROVIDER_CATALOGUE[p].scopes,
        );
      expect(await item("Microsoft 365")).toContain(keeps("Microsoft 365"));
      const slack = await item("Slack");
      expect(slack).toContain("<p>Connected</p>");
      expect(slack).not.toContain("Disconnecting removes our copy");

      await db.kysely
        .updateTable("app.upstream_providers")
        .set({ scopes_override: ["openid", "Mail.Read.Shared"] })
        .where("id", "=", "microsoft")
        .execute();
      const widened = await item("Microsoft 365");
      expect(widened).toContain("Connected; reconnect for new permissions");
      expect(widened).toContain(keeps("Microsoft 365"));

      await db.kysely
        .updateTable("app.upstream_connections")
        .set({ status: "reconnect_required" })
        .where("provider", "=", "microsoft")
        .execute();
      const broken = await item("Microsoft 365");
      expect(broken).toContain("Needs reconnecting");
      expect(broken).toContain(keeps("Microsoft 365"));
    });

    test("connections_without_session_redirects_to_sign_in", async () => {
      const res = await request(app, "GET", "/connections");
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        "/auth/sign-in?next=%2Fconnections",
      );
    });

    test("automations_toggle_and_disconnect_redirect_back", async () => {
      const state = (await started()).searchParams.get("state") ?? "";
      await callback("github", { code: "c", state });
      const on = await request(app, "POST", "/connections/github/automations", {
        cookie: alice,
        form: { allow: "on" },
      });
      expect(on.status).toBe(303);
      expect(on.headers.get("location")).toBe("/connections");
      expect(
        (
          await db.kysely
            .selectFrom("app.upstream_connections")
            .select("allow_automations")
            .executeTakeFirstOrThrow()
        ).allow_automations,
      ).toBe(true);
      const off = await request(app, "POST", "/connections/github/disconnect", {
        cookie: alice,
        form: {},
      });
      expect(off.status).toBe(303);
      expect(
        await db.kysely
          .selectFrom("app.upstream_connections")
          .selectAll()
          .execute(),
      ).toHaveLength(0);
    });

    test("automations_toggle_without_origin_is_403", async () => {
      for (const origin of ["null", "https://evil.example.test"]) {
        const res = await request(
          app,
          "POST",
          "/connections/github/automations",
          { cookie: alice, form: { allow: "on" }, headers: { origin } },
        );
        expect(res.status).toBe(403);
      }
    });

    test("page_and_callback_set_no_store", async () => {
      expect(
        (
          await request(app, "GET", "/connections", { cookie: alice })
        ).headers.get("cache-control"),
      ).toBe("no-store");
      const state = (await started()).searchParams.get("state") ?? "";
      expect(
        (await callback("github", { code: "c", state })).headers.get(
          "cache-control",
        ),
      ).toBe("no-store");
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: "alice",
        groups: ["cowork_users"],
      },
      { sub: U2, email: `${U2}@x.test`, name: "bob", groups: ["cowork_users"] },
    ],
  },
);
