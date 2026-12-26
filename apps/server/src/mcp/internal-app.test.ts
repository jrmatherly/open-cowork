import { accepts } from "@open-cowork/contract";
import type { Config } from "@open-cowork/core";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { startListeners } from "../main.js";
import type { MemberTool } from "../member-tools/mcp.js";
import { notifyTool } from "../notifications/tool.js";
import { RemoteSessions } from "../remote-sessions/service.js";
import { agentObjectId, type SkillCatalog } from "../skills/catalog.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { internalApp } from "./internal-app.js";
import { mintMcpToken } from "./tokens.js";

const memberTools = vi.hoisted((): MemberTool[] => []);
vi.mock("../member-tools/mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../member-tools/mcp.js")>()),
  MEMBER_TOOLS: memberTools,
}));

const INTERNAL = "open-cowork-internal.open-cowork.svc.cluster.local:8081";

const withMcp = (config: Config): Config => ({
  ...config,
  port: 0,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "s" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    internalPort: 0,
  },
});

forEachServerEngine("internal :8081 app", ({ db, config, app }) => {
  const internal = () =>
    internalApp(makeTestDeps({ db, config: withMcp(config) }));

  test("internal_app_serves_helper_and_404s_the_rest", async () => {
    const list = await request(internal(), "POST", "/mcp/helper", {
      host: INTERNAL,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(list.status).toBe(200);
    expect(list.headers.get("content-type")).toMatch(/^application\/json/);
    const body = (await list.json()) as { result: { tools: unknown[] } };
    expect(body.result.tools).toHaveLength(4);
    const note = await request(internal(), "POST", "/mcp/helper", {
      host: INTERNAL,
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
    for (const method of ["GET", "DELETE"]) {
      expect(
        (await request(internal(), method, "/mcp/helper", { host: INTERNAL }))
          .status,
      ).toBe(405);
    }
    const other = await request(internal(), "GET", "/v1/me", {
      host: INTERNAL,
    });
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: "not_found" });
  });

  test("the_helper_serves_the_page_index_while_a_page_is_vetted", async () => {
    const uri = "openwork://connect/mcp-servers/index.json";
    const base = withMcp(config);
    const mcp = base.mcp as NonNullable<Config["mcp"]>;
    const read = async (backends: string[]) => {
      const appResources = backends.map((backend) => ({
        backend,
        uri: "ui://x/v.html",
      }));
      const app = internalApp(
        makeTestDeps({
          db,
          config: { ...base, mcp: { ...mcp, appResources } },
        }),
      );
      // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
      const ask = async (method: string): Promise<any> =>
        (
          await request(app, "POST", "/mcp/helper", {
            host: INTERNAL,
            body: { jsonrpc: "2.0", id: 1, method, params: { uri } },
          })
        ).json();
      const listed = (await ask("resources/list")).result.resources.some(
        (r: { uri: string }) => r.uri === uri,
      );
      const text = (await ask("resources/read")).result?.contents[0].text;
      return [
        listed,
        text && JSON.parse(text).servers.map((s: { url: string }) => s.url),
      ];
    };
    const origin = new URL(config.publicUrl).origin;
    expect(await read(["board", "a.b", "board"])).toEqual([
      true,
      [`${origin}/mcp/agent/connections/board`],
    ]);
    expect(await read(["a.b"])).toEqual([false, undefined]);
  });

  test("internal_app_answers_skills_and_agents_from_the_catalog", async () => {
    const markdown = "---\nname: tdd\n---\nTDD-BODY";
    const catalog: SkillCatalog = {
      revision: "r1",
      pluginName: "Org skills",
      skills: [
        {
          name: "tdd",
          capability: "plugin:org-skills:tdd",
          url: "skill://tdd/SKILL.md",
          description: "d",
          markdown,
          digest: "0".repeat(64),
          size: markdown.length,
          files: [],
        },
      ],
      agents: ["code-review", "test-writer"].map((name) => ({
        name,
        configObjectId: agentObjectId(name),
        description: "d",
        instructions: "i",
        mode: "all",
      })),
      skippedAgents: [],
    };
    const withCatalog = internalApp(
      makeTestDeps(
        { db, config: withMcp(config) },
        { skills: { current: () => catalog } },
      ),
    );
    const rpc = async (method: string, params: object) => {
      const res = await request(withCatalog, "POST", "/mcp/helper", {
        host: INTERNAL,
        body: { jsonrpc: "2.0", id: 1, method, params },
      });
      return (await res.json()) as {
        result: { content: { text: string }[]; contents: { text: string }[] };
      };
    };
    const skill = await rpc("tools/call", {
      name: "get_skill",
      arguments: { name: "tdd" },
    });
    expect(skill.result.content[0]?.text).toBe(markdown);
    const index = await rpc("resources/read", { uri: "agent://index.json" });
    const body = JSON.parse(index.result.contents[0]?.text ?? "");
    expect(accepts.pluginAgentIndex(body)).toBe(true);
    expect(body.agents.map((a: { name: string }) => a.name)).toEqual([
      "code-review",
      "test-writer",
    ]);
  });

  test("the_helper_passes_the_bearer_and_looks_it_up_only_for_a_catalog", async () => {
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    const { token } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: ["mcp:read"],
    });
    const id = `plg_${"a".repeat(32)}`;
    await db.kysely
      .insertInto("app.member_skills")
      .values({
        id,
        object_id: `cob_${"b".repeat(32)}`,
        owner_id: U1,
        name: "notes",
        title: "Notes",
      })
      .execute();
    await db.kysely
      .insertInto("app.member_skill_versions")
      .values({
        id: U1,
        skill_id: id,
        markdown: "MINE",
        description: "",
        sha256: "0".repeat(64),
        size: 4,
      })
      .execute();
    let reads = 0;
    const counted = {
      ...db,
      get kysely() {
        reads++;
        return db.kysely;
      },
    };
    const cfg = withMcp(config);
    const helper = internalApp(
      makeTestDeps({
        db: counted,
        config: {
          ...cfg,
          mcp: cfg.mcp && {
            ...cfg.mcp,
            exchangeClientSecret: "x",
            memberSkills: true,
          },
        },
      }),
    );
    const rpc = async (method: string, params: object = {}, bearer = token) =>
      (
        await request(helper, "POST", "/mcp/helper", {
          host: INTERNAL,
          bearer,
          body: { jsonrpc: "2.0", id: 1, method, params },
        })
      ).text();
    for (const method of [
      "initialize",
      "ping",
      "tools/list",
      "resources/templates/list",
    ])
      await rpc(method);
    // Stock vMCP shows this list to the member's automations too, for up to 30 s.
    expect(await rpc("resources/list")).not.toContain("private-");
    expect(reads).toBe(0);
    const uri = `skill://private-${id}/SKILL.md`;
    expect(await rpc("resources/read", { uri })).toContain("MINE");
    const get = { name: "get_skill", arguments: { name: "notes" } };
    expect(await rpc("tools/call", get)).toContain("MINE");
    expect(await rpc("tools/call", get, "ocw-probe")).not.toContain("MINE");
  });

  test("a_helper_call_without_a_token_is_logged_once_and_only_with_member_skills", async () => {
    const cfg = withMcp(config);
    const logsWith = async (memberSkills: boolean) => {
      const logs: string[] = [];
      const helper = internalApp(
        makeTestDeps(
          {
            db,
            config: {
              ...cfg,
              mcp: cfg.mcp && {
                ...cfg.mcp,
                exchangeClientSecret: "x",
                memberSkills,
              },
            },
          },
          { log: (l) => logs.push(l) },
        ),
      );
      for (const method of ["tools/list", "tools/call", "tools/call"])
        await request(helper, "POST", "/mcp/helper", {
          host: INTERNAL,
          body: {
            jsonrpc: "2.0",
            id: 1,
            method,
            params: { name: "list_skills" },
          },
        });
      return logs;
    };
    expect(await logsWith(true)).toEqual([
      expect.stringMatching(/^warn: helper called without a member token/),
    ]);
    expect(await logsWith(false)).toEqual([]);
  });

  test("the_route_is_absent_without_remote_sessions", async () => {
    const tools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const absent = await request(internal(), "POST", "/mcp/remote-session", {
      host: INTERNAL,
      body: tools,
    });
    expect(absent.status).toBe(404);
    expect(await absent.json()).toEqual({ error: "not_found" });
    const deps = makeTestDeps({ db, config: withMcp(config) });
    deps.remoteSessions = new RemoteSessions({
      ...deps,
      workspaces: fakeWorkspaces(),
    });
    const present = await request(
      internalApp(deps),
      "POST",
      "/mcp/remote-session",
      { host: INTERNAL, body: tools },
    );
    expect(present.status).toBe(200);
    expect(
      await request(app, "POST", "/mcp/remote-session", { body: tools }),
    ).toHaveProperty("status", 404);
  });

  test("member_tools_route_is_mounted_with_the_exchange_secret", async () => {
    const logs: string[] = [];
    const cfg = withMcp(config);
    const mounted = internalApp(
      makeTestDeps(
        {
          db,
          config: {
            ...cfg,
            mcp: cfg.mcp && { ...cfg.mcp, exchangeClientSecret: "x" },
          },
        },
        { log: (l) => logs.push(l) },
      ),
    );
    const list = await request(mounted, "POST", "/mcp/member-tools", {
      host: INTERNAL,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [] },
    });
    for (const method of ["GET", "DELETE"])
      expect(
        (
          await request(mounted, method, "/mcp/member-tools", {
            host: INTERNAL,
          })
        ).status,
      ).toBe(405);

    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    const { token } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: ["mcp:read"],
    });
    memberTools.push({
      name: "boom",
      description: "Throws.",
      input: z.object({}),
      readOnly: true,
      clients: ["desktop"],
      run: async () => {
        throw new Error("secret internals");
      },
    });
    try {
      const res = await request(mounted, "POST", "/mcp/member-tools", {
        host: INTERNAL,
        bearer: token,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "boom", arguments: {} },
        },
      });
      expect(res.status).toBe(500);
      expect(await res.text()).not.toMatch(/secret internals/);
      expect(logs.join("\n")).toMatch(
        /error: internal POST \/mcp\/member-tools Error/,
      );
    } finally {
      memberTools.length = 0;
    }
  });

  test("the_member_tools_route_adds_workspace_tools_when_on", async () => {
    const cfg = withMcp(config);
    const listed = async (tools: boolean) => {
      const deps = makeTestDeps({
        db,
        config: {
          ...cfg,
          mcp: cfg.mcp && { ...cfg.mcp, exchangeClientSecret: "x" },
          workspaces: { ...testWorkspacesConfig, tools },
        },
      });
      deps.workspaces = fakeWorkspaces() as never;
      const res = await request(
        internalApp(deps),
        "POST",
        "/mcp/member-tools",
        {
          host: INTERNAL,
          body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        },
      );
      const body = (await res.json()) as {
        result: { tools: { name: string }[] };
      };
      return body.result.tools.map((t) => t.name);
    };
    expect(await listed(true)).toContain("workspace_shell");
    expect(await listed(false)).not.toContain("workspace_shell");
  });

  test("member_tools_refuses_a_body_over_5_mib", async () => {
    const cfg = withMcp(config);
    const mounted = internalApp(
      makeTestDeps({
        db,
        config: {
          ...cfg,
          mcp: cfg.mcp && { ...cfg.mcp, exchangeClientSecret: "x" },
        },
      }),
    );
    await db.kysely.deleteFrom("app.users").where("id", "=", U1).execute();
    await seedUser(db, U1);
    const { token } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: ["mcp:read"],
    });
    const call = (message: string) =>
      request(mounted, "POST", "/mcp/member-tools", {
        host: INTERNAL,
        bearer: token,
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "notify", arguments: { message } },
        },
      });
    memberTools.push(notifyTool);
    try {
      const big = await call("x".repeat(6 * 1024 * 1024));
      expect(big.status).toBe(413);
      expect(await big.json()).toMatchObject({ error: "payload_too_large" });
      const stored = () =>
        db.kysely
          .selectFrom("app.notifications")
          .select("id")
          .where("user_id", "=", U1)
          .execute();
      expect(await stored()).toEqual([]);
      const small = await call("Build finished");
      expect(small.status).toBe(200);
      expect(await small.json()).toMatchObject({
        result: {
          content: [{ text: "Sent to the member's OpenWork desktop app." }],
        },
      });
      expect(await stored()).toHaveLength(1);
    } finally {
      memberTools.length = 0;
    }
  });

  test("member_tools_route_is_absent_without_it", async () => {
    const res = await request(internal(), "POST", "/mcp/member-tools", {
      host: INTERNAL,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("helper_not_on_public_app", async () => {
    const res = await request(app, "POST", "/mcp/helper", {
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("internal_port_not_started_without_mcp_config", async () => {
    const plain = startListeners(
      makeTestDeps({ db, config: { ...config, port: 0 } }),
    );
    expect(plain.servers).toHaveLength(1);
    await plain.close();
    const both = startListeners(makeTestDeps({ db, config: withMcp(config) }));
    expect(both.servers).toHaveLength(2);
    await both.close();
    for (const s of both.servers) expect(s.listening).toBe(false);
  });
});
