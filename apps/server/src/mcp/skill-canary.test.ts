import { createHash } from "node:crypto";
import { beforeAll, beforeEach, expect, test } from "vitest";
import {
  capabilityOf,
  EMPTY_CATALOG,
  type OrgSkill,
  type SkillCatalog,
  skillUrl,
} from "../skills/catalog.js";
import { seedUser, U3, U4 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { helperRpc } from "./helper-rpc.js";
import { introspectionResponse } from "./introspect-route.js";
import type { ClusterBackend, PolicyCluster } from "./policy/k8s.js";
import { type SkillCanary, skillCanary } from "./skill-canary.js";
import { MCP_TOOLS_URL } from "./tokens.js";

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
  let reads: { client: string | null; sub: string | null }[];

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
      reads.push({ client: who.client_id, sub: who.sub });
      if (served === null) {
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

  beforeAll(async () => {
    await seedUser(db, U3, { groups: ["cowork_users", "cowork_admins"] });
    // An admin who is no longer a member is skipped.
    await seedUser(db, U4, { groups: ["cowork_admins"] });
  });

  beforeEach(() => {
    ours = catalog(skill("alpha"), skill("beta"));
    served = ours;
    sse = false;
    backends = [backend("0-openwork-helper"), backend("context7")];
    logs = [];
    reads = [];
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

  test("our_catalog_is_ours_read_as_a_member_admin_on_a_desktop_token", async () => {
    const c = make();
    expect(c.state()).toBeNull();
    const s = await c.check();
    expect(s).toEqual({
      checkedAt: expect.any(String),
      index: "ours",
      sortsBeforeHelper: [],
    });
    expect(c.state()).toEqual(s);
    expect(reads).toEqual([{ client: "openwork-desktop", sub: U3 }]);
    expect(logs).toEqual([]);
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

  test("a_revoked_token_is_replaced_within_the_same_check", async () => {
    const c = make();
    await c.check();
    await db.kysely
      .updateTable("app.mcp_tokens")
      .set({ revoked_at: new Date() })
      .where("subject_ref", "=", "skill-canary")
      .execute();
    expect((await c.check()).index).toBe("ours");
    expect(reads).toHaveLength(2);
  });

  test("the_token_is_reused_between_checks", async () => {
    const count = async () =>
      (
        await db.kysely
          .selectFrom("app.mcp_tokens")
          .select("id")
          .where("subject_ref", "=", "skill-canary")
          .execute()
      ).length;
    const before = await count();
    const c = make();
    await c.check();
    await c.check();
    expect(await count()).toBe(before + 1);
  });

  test("no_member_admin_is_unreachable", async () => {
    const c = make({
      config: {
        ...deps.config,
        mcp,
        pocketId: { ...deps.config.pocketId, adminsGroup: "nobody" },
      },
    });
    expect(await c.check()).toMatchObject({
      index: "unreachable",
      detail: "no_admin",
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
