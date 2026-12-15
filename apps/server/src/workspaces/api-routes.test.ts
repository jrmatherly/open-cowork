import { randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { mintGrant } from "../desktop/handoff.js";
import { createApp } from "../http/app.js";
import {
  createDesktopSessionRow,
  lastAudit,
  PUBLIC,
  seedUser,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { fakeKube, fakeModels } from "../testing/workspaces.js";
import { slugFor } from "./render.js";
import { createWorkspaceService } from "./service.js";

forEachServerEngine(
  "workspace host api",
  ({ db, deps: kitDeps, app: kitApp, clock, idp }) => {
    let deps: ReturnType<typeof makeTestDeps>;
    let app: ReturnType<typeof createApp>;
    let publicUrl: string;
    beforeAll(() => {
      const config = { ...kitDeps.config, workspaces: testWorkspacesConfig };
      publicUrl = config.publicUrl;
      deps = makeTestDeps(
        { db, config },
        { now: clock.now, models: fakeModels().models },
      );
      deps.workspaces = createWorkspaceService(deps, fakeKube(), {
        admit: async () => "ok",
        withAdmissionLock: (fn) => fn(),
        pollMs: 10,
      });
      app = createApp(deps);
    });

    let owner: string;
    let host: string;
    let bearer: string;
    beforeEach(async () => {
      owner = randomUUID();
      await seedUser(db, owner);
      await deps.workspaces?.ensure(owner);
      host = `ws-${slugFor(owner)}.test`;
      bearer = await createDesktopSessionRow(db, owner, "workspace");
    });

    const den = (
      method: string,
      path: string,
      init: Parameters<typeof request>[3] = {},
    ) => request(app, method, `/api/den${path}`, { host, ...init });

    test("serves /api/den/v1/me with the owner's workspace bearer", async () => {
      const r = await den("GET", "/v1/me", { bearer });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ user: { id: owner } });
    });

    test("ignores the cookie, a desktop bearer and another owner's session", async () => {
      const { cookie } = await runLogin(kitApp, idp, { host: PUBLIC, sub: U2 });
      const viaCookie = await den("GET", "/v1/me", { cookie: cookie ?? "" });
      expect(viaCookie.status).toBe(401);
      const desktop = await createDesktopSessionRow(db, owner);
      expect((await den("GET", "/v1/me", { bearer: desktop })).status).toBe(
        401,
      );
      const other = await createDesktopSessionRow(db, U2, "workspace");
      expect((await den("GET", "/v1/me", { bearer: other })).status).toBe(401);
    });

    test("the member's own usage is reachable", async () => {
      const r = await den("GET", "/v1/gateway/usage/me", { bearer });
      expect(r.status).toBe(200);
      expect(accepts.gatewayMemberUsage(await r.json())).toBe(true);
    });

    test("unknown slug is 404", async () => {
      const r = await request(app, "GET", "/api/den/v1/me", {
        host: "ws-zzzzzzzzzz.test",
        bearer,
      });
      expect(r.status).toBe(404);
    });

    test("unlisted routes are 404", async () => {
      for (const [method, path] of [
        ["POST", "/v1/mcp/token"],
        ["GET", "/v1/org"],
        ["POST", "/v1/mcp-connections"],
        ["POST", "/v1/plugins"],
        ["GET", "/v1/resolved-plugins"],
        ["GET", "/v1/me/prompts"],
        ["GET", "/v1/llm-providers/lpr_ocw_llms/connect"],
        ["GET", "/v1/mcp-connections/github/connect/start"],
        ["POST", "/v1/mcp-connections/github/disconnect-my-account"],
        ["POST", "/v1/oauth-providers/github/disconnect"],
        ["PUT", "/v1/remote-devices/this-computer"],
        ["POST", "/v1/remote-devices"],
        ["POST", "/v1/me"],
        ["GET", "/v1/admin"],
        ["GET", "/oauth/introspect"],
        ["GET", "/api/auth/sign-out"],
        ["DELETE", "/api/auth/sign-out"],
        ["POST", "/api/auth/sign-out"],
      ] as const) {
        const r = await den(method, path, {
          bearer,
          headers: { origin: `https://${host}` },
          ...(method !== "GET" && { body: {} }),
        });
        expect([method, path, r.status]).toEqual([method, path, 404]);
        expect(await r.json()).toEqual({ error: "not_found" });
      }
    });

    test("rejects encoded and traversal paths", async () => {
      for (const path of [
        "/v1/../oauth/introspect",
        "/v1/%2e%2e/admin",
        "/v1/%2E%2E/admin",
        "/v1//me",
        "//cowork.test/v1/me",
        "/v1/..%2Fapi/auth/x",
        "/v1/me%2f",
        "/v1/me%5c",
      ]) {
        const r = await den("GET", path, { bearer });
        expect([path, r.status]).toEqual([path, 404]);
      }
    });

    test("keeps x-forwarded-for for audit", async () => {
      const grant = await mintGrant(deps, {
        userId: owner,
        orgId: "org_cowork",
        scheme: "web",
      });
      const r = await den("POST", "/v1/auth/desktop-handoff/exchange", {
        body: { grant },
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
      expect(r.status).toBe(200);
      expect(await lastAudit(db)).toMatchObject({
        action: "desktop.session.created",
        actorSub: owner,
        ip: "203.0.113.9",
        after: { via: "workspace" },
      });
    });

    test("sign-out works on the ws host; without a bearer it is 401", async () => {
      const bare = await request(app, "POST", "/api/auth/sign-out", {
        host,
        body: {},
      });
      expect(bare.status).toBe(401);
      const r = await request(app, "POST", "/api/auth/sign-out", {
        host,
        bearer,
        body: {},
        headers: { origin: `https://${host}` },
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ success: true });
      expect((await den("GET", "/v1/me", { bearer })).status).toBe(401);
    });

    test("writes need the ws host's own Origin", async () => {
      const grant = await mintGrant(deps, {
        userId: owner,
        orgId: "org_cowork",
        scheme: "web",
      });
      for (const origin of ["https://evil.example.test", `http://${host}`]) {
        const r = await den("POST", "/v1/auth/desktop-handoff/exchange", {
          body: { grant },
          headers: { origin },
        });
        expect([origin, r.status]).toEqual([origin, 403]);
      }
      // A bearer request sends no Origin.
      const out = await request(app, "POST", "/api/auth/sign-out", {
        host,
        bearer,
        body: {},
      });
      expect(out.status).toBe(403);
      expect((await den("GET", "/v1/me", { bearer })).status).toBe(200);
    });

    test("other /api/auth paths are 404", async () => {
      for (const [method, path] of [
        ["GET", "/api/auth/get-session"],
        ["POST", "/api/auth/sign-in/social"],
        ["GET", "/api/auth/sign-out"],
      ] as const) {
        const r = await request(app, method, path, {
          host,
          bearer,
          headers: { origin: `https://${host}` },
          ...(method !== "GET" && { body: {} }),
        });
        expect([method, path, r.status]).toEqual([method, path, 404]);
      }
    });

    test("dashboard links go to the member home page", async () => {
      for (const path of [
        "/dashboard/ai-gateway?tab=x",
        "/dashboard/members",
        "/dashboard/mcp-connections/new/github",
      ]) {
        const r = await request(app, "GET", path, { host });
        expect(r.status).toBe(302);
        expect(r.headers.get("location")).toBe(`${publicUrl}/home`);
      }
    });

    test("the web UI's own dashboard pages are not sent home", async () => {
      for (const path of [
        "/dashboard",
        "/dashboard/apps/x",
        "/dashboard/membersx",
      ]) {
        const r = await request(app, "GET", path, { host });
        // A visit to a workspace that isn't serving yet: the wait page, not a redirect home.
        expect([path, r.status, r.headers.get("location")]).toEqual([
          path,
          200,
          null,
        ]);
        expect(await r.text()).toContain("Starting your workspace");
      }
    });
  },
  {
    idp: [
      { sub: U2, email: `${U2}@x.test`, name: U2, groups: ["cowork_users"] },
    ],
  },
);
