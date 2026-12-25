import { randomUUID } from "node:crypto";
import type { Config } from "@open-cowork/core";
import { hashToken } from "@open-cowork/core";
import { testConfig, testWorkspacesConfig } from "@open-cowork/core/testing";
import { expect, test, vi } from "vitest";
import { HttpError } from "../http/errors.js";
import { introspectionResponse } from "../mcp/introspect-route.js";
import {
  BudgetNotConfigured,
  SeatLimitError,
  UpstreamUnavailable,
} from "../models/errors.js";
import { agentObjectId, type SkillCatalog } from "../skills/catalog.js";
import { seedUser } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { fakeKube, fakeModels } from "../testing/workspaces.js";
import { slugFor } from "./render.js";
import {
  createWorkspaceService,
  onKeyChanged,
  type WorkspaceService,
  workspaceInput,
} from "./service.js";

const HOUR = 3_600_000;
type Skills = (typeof testWorkspacesConfig)["skills"];
const SECRET_KEYS = [
  "COWORK_MCP_TOKEN",
  "OPENWORK_HOST_TOKEN",
  "OPENWORK_TOKEN",
  "TOKEN",
  "opencode.json",
  "websearch-server.js",
];

forEachServerEngine("workspace service", ({ db, config, clock }) => {
  const config_ = (skills?: Skills, mcp: Config["mcp"] = config.mcp) => ({
    ...config,
    mcp,
    workspaces: { ...testWorkspacesConfig, skills },
  });

  function setup(
    o: {
      admit?: (userId: string) => Promise<"ok" | "full">;
      noModels?: boolean;
      /** The pod's /health answer; defaults to 200. */
      health?: () => Promise<Response>;
      skills?: Skills;
      mcp?: Config["mcp"];
      catalog?: SkillCatalog;
    } = {},
  ) {
    const kube = fakeKube();
    const p5 = fakeModels();
    const log: string[] = [];
    const health: string[] = [];
    const admit = vi.fn(o.admit ?? (async () => "ok" as const));
    const deps = makeTestDeps(
      { db, config: config_(o.skills, o.mcp) },
      {
        now: clock.now,
        log: (l) => log.push(l),
        models: o.noModels ? undefined : p5.models,
        ...(o.catalog && {
          skills: { current: () => o.catalog as SkillCatalog },
        }),
        fetch: (async (url: string | URL) => {
          health.push(String(url));
          return o.health ? o.health() : new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    );
    const make = () =>
      createWorkspaceService(deps, kube, {
        admit,
        withAdmissionLock: (fn) => fn(),
        pollMs: 10,
      });
    return { svc: make(), make, kube, p5, log, health, admit, deps };
  }

  const user = async () => {
    const id = randomUUID();
    await seedUser(db, id);
    return id;
  };

  const row = (userId: string) =>
    db.kysely
      .selectFrom("app.workspaces")
      .selectAll()
      .where("user_id", "=", userId)
      .executeTakeFirst();

  const tokens = (userId: string) =>
    db.kysely
      .selectFrom("app.mcp_tokens")
      .select(["id", "sha256", "expires_at", "revoked_at", "client_id"])
      .where("client_kind", "=", "workspace")
      .where("subject_ref", "=", userId)
      .orderBy("created_at")
      .execute();

  const audits = async (userId: string) =>
    (
      await db.kysely
        .selectFrom("app.audit_log")
        .select(["action", "after"])
        .where("target_type", "=", "workspace")
        .where("target_id", "=", userId)
        .orderBy("seq")
        .execute()
    ).map((a) => `${a.action}:${(a.after as { reason: string }).reason}`);

  /** Ensures `userId`, then marks the Sandbox Ready and waits for the route flip. */
  async function readyWorkspace(
    s: ReturnType<typeof setup>,
    userId: string,
  ): Promise<string> {
    expect((await s.svc.ensure(userId)).state).toBe("starting");
    const slug = slugFor(userId);
    s.kube.markReady(slug);
    await vi.waitFor(() => expect(s.kube.routes.get(slug)).toBe("sandbox"));
    return slug;
  }

  test("ensure creates the claim, policy and launcher route before a Suspended Sandbox", async () => {
    const s = setup();
    const u = await user();
    const slug = slugFor(u);
    expect(await s.svc.ensure(u)).toEqual({
      slug,
      host: `ws-${slug}.test`,
      state: "starting",
    });
    expect([...s.kube.claims]).toEqual([`data-ws-${slug}`]);
    expect(new Set(s.kube.applied.map((o) => o.kind))).toEqual(
      new Set(["Service", "SecurityPolicy", "HTTPRoute", "Sandbox", "Secret"]),
    );
    expect(s.kube.routes.get(slug)).toBe("launcher");
    expect(s.kube.sandboxes.has(`ws-${slug}`)).toBe(true);
    // The pod mounts the claim, and no request may reach it before the policy and the launcher route exist.
    const at = (call: string) => s.kube.calls.indexOf(call);
    for (const before of [
      "createClaim",
      "apply:SecurityPolicy",
      "apply:HTTPRoute:launcher",
    ]) {
      expect(at(before)).toBeGreaterThanOrEqual(0);
      expect(at(before)).toBeLessThan(at("createSandbox"));
    }
    expect(s.kube.created).toEqual([
      {
        apiVersion: "agents.x-k8s.io/v1beta1",
        kind: "Sandbox",
        metadata: { name: `ws-${slug}`, namespace: "workspaces" },
        spec: {
          operatingMode: "Suspended",
          podTemplate: {
            spec: {
              containers: [
                { name: "workspace", image: testWorkspacesConfig.image },
              ],
            },
          },
        },
      },
    ]);
    const sandbox = s.kube.applied.find((o) => o.kind === "Sandbox");
    expect(sandbox?.spec.operatingMode).toBeUndefined();
    expect(sandbox?.spec.volumeClaimTemplates).toBeUndefined();
    expect(await audits(u)).toEqual([
      "workspace.created:launch",
      "workspace.resumed:launch",
    ]);
  });

  test("ensure on a quota refusal throws workspace_quota_exceeded and creates no Sandbox", async () => {
    const s = setup();
    const u = await user();
    s.kube.claimError = new HttpError(409, "workspace_quota_exceeded");
    await expect(s.svc.ensure(u)).rejects.toMatchObject({
      status: 409,
      code: "workspace_quota_exceeded",
    });
    expect(s.kube.calls).toEqual(["createClaim"]);
    expect(await tokens(u)).toEqual([]);
    expect((await row(u))?.mode).toBe("creating");

    // An admin purged another workspace: the retry converges.
    s.kube.claimError = undefined;
    expect((await s.svc.ensure(u)).state).toBe("starting");
    expect(s.kube.calls.filter((c) => c === "createSandbox")).toHaveLength(1);
  });

  test("a recreated Sandbox reuses the claim", async () => {
    const s = setup();
    const u = await user();
    const slug = slugFor(u);
    await s.svc.ensure(u);
    await s.svc.suspend(u, "idle");
    s.kube.sandboxes.delete(`ws-${slug}`);
    s.kube.calls.length = 0;
    await s.svc.ensure(u);
    expect(s.kube.calls).toContain("createClaim");
    expect(s.kube.calls).toContain("createSandbox");
    expect(s.kube.calls.filter((c) => c.startsWith("remove"))).toEqual([]);
    expect(s.kube.claims.has(`data-ws-${slug}`)).toBe(true);
  });

  test("ensureWorkspace twice concurrently applies once", async () => {
    const s = setup();
    const u = await user();
    const [a, b] = await Promise.all([s.svc.ensure(u), s.svc.ensure(u)]);
    expect([a.state, b.state]).toEqual(["starting", "starting"]);
    const count = (c: string) => s.kube.calls.filter((x) => x === c).length;
    expect(count("createSandbox")).toBe(1);
    expect(count("apply:Secret")).toBe(1);
    expect(count("setMode:Running")).toBe(1);
    expect(await tokens(u)).toHaveLength(1);
  });

  test("a page load during a start does not mint", async () => {
    const s = setup();
    const u = await user();
    await s.svc.ensure(u);
    s.kube.calls.length = 0;
    s.admit.mockClear();
    // Row running, spec Running, status still Suspended: the controller has not reconciled.
    expect(await s.svc.resume(u)).toBe("starting");
    expect(s.kube.calls).toEqual([]);
    expect(s.admit).not.toHaveBeenCalled();
    expect(await tokens(u)).toHaveLength(1);
  });

  test("a second page load before the controller reconciles does not mint", async () => {
    const s = setup();
    const u = await user();
    await s.svc.ensure(u);
    const sb = s.kube.sandboxes.get(`ws-${slugFor(u)}`);
    expect(sb).toMatchObject({ mode: "Running", suspended: true });
    s.admit.mockClear();
    expect(await s.svc.resume(u)).toBe("starting");
    expect(await s.svc.resume(u)).toBe("starting");
    expect(s.admit).not.toHaveBeenCalled();
    expect(await tokens(u)).toHaveLength(1);
  });

  test("a running row whose Sandbox is gone re-runs ensure step 4", async () => {
    const s = setup();
    const u = await user();
    await s.svc.ensure(u);
    s.kube.sandboxes.delete(`ws-${slugFor(u)}`);
    s.kube.calls.length = 0;
    expect(await s.svc.resume(u)).toBe("starting");
    const sandboxAt = s.kube.calls.indexOf("createSandbox");
    expect(sandboxAt).toBeGreaterThanOrEqual(0);
    expect(sandboxAt).toBeLessThan(s.kube.calls.indexOf("setMode:Running"));
    expect(s.kube.created.at(-1)?.spec.operatingMode).toBe("Suspended");
  });

  test("resume on a suspended row whose Sandbox is gone creates it again before Running", async () => {
    const s = setup();
    const u = await user();
    await s.svc.ensure(u);
    await s.svc.suspend(u, "idle");
    s.kube.sandboxes.delete(`ws-${slugFor(u)}`);
    s.kube.calls.length = 0;
    expect(await s.svc.resume(u)).toBe("starting");
    const sandboxAt = s.kube.calls.indexOf("createSandbox");
    expect(sandboxAt).toBeGreaterThanOrEqual(0);
    expect(sandboxAt).toBeLessThan(s.kube.calls.indexOf("setMode:Running"));
  });

  test("resume on a running workspace mints nothing and evicts no one", async () => {
    const s = setup();
    const [a, b, c] = [await user(), await user(), await user()];
    for (const u of [a, b, c]) await readyWorkspace(s, u);
    s.kube.calls.length = 0;
    s.admit.mockClear();
    expect(await s.svc.resume(b)).toBe("ready");
    expect(s.admit).not.toHaveBeenCalled();
    expect(s.kube.calls).toEqual([]);
    for (const u of [a, b, c]) expect(await tokens(u)).toHaveLength(1);
  });

  test("ensure refuses a user outside cowork_users", async () => {
    const s = setup();
    const outsider = randomUUID();
    await seedUser(db, outsider, { groups: [] });
    expect((await s.svc.ensure(outsider)).state).toBe("revoked");
    expect((await s.svc.ensure(randomUUID())).state).toBe("revoked");
    expect(s.kube.calls).toEqual([]);
    expect(await row(outsider)).toBeUndefined();
  });

  test("ensure creates nothing when P5 refuses", async () => {
    for (const refusal of [
      new SeatLimitError(),
      new BudgetNotConfigured(),
      new UpstreamUnavailable(),
      null,
    ]) {
      const s = setup({ noModels: refusal === null });
      if (refusal !== null) s.p5.refusal = refusal;
      const u = await user();
      const expected =
        refusal === null
          ? { status: 503, code: "models_not_configured" }
          : { status: refusal.status, code: refusal.code };
      await expect(s.svc.ensure(u)).rejects.toMatchObject(expected);
      expect(await row(u)).toBeUndefined();
      expect(await tokens(u)).toEqual([]);
      expect(s.kube.calls).toEqual([]);
    }
  });

  test("ensure on a full pool creates the Sandbox Suspended and returns full", async () => {
    const s = setup({ admit: async () => "full" });
    const u = await user();
    expect((await s.svc.ensure(u)).state).toBe("full");
    expect(s.kube.calls).toContain("createSandbox");
    expect(s.kube.calls).not.toContain("setMode:Running");
    expect(s.kube.sandboxes.get(`ws-${slugFor(u)}`)?.mode).toBe("Suspended");
    expect(await tokens(u)).toEqual([]);
    expect((await row(u))?.mode).toBe("suspended");
    expect(s.log.filter((l) => l.includes("refused"))).toEqual([
      `workspace ${slugFor(u)} refused: full`,
    ]);
  });

  test("resume mints a fresh token before Running", async () => {
    const s = setup();
    const u = await user();
    const name = `ws-${slugFor(u)}`;
    await s.svc.ensure(u);
    await s.svc.suspend(u, "idle");
    const [old] = await tokens(u);
    s.kube.calls.length = 0;
    clock.advance(HOUR);
    expect(await s.svc.resume(u)).toBe("starting");
    expect(s.log.some((l) => l.includes("refused"))).toBe(false);
    expect(s.kube.calls.slice(-3)).toEqual([
      "apply:Secret",
      "deletePod",
      "setMode:Running",
    ]);
    expect(s.kube.calls).not.toContain("createSandbox");
    const all = await tokens(u);
    expect(all).toHaveLength(2);
    const fresh = all[1];
    const secret = s.kube.secrets.get(name) ?? {};
    expect(Object.keys(secret).sort()).toEqual(SECRET_KEYS);
    expect(
      hashToken(secret.COWORK_MCP_TOKEN ?? "").equals(
        Buffer.from(fresh?.sha256 ?? []),
      ),
    ).toBe(true);
    expect(secret.TOKEN).toBe("ocw_k_test-key");
    expect(
      JSON.parse(secret["opencode.json"] ?? "{}").provider["ocw-llms"].options
        .baseURL,
    ).toBe("https://cowork.test:10444/llm/v1");
    const r = await row(u);
    expect(r?.mcp_token_id).toBe(fresh?.id);
    expect(r?.token_expires_at?.getTime()).toBe(clock.now() + 72 * HOUR);
    expect(r?.mode).toBe("running");
    expect(old?.revoked_at).not.toBeNull();
    expect(all[0]).toEqual(old);
    expect(fresh?.client_id).toBe(`workspace:${u}`);
  });

  test("the pod's opencode.json loads the org skill set from WORKSPACE_SKILLS_PATH", async () => {
    const skillsOf = async (s: ReturnType<typeof setup>) => {
      const u = await user();
      await s.svc.ensure(u);
      const secret = s.kube.secrets.get(`ws-${slugFor(u)}`) ?? {};
      return JSON.parse(secret["opencode.json"] ?? "{}").skills;
    };
    expect(await skillsOf(setup())).toEqual([
      "/data/workspace/.opencode/skills",
    ]);
    const skills = {
      repo: "https://git.example.com/org/skills.git",
      commit: "0123456789abcdef0123456789abcdef01234567",
      path: "org/skills-v1",
    };
    expect(await skillsOf(setup({ skills }))).toEqual([
      "/data/workspace/.opencode/skills",
      "/opt/org-skills/repo/org/skills-v1",
    ]);
  });

  test("the pod may load the app page plugin only while a page is vetted", async () => {
    const allowed = async (
      appResources: { backend: string; uri: string }[],
    ) => {
      const s = setup({
        mcp: {
          introspection: { clientId: "vmcp-tools", clientSecret: "s" },
          namespace: "mcp",
          policyName: "mcp-policy",
          vmcpName: "tools",
          internalPort: 8081,
          appResources,
        },
      });
      const u = await user();
      await s.svc.ensure(u);
      const secret = s.kube.secrets.get(`ws-${slugFor(u)}`) ?? {};
      return (secret["opencode.json"] ?? "").includes("mcp-readiness-plugin");
    };
    expect(await allowed([])).toBe(false);
    expect(await allowed([{ backend: "a", uri: "ui://a/v.html" }])).toBe(true);
  });

  test("the pod's opencode.json carries the org agents", async () => {
    const catalog: SkillCatalog = {
      revision: "r1",
      pluginName: "Org skills",
      skills: [],
      agents: [
        {
          name: "code-review",
          configObjectId: agentObjectId("code-review"),
          description: "d",
          instructions: "i",
          mode: "all",
        },
      ],
      skippedAgents: [],
    };
    const s = setup({ catalog });
    const u = await user();
    await s.svc.ensure(u);
    const secret = s.kube.secrets.get(`ws-${slugFor(u)}`) ?? {};
    expect(
      JSON.parse(secret["opencode.json"] ?? "{}").agent["code-review"],
    ).toEqual({ description: "d", mode: "all", prompt: "i" });
  });

  test("resume sets Running and keeps the launcher route until ready", async () => {
    const s = setup();
    const u = await user();
    const slug = slugFor(u);
    await s.svc.ensure(u);
    await new Promise((r) => setTimeout(r, 30));
    expect(s.kube.routes.get(slug)).toBe("launcher");
    expect(await s.svc.status(u)).toBe("starting");
    s.kube.markReady(slug);
    await vi.waitFor(() => expect(s.kube.routes.get(slug)).toBe("sandbox"));
    expect(s.health).toContain(
      `http://ws-${slug}.workspaces.svc.cluster.local:8787/health`,
    );
    expect(await s.svc.status(u)).toBe("ready");
  });

  test("suspend flips the route to launcher, then sets Suspended", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    s.kube.calls.length = 0;
    await s.svc.suspend(u, "idle");
    expect(s.kube.calls).toEqual([
      "apply:HTTPRoute:launcher",
      "setMode:Suspended",
    ]);
    expect((await row(u))?.mode).toBe("suspended");
    expect(await s.svc.status(u)).toBe("suspended");
    expect((await audits(u)).at(-1)).toBe("workspace.suspended:idle");
  });

  test("suspend revokes the workspace's tokens", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    await s.svc.suspend(u, "idle");
    const all = await tokens(u);
    expect(all).not.toHaveLength(0);
    expect(all.every((t) => t.revoked_at !== null)).toBe(true);
  });

  test("a failed suspend revokes nothing", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    s.kube.setMode = async () => {
      throw new Error("down");
    };
    await expect(s.svc.suspend(u, "idle")).rejects.toThrow("down");
    const all = await tokens(u);
    expect(all).toHaveLength(1);
    expect(all[0]?.revoked_at).toBeNull();
  });

  const activeAt = async (token: string | null | undefined, ms: number) =>
    (
      await introspectionResponse(
        db,
        config,
        token ?? "",
        new Date(clock.now() + ms),
      )
    ).active;

  test("a cycle whose deletePod fails bounds nothing", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    const name = `ws-${slugFor(u)}`;
    const first = s.kube.secrets.get(name)?.COWORK_MCP_TOKEN ?? "";
    clock.advance(1000);
    s.kube.deletePod = async () => {
      throw new Error("down");
    };
    await expect(s.svc.cycle(u, "token-age")).rejects.toThrow("down");
    // The running pod's websearch plugin re-reads the mounted Secret, so it reaches vMCP with the new token.
    const fresh = s.kube.secrets.get(name)?.COWORK_MCP_TOKEN ?? "";
    expect(fresh).not.toBe(first);
    expect(await activeAt(fresh, 0)).toBe(true);
    expect(await activeAt(first, 16 * 60_000)).toBe(true);
  });

  test("a cycle whose route apply fails after the delete records nothing", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    const before = await row(u);
    const auditsBefore = await audits(u);
    clock.advance(1000);
    const apply = s.kube.apply.bind(s.kube);
    s.kube.apply = async (obj) => {
      if ((obj as { kind: string }).kind === "HTTPRoute")
        throw new Error("down");
      await apply(obj);
    };
    const minted = (await tokens(u)).length;
    s.kube.calls.length = 0;
    await expect(s.svc.cycle(u, "token-age")).rejects.toThrow("down");
    expect(s.kube.calls).toContain("deletePod");
    expect(await tokens(u)).toHaveLength(minted + 1);
    const after = await row(u);
    expect(after?.mcp_token_id).toBe(before?.mcp_token_id);
    expect(after?.token_expires_at).toEqual(before?.token_expires_at);
    expect(await audits(u)).toEqual(auditsBefore);
  });

  /**
   * The token OpenCode loaded at the pod's start: it reads it once, while the websearch plugin re-reads the
   * Secret on every call. Only deletePod replaces a pod: a patch to Running starts one only where none runs,
   * and a pod outlives a patch to Suspended until the controller acts.
   */
  function podOf(s: ReturnType<typeof setup>, userId: string) {
    const name = `ws-${slugFor(userId)}`;
    const pod = { token: null as string | null };
    const load = () => {
      pod.token =
        s.kube.sandboxes.get(name)?.mode === "Running"
          ? (s.kube.secrets.get(name)?.COWORK_MCP_TOKEN ?? null)
          : null;
    };
    const { setMode, deletePod } = s.kube;
    s.kube.setMode = async (n, m) => {
      await setMode(n, m);
      if (m === "Running" && pod.token === null) load();
    };
    s.kube.deletePod = async (n) => {
      await deletePod(n);
      load();
    };
    return pod;
  }

  test("a resume over a pod a failed start left running restarts it", async () => {
    const s = setup();
    const u = await user();
    const pod = podOf(s, u);
    const { setMode } = s.kube;
    // The patch to Running lands, the call errors: the row stays suspended.
    s.kube.setMode = async (n, m) => {
      await setMode(n, m);
      throw new Error("lost");
    };
    await expect(s.svc.ensure(u)).rejects.toThrow("lost");
    expect((await row(u))?.mode).toBe("suspended");
    expect(pod.token).not.toBeNull();
    s.kube.setMode = setMode;
    clock.advance(1000);
    expect((await s.svc.ensure(u)).state).toBe("starting");
    const plugin = s.kube.secrets.get(`ws-${slugFor(u)}`)?.COWORK_MCP_TOKEN;
    expect(await activeAt(plugin, 0)).toBe(true);
    expect(await activeAt(pod.token, 16 * 60_000)).toBe(true);
  });

  test("a resume restarts a pod the controller has not yet stopped", async () => {
    const s = setup();
    const u = await user();
    const pod = podOf(s, u);
    await readyWorkspace(s, u);
    await s.svc.suspend(u, "idle");
    expect(await s.svc.resume(u)).toBe("starting");
    expect(await activeAt(pod.token, 0)).toBe(true);
  });

  test("suspend on an already suspended workspace applies nothing and writes no audit row", async () => {
    const s = setup();
    const u = await user();
    await s.svc.ensure(u);
    await s.svc.suspend(u, "revoke");
    const before = await audits(u);
    s.kube.calls.length = 0;
    await s.svc.suspend(u, "revoke");
    expect(s.kube.calls).toEqual([]);
    expect(await audits(u)).toEqual(before);
  });

  test("cycle applies the Sandbox, mints and applies the Secret, deletes the pod, flips the route to the launcher, then watches for Ready", async () => {
    const s = setup();
    const u = await user();
    const slug = await readyWorkspace(s, u);
    s.kube.calls.length = 0;
    await s.svc.cycle(u, "token-age");
    // The Sandbox first: its pod template (key files) reaches only the next pod, and a running pod on the old
    // template must not see a Secret its mounts do not match before it is replaced.
    expect(s.kube.calls).toEqual([
      "apply:Sandbox",
      "apply:Secret",
      "deletePod",
      "apply:HTTPRoute:launcher",
    ]);
    expect(await tokens(u)).toHaveLength(2);
    expect((await row(u))?.mcp_token_id).toBe((await tokens(u))[1]?.id);
    s.kube.markReady(slug);
    await vi.waitFor(() => expect(s.kube.routes.get(slug)).toBe("sandbox"));
    expect((await audits(u)).at(-1)).toBe("workspace.cycled:token-age");
  });

  test("resume after a remove without purge restores the policy before the route reaches the pod", async () => {
    const s = setup();
    const u = await user();
    const slug = await readyWorkspace(s, u);
    await s.svc.remove(u, { purge: false });
    s.kube.calls.length = 0;
    expect(await s.svc.resume(u)).toBe("starting");
    s.kube.markReady(slug);
    await vi.waitFor(() => expect(s.kube.routes.get(slug)).toBe("sandbox"));
    const policyAt = s.kube.calls.indexOf("apply:SecurityPolicy");
    expect(policyAt).toBeGreaterThanOrEqual(0);
    expect(policyAt).toBeLessThan(s.kube.calls.indexOf("setMode:Running"));
  });

  test("resume on a suspended workspace re-applies the Sandbox, so an image bump lands at the next start", async () => {
    const s = setup();
    const u = await user();
    await s.svc.ensure(u);
    await s.svc.suspend(u, "idle");
    s.kube.calls.length = 0;
    await s.svc.resume(u);
    expect(s.kube.calls).toContain("apply:Sandbox");
  });

  test("a cycle that fails after the Secret leaves the token columns as they were", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    const before = await row(u);
    clock.advance(60 * HOUR);
    vi.spyOn(s.kube, "deletePod").mockRejectedValueOnce(new Error("api down"));
    await expect(s.svc.cycle(u, "token-age")).rejects.toThrow("api down");
    const after = await row(u);
    expect(after?.mcp_token_id).toBe(before?.mcp_token_id);
    expect(after?.token_expires_at).toEqual(before?.token_expires_at);
  });

  test("a failed Sandbox read while watching does not stop the watch", async () => {
    const s = setup();
    const u = await user();
    const slug = slugFor(u);
    await s.svc.ensure(u);
    const read = vi
      .spyOn(s.kube, "getSandbox")
      .mockRejectedValueOnce(new Error("api blip"));
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    s.kube.markReady(slug);
    await vi.waitFor(() => expect(s.kube.routes.get(slug)).toBe("sandbox"));
  });

  test("a watcher from before a cycle never points the route at the deleted pod", async () => {
    let release: (r: Response) => void = () => {};
    let first = true;
    const s = setup({
      // The first probe hangs until released; later probes find no server yet.
      health: () => {
        if (!first) return Promise.resolve(new Response("", { status: 503 }));
        first = false;
        return new Promise<Response>((r) => {
          release = r;
        });
      },
    });
    const u = await user();
    const slug = slugFor(u);
    await s.svc.ensure(u);
    s.kube.markReady(slug);
    await vi.waitFor(() => expect(s.health).toHaveLength(1));
    await s.svc.cycle(u, "key-rotated");
    // The controller has not yet reconciled the pod deletion: status still says Ready.
    s.kube.markReady(slug);
    release(new Response("{}", { status: 200 }));
    await new Promise((r) => setTimeout(r, 50));
    expect(s.kube.routes.get(slug)).toBe("launcher");
  });

  test("remove without purge keeps the Sandbox and the claim; with purge deletes the Sandbox, Service, Secret and the claim", async () => {
    const s = setup();
    const u = await user();
    const slug = await readyWorkspace(s, u);
    await s.svc.remove(u, { purge: false });
    expect(s.kube.calls.slice(-3)).toEqual([
      "apply:HTTPRoute:launcher",
      "setMode:Suspended",
      "remove:keep",
    ]);
    expect(s.kube.sandboxes.has(`ws-${slug}`)).toBe(true);
    expect(s.kube.claims.has(`data-ws-${slug}`)).toBe(true);
    expect((await row(u))?.mode).toBe("suspended");
    expect((await tokens(u)).every((t) => t.revoked_at !== null)).toBe(true);

    await s.svc.remove(u, { purge: true });
    expect(s.kube.calls.at(-1)).toBe("remove:purge");
    expect(s.kube.sandboxes.has(`ws-${slug}`)).toBe(false);
    expect(s.kube.claims.has(`data-ws-${slug}`)).toBe(false);
    expect(await row(u)).toBeUndefined();
    expect((await audits(u)).at(-1)).toBe("workspace.removed:purge");
  });

  test("remove without purge twice writes one audit row and clears mcp_token_id", async () => {
    const s = setup();
    const u = await user();
    await s.svc.ensure(u);
    await s.svc.remove(u, { purge: false });
    const r = await row(u);
    expect(r?.mcp_token_id).toBeNull();
    expect(r?.token_expires_at).toBeNull();
    s.kube.calls.length = 0;
    await s.svc.remove(u, { purge: false });
    expect(s.kube.calls).toEqual([]);
    expect(
      (await audits(u)).filter((a) => a.startsWith("workspace.removed")),
    ).toEqual(["workspace.removed:remove"]);
  });

  test("the sealed tokens survive a restart", async () => {
    const s = setup();
    const u = await user();
    const name = `ws-${slugFor(u)}`;
    await s.svc.ensure(u);
    const first = { ...s.kube.secrets.get(name) };
    expect(first.OPENWORK_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.OPENWORK_HOST_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.OPENWORK_HOST_TOKEN).not.toBe(first.OPENWORK_TOKEN);
    const r = await row(u);
    expect(
      r?.openwork_token_enc?.includes(Buffer.from(first.OPENWORK_TOKEN ?? "")),
    ).toBe(false);

    const restarted: WorkspaceService = s.make();
    await restarted.suspend(u, "idle");
    await restarted.resume(u);
    const again = s.kube.secrets.get(name);
    expect(again?.OPENWORK_TOKEN).toBe(first.OPENWORK_TOKEN);
    expect(again?.OPENWORK_HOST_TOKEN).toBe(first.OPENWORK_HOST_TOKEN);
    expect(again?.COWORK_MCP_TOKEN).not.toBe(first.COWORK_MCP_TOKEN);
  });

  test("status, bySlug and list describe the workspace", async () => {
    const s = setup();
    const u = await user();
    expect(await s.svc.status(u)).toBe("absent");
    const slug = await readyWorkspace(s, u);
    expect(await s.svc.bySlug(slug)).toEqual({ userId: u });
    expect(await s.svc.bySlug("0000000000")).toBeNull();
    const view = (await s.svc.list()).find((v) => v.userId === u);
    expect(view).toMatchObject({
      email: `${u}@x.test`,
      slug,
      host: `ws-${slug}.test`,
      state: "ready",
      idleMinutes: 30,
      nodeName: "node-1",
      startingSince: null,
    });
  });

  test("key-changed rotated cycles a running pod", async () => {
    const s = setup();
    const [running, parked] = [await user(), await user()];
    await readyWorkspace(s, running);
    await s.svc.ensure(parked);
    await s.svc.suspend(parked, "idle");
    s.kube.calls.length = 0;
    const listener = onKeyChanged(s.svc, s.deps.log);
    listener({ userId: running, reason: "rotated" });
    listener({ userId: parked, reason: "rotated" });
    await vi.waitFor(() => expect(s.kube.calls).toContain("deletePod"));
    await new Promise((r) => setTimeout(r, 30));
    expect(s.kube.calls.filter((c) => c === "deletePod")).toHaveLength(1);
    // The audit row commits after the pod delete; a slow database can take longer than the pause above.
    await vi.waitFor(async () =>
      expect((await audits(running)).at(-1)).toBe(
        "workspace.cycled:key-rotated",
      ),
    );
    expect(await tokens(parked)).toHaveLength(1);
  });

  test("key-changed revoked suspends", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    onKeyChanged(s.svc, s.deps.log)({ userId: u, reason: "revoked" });
    await vi.waitFor(async () =>
      expect((await row(u))?.mode).toBe("suspended"),
    );
    expect((await audits(u)).at(-1)).toBe("workspace.suspended:revoke");
    expect((await tokens(u)).filter((t) => t.revoked_at === null)).toEqual([]);
  });

  test("key-changed created does nothing", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    s.kube.calls.length = 0;
    onKeyChanged(s.svc, s.deps.log)({ userId: u, reason: "created" });
    await new Promise((r) => setTimeout(r, 30));
    expect(s.kube.calls).toEqual([]);
  });

  test("a key-changed handler that fails logs and does not throw", async () => {
    const s = setup();
    const failing = {
      ...s.svc,
      cycle: async () => {
        throw new UpstreamUnavailable();
      },
    };
    expect(() =>
      onKeyChanged(failing, s.deps.log)({ userId: "u", reason: "rotated" }),
    ).not.toThrow();
    await vi.waitFor(() =>
      expect(s.log).toContain("error: workspace key-changed rotated HttpError"),
    );
  });

  /** A key-rotated cycle whose pod delete fails: the pod keeps the revoked key. */
  async function staleKey(s: ReturnType<typeof setup>, u: string) {
    vi.spyOn(s.kube, "deletePod").mockRejectedValueOnce(new Error("down"));
    onKeyChanged(s.svc, s.deps.log)({ userId: u, reason: "rotated" });
    await vi.waitFor(
      () =>
        expect(s.log).toContain("error: workspace key-changed rotated Error"),
      { timeout: 5_000 },
    );
  }

  test("a key-rotated cycle that fails marks the key stale; the next good cycle clears it", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    await staleKey(s, u);
    expect(s.svc.keyStale(u)).toBe(true);
    await s.svc.cycle(u, "token-age");
    expect(s.svc.keyStale(u)).toBe(false);
  });

  test("a key-rotated cycle that fails after the new Secret is not marked stale", async () => {
    const s = setup();
    const u = await user();
    await readyWorkspace(s, u);
    const apply = s.kube.apply.bind(s.kube);
    s.kube.apply = async (obj) => {
      if ((obj as { kind: string }).kind === "HTTPRoute")
        throw new Error("down");
      await apply(obj);
    };
    await expect(s.svc.cycle(u, "key-rotated")).rejects.toThrow("down");
    expect(s.kube.calls).toContain("deletePod");
    expect(s.svc.keyStale(u)).toBe(false);
  });

  test("resuming a running pod keeps the stale mark; a resume that writes a Secret clears it", async () => {
    const s = setup();
    const u = await user();
    const name = `ws-${slugFor(u)}`;
    await readyWorkspace(s, u);
    await staleKey(s, u);
    // The sandbox spec is Running: resume returns early, no new Secret.
    s.kube.calls.length = 0;
    expect(await s.svc.resume(u)).toBe("ready");
    expect(s.kube.calls).not.toContain("apply:Secret");
    expect(s.svc.keyStale(u)).toBe(true);
    const { setMode } = s.kube;
    s.kube.setMode = async () => {
      throw new Error("down");
    };
    await expect(s.svc.suspend(u, "idle")).rejects.toThrow("down");
    expect(s.svc.keyStale(u)).toBe(true);
    s.kube.setMode = setMode;
    // A running row whose spec is not Running: the resume writes a fresh Secret and deletes the pod.
    const sb = s.kube.sandboxes.get(name);
    if (sb !== undefined) sb.mode = "Suspended";
    s.kube.calls.length = 0;
    expect(await s.svc.resume(u)).toBe("starting");
    expect(s.kube.calls).toContain("apply:Secret");
    expect(s.svc.keyStale(u)).toBe(false);
  });
});

