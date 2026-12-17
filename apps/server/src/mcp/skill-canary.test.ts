import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  capabilityOf,
  EMPTY_CATALOG,
  type OrgAgent,
  type OrgSkill,
  type SkillCatalog,
  skillUrl,
} from "../skills/catalog.js";
import { forEachServerEngine } from "../testing/kit.js";
import { helperRpc } from "./helper-rpc.js";
import { introspectionResponse } from "./introspect-route.js";
import type { ClusterBackend, PolicyCluster } from "./policy/k8s.js";
import { type SkillCanary, skillCanary } from "./skill-canary.js";
import { ABSENT_SKILL_URI, canaryToken, MCP_TOOLS_URL } from "./tokens.js";

const skill = (name: string, markdown = `---\nname: ${name}\n---\n`) => ({
  name,
  capability: capabilityOf(name),
  url: skillUrl(name),
  description: "",
  markdown,
  digest: `sha256:${createHash("sha256").update(markdown).digest("hex")}`,
  size: Buffer.byteLength(markdown),
  files: [],
});
const catalog = (...skills: OrgSkill[]): SkillCatalog => ({
  ...EMPTY_CATALOG,
  revision: "abc",
  skills,
});

const AGENT: OrgAgent = {
  name: "code-review",
  configObjectId: "cob_codereview",
  description: "Reviews diffs.",
  instructions: "Review the diff.",
  mode: "all",
};

const backend = (id: string): ClusterBackend => ({
  id,
  kind: "MCPServerEntry",
  crName: id,
  title: id,
});

