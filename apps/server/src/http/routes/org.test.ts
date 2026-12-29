import { accepts } from "@open-cowork/contract";
import { sql } from "@open-cowork/core";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { createDesktopSession } from "../../desktop/sessions.js";
import { accessOf } from "../../identity/access.js";
import { testAgents } from "../../testing/agents.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
  U3,
  U4,
} from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";
import { runLogin } from "../../testing/mock-idp.js";
import { fakeKube } from "../../testing/workspaces.js";
import { slugFor } from "../../workspaces/render.js";
import { createWorkspaceService } from "../../workspaces/service.js";
import { createApp } from "../app.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

forEachServerEngine(
  "v1 org",
  ({ deps, db, app, config, clock, idp }) => {
    let token: string;
    beforeEach(async () => {
      await db.kysely.deleteFrom("app.sessions_desktop").execute();
      await db.kysely.deleteFrom("app.users").execute();
      // A sign-in links the account to a user only when it creates it.
      await sql`delete from auth."user"`.execute(db.kysely);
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
          artifactWindows: true,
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

    const directoryOf = async (path = "/v1/org", bearer = token) => {
      const on = createApp(testAgents({ db, config, now: clock.now }).deps);
      const r = await request(on, "GET", path, { host: PUBLIC, bearer });
      return { status: r.status, body: await json(r) };
    };
    const rename = (id: string, name: string | null) =>
      db.kysely
        .updateTable("app.users")
        .set({ name })
        .where("id", "=", id)
        .execute();

    test("org_lists_current_members_only", async () => {
      await rename(U1, "Zoe");
      await seedUser(db, U2, { groups: ["cowork_users", "cowork_admins"] });
      await rename(U2, "Ada");
      await seedUser(db, U3);
      await rename(U3, null);
      await seedUser(db, U4);
      await rename(U4, "Ada");
      await seedUser(db, "suspended", { status: "disabled" });
      await seedUser(db, "removed", { status: "removed" });
      await seedUser(db, "outsider", { groups: ["other"] });
      await seedUser(db, "groupless", { groups: [] });
      const { status, body } = await directoryOf();
      expect(status).toBe(200);
      expect(accepts.orgDirectory(body)).toBe(true);
      expect(accepts.orgFeatures(body)).toBe(true);
      const ada = [U2, U4].sort();
      // Exact, so a new field on a member fails here.
      expect(body.members).toEqual([
        ...ada.map((id) => ({
          id,
          user: { name: "Ada", email: `${id}@x.test` },
        })),
        { id: U1, user: { name: "Zoe", email: `${U1}@x.test` } },
        { id: U3, user: { name: null, email: `${U3}@x.test` } },
      ]);
      expect(body.teams).toEqual([]);
      const listed = body.members.map((m: { id: string }) => m.id);
      const everyone = await db.kysely
        .selectFrom("app.users")
        .select("id")
        .execute();
      expect(everyone).toHaveLength(8);
      for (const { id } of everyone)
        expect((await accessOf(db, config, id))?.isMember).toBe(
          listed.includes(id),
        );
    });

    test("org_never_sends_current_member_or_owner", async () => {
      const { body } = await directoryOf();
      expect(Object.keys(body).sort()).toEqual([
        "features",
        "members",
        "teams",
      ]);
    });

    test("the_settings_view_and_a_server_without_agents_list_nobody", async () => {
      const settings = await directoryOf("/v1/org?view=settings");
      expect(settings.status).toBe(200);
      expect(Object.keys(settings.body)).toEqual(["features"]);
      expect(settings.body.features.personalAgents).toBe(true);
      const r = await request(app, "GET", "/v1/org", {
        host: PUBLIC,
        bearer: token,
      });
      expect(Object.keys(await json(r))).toEqual(["features"]);
    });

    test("someone_who_is_not_a_member_cannot_read_the_list", async () => {
      await seedUser(db, U2, { groups: ["other"] });
      await seedUser(db, U3, { status: "disabled" });
      for (const id of [U2, U3]) {
        const bearer = await createDesktopSessionRow(db, id);
        const { status, body } = await directoryOf("/v1/org", bearer);
        expect(status).toBe(401);
        expect(body).not.toHaveProperty("members");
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

    test("a workspace session reads the flags and no names; the public host still refuses it", async () => {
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
      expect(ws.status).toBe(200);
      const body = await json(ws);
      expect(accepts.orgFeatures(body)).toBe(true);
      expect(body.features).toMatchObject({
        parentSideChats: true,
        personalAgents: true,
      });
      expect(body).not.toHaveProperty("members");
      expect(body).not.toHaveProperty("teams");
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

    test("a workspace never gets pluginAgents: its pod does not load that plugin", async () => {
      const mcp = {
        introspection: { clientId: "vmcp", clientSecret: "s".repeat(32) },
        namespace: "mcp",
        policyName: "mcp-policy",
        vmcpName: "tools",
        internalPort: 8081,
      };
      const on = createApp({ ...deps, config: { ...config, mcp } });
      const bearer = await createDesktopSessionRow(db, U1, "workspace");
      const f = await featuresOf(
        await request(on, "GET", "/v1/org", {
          host: PUBLIC,
          bearer,
          env: { wsOwner: U1 },
        }),
      );
      expect(f).not.toHaveProperty("pluginAgents");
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

    test("computers_flag_goes_only_to_a_desktop_session_with_both_switches_on", async () => {
      const appWith = (computers: boolean, desktopRunners: boolean) =>
        createApp({
          ...deps,
          config: { ...config, computers, desktopRunners },
        });
      const desktop = { host: PUBLIC, bearer: token };
      const on = appWith(true, true);
      const f = await featuresOf(await request(on, "GET", "/v1/org", desktop));
      expect(f.computers).toBe(true);

      const { cookie } = await runLogin(on, idp, { host: PUBLIC, sub: U1 });
      if (cookie === null) throw new Error("U1 did not sign in");
      const workspace = {
        host: PUBLIC,
        bearer: await createDesktopSessionRow(db, U1, "workspace"),
        env: { wsOwner: U1 },
      };
      for (const [a, session] of [
        [on, workspace],
        [on, { host: PUBLIC, cookie }],
        [appWith(true, false), desktop],
        [appWith(false, true), desktop],
      ] as const)
        expect(
          await featuresOf(await request(a, "GET", "/v1/org", session)),
        ).not.toHaveProperty("computers");
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