test("a workspace reads its model catalog from the workload port", () => {
  const { modelsUrl } = workspaceInput(
    { ...testConfig, workspaces: testWorkspacesConfig },
    "u",
  );
  const origin = new URL(testConfig.publicUrl);
  origin.port = "10444";
  expect(modelsUrl).toBe(`${origin.origin}/llm/v1/catalog.json`);
});

test("workspaceInput carries the skills repo, commit and path", () => {
  const skills = {
    repo: "https://git.example.com/org/skills.git",
    commit: "0123456789abcdef0123456789abcdef01234567",
    path: "org/skills",
  };
  const ws = testWorkspacesConfig;
  expect(
    workspaceInput({ ...testConfig, workspaces: ws }, "u").skills,
  ).toBeUndefined();
  expect(
    workspaceInput(
      {
        ...testConfig,
        workspaces: { ...ws, skills },
      },
      "u",
    ).skills,
  ).toEqual(skills);
});

test("workspaceInput carries no fence when the switch is off", () => {
  expect(
    workspaceInput({ ...testConfig, workspaces: testWorkspacesConfig }, "u")
      .connectFence,
  ).toBeUndefined();
});

test("workspaceInput carries the analytics origin without its path, lower-cased", () => {
  const ws = {
    ...testWorkspacesConfig,
    connectFence: true,
    analytics: {
      posthogKey: `phc_${"a".repeat(20)}`,
      posthogHost: "https://PH.example.com/ingest",
    },
  };
  expect(
    workspaceInput({ ...testConfig, workspaces: ws }, "u").connectFence,
  ).toEqual({ analyticsOrigin: "https://ph.example.com" });
});

test("the fence without analytics has no origin", () => {
  const ws = { ...testWorkspacesConfig, connectFence: true };
  expect(
    workspaceInput({ ...testConfig, workspaces: ws }, "u").connectFence
      ?.analyticsOrigin,
  ).toBeUndefined();
  expect(
    workspaceInput({ ...testConfig, workspaces: ws }, "u").connectFence,
  ).toBeDefined();
});