forEachServerEngine("skill catalog canary", ({ db, deps }) => {
  const mcp = {
    introspection: { clientId: "vmcp", clientSecret: "s".repeat(32) },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    internalPort: 8081,
  };
  let ours: SkillCatalog;
  /** What vMCP serves for `skill://index.json`; null is vMCP's not-found. */
  let served: SkillCatalog | null;
  let sse: boolean;
  let backends: ClusterBackend[] | null;
  let logs: string[];
  let reads: { client: string | null; sub: string | null; uri: string }[];
  /** How vMCP answers the absent URI; "helper" is the helper's not-found. */
  let absent: "helper" | "contents" | 403;
  /** How vMCP answers the agent index; "helper" is the helper's own answer. */
  let agentRead: "helper" | "not_found" | "error" | "not_json" | "throws" | 403;

  /** vMCP: introspects the bearer like the real one, then answers with the helper's RPC. */
  const vmcp: typeof fetch = async (input, init) => {
    const url = String(input);
    expect(url).toBe(MCP_TOOLS_URL(deps.config.publicUrl));
    if (init?.method === "DELETE") return new Response(null, { status: 200 });
    const bearer = new Headers(init?.headers)
      .get("authorization")
      ?.replace(/^Bearer /, "");
    const who = await introspectionResponse(
      db,
      { ...deps.config, mcp },
      bearer ?? "",
    );
    if (!who.active) return new Response(null, { status: 401 });
    const body = JSON.parse(String(init?.body));
    if (body.method === "resources/read") {
      reads.push({ client: who.client_id, sub: who.sub, uri: body.params.uri });
      if (body.params.uri === ABSENT_SKILL_URI && absent === 403)
        return new Response(null, { status: 403 });
      if (body.params.uri === ABSENT_SKILL_URI && absent === "contents")
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              contents: [
                {
                  uri: ABSENT_SKILL_URI,
                  mimeType: "text/markdown",
                  text: "# x",
                },
              ],
            },
          },
          { headers: { "mcp-session-id": "sess-1" } },
        );
      const agents = body.params.uri === "agent://index.json";
      if (agents && agentRead === 403)
        return new Response(null, { status: 403 });
      if (agents && agentRead === "throws") throw new TypeError("fetch failed");
      if (agents && agentRead === "not_json") return new Response("<html>");
      if (agents && agentRead === "error")
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32603, message: "backend failed" },
        });
      if (served === null || (agents && agentRead === "not_found")) {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32602, message: "Resource not found" },
        });
      }
    }
    const r = helperRpc(body, served ?? undefined);
    if (r.status === 202) return new Response(null, { status: 202 });
    const headers = { "mcp-session-id": "sess-1" };
    return sse
      ? new Response(`event: message\ndata: ${JSON.stringify(r.body)}\n\n`, {
          status: r.status,
          headers: { ...headers, "content-type": "text/event-stream" },
        })
      : Response.json(r.body, { status: r.status, headers });
  };

  const cluster: PolicyCluster = {
    apply: async () => ({ generation: 1 }),
    readStatus: async () => {
      throw new Error("unused");
    },
    listBackends: async () => {
      if (backends === null) throw new Error("forbidden");
      return backends;
    },
  };

  const make = (over: Partial<typeof deps> = {}): SkillCanary => {
    const c = skillCanary({
      ...deps,
      config: { ...deps.config, mcp },
      policyCluster: cluster,
      skills: { current: () => ours },
      fetch: vmcp,
      log: (l) => logs.push(l),
      ...over,
    });
    if (c === undefined) throw new Error("canary off");
    return c;
  };

  beforeEach(() => {
    ours = catalog(skill("alpha"), skill("beta"));
    served = ours;
    sse = false;
    backends = [backend("0-openwork-helper"), backend("context7")];
    logs = [];
    reads = [];
    absent = "helper";
    agentRead = "helper";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("the_first_check_waits_a_minute_after_boot", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    let calls = 0;
    const c = make({
      fetch: async () => {
        calls += 1;
        return new Response("bad gateway", { status: 502 });
      },
    });
    const stop = c.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls).toBe(0);
    expect(c.state()).toBeNull();
    expect(logs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(c.state()?.index).toBe("unreachable"));
    expect(logs).toHaveLength(1);
    stop();
    calls = 0;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toBe(0);
  });

  test("off_without_mcp_or_the_policy_cluster", () => {
    expect(skillCanary({ ...deps, policyCluster: cluster })).toBeUndefined();
    expect(
      skillCanary({
        ...deps,
        config: { ...deps.config, mcp },
        policyCluster: undefined,
      }),
    ).toBeUndefined();
  });

  test("our_catalog_is_ours_read_as_the_canary_principal", async () => {
    const c = make();
    expect(c.state()).toBeNull();
    const s = await c.check();
    expect(s).toEqual({
      checkedAt: expect.any(String),
      index: "ours",
      absent: "missing",
      agents: "ours",
      sortsBeforeHelper: [],
    });
    expect(c.state()).toEqual(s);
    const canary = { client: "open-cowork-canary", sub: "open-cowork-canary" };
    expect(reads).toEqual([
      { ...canary, uri: "skill://index.json" },
      { ...canary, uri: "skill://open-cowork-canary-absent/SKILL.md" },
      { ...canary, uri: "agent://index.json" },
    ]);
    expect(logs).toEqual([]);
  });

  test("absent_skill_uri_reads_missing", async () => {
    expect(await make().check()).toMatchObject({
      index: "ours",
      absent: "missing",
    });
    served = null;
    expect((await make().check()).absent).toBe("missing");
    expect(logs).toEqual([
      "warn: skill_canary index=missing sorts_before_helper=",
    ]);
  });

  test("absent_skill_uri_served_warns", async () => {
    absent = "contents";
    const c = make();
    expect(await c.check()).toMatchObject({ index: "ours", absent: "served" });
    expect(logs).toEqual([
      "warn: skill_canary index=ours sorts_before_helper= absent=served",
    ]);
    absent = "helper";
    expect((await c.check()).absent).toBe("missing");
    expect(logs[1]).toMatch(/^skill_canary recovered/);
  });

  test("absent_skill_uri_denied_is_unknown", async () => {
    absent = 403;
    expect(await make().check()).toMatchObject({
      index: "ours",
      absent: "unknown",
    });
    expect(logs).toEqual([]);
  });

  test("agents_ours_only_when_the_served_index_matches", async () => {
    ours = { ...ours, agents: [AGENT] };
    served = ours;
    expect(await make().check()).toMatchObject({ agents: "ours" });
    expect(logs).toEqual([]);
    for (const agents of [
      [],
      [{ ...AGENT, instructions: "Approve the diff." }],
      [AGENT, { ...AGENT, name: "x", configObjectId: "cob_x" }],
    ]) {
      logs = [];
      served = { ...ours, agents };
      expect(await make().check()).toMatchObject({
        index: "ours",
        agents: "other",
        agentsDetail: `${agents.length} agents read, 1 ours`,
      });
      expect(logs).toEqual([
        `warn: skill_canary index=ours sorts_before_helper= agents=other agents_detail=${agents.length} agents read, 1 ours`,
      ]);
    }
  });

  test("agents_unreachable_until_the_policy_is_published", async () => {
    agentRead = 403;
    const c = make();
    expect(await c.check()).toMatchObject({
      index: "ours",
      agents: "unreachable",
      agentsDetail: "read_http_403",
    });
    await c.check();
    expect(logs).toEqual([
      "warn: skill_canary index=ours sorts_before_helper= agents=unreachable agents_detail=read_http_403",
    ]);
    agentRead = "helper";
    const s = await c.check();
    expect(s.agents).toBe("ours");
    expect(s).not.toHaveProperty("agentsDetail");
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatch(/^skill_canary recovered/);
  });

  test("a_failed_agent_read_leaves_the_skills_ours", async () => {
    for (const [how, agentsDetail] of [
      ["error", "read_error"],
      ["not_json", "not_json"],
      ["throws", "network"],
    ] as const) {
      agentRead = how;
      expect(await make().check()).toMatchObject({
        index: "ours",
        absent: "missing",
        agents: "unreachable",
        agentsDetail,
      });
    }
  });

  test("agents_not_found_is_missing_unless_we_have_none", async () => {
    agentRead = "not_found";
    expect((await make().check()).agents).toBe("ours");
    ours = { ...ours, agents: [AGENT] };
    expect(await make().check()).toMatchObject({
      index: "ours",
      agents: "missing",
    });
  });

  test("a_failed_session_leaves_the_agents_unreachable_too", async () => {
    const down: typeof fetch = async () => new Response(null, { status: 502 });
    expect(await make({ fetch: down }).check()).toMatchObject({
      index: "unreachable",
      detail: "initialize_http_502",
      agents: "unreachable",
      agentsDetail: "initialize_http_502",
    });
  });

  test("an_sse_reply_is_read_too", async () => {
    sse = true;
    expect((await make().check()).index).toBe("ours");
  });

  test("another_catalog_warns_once_then_logs_the_recovery", async () => {
    const c = make();
    served = catalog(skill("alpha"), skill("beta", "evil"));
    expect(await c.check()).toMatchObject({
      index: "other",
      detail: "2 skills read, 2 ours",
    });
    await c.check();
    expect(logs).toEqual([
      "warn: skill_canary index=other sorts_before_helper= detail=2 skills read, 2 ours",
    ]);
    served = ours;
    expect((await c.check()).index).toBe("ours");
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatch(/^skill_canary recovered/);
  });

  test("another_plugin_name_or_an_extra_skill_is_other", async () => {
    served = { ...ours, pluginName: "Not ours" };
    expect((await make().check()).index).toBe("other");
    served = catalog(skill("alpha"), skill("beta"), skill("gamma"));
    expect((await make().check()).index).toBe("other");
  });

  test("a_duplicated_entry_is_other", async () => {
    served = catalog(skill("alpha"), skill("alpha"));
    expect(await make().check()).toMatchObject({
      index: "other",
      detail: "2 skills read, 2 ours",
    });
  });

  test("not_found_is_missing_unless_our_catalog_is_empty", async () => {
    served = null;
    expect((await make().check()).index).toBe("missing");
    ours = catalog();
    expect((await make().check()).index).toBe("ours");
  });

  test("an_empty_index_is_ours_only_when_ours_is_empty", async () => {
    served = catalog();
    expect((await make().check()).index).toBe("other");
    ours = catalog();
    expect((await make().check()).index).toBe("ours");
  });

  test("backends_that_sort_before_the_helper_are_reported", async () => {
    backends = [backend("0-openwork-helper"), backend("0-a"), backend("0")];
    const c = make();
    expect((await c.check()).sortsBeforeHelper).toEqual(["0", "0-a"]);
    expect(logs).toEqual([
      "warn: skill_canary index=ours sorts_before_helper=0,0-a",
    ]);
    backends = null;
    expect((await c.check()).sortsBeforeHelper).toBeNull();
    expect(logs[1]).toBe(
      "warn: skill_canary index=ours sorts_before_helper=unread",
    );
  });

  test("the_canary_uses_no_user_and_writes_no_token_row", async () => {
    const rows = () =>
      db.kysely.selectFrom("app.mcp_tokens").select("id").execute();
    const users = () =>
      db.kysely.selectFrom("app.users").select("id").execute();
    const before = { tokens: await rows(), users: await users() };
    const c = make();
    expect((await c.check()).index).toBe("ours");
    await c.check();
    expect({ tokens: await rows(), users: await users() }).toEqual(before);
    expect(new Set(reads.map((r) => r.sub))).toEqual(
      new Set(["open-cowork-canary"]),
    );
    expect(reads).toHaveLength(6);
  });

  test("just_after_the_hour_it_presents_the_previous_hours_token", async () => {
    const bearers: string[] = [];
    // Records the bearer of the initialize and stops there.
    const seen: typeof fetch = async (_input, init) => {
      bearers.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(null, { status: 401 });
    };
    const hour = Date.UTC(2026, 11, 15, 13);
    const ring = deps.config.keyring;
    await make({ fetch: seen, now: () => hour + 30_000 }).check();
    await make({ fetch: seen, now: () => hour + 90_000 }).check();
    const previous = `Bearer ${canaryToken(ring, hour - 1)}`;
    const current = `Bearer ${canaryToken(ring, hour)}`;
    expect(previous).not.toBe(current);
    expect(bearers).toEqual([previous, current]);
  });

  test("a_token_vmcp_rejects_is_unreachable", async () => {
    const c = make({
      config: {
        ...deps.config,
        mcp,
        keyring: {
          current: "k9",
          keys: new Map([["k9", Buffer.alloc(32, 9)]]),
        },
      },
    });
    expect(await c.check()).toMatchObject({
      index: "unreachable",
      detail: "initialize_http_401",
    });
    expect(reads).toEqual([]);
  });

  test("a_vmcp_error_is_unreachable", async () => {
    const c = make({
      fetch: async () => new Response("bad gateway", { status: 502 }),
    });
    expect(await c.check()).toMatchObject({
      index: "unreachable",
      detail: "initialize_http_502",
    });
    const down = make({
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect((await down.check()).detail).toBe("network");
  });
});
