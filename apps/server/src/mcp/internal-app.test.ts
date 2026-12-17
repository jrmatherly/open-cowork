import { accepts } from "@open-cowork/contract";
import type { Config } from "@open-cowork/core";
import { expect, test } from "vitest";
import { startListeners } from "../main.js";
import { RemoteSessions } from "../remote-sessions/service.js";
import { agentObjectId, type SkillCatalog } from "../skills/catalog.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { internalApp } from "./internal-app.js";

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
