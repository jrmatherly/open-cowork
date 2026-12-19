import { accepts } from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { createDesktopSession } from "../../desktop/sessions.js";
import { testAgents } from "../../testing/agents.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
} from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";
import { runLogin } from "../../testing/mock-idp.js";
import { fakeKube } from "../../testing/workspaces.js";
import { slugFor } from "../../workspaces/render.js";
import { createWorkspaceService } from "../../workspaces/service.js";
import { createApp } from "../app.js";

forEachServerEngine(
  "v1 org",
  ({ deps, db, app, config, clock, idp }) => {
    let token: string;
    beforeEach(async () => {
      await db.kysely.deleteFrom("app.sessions_desktop").execute();
      await db.kysely.deleteFrom("app.users").execute();
      await seedUser(db, U1);
      token = (
        await createDesktopSession(deps, {
          userId: U1,
          orgId: deps.config.org.id,
          via: "handoff",
        })
      ).token;
    });

    test("serves the audited client-only features", async () => {
      const r = await request(app, "GET", "/v1/org", {
        host: PUBLIC,
        bearer: token,
      });
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body).toEqual({
        features: {
          sideQuestions: true,
          parentSideChats: true,
          sideChatActions: true,
          singleSlotSidePane: true,
          dictationPushToTalk: true,
          composerPasteLinks: true,
          unifiedFileActions: true,
          assistantProseClipboard: true,
          compactChatActivity: true,
        },
      });
      expect(accepts.orgFeatures(body)).toBe(true);
    });

    test("personalAgents is on only with agents configured", async () => {
      const on = createApp(testAgents({ db, config, now: clock.now }).deps);
      const read = async (a: typeof app) =>
        (await (
          await request(a, "GET", "/v1/org", { host: PUBLIC, bearer: token })
        ).json()) as { features: Record<string, unknown> };
      const offBody = await read(app);
      const onBody = await read(on);
      expect(onBody.features.personalAgents).toBe(true);
      expect("personalAgents" in offBody.features).toBe(false);
      for (const body of [onBody, offBody]) {
        // The client's getOrgFeatures drops any value that is not a boolean.
        for (const v of Object.values(body.features)) {
          expect(typeof v).toBe("boolean");
        }
        expect(accepts.orgFeatures(body)).toBe(true);
        expect(body.features).not.toHaveProperty("conversationMentions");
        expect(body.features).not.toHaveProperty("toolPermissions");
      }
    });

    test("automationSimpleReview is on only with automations configured", async () => {
      const { deps: withAgents } = testAgents({ db, config, now: clock.now });
      const on = createApp({ ...withAgents, agents: undefined });
      const read = async (a: typeof app) =>
        (await (
          await request(a, "GET", "/v1/org", { host: PUBLIC, bearer: token })
        ).json()) as { features: Record<string, unknown> };
      const onBody = await read(on);
      expect(onBody.features.automationSimpleReview).toBe(true);
      expect(onBody.features).not.toHaveProperty("personalAgents");
      expect(accepts.orgFeatures(onBody)).toBe(true);
      expect((await read(app)).features).not.toHaveProperty(
        "automationSimpleReview",
      );
    });

    test("pluginAgents is on only with MCP configured", async () => {
      const mcp = {
        introspection: { clientId: "vmcp", clientSecret: "s".repeat(32) },
        namespace: "mcp",
        policyName: "mcp-policy",
        vmcpName: "tools",
        internalPort: 8081,
      };
      const read = async (a: typeof app) =>
        (await (
          await request(a, "GET", "/v1/org", { host: PUBLIC, bearer: token })
        ).json()) as { features: Record<string, unknown> };
      const onBody = await read(
        createApp({ ...deps, config: { ...config, mcp } }),
      );
      expect(onBody.features.pluginAgents).toBe(true);
      expect(accepts.orgFeatures(onBody)).toBe(true);
      expect((await read(app)).features).not.toHaveProperty("pluginAgents");
    });

    test("notify_is_on_only_with_the_exchange_secret", async () => {
      const mcp = {
        introspection: { clientId: "vmcp", clientSecret: "s".repeat(32) },
        namespace: "mcp",
        policyName: "mcp-policy",
        vmcpName: "tools",
        internalPort: 8081,
      };
      const read = async (a: typeof app) =>
        (await (
          await request(a, "GET", "/v1/org", { host: PUBLIC, bearer: token })
        ).json()) as { features: Record<string, unknown> };
      const onBody = await read(
        createApp({
          ...deps,
          config: { ...config, mcp: { ...mcp, exchangeClientSecret: "x" } },
        }),
      );
      expect(onBody.features.notify).toBe(true);
      expect(accepts.orgFeatures(onBody)).toBe(true);
      const noSecret = await read(
        createApp({ ...deps, config: { ...config, mcp } }),
      );
      expect(noSecret.features).not.toHaveProperty("notify");
      expect((await read(app)).features).not.toHaveProperty("notify");
    });

    test("a workspace session cannot read the flag: 404 on its host, 401 on the public host", async () => {
      const { deps: on, models } = testAgents({
        db,
        config: { ...config, workspaces: testWorkspacesConfig },
        now: clock.now,
      });
      on.models = models.models;
      on.workspaces = createWorkspaceService(on, fakeKube(), {
        admit: async () => "ok",
        withAdmissionLock: (fn) => fn(),
        pollMs: 10,
      });
      const onApp = createApp(on);
      await on.workspaces.ensure(U1);
      const bearer = await createDesktopSessionRow(db, U1, "workspace");
      const ws = await request(onApp, "GET", "/api/den/v1/org", {
        host: `ws-${slugFor(U1)}.test`,
        bearer,
      });
      expect(ws.status).toBe(404);
      const pub = await request(onApp, "GET", "/v1/org", {
        host: PUBLIC,
        bearer,
      });
      expect(pub.status).toBe(401);
    });

    test("401 without a session", async () => {
      const r = await request(app, "GET", "/v1/org", { host: PUBLIC });
      expect(r.status).toBe(401);
    });

    const withRemote = () =>
      createApp({ ...deps, remoteSessions: {} as never });
    const featuresOf = async (r: Response) => {
      expect(r.status).toBe(200);
      const body = (await r.json()) as { features: Record<string, unknown> };
      expect(accepts.orgFeatures(body)).toBe(true);
      return body.features;
    };

    test("cloud_chats_is_on_for_a_desktop_session_with_remote_sessions", async () => {
      const f = await featuresOf(
        await request(withRemote(), "GET", "/v1/org", {
          host: PUBLIC,
          bearer: token,
        }),
      );
      expect(f.cloudChats).toBe(true);
    });

    test("a_workspace_session_gets_no_cloud_chats", async () => {
      const bearer = await createDesktopSessionRow(db, U1, "workspace");
      const f = await featuresOf(
        await request(withRemote(), "GET", "/v1/org", {
          host: PUBLIC,
          bearer,
          env: { wsOwner: U1 },
        }),
      );
      expect(f).not.toHaveProperty("cloudChats");
    });

    test("a_browser_session_gets_no_cloud_chats", async () => {
      const on = withRemote();
      const { cookie } = await runLogin(on, idp, { host: PUBLIC, sub: U1 });
      if (cookie === null) throw new Error("U1 did not sign in");
      const f = await featuresOf(
        await request(on, "GET", "/v1/org", { host: PUBLIC, cookie }),
      );
      expect(f).not.toHaveProperty("cloudChats");
    });

    test("no_remote_sessions_means_no_cloud_chats", async () => {
      const f = await featuresOf(
        await request(app, "GET", "/v1/org", { host: PUBLIC, bearer: token }),
      );
      expect(f).not.toHaveProperty("cloudChats");
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
