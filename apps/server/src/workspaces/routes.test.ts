import { randomUUID } from "node:crypto";
import { parseDenAuthDeepLink } from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeAll, expect, test, vi } from "vitest";
import { createApp } from "../http/app.js";
import { HttpError } from "../http/errors.js";
import {
  BudgetNotConfigured,
  SeatLimitError,
  UpstreamUnavailable,
} from "../models/errors.js";
import { testIdTokens } from "../testing/id-tokens.js";
import {
  ADMIN,
  lastAudit,
  PUBLIC,
  seedUser,
  U1,
  U2,
  U3,
  WS,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { fakeKube, fakeModels } from "../testing/workspaces.js";
import { slugFor } from "./render.js";
import { createWorkspaceService, type WorkspaceService } from "./service.js";
import {
  ENDED_JS,
  ENTER_JS,
  SHELL_SEED_JS,
  SLOW,
  WAIT_JS,
} from "./wait-page.js";

forEachServerEngine(
  "workspace routes",
  ({ db, deps: kitDeps, app: kitApp, clock, idp }) => {
    let tokens: Awaited<ReturnType<typeof testIdTokens>>;
    beforeAll(async () => {
      tokens = await testIdTokens();
    });

    function setup(
      o: {
        admit?: () => Promise<"ok" | "full">;
        noModels?: boolean;
        noService?: boolean;
        noWorkspacesConfig?: boolean;
        analytics?: { posthogKey: string; posthogHost: string };
      } = {},
    ) {
      const kube = fakeKube();
      const p5 = fakeModels();
      const config = o.noWorkspacesConfig
        ? kitDeps.config
        : {
            ...kitDeps.config,
            workspaces: { ...testWorkspacesConfig, analytics: o.analytics },
          };
      const deps = makeTestDeps(
        { db, config },
        {
          now: clock.now,
          models: o.noModels ? undefined : p5.models,
          fetch: (async (url: string | URL) =>
            String(url).endsWith("/.well-known/jwks.json")
              ? tokens.fetch(url)
              : new Response("{}")) as typeof fetch,
        },
      );
      let svc: WorkspaceService | undefined;
      if (!o.noService && !o.noWorkspacesConfig) {
        const real = createWorkspaceService(deps, kube, {
          admit: o.admit ?? (async () => "ok"),
          withAdmissionLock: (fn) => fn(),
          pollMs: 10,
        });
        svc = { ...real, resume: vi.fn(real.resume) };
        deps.workspaces = svc;
      }
      return { app: createApp(deps), kube, p5, svc, deps };
    }

    const signIn = async (sub: string) =>
      (await runLogin(kitApp, idp, { host: PUBLIC, sub })).cookie ?? "";

    const wsRowOf = (userId: string) =>
      db.kysely
        .selectFrom("app.workspaces")
        .selectAll()
        .where("user_id", "=", userId)
        .executeTakeFirst();

    /** A member with a suspended workspace; returns its ws host. */
    async function suspended(s: ReturnType<typeof setup>) {
      const id = randomUUID();
      await seedUser(db, id);
      await s.svc?.ensure(id);
      await s.svc?.suspend(id, "idle");
      vi.mocked(s.svc?.resume)?.mockClear();
      return { id, host: `ws-${slugFor(id)}.test` };
    }

    const nav = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

    test("GET /workspace without session redirects to sign-in", async () => {
      const r = await request(setup().app, "GET", "/workspace");
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe("/auth/sign-in?next=/workspace");
    });

    test("GET /workspace for a non-member is 403 with the not-member page", async () => {
      const cookie = await signIn(U3);
      await db.kysely
        .deleteFrom("app.user_groups")
        .where("user_id", "=", U3)
        .execute();
      const r = await request(setup().app, "GET", "/workspace", { cookie });
      expect(r.status).toBe(403);
      expect(await r.text()).toContain("Ask an administrator to add you to");
    });

    test("GET /workspace ensures and redirects to ws host", async () => {
      const s = setup();
      const cookie = await signIn(U1);
      const r = await request(s.app, "GET", "/workspace", { cookie });
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe(
        `https://ws-${slugFor(U1)}.test/_cowork/enter`,
      );
      expect((await wsRowOf(U1))?.mode).toBe("running");
    });

    const refusals = [
      [
        "the seat-limit page",
        new SeatLimitError(),
        403,
        "Model access is not available for your account yet",
        null,
      ],
      [
        "the not-set-up page for budget_not_configured",
        new BudgetNotConfigured(),
        503,
        "Workspaces are not set up yet",
        null,
      ],
      [
        "the unavailable page with Retry-After 60",
        new UpstreamUnavailable(),
        503,
        "Models are unavailable right now",
        "60",
      ],
    ] as const;
    for (const [what, refusal, status, text, retry] of refusals) {
      test(`GET /workspace shows ${what} and creates nothing`, async () => {
        const s = setup();
        s.p5.refusal = refusal;
        const cookie = await signIn(U2);
        const r = await request(s.app, "GET", "/workspace", { cookie });
        expect(r.status).toBe(status);
        expect(r.headers.get("retry-after")).toBe(retry);
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(await r.text()).toContain(text);
        expect(s.kube.calls).toEqual([]);
        expect(await wsRowOf(U2)).toBeUndefined();
        const json = await request(s.app, "GET", "/workspace", {
          cookie,
          headers: { accept: "application/json" },
        });
        expect(json.status).toBe(status);
        expect(json.headers.get("retry-after")).toBe(retry);
      });
    }

    test("GET /workspace shows the not-set-up page without deps.models", async () => {
      const s = setup({ noModels: true });
      const cookie = await signIn(U2);
      const r = await request(s.app, "GET", "/workspace", { cookie });
      expect(r.status).toBe(503);
      expect(await r.text()).toContain("Workspaces are not set up yet");
      expect(s.kube.calls).toEqual([]);
    });

    test("GET /workspace shows the no-room page with 409 for workspace_quota_exceeded", async () => {
      const s = setup();
      s.kube.claimError = new HttpError(409, "workspace_quota_exceeded");
      const cookie = await signIn(U2);
      const r = await request(s.app, "GET", "/workspace", { cookie });
      expect(r.status).toBe(409);
      expect(await r.text()).toContain(
        "No room for a new workspace right now. An admin needs to purge a departed member&#39;s workspace.",
      );
      const json = await request(s.app, "GET", "/workspace", {
        cookie,
        headers: { accept: "application/json" },
      });
      expect(json.status).toBe(409);
      expect(await json.json()).toEqual({ error: "workspace_quota_exceeded" });
    });

    test("GET /workspace is the not-set-up page when config.workspaces is set and deps.workspaces is not", async () => {
      const cookie = await signIn(U1);
      const r = await request(
        setup({ noService: true }).app,
        "GET",
        "/workspace",
        {
          cookie,
        },
      );
      expect(r.status).toBe(503);
      expect(await r.text()).toContain("Workspaces are not set up yet");
    });

    test("GET /workspace is 404 without config.workspaces", async () => {
      const cookie = await signIn(U1);
      const r = await request(
        setup({ noWorkspacesConfig: true }).app,
        "GET",
        "/workspace",
        { cookie },
      );
      expect(r.status).toBe(404);
    });

    test("ws host unknown slug is 404", async () => {
      const r = await request(setup().app, "GET", "/", {
        host: "ws-0123456789.test",
      });
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "not_found" });
    });

    test("ws host GET resumes and returns the wait page", async () => {
      const s = setup();
      const { host } = await suspended(s);
      const r = await request(s.app, "GET", "/some/page", {
        host,
        headers: nav,
      });
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("content-security-policy")).toContain(
        "script-src 'self' 'wasm-unsafe-eval'",
      );
      const body = await r.text();
      expect(body).toContain("Starting your workspace");
      expect(body).toContain('<script src="/_cowork/wait.js">');
      expect(body).toContain('href="/_cowork/logout"');
      expect(body.match(/<script(?![^>]*\ssrc=)/g)).toBeNull();
      expect(body).not.toContain("<style");
      expect(s.svc?.resume).toHaveBeenCalledTimes(1);
    });

    test("wait page shows full", async () => {
      const s = setup({ admit: async () => "full" });
      const { host } = await suspended(s);
      const r = await request(s.app, "GET", "/", { host, headers: nav });
      expect(r.status).toBe(503);
      expect(r.headers.get("retry-after")).toBe("60");
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(await r.text()).toContain("All 3 workspace slots are in use");
    });

    test("ws host navigation resumes", async () => {
      const s = setup();
      for (const headers of [{ "sec-fetch-mode": "navigate" }, {}] as Record<
        string,
        string
      >[]) {
        const { host } = await suspended(s);
        const r = await request(s.app, "GET", "/", { host, headers });
        expect(r.status).toBe(200);
        expect(await r.text()).toContain("Starting your workspace");
        expect(s.svc?.resume).toHaveBeenCalledTimes(1);
      }
    });

    test("ws host background GET does not resume", async () => {
      const s = setup();
      const { id, host } = await suspended(s);
      const bg = { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
      const r = await request(s.app, "GET", "/opencode/session", {
        host,
        headers: bg,
      });
      expect(r.status).toBe(503);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(await r.json()).toEqual({ error: "workspace_suspended" });
      expect(s.svc?.resume).not.toHaveBeenCalled();

      await s.svc?.ensure(id);
      vi.mocked(s.svc?.resume)?.mockClear();
      const starting = await request(s.app, "GET", "/x", { host, headers: bg });
      expect(await starting.json()).toEqual({ error: "workspace_starting" });
      expect(s.svc?.resume).not.toHaveBeenCalled();
    });

    test("ws host navigation inside another site's frame does not resume", async () => {
      const s = setup();
      const { host } = await suspended(s);
      for (const dest of ["iframe", "frame", "embed", "object"]) {
        const r = await request(s.app, "GET", "/", {
          host,
          headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": dest },
        });
        expect(r.status).toBe(503);
        expect(await r.json()).toEqual({ error: "workspace_suspended" });
      }
      expect(s.svc?.resume).not.toHaveBeenCalled();
    });

    test("ws host WebSocket handshake does not resume", async () => {
      const s = setup();
      const { host } = await suspended(s);
      const r = await request(s.app, "GET", "/pty", {
        host,
        headers: { upgrade: "websocket", connection: "Upgrade" },
      });
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ error: "workspace_suspended" });
      expect(s.svc?.resume).not.toHaveBeenCalled();
    });

    test("ws host prefetch navigation does not resume", async () => {
      const s = setup();
      const { host } = await suspended(s);
      for (const purpose of ["prefetch", "prefetch;prerender"]) {
        const r = await request(s.app, "GET", "/", {
          host,
          headers: { ...nav, "sec-purpose": purpose },
        });
        expect(r.status).toBe(503);
        expect(await r.json()).toEqual({ error: "workspace_suspended" });
      }
      expect(s.svc?.resume).not.toHaveBeenCalled();
    });

    test("ws host for a revoked owner is the 403 not-member page", async () => {
      const s = setup();
      const { id, host } = await suspended(s);
      await db.kysely
        .deleteFrom("app.user_groups")
        .where("user_id", "=", id)
        .execute();
      const writes = s.kube.calls.length;
      for (const [method, path, headers] of [
        ["GET", "/", nav],
        ["GET", "/_cowork/status", {}],
        ["POST", "/x", {}],
      ] as const) {
        const r = await request(s.app, method, path, { host, headers });
        expect(r.status).toBe(403);
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(await r.text()).toContain("Ask an administrator to add you to");
      }
      expect(s.kube.calls.length).toBe(writes);
    });

    test("/_cowork/status answers the state with no-store", async () => {
      const s = setup();
      const { host } = await suspended(s);
      const r = await request(s.app, "GET", "/_cowork/status", { host });
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(await r.json()).toEqual({ state: "suspended" });
      expect(s.svc?.resume).not.toHaveBeenCalled();
    });

    test("wait.js is served as a script with no-cache", async () => {
      const s = setup();
      const { host } = await suspended(s);
      const r = await request(s.app, "GET", "/_cowork/wait.js", { host });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(r.headers.get("cache-control")).toBe("no-cache");
      expect(await r.text()).toBe(WAIT_JS);
    });

    test("pages_css_is_served_on_every_host", async () => {
      const s = setup();
      // WS has no owner: a signed-out visitor sees these pages too.
      for (const host of [PUBLIC, ADMIN, WS]) {
        const r = await request(s.app, "GET", "/_cowork/pages.css", { host });
        expect(r.status, host).toBe(200);
        expect(r.headers.get("content-type")).toBe("text/css; charset=utf-8");
        expect(r.headers.get("cache-control")).toBe("no-cache");
      }
    });

    test("wait.js shows the slow-start text", () => {
      expect(WAIT_JS).toContain(SLOW);
      expect(WAIT_JS).toContain("180_000");
      expect(WAIT_JS).toContain('"/_cowork/status"');
      expect(WAIT_JS).toContain("2_000");
    });

    test("wait.js reloads on full and on a failed fetch", () => {
      expect(WAIT_JS).toMatch(/"full"[\s\S]*location\.reload\(\)[\s\S]*60_000/);
      expect(WAIT_JS).toMatch(/catch \{[\s\S]*?location\.reload\(\)/);
      expect(WAIT_JS).toMatch(/application\/json[\s\S]*?location\.reload\(\)/);
      expect(WAIT_JS).toMatch(
        /"ready"[\s\S]*?location\.replace\("\/_cowork\/enter"\)/,
      );
    });

    test("ws host never reaches /api/auth, /auth/sign-in, /device, /v1/me, /admin, /.well-known/opencode or /cli", async () => {
      const s = setup();
      const { host } = await suspended(s);
      // /api/auth/* is the workspace API's: only a bearer sign-out, everything else 404 (api-routes.test).
      for (const method of ["GET", "POST"]) {
        const r = await request(s.app, method, "/api/auth/get-session", {
          host,
          headers: nav,
        });
        expect(r.status, method).toBe(404);
      }
      const paths = [
        "/auth/sign-in",
        "/device",
        "/v1/me",
        "/admin",
        "/.well-known/opencode",
        "/cli",
        "/healthz",
      ];
      for (const path of paths) {
        const get = await request(s.app, "GET", path, { host, headers: nav });
        expect(get.status, path).toBe(200);
        expect(await get.text(), path).toContain("Starting your workspace");
        const post = await request(s.app, "POST", path, { host, body: {} });
        expect(post.status, path).toBe(503);
        expect(await post.json(), path).toEqual({
          error: "workspace_starting",
        });
      }
    });

    test("ws host POST is 503 workspace_starting, not bad_origin", async () => {
      const s = setup();
      const { host } = await suspended(s);
      const r = await request(s.app, "POST", "/x", {
        host,
        headers: { origin: "https://evil.test" },
      });
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ error: "workspace_starting" });
    });

    /** A member whose workspace is running and Ready; returns its ws host and origin. */
    async function ready(s: ReturnType<typeof setup>) {
      const id = randomUUID();
      await seedUser(db, id);
      await s.svc?.ensure(id);
      s.kube.markReady(slugFor(id));
      await vi.waitFor(() =>
        expect(s.kube.routes.get(slugFor(id))).toBe("sandbox"),
      );
      vi.mocked(s.svc?.resume)?.mockClear();
      const host = `ws-${slugFor(id)}.test`;
      return { id, host, origin: `https://${host}` };
    }

    /** Envoy's `ws-id-token` cookie for `sub`, signed with the key the fake JWKS serves. */
    const idToken = async (
      sub: string,
      aud = testWorkspacesConfig.oidcClientId,
    ) =>
      `ws-id-token=${await tokens.sign({
        sub,
        aud,
        iss: kitDeps.config.pocketId.issuer,
        now: clock.now(),
      })}`;

    test("root and enter serve the enter page when ready", async () => {
      const s = setup();
      const { host } = await ready(s);
      for (const [path, headers] of [
        ["/", nav],
        ["/_cowork/enter", nav],
        ["/", { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" }],
      ] as const) {
        const r = await request(s.app, "GET", path, { host, headers });
        expect(r.status, path).toBe(200);
        expect(r.headers.get("cache-control")).toBe("no-store");
        const body = await r.text();
        expect(body).toContain('<script src="/_cowork/enter.js">');
        expect(body.match(/<script(?![^>]*\ssrc=)/g)).toBeNull();
      }
      expect(s.svc?.resume).not.toHaveBeenCalled();
    });

    test("root shows the wait page when suspended", async () => {
      const s = setup();
      const { host } = await suspended(s);
      const r = await request(s.app, "GET", "/", { host, headers: nav });
      expect(r.status).toBe(200);
      expect(await r.text()).toContain('<script src="/_cowork/wait.js">');
      expect(s.svc?.resume).toHaveBeenCalledTimes(1);
    });

    test("root ignores webAuthReturn", async () => {
      const s = setup();
      const { host } = await ready(s);
      const r = await request(
        s.app,
        "GET",
        "/?webAuth=1&webAuthReturn=https://evil.example.test",
        { host, headers: nav },
      );
      expect(r.status).toBe(200);
      expect(r.headers.get("location")).toBeNull();
      expect(await r.text()).toContain('<script src="/_cowork/enter.js">');
    });

    test("enter.js is served as a script with no-cache", async () => {
      const s = setup();
      const { host } = await ready(s);
      const r = await request(s.app, "GET", "/_cowork/enter.js", { host });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(r.headers.get("cache-control")).toBe("no-cache");
      expect(await r.text()).toBe(ENTER_JS);
    });

    const ANALYTICS_PREFIX = "window.__OCW_ANALYTICS__=";
    const NULL_BODY = `${ANALYTICS_PREFIX}null;\n${SHELL_SEED_JS}\n${ENDED_JS}`;

    /** Runs the whole analytics.js body against a bare window and a Map-backed store. */
    function evalScript(body: string) {
      const window: Record<string, unknown> = { fetch };
      const store = new Map<string, string>();
      new Function("window", "localStorage", body)(window, {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      });
      return { window, store };
    }

    test("analytics.js answers null when no key is configured", async () => {
      const s = setup();
      const { host } = await ready(s);
      const r = await request(s.app, "GET", "/_cowork/analytics.js", { host });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe(
        "text/javascript; charset=utf-8",
      );
      expect(r.headers.get("cache-control")).toBe("no-cache");
      const body = await r.text();
      expect(body).toBe(NULL_BODY);
      expect(evalScript(body).window.__OCW_ANALYTICS__).toBeNull();
    });

    test("analytics.js sets exactly key and host as the analytics global, then seeds", async () => {
      const analytics = {
        posthogKey: `phc_${"x".repeat(43)}`,
        posthogHost: "https://ph.example.test/ingest",
      };
      const s = setup({ analytics });
      const { host } = await ready(s);
      const r = await request(s.app, "GET", "/_cowork/analytics.js", { host });
      expect(r.status).toBe(200);
      const { window, store } = evalScript(await r.text());
      expect(window.__OCW_ANALYTICS__).toStrictEqual({
        key: analytics.posthogKey,
        host: analytics.posthogHost,
      });
      expect(Object.keys(window)).toEqual(["fetch", "__OCW_ANALYTICS__"]);
      expect(store.get("openwork.openworkModelsPromo.hidden")).toBe("1");
    });

    test("analytics.js is served before the owner lookup, for GET only", async () => {
      const s = setup();
      const host = "ws-0123456789.test";
      const get = await request(s.app, "GET", "/_cowork/analytics.js", {
        host,
      });
      expect(get.status).toBe(200);
      expect(await get.text()).toBe(NULL_BODY);
      const post = await request(s.app, "POST", "/_cowork/analytics.js", {
        host,
      });
      expect(post.status).toBe(404);
      expect(await post.json()).toEqual({ error: "not_found" });
    });

    test("analytics.js is not served on the public host", async () => {
      const r = await request(setup().app, "GET", "/_cowork/analytics.js");
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "not_found" });
    });

    test("grant returns a link the client parses", async () => {
      const s = setup();
      const { id, host, origin } = await ready(s);
      const r = await request(s.app, "POST", "/_cowork/grant", {
        host,
        cookie: await idToken(id),
      });
      expect(r.status).toBe(200);
      const { url } = (await r.json()) as { url: string };
      expect(url.startsWith("/den-auth?grant=ocw_g_")).toBe(true);
      const link = parseDenAuthDeepLink(`${origin}${url}`);
      expect(link?.grant).toMatch(/^ocw_g_/);
      expect(link?.denBaseUrl).toBe(origin);
      const row = await db.kysely
        .selectFrom("app.handoff_grants")
        .select(["user_id", "desktop_scheme"])
        .where("user_id", "=", id)
        .executeTakeFirst();
      expect(row).toEqual({ user_id: id, desktop_scheme: "web" });
      expect(await lastAudit(db)).toMatchObject({
        action: "desktop.grant.issued",
        actorSub: id,
        after: { scheme: "web" },
      });
    });

    test("grant without a valid id token is 401", async () => {
      const s = setup();
      const { id, host } = await ready(s);
      for (const cookie of [
        undefined,
        await idToken(randomUUID()),
        await idToken(id, "open-cowork"),
      ]) {
        const r = await request(s.app, "POST", "/_cowork/grant", {
          host,
          ...(cookie !== undefined && { cookie }),
        });
        expect(r.status).toBe(401);
      }
    });

    test("grant without or with a foreign Origin is 403", async () => {
      const s = setup();
      const { id, host } = await ready(s);
      const cookie = await idToken(id);
      for (const origin of [
        "https://evil.example.test",
        "https://cowork.test",
        `http://${host}`,
        "null",
      ]) {
        const r = await request(s.app, "POST", "/_cowork/grant", {
          host,
          cookie,
          headers: { origin },
        });
        expect([origin, r.status]).toEqual([origin, 403]);
      }
      // No Origin at all: a bearer request sends none.
      const r = await request(s.app, "POST", "/_cowork/grant", {
        host,
        cookie,
        bearer: "x",
      });
      expect(r.status).toBe(403);
    });

    test("grant is 403 for a revoked member", async () => {
      const s = setup();
      const { id, host } = await ready(s);
      await db.kysely
        .deleteFrom("app.user_groups")
        .where("user_id", "=", id)
        .execute();
      const r = await request(s.app, "POST", "/_cowork/grant", {
        host,
        cookie: await idToken(id),
      });
      expect(r.status).toBe(403);
    });

    test("grant is rate-limited", async () => {
      const s = setup();
      const { id, host } = await ready(s);
      const cookie = await idToken(id);
      const post = () =>
        request(s.app, "POST", "/_cowork/grant", { host, cookie });
      for (let i = 0; i < 10; i++) expect((await post()).status).toBe(200);
      expect((await post()).status).toBe(429);
      clock.advance(60_001);
      expect((await post()).status).toBe(200);
    });

    test("/_cowork/status is only served for ws-* hosts", async () => {
      const r = await request(setup().app, "GET", "/_cowork/status");
      expect(r.status).toBe(404);
    });

    test("a ws host is 503 workspaces_not_configured when config.workspaces is set and deps.workspaces is not", async () => {
      const r = await request(setup({ noService: true }).app, "GET", "/", {
        host: `ws-${slugFor(U1)}.test`,
      });
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ error: "workspaces_not_configured" });
    });
  },
  {
    idp: [U1, U2, U3].map((sub) => ({
      sub,
      email: `${sub}@x.test`,
      name: sub,
      groups: ["cowork_users"],
    })),
  },
);
