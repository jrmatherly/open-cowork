import { randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { IMAGE_CSP } from "../agents/images.js";
import { asOwner, setShare } from "../agents/shares.js";
import { publishArtifact, setArtifactPinned } from "../artifacts/service.js";
import { mintGrant } from "../desktop/handoff.js";
import { createApp } from "../http/app.js";
import { AGENT_PATHS, publishModel, testAgents } from "../testing/agents.js";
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
import { WORKSPACE_ROUTES } from "./api-routes.js";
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

    /** As the owner's page on their host, through `on`; a write sends the host's Origin. */
    const inWorkspaceOf =
      (on: typeof app) =>
      (method: string, path: string, body?: unknown, as = bearer) =>
        request(on, method, `/api/den${path}`, {
          host,
          bearer: as,
          ...(method !== "GET" && {
            body: body ?? {},
            headers: { origin: `https://${host}` },
          }),
        });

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
        ["DELETE", "/v1/plugins/x"],
        ["POST", "/v1/remote-sessions/send"],
        ["POST", "/v1/shared-automations/x/copy"],
        ["POST", "/v1/mcp-connections"],
        ["GET", "/v1/resolved-plugins"],
        ["GET", "/v1/me/prompts"],
        ["GET", "/v1/llm-providers/lpr_ocw_llms/connect"],
        ["GET", "/v1/mcp-connections/github/connect/start"],
        ["POST", "/v1/mcp-connections/github/disconnect-my-account"],
        ["POST", "/v1/oauth-providers/github/disconnect"],
        ["PUT", "/v1/remote-devices/this-computer"],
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

    test("adding_a_virtual_computer_is_refused_with_a_readable_message_on_both_hosts", async () => {
      const answers = [
        await den("POST", "/v1/remote-devices", {
          bearer,
          body: {},
          headers: { origin: `https://${host}` },
        }),
        await request(app, "POST", "/v1/remote-devices", {
          host: PUBLIC,
          bearer: await createDesktopSessionRow(db, owner),
          body: {},
        }),
      ];
      for (const r of answers) {
        expect(r.status).toBe(404);
        expect(await r.json()).toEqual({
          error: "feature_disabled",
          message:
            "Adding a virtual computer isn't available on this server. A Mac appears here when OpenWork is signed in on it.",
        });
      }
    });

    const skill = (name: string) => ({
      name: "My notes",
      components: [
        {
          type: "skill",
          input: {
            rawSourceText: `---\nname: ${name}\ndescription: d\n---\nDo it.\n`,
            metadata: { name },
          },
        },
      ],
    });

    test("with member skills off, a create answers as on the desktop", async () => {
      const r = await den("POST", "/v1/plugins", {
        bearer,
        body: skill("notes"),
        headers: { origin: `https://${host}` },
      });
      expect(r.status).toBe(404);
      expect(await r.json()).toMatchObject({ error: "feature_disabled" });
    });

    test("a workspace neither lists nor changes the member's private skills", async () => {
      const on = createApp({
        ...deps,
        config: {
          ...deps.config,
          mcp: {
            introspection: { clientId: "vmcp-tools", clientSecret: "i" },
            namespace: "mcp",
            policyName: "mcp-policy",
            vmcpName: "tools",
            exchangeClientSecret: "x",
            internalPort: 0,
            memberSkills: true,
          },
        },
      });
      const desktop = await createDesktopSessionRow(db, owner);
      const onDesktop = (method: string, path: string, body?: object) =>
        request(on, method, path, {
          host: PUBLIC,
          bearer: desktop,
          ...(body && { body }),
        });
      const inWorkspace = inWorkspaceOf(on);

      // More refusals than the hourly limit: they must not use up the member's own writes.
      for (let i = 0; i < 61; i++) {
        const r = await inWorkspace("POST", "/v1/plugins", skill("Not Valid"));
        expect(r.status).toBe(403);
        expect(await r.json()).toEqual({
          error: "desktop_only",
          message:
            "Create skills in the OpenWork desktop app. Your agent here can read them with get_skill.",
        });
      }
      const made = await onDesktop("POST", "/v1/plugins", skill("notes"));
      expect(made.status).toBe(200);
      const { id } = ((await made.json()) as { item: { id: string } }).item;
      const files = (await (
        await onDesktop("GET", `/v1/plugins/${id}/config-objects`)
      ).json()) as { items: { configObjectId: string }[] };
      const objectId = files.items[0]?.configObjectId;

      const library = await inWorkspace("GET", "/v1/me/library");
      expect(await library.json()).toEqual({ items: [] });
      for (const [method, path] of [
        ["GET", "/v1/plugins"],
        ["GET", `/v1/resolved-plugins?pluginIds=${id}`],
        ["GET", `/v1/plugins/${id}/access`],
        ["POST", `/v1/plugins/${id}/access`],
        ["GET", `/v1/plugins/${id}/config-objects`],
        ["POST", `/v1/config-objects/${objectId}/versions`],
        ["POST", `/v1/plugins/${id}/archive`],
        ["POST", `/v1/plugins/${id}/restore`],
      ] as const) {
        const r = await inWorkspace(
          method,
          path,
          method === "POST" ? {} : undefined,
        );
        expect([method, path, r.status]).toEqual([method, path, 404]);
        expect(await r.json()).toEqual({ error: "not_found" });
      }
    });

    test("the owner's artifacts are readable, and only readable", async () => {
      const publish = (userId: string, title = "Sales") =>
        publishArtifact(deps, {
          userId,
          title,
          html: "<p>hi</p>",
          source: "manual",
          isAdmin: false,
        });
      const { id } = await publish(owner);
      const stranger = randomUUID();
      await seedUser(db, stranger);
      const { id: theirs } = await publish(stranger);

      const list = await den("GET", "/v1/apps", { bearer });
      expect(list.status).toBe(200);
      const listed = await list.json();
      expect(accepts.savedAppList(listed)).toBe(true);
      expect(listed).toMatchObject({
        items: [{ view: { id }, canManage: false }],
      });
      const one = await den("GET", `/v1/apps/${id}?timeZone=UTC`, { bearer });
      expect(one.status).toBe(200);
      const detail = await one.json();
      expect(accepts.savedAppDetail(detail)).toBe(true);
      expect(detail).toMatchObject({ view: { id }, canManage: false });
      expect((await den("GET", `/v1/apps/${theirs}`, { bearer })).status).toBe(
        404,
      );

      const { id: pinned } = await publish(stranger, "Pinned");
      await setArtifactPinned(
        deps,
        { userId: stranger, isAdmin: true },
        pinned,
        true,
      );
      // An admin may manage every page elsewhere, and Delete would answer 404 here.
      const group_name = deps.config.pocketId.adminsGroup;
      await db.kysely
        .insertInto("app.groups")
        .values({ name: group_name, friendly_name: group_name })
        .onConflict((oc) => oc.column("name").doNothing())
        .execute();
      await db.kysely
        .insertInto("app.user_groups")
        .values({ user_id: owner, group_name })
        .execute();
      const shared = await den("GET", `/v1/apps/${pinned}`, { bearer });
      expect(shared.status).toBe(200);
      expect(await shared.json()).toMatchObject({ canManage: false });

      const other = await createDesktopSessionRow(db, stranger, "workspace");
      for (const path of ["/v1/apps", `/v1/apps/${id}`]) {
        expect((await den("GET", path, { bearer: other })).status).toBe(401);
      }

      for (const [method, path] of [
        ["GET", "/v1/apps/"],
        ["GET", `/v1/apps/${id}/`],
        ["GET", `/v1/apps/${id}/share`],
        ["GET", `/v1/apps/${id}/save`],
        ["GET", `/v1/apps/${id}/dashboard`],
        ["GET", `/v1/apps/${id}%2Fshare`],
        ["GET", `/v1/apps/${id}%0A`],
        ["GET", `/v1/apps/${id}.json`],
        ["GET", `/v1/apps/:id`],
        ["GET", `/x/v1/apps/${id}`],
        ["GET", "/v1/mcp-apps"],
        ["POST", "/v1/apps"],
        ["POST", `/v1/apps/${id}`],
        ["POST", `/v1/apps/${id}/share`],
        ["POST", `/v1/apps/${id}/save`],
        ["POST", `/v1/apps/${id}/dashboard`],
        ["POST", `/v1/artifact-views/${id}/retire`],
        ["DELETE", `/v1/apps/${id}`],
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

    /** The same host, with automations and agents on. */
    const withAgents = () => {
      const { deps: on, cluster } = testAgents({
        db,
        config: deps.config,
        now: clock.now,
      });
      on.workspaces = deps.workspaces;
      const onApp = createApp(on);
      return { on, onApp, cluster, inWorkspace: inWorkspaceOf(onApp) };
    };

    test("a workspace manages the member's automations", async () => {
      const { on, inWorkspace } = withAgents();
      await publishModel(on, "ocw-llms/m1");
      // biome-ignore lint/suspicious/noExplicitAny: reads any body shape.
      const ok = async (status: number, r: Response): Promise<any> => {
        const body = await r.json();
        expect([r.status, body]).toEqual([status, body]);
        return body;
      };
      const made = await ok(
        201,
        await inWorkspace("POST", "/v1/cloud-automations", {
          name: "Morning brief",
          schedule: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
          action: {
            kind: "agent",
            instructions: "Summarise my inbox",
            // What the browser's form sends: it has no model control.
            model: {
              providerId: "openwork-cloud",
              modelId: "default",
              variant: null,
            },
          },
        }),
      );
      const { id } = made.automation;
      expect((await on.automations?.service.row(id))?.model).toBe("m1");
      const path = `/v1/automations/${id}`;
      const listed = await ok(200, await inWorkspace("GET", "/v1/automations"));
      expect(accepts.automationList(listed)).toBe(true);
      expect(listed).toMatchObject({ items: [{ automation: { id } }] });
      const other = await createDesktopSessionRow(db, U2, "workspace");
      await ok(
        401,
        await inWorkspace("GET", "/v1/automations", undefined, other),
      );
      await ok(200, await inWorkspace("GET", path));
      const { run } = await ok(202, await inWorkspace("POST", `${path}/run`));
      const runs = await ok(200, await inWorkspace("GET", `${path}/runs`));
      expect(runs.items).toHaveLength(1);
      await ok(200, await inWorkspace("GET", `/v1/automation-runs/${run.id}`));
      await ok(
        200,
        await inWorkspace("POST", `/v1/automation-runs/${run.id}/cancel`),
      );
      await ok(200, await inWorkspace("POST", `${path}/deactivate`));
      await ok(200, await inWorkspace("POST", `${path}/activate`));
      await ok(200, await inWorkspace("GET", "/v1/automation-runners"));
      await ok(200, await inWorkspace("GET", "/v1/shared-automations"));
      await ok(200, await inWorkspace("GET", `${path}/sharing`));
      expect(
        await ok(404, await inWorkspace("PUT", `${path}/sharing`)),
      ).toMatchObject({ error: "feature_disabled" });
      expect(
        await ok(409, await inWorkspace("POST", "/v1/automations")),
      ).toMatchObject({ error: "automation_desktop_disabled" });
      await ok(200, await inWorkspace("PATCH", path, { instructions: "New." }));
      expect((await on.automations?.service.row(id))?.prompt).toBe("New.");
      await ok(200, await inWorkspace("DELETE", path));
    });

    test("every agent route is open to a workspace or left to the desktop on purpose", () => {
      const DESKTOP_ONLY = [
        "POST /v1/personal-agents",
        "PATCH /v1/personal-agents/:id",
        "DELETE /v1/personal-agents/:id",
        "POST /v1/personal-agents/:id/duplicate",
        "PUT /v1/personal-agents/:id/shares/:id",
        "DELETE /v1/personal-agents/:id/shares/:id",
        "PUT /v1/personal-agents/:id/skills/:id",
        "PUT /v1/personal-agents/:id/memory",
        "POST /v1/personal-agents/:id/memory/notes",
        "POST /v1/personal-agents/:id/routines",
        "PATCH /v1/personal-agents/:id/routines/:id",
        "POST /v1/personal-agents/:id/requests/:id/decision",
      ];
      const open = WORKSPACE_ROUTES.map((r) => `${r.method} ${r.path}`).filter(
        (r) => r.includes("/v1/personal-agents"),
      );
      expect([...open, ...DESKTOP_ONLY].sort()).toEqual(
        AGENT_PATHS.map((p) => p.replaceAll(":p", ":id")).sort(),
      );
    });

    test("a workspace chats with the member's agent and cannot approve for it", async () => {
      const { on, onApp, cluster, inWorkspace } = withAgents();
      await publishModel(on, "ocw-llms/m1");
      if (!on.agents) throw new Error("no agents");
      const { agent } = await on.agents.service.create(
        { name: "Garden", brief: "Help with the garden." },
        { userId: owner },
      );
      const { turn, started } = await on.agents.turns.send(asOwner(agent), {
        clientMessageId: randomUUID(),
        message: "Remember that I like roses.",
      });
      await started;
      // The finished turn's output holds one proposal, which the reader pass files.
      const name = `turn-${turn.id}`;
      cluster.logs.set(
        name,
        JSON.stringify({
          type: "tool_use",
          part: {
            id: "c1",
            tool: "agent_remember",
            state: {
              status: "completed",
              input: { note: "Likes roses." },
              output: "Sent.",
            },
          },
        }),
      );
      const job = cluster.jobs.get(name);
      if (job === undefined) throw new Error("no Job");
      job.status = { conditions: [{ type: "Complete", status: "True" }] };
      await on.agents.turns.pass();
      cluster.reap(name);

      const base = `/v1/personal-agents/${agent.id}`;
      const list = await inWorkspace("GET", "/v1/personal-agents");
      expect(await list.json()).toMatchObject({
        items: [{ agent: { id: agent.id } }],
      });
      const chat = await inWorkspace("PUT", `${base}/chat`, {
        workspaceId: "w1",
        sessionId: "s1",
      });
      expect(chat.status).toBe(200);
      expect((await inWorkspace("GET", `${base}/standing-chat`)).status).toBe(
        200,
      );
      // The image download is the one answer that is not JSON.
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(41, 0xfb),
      ]);
      const upload = await inWorkspace("POST", `${base}/standing-chat/images`, {
        name: "bed.png",
        mediaType: "image/png",
        data: png.toString("base64"),
      });
      expect(upload.status).toBe(201);
      const image = (await upload.json()) as { id: string };
      const sent = await inWorkspace("POST", `${base}/standing-chat`, {
        clientMessageId: randomUUID(),
        message: "What should I plant?",
        attachments: [image],
      });
      expect(sent.ok).toBe(true);

      const file = await inWorkspace(
        "GET",
        `${base}/standing-chat/files/${image.id}`,
      );
      expect(file.status).toBe(200);
      expect(Buffer.from(await file.arrayBuffer()).equals(png)).toBe(true);
      expect(file.headers.get("content-security-policy")).toBe(IMAGE_CSP);
      for (const path of ["shares", "tools", "runs"])
        expect((await inWorkspace("GET", `${base}/${path}`)).status).toBe(200);
      const stop = await inWorkspace("POST", `${base}/standing-chat/stop`);
      expect(stop.status).toBe(200);
      const run = await inWorkspace("POST", `${base}/run`);
      expect(await run.json()).toMatchObject({
        message: "This agent has no routine to run.",
      });

      const requests = async (r: Response) => {
        expect(r.status).toBe(200);
        const body = (await r.json()) as {
          items: { id: string; status: string; canDecide: string[] }[];
        };
        expect(accepts.personalAgentRequestList(body)).toBe(true);
        expect(body.items).toHaveLength(1);
        // biome-ignore lint/style/noNonNullAssertion: checked above.
        return body.items[0]!;
      };
      const seen = await requests(await inWorkspace("GET", `${base}/requests`));
      const onDesktopNote = " Approve or deny it in the OpenWork desktop app.";
      expect(seen).toMatchObject({
        status: "pending",
        canDecide: [],
        summary: `Remember a note.${onDesktopNote}`,
      });
      const notes = await inWorkspace("GET", `${base}/memory`);
      expect(notes.status).toBe(200);
      const notesBody = await notes.json();
      expect(accepts.personalAgentMemory(notesBody)).toBe(true);
      expect(notesBody).toMatchObject({ canEdit: false });
      const decided = await inWorkspace(
        "POST",
        `${base}/requests/${seen.id}/decision`,
        { decision: "approve" },
      );
      expect(decided.status).toBe(404);

      const desktop = await createDesktopSessionRow(db, owner);
      const onDesktop = (path: string) =>
        request(onApp, "GET", path, { host: PUBLIC, bearer: desktop });
      expect(await requests(await onDesktop(`${base}/requests`))).toMatchObject(
        {
          status: "pending",
          canDecide: ["approve", "deny"],
          summary: "Remember a note.",
        },
      );
      // The client refuses the whole list when one summary is over 500 characters.
      await db.kysely
        .updateTable("app.agent_requests")
        .set({ summary: "x".repeat(500) })
        .where("id", "=", seen.id)
        .execute();
      const long = await requests(await inWorkspace("GET", `${base}/requests`));
      expect(long).toMatchObject({
        summary: expect.stringMatching(/desktop app\.$/),
      });
      expect(await (await onDesktop(`${base}/memory`)).json()).toMatchObject({
        canEdit: true,
      });
    });

    test("a proposal in a colleague's agent says whose answer comes first", async () => {
      const { on, onApp, inWorkspace } = withAgents();
      if (!on.agents) throw new Error("no agents");
      const by = { userId: U2 };
      const { agent } = await on.agents.service.create(
        { name: "Garden", brief: "Help with the garden." },
        by,
      );
      await setShare(on, asOwner(agent), owner, "collaborator", by);
      await db.kysely
        .insertInto("app.agent_requests")
        .values({
          agent_id: agent.id,
          requested_by: owner,
          awaiting_requester: true,
          summary: "Remember a note.",
          change: JSON.stringify({ memoryNote: "Likes roses." }),
        })
        .execute();
      const path = `/v1/personal-agents/${agent.id}/requests`;
      const here = await inWorkspace("GET", path);
      expect(await here.json()).toMatchObject({
        items: [
          {
            canDecide: [],
            summary:
              "Remember a note. It needs your answer first, in the OpenWork desktop app.",
          },
        ],
      });
      const bearer = await createDesktopSessionRow(db, owner);
      const there = await request(onApp, "GET", path, { host: PUBLIC, bearer });
      expect(await there.json()).toMatchObject({
        items: [
          { canDecide: ["approve", "deny"], summary: "Remember a note." },
        ],
      });

      // Still pending, but now it waits for the owner.
      const { id } = await db.kysely
        .selectFrom("app.agent_requests")
        .select("id")
        .where("agent_id", "=", agent.id)
        .executeTakeFirstOrThrow();
      const answer = await request(onApp, "POST", `${path}/${id}/decision`, {
        host: PUBLIC,
        bearer,
        body: { decision: "approve" },
      });
      expect(answer.status).toBe(200);
      const after = await inWorkspace("GET", path);
      expect(await after.json()).toMatchObject({
        items: [
          { status: "pending", canDecide: [], summary: "Remember a note." },
        ],
      });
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
