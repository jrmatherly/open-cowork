import { randomUUID } from "node:crypto";
import { KubeConfig } from "@kubernetes/client-node";
import { type Db, openDatabase } from "@open-cowork/core";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ServerDeps } from "../deps.js";
import { buildDeps, inClusterConfig } from "../main.js";
import { seedUser } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { fakeKube, fakeModels } from "../testing/workspaces.js";
import type { Activity } from "./activity.js";
import { createWorkspaces } from "./admission.js";
import { createReaper, revokeOnAccessEnd } from "./reaper.js";
import { slugFor } from "./render.js";
import type { WorkspaceService } from "./service.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });

forEachServerEngine("workspace reaper", ({ db, config, clock }) => {
  const stops: (() => Promise<void>)[] = [];
  beforeEach(async () => {
    // The tick reads every row; earlier tests' rows belong to other fakes.
    await db.kysely.deleteFrom("app.workspaces").execute();
  });
  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
  });

  type Shared = {
    kube: ReturnType<typeof fakeKube>;
    /** Per slug, the pod's session status answer; idle when unset. */
    probe: Map<string, Activity>;
    /** Per slug, Prometheus' request count; no series when unset. */
    envoy: Map<string, string>;
  };

  /** The real service, admission and reaper on a fake cluster, with the first (grace) tick done. */
  async function setup(
    o: {
      maxRunning?: number;
      prometheus?: boolean;
      db?: Db;
      share?: Shared;
    } = {},
  ) {
    const shared: Shared = o.share ?? {
      kube: fakeKube(),
      probe: new Map(),
      envoy: new Map(),
    };
    const s = {
      ...shared,
      health: 200,
      log: [] as string[],
      /** Runs before a probe answers. */
      onProbe: async (_slug: string) => {},
    };
    const fetchFn = (async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === "/api/v1/query") {
        const slug =
          /ws-([0-9a-f]{10})/.exec(u.searchParams.get("query") ?? "")?.[1] ??
          "";
        const v = s.envoy.get(slug);
        return json({
          status: "success",
          data: {
            resultType: "vector",
            result: v === undefined ? [] : [{ metric: {}, value: [0, v] }],
          },
        });
      }
      const slug = u.hostname.slice("ws-".length, "ws-".length + 10);
      if (u.pathname === "/health") {
        return new Response("{}", { status: s.health });
      }
      await s.onProbe(slug);
      const a = s.probe.get(slug) ?? "idle";
      if (a === "unknown") return new Response("", { status: 503 });
      return json({ ses: { type: a } });
    }) as typeof fetch;
    const deps: ServerDeps = makeTestDeps(
      {
        db: o.db ?? db,
        config: {
          ...config,
          workspaces: {
            ...testWorkspacesConfig,
            maxRunning: o.maxRunning ?? 3,
            ...(o.prometheus ? { prometheusUrl: "http://prom.test" } : {}),
          },
        },
      },
      {
        now: clock.now,
        log: (l) => s.log.push(l),
        models: fakeModels().models,
        fetch: fetchFn,
      },
    );
    const svc = createWorkspaces(deps, s.kube, { pollMs: 10 });
    const boot = () => {
      const r = createReaper(deps, svc, s.kube, { tickMs: 60_000 });
      stops.push(r.stop);
      return r;
    };
    const reaper = boot();
    await reaper.tick();
    return Object.assign(s, { deps, svc, reaper, boot, shared });
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  const user = async () => {
    const id = randomUUID();
    await seedUser(db, id);
    return id;
  };

  const leave = (userId: string) =>
    db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", userId)
      .execute();

  const row = (userId: string) =>
    db.kysely
      .selectFrom("app.workspaces")
      .selectAll()
      .where("user_id", "=", userId)
      .executeTakeFirst();

  const mode = async (userId: string) => (await row(userId))?.mode;

  const tokens = (userId: string) =>
    db.kysely
      .selectFrom("app.mcp_tokens")
      .select(["id", "revoked_at"])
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

  const count = (s: Setup, call: string) =>
    s.kube.calls.filter((c) => c === call).length;

  async function readyWorkspace(s: Setup, userId: string): Promise<string> {
    expect((await s.svc.ensure(userId)).state).toBe("starting");
    const slug = slugFor(userId);
    s.kube.markReady(slug);
    await vi.waitFor(() => expect(s.kube.routes.get(slug)).toBe("sandbox"));
    return slug;
  }

  test("busy probe updates last_active_at", async () => {
    const s = await setup();
    const u = await user();
    s.probe.set(await readyWorkspace(s, u), "busy");
    clock.advance(5 * MIN);
    await s.reaper.tick();
    expect((await row(u))?.last_active_at?.getTime()).toBe(clock.now());
  });

  test("idle for 30 minutes suspends; 29 does not", async () => {
    const s = await setup();
    const u = await user();
    await readyWorkspace(s, u);
    clock.advance(29 * MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("running");
    clock.advance(MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("suspended");
    expect((await audits(u)).at(-1)).toBe("workspace.suspended:idle");
  });

  test("the idle cutoff is the row's idle_minutes", async () => {
    const s = await setup();
    const u = await user();
    await readyWorkspace(s, u);
    await db.kysely
      .updateTable("app.workspaces")
      .set({ idle_minutes: 10 })
      .where("user_id", "=", u)
      .execute();
    clock.advance(10 * MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("suspended");
  });

  test("unknown activity falls back to envoy metrics", async () => {
    const s = await setup({ prometheus: true });
    const u = await user();
    const slug = await readyWorkspace(s, u);
    s.probe.set(slug, "unknown");
    s.envoy.set(slug, "4");
    clock.advance(40 * MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("running");
    expect((await row(u))?.last_active_at?.getTime()).toBe(clock.now());
    s.envoy.set(slug, "0");
    clock.advance(30 * MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("suspended");
  });

  test("unknown activity suspends only after 3x idle", async () => {
    const s = await setup();
    const u = await user();
    s.probe.set(await readyWorkspace(s, u), "unknown");
    clock.advance(31 * MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("running");
    clock.advance(59 * MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("suspended");
  });

  test("admit evicts the longest-idle non-busy workspace when 3 are running", async () => {
    const s = await setup();
    const [a, b, c, d] = [
      await user(),
      await user(),
      await user(),
      await user(),
    ];
    s.probe.set(await readyWorkspace(s, a), "busy");
    clock.advance(MIN);
    await readyWorkspace(s, b);
    clock.advance(MIN);
    await readyWorkspace(s, c);
    expect((await s.svc.ensure(d)).state).toBe("starting");
    expect([
      await mode(a),
      await mode(b),
      await mode(c),
      await mode(d),
    ]).toEqual(["running", "suspended", "running", "running"]);
    expect((await audits(b)).at(-1)).toBe("workspace.suspended:evict");
  });

  test("admit waits for the evicted pod before resuming", async () => {
    const s = await setup({ maxRunning: 1 });
    const [a, b] = [await user(), await user()];
    await readyWorkspace(s, a);
    const setMode = s.kube.setMode.bind(s.kube);
    vi.spyOn(s.kube, "setMode").mockImplementation(async (name, m) => {
      await setMode(name, m);
      const sb = s.kube.sandboxes.get(name);
      if (m !== "Suspended" || sb === undefined) return;
      // The pod takes a while to terminate.
      sb.suspended = false;
      setTimeout(() => {
        sb.suspended = true;
        s.kube.calls.push("pod-gone");
      }, 50);
    });
    expect((await s.svc.ensure(b)).state).toBe("starting");
    const at = (c: string) => s.kube.calls.indexOf(c);
    expect(at("setMode:Suspended")).toBeLessThan(at("pod-gone"));
    expect(at("pod-gone")).toBeLessThan(
      s.kube.calls.lastIndexOf("setMode:Running"),
    );
  });

  test("resume returns full when every running workspace is busy", async () => {
    const s = await setup();
    const users = [await user(), await user(), await user()];
    for (const u of users) s.probe.set(await readyWorkspace(s, u), "busy");
    const d = await user();
    expect((await s.svc.ensure(d)).state).toBe("full");
    expect(count(s, "setMode:Suspended")).toBe(0);
    for (const u of users) expect(await mode(u)).toBe("running");
    expect(await tokens(d)).toEqual([]);
  });

  test("two users launching at once with two running: exactly one admitted, the other full", async () => {
    const s = await setup();
    for (const u of [await user(), await user()]) {
      s.probe.set(await readyWorkspace(s, u), "busy");
    }
    // A slow start widens the gap between one admission's count and its Running write.
    const setMode = s.kube.setMode.bind(s.kube);
    vi.spyOn(s.kube, "setMode").mockImplementation(async (name, m) => {
      if (m === "Running") await new Promise((r) => setTimeout(r, 30));
      await setMode(name, m);
    });
    const launch = async (one: WorkspaceService, two: WorkspaceService) => {
      const [x, y] = [await user(), await user()];
      const running = count(s, "setMode:Running");
      const states = await Promise.all([one.ensure(x), two.ensure(y)]);
      expect(states.map((r) => r.state).sort()).toEqual(["full", "starting"]);
      expect(count(s, "setMode:Running") - running).toBe(1);
      expect([...(await tokens(x)), ...(await tokens(y))]).toHaveLength(1);
      // Leave the pool at two busy for the next round.
      for (const u of [x, y]) await one.suspend(u, "admin");
    };
    await launch(s.svc, s.svc);

    // Two replicas: separate in-process locks, one advisory lock. PGlite has one session.
    if (db.engine !== "postgres") return;
    const second = await openDatabase({ url: config.databaseUrl });
    try {
      const replica = await setup({ db: second, share: s.shared });
      await launch(s.svc, replica.svc);
    } finally {
      await second.close();
    }
  });

  test("a second launch waits for the admission lock and is admitted when a slot is free", async () => {
    const s = await setup();
    s.probe.set(await readyWorkspace(s, await user()), "busy");
    const [x, y] = [await user(), await user()];
    const states = await Promise.all([s.svc.ensure(x), s.svc.ensure(y)]);
    expect(states.map((r) => r.state)).toEqual(["starting", "starting"]);
  });

  test("admit skips a victim whose own resume waits for the admission lock", async () => {
    const s = await setup({ maxRunning: 1 });
    const [v, a] = [await user(), await user()];
    const vSlug = await readyWorkspace(s, v);
    const sandboxApplies = () =>
      s.kube.applied.filter(
        (o) => o.kind === "Sandbox" && o.metadata.name === `ws-${vSlug}`,
      ).length;
    let vResume: Promise<string> | undefined;
    // While a's admission reads v as running, v is suspended and v's member reloads.
    s.onProbe = async (slug) => {
      if (slug !== vSlug || vResume !== undefined) return;
      await s.svc.suspend(v, "idle");
      const before = sandboxApplies();
      vResume = s.svc.resume(v);
      await vi.waitFor(() => expect(sandboxApplies()).toBeGreaterThan(before));
    };
    const both = (async () => {
      const aState = (await s.svc.ensure(a)).state;
      return [aState, await vResume];
    })();
    const deadlock = new Promise((r) => setTimeout(() => r("deadlock"), 3000));
    expect(await Promise.race([both, deadlock])).toEqual(["full", "starting"]);
  });

  test("admit probes candidates one at a time, longest idle first", async () => {
    const s = await setup();
    const [a, b, c, d] = [
      await user(),
      await user(),
      await user(),
      await user(),
    ];
    const aSlug = await readyWorkspace(s, a);
    clock.advance(MIN);
    await readyWorkspace(s, b);
    clock.advance(MIN);
    await readyWorkspace(s, c);
    const probed: string[] = [];
    s.onProbe = async (slug) => {
      probed.push(slug);
    };
    expect((await s.svc.ensure(d)).state).toBe("starting");
    expect(probed).toEqual([aSlug]);
    expect(await mode(a)).toBe("suspended");
  });

  test("admit counts a running workspace whose Sandbox read fails, and never evicts it", async () => {
    const s = await setup({ maxRunning: 2 });
    const [a, b, c] = [await user(), await user(), await user()];
    const aSlug = await readyWorkspace(s, a);
    clock.advance(MIN);
    await readyWorkspace(s, b);
    const getSandbox = s.kube.getSandbox.bind(s.kube);
    vi.spyOn(s.kube, "getSandbox").mockImplementation(async (name) => {
      if (name === `ws-${aSlug}`) throw new Error("kube down");
      return getSandbox(name);
    });
    expect((await s.svc.ensure(c)).state).toBe("starting");
    expect([await mode(a), await mode(b)]).toEqual(["running", "suspended"]);
  });

  test("admit logs a victim whose suspend fails and evicts the next", async () => {
    const s = await setup({ maxRunning: 2 });
    const [a, b, c] = [await user(), await user(), await user()];
    const aSlug = await readyWorkspace(s, a);
    clock.advance(MIN);
    await readyWorkspace(s, b);
    const setMode = s.kube.setMode.bind(s.kube);
    vi.spyOn(s.kube, "setMode").mockImplementation(async (name, m) => {
      if (name === `ws-${aSlug}` && m === "Suspended") {
        throw new Error("kube down");
      }
      await setMode(name, m);
    });
    expect((await s.svc.ensure(c)).state).toBe("starting");
    expect(await mode(b)).toBe("suspended");
    expect(s.log).toContain(`error: workspace evict ${aSlug} Error`);
  });

  test("tick revokes a workspace whose owner lost cowork_users", async () => {
    const s = await setup();
    const u = await user();
    const slug = await readyWorkspace(s, u);
    await leave(u);
    await s.reaper.tick();
    expect(await audits(u)).toEqual(
      expect.arrayContaining([
        "workspace.suspended:revoke",
        "workspace.removed:remove",
      ]),
    );
    expect(s.kube.calls).toContain("remove:keep");
    expect(s.kube.routes.has(slug)).toBe(false);
    expect(s.kube.sandboxes.get(`ws-${slug}`)?.mode).toBe("Suspended");
    expect((await tokens(u)).every((t) => t.revoked_at !== null)).toBe(true);
    expect((await row(u))?.mcp_token_id).toBeNull();
  });

  test("tick revokes a suspended workspace whose owner lost cowork_users", async () => {
    const s = await setup();
    const u = await user();
    const slug = await readyWorkspace(s, u);
    await s.svc.suspend(u, "idle");
    await leave(u);
    await s.reaper.tick();
    expect(s.kube.calls).toContain("remove:keep");
    expect(s.kube.routes.has(slug)).toBe(false);
    expect((await tokens(u)).every((t) => t.revoked_at !== null)).toBe(true);
  });

  test("tick does not revoke the same departed owner twice", async () => {
    const s = await setup();
    const u = await user();
    await readyWorkspace(s, u);
    await leave(u);
    await s.reaper.tick();
    const revoked = await tokens(u);
    const before = await audits(u);
    s.kube.calls.length = 0;
    await s.reaper.tick();
    expect(s.kube.calls).toEqual([]);
    expect(await tokens(u)).toEqual(revoked);
    expect(await audits(u)).toEqual(before);
  });

  test("tick suspends a start that is not Ready after 10 min", async () => {
    const s = await setup();
    const u = await user();
    const slug = slugFor(u);
    expect((await s.svc.ensure(u)).state).toBe("starting");
    clock.advance(9 * MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("running");
    clock.advance(2 * MIN);
    await s.reaper.tick();
    expect(await mode(u)).toBe("suspended");
    expect((await audits(u)).at(-1)).toBe("workspace.suspended:start-timeout");
    expect(s.kube.sandboxes.get(`ws-${slug}`)?.mode).toBe("Suspended");
  });

  test("tick stops a pod left Running under a suspended row", async () => {
    const s = await setup();
    const u = await user();
    await s.svc.ensure(u);
    // setMode Running was accepted, the row write that follows failed.
    await db.kysely
      .updateTable("app.workspaces")
      .set({ mode: "suspended" })
      .where("user_id", "=", u)
      .execute();
    await s.reaper.tick();
    expect(s.kube.sandboxes.get(`ws-${slugFor(u)}`)?.mode).toBe("Suspended");
    s.kube.calls.length = 0;
    await s.reaper.tick();
    expect(s.kube.calls).toEqual([]);
  });

  test("accessRevoked handler revokes immediately", async () => {
    const s = await setup();
    const u = await user();
    const slug = await readyWorkspace(s, u);
    await leave(u);
    await revokeOnAccessEnd(s.svc)(u);
    expect(await mode(u)).toBe("suspended");
    expect(s.kube.routes.has(slug)).toBe(false);
    expect((await tokens(u)).every((t) => t.revoked_at !== null)).toBe(true);
    expect((await audits(u)).slice(-2)).toEqual([
      "workspace.suspended:revoke",
      "workspace.removed:remove",
    ]);
  });

  test("tick cycles a pod running over 60 h at its next idle probe", async () => {
    const s = await setup();
    const u = await user();
    await readyWorkspace(s, u);
    clock.advance(61 * HOUR);
    await s.reaper.tick();
    expect((await audits(u)).at(-1)).toBe("workspace.cycled:token-age");
    expect(await tokens(u)).toHaveLength(2);
    expect(await mode(u)).toBe("running");
  });

  test("rotation does not mint while busy", async () => {
    const s = await setup();
    const u = await user();
    s.probe.set(await readyWorkspace(s, u), "busy");
    clock.advance(61 * HOUR);
    await s.reaper.tick();
    expect(count(s, "deletePod")).toBe(0);
    expect(await tokens(u)).toHaveLength(1);
  });

  test("tick forces the cycle under 1 h left", async () => {
    const s = await setup();
    const u = await user();
    s.probe.set(await readyWorkspace(s, u), "busy");
    clock.advance(71.5 * HOUR);
    await s.reaper.tick();
    expect(count(s, "deletePod")).toBe(1);
    expect(await tokens(u)).toHaveLength(2);
  });

  /** A Ready sandbox whose watcher gave up while /health failed: the route stays on the launcher. */
  async function leftOnLauncher(s: Setup, u: string): Promise<string> {
    s.health = 503;
    await s.svc.ensure(u);
    const slug = slugFor(u);
    s.kube.markReady(slug);
    await vi.waitFor(
      () => expect(s.log.some((l) => l.includes("not ready after"))).toBe(true),
      { timeout: 5000 },
    );
    expect(s.kube.routes.get(slug)).toBe("launcher");
    return slug;
  }

  test("tick flips a Ready sandbox left on the launcher", async () => {
    const s = await setup();
    const u = await user();
    const slug = await leftOnLauncher(s, u);
    s.health = 200;
    clock.advance(4 * MIN);
    await s.reaper.tick();
    expect(s.kube.routes.get(slug)).toBe("sandbox");
    expect(await s.svc.status(u)).toBe("ready");
  });

  test("tick does not flip a Ready sandbox whose /health is not 200", async () => {
    const s = await setup();
    const u = await user();
    const slug = await leftOnLauncher(s, u);
    clock.advance(4 * MIN);
    await s.reaper.tick();
    expect(s.kube.routes.get(slug)).toBe("launcher");
  });

  test("startup grace", async () => {
    const s = await setup();
    const u = await user();
    await readyWorkspace(s, u);
    clock.advance(2 * HOUR);
    const restarted = s.boot();
    await restarted.tick();
    expect(await mode(u)).toBe("running");
    expect((await row(u))?.last_active_at?.getTime()).toBe(clock.now());
    await restarted.tick();
    expect(await mode(u)).toBe("running");
    clock.advance(30 * MIN);
    await restarted.tick();
    expect(await mode(u)).toBe("suspended");
  });

  test("stop clears the interval", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const before = vi.getTimerCount();
      const r = createReaper(s.deps, s.svc, s.kube, { tickMs: 60_000 });
      expect(vi.getTimerCount()).toBe(before + 1);
      const stopped = r.stop();
      expect(vi.getTimerCount()).toBe(before);
      await stopped;
    } finally {
      vi.useRealTimers();
    }
  });

  test("stop waits for the tick under way", async () => {
    const s = await setup();
    const u = await user();
    await readyWorkspace(s, u);
    clock.advance(30 * MIN);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const getSandbox = s.kube.getSandbox.bind(s.kube);
    vi.spyOn(s.kube, "getSandbox").mockImplementation(async (name) => {
      await gate;
      return getSandbox(name);
    });
    const ticked = s.reaper.tick();
    let stopped = false;
    const stopping = s.reaper.stop().then(() => (stopped = true));
    await new Promise((res) => setTimeout(res, 30));
    expect(stopped).toBe(false);
    release();
    await stopping;
    await ticked;
    expect(await mode(u)).toBe("suspended");
  });

  test("a tick never suspends a start made after it read the row", async () => {
    const s = await setup();
    const [a, b] = [await user(), await user()];
    const slugs = new Map([
      [await readyWorkspace(s, a), b],
      [await readyWorkspace(s, b), a],
    ]);
    s.probe.set(slugFor(a), "busy");
    s.probe.set(slugFor(b), "busy");
    clock.advance(31 * MIN);
    let done = false;
    let other = "";
    s.onProbe = async (slug) => {
      if (done) return;
      done = true;
      other = slugs.get(slug) as string;
      await s.svc.suspend(other, "admin");
      expect(await s.svc.resume(other)).toBe("starting");
    };
    await s.reaper.tick();
    expect(await audits(other)).toEqual(
      expect.not.arrayContaining(["workspace.suspended:start-timeout"]),
    );
    expect(await mode(other)).toBe("running");
  });

  test("an idle suspend skips a workspace restarted since the tick judged it", async () => {
    const s = await setup();
    const u = await user();
    const slug = await readyWorkspace(s, u);
    clock.advance(31 * MIN);
    let done = false;
    s.onProbe = async (probed) => {
      if (done || probed !== slug) return;
      done = true;
      await s.svc.suspend(u, "admin");
      expect(await s.svc.resume(u)).toBe("starting");
    };
    await s.reaper.tick();
    expect(await audits(u)).not.toContain("workspace.suspended:idle");
    expect(await mode(u)).toBe("running");
  });

  test("the reaper ticks once when it starts", async () => {
    const s = await setup();
    const u = await user();
    await readyWorkspace(s, u);
    clock.advance(2 * HOUR);
    await s.boot().stop();
    // The boot tick's grace marks the Ready workspace active now.
    expect((await row(u))?.last_active_at?.getTime()).toBe(clock.now());
  });

  test("a cycle that keeps failing does not block the idle suspend", async () => {
    const s = await setup();
    const u = await user();
    const slug = await readyWorkspace(s, u);
    s.probe.set(slug, "busy");
    clock.advance(61 * HOUR);
    await s.reaper.tick();
    s.probe.set(slug, "idle");
    s.kube.deletePod = async () => {
      throw new Error("kube down");
    };
    for (let i = 0; i < 40; i++) {
      clock.advance(MIN);
      await s.reaper.tick();
      // A failed delete leaves the route on the pod that still runs.
      if (i === 0) expect(s.kube.routes.get(slug)).toBe("sandbox");
    }
    expect(await mode(u)).toBe("suspended");
    expect((await audits(u)).at(-1)).toBe("workspace.suspended:idle");
  });

  test("tick stops a pod left Running under a departed member's suspended row", async () => {
    const s = await setup();
    const u = await user();
    await s.svc.ensure(u);
    await db.kysely
      .updateTable("app.workspaces")
      .set({ mode: "suspended" })
      .where("user_id", "=", u)
      .execute();
    await leave(u);
    await s.reaper.tick();
    await s.reaper.tick();
    expect((await tokens(u)).every((t) => t.revoked_at !== null)).toBe(true);
    expect(s.kube.sandboxes.get(`ws-${slugFor(u)}`)?.mode).toBe("Suspended");
  });

  test("access end revokes the workload tokens even when the cluster call fails", async () => {
    const s = await setup();
    const u = await user();
    await readyWorkspace(s, u);
    await leave(u);
    s.kube.apply = async () => {
      throw new Error("kube down");
    };
    await revokeOnAccessEnd(s.svc)(u).catch(() => {});
    await s.reaper.tick();
    expect((await tokens(u)).every((t) => t.revoked_at !== null)).toBe(true);
  });

  test("a failed Sandbox read in the evict-wait does not fail the launch", async () => {
    const s = await setup({ maxRunning: 1 });
    const [a, b] = [await user(), await user()];
    await readyWorkspace(s, a);
    const getSandbox = s.kube.getSandbox.bind(s.kube);
    let armed = false;
    const setMode = s.kube.setMode.bind(s.kube);
    s.kube.setMode = async (n, m) => {
      await setMode(n, m);
      if (m === "Suspended") armed = true;
    };
    s.kube.getSandbox = async (n) => {
      if (armed) {
        armed = false;
        throw new Error("kube blip");
      }
      return getSandbox(n);
    };
    const r = await s.svc.ensure(b).then(
      (x) => x.state,
      (e: Error) => `threw ${e.message}`,
    );
    expect(r).toBe("starting");
  });

  test("buildDeps turns workspaces on only with config.workspaces and a Kubernetes config", () => {
    const kc = new KubeConfig();
    kc.loadFromOptions({
      clusters: [{ name: "c", server: "https://k8s.test" }],
      users: [{ name: "u" }],
      contexts: [{ name: "x", cluster: "c", user: "u" }],
      currentContext: "x",
    });
    const withWs = {
      ...config,
      cpa: { baseUrl: "http://cpa.test", managementKey: "m", d7Decision: null },
      workspaces: testWorkspacesConfig,
    };
    const built = buildDeps(withWs, db, () => {}, kc);
    expect(built.workspaces).toBeDefined();
    expect(built.startReaper).toBeDefined();
    // P5's key revoke runs first: on access end its key-changed suspends, then this removes.
    expect(built.accessRevoked.map((f) => f.name)).toEqual([
      "revokeModelKeyOnAccessEnd",
      "revokeWorkspaceOnAccessEnd",
    ]);
    expect(built.models?.events.listenerCount("key-changed")).toBe(1);

    const log: string[] = [];
    const outside = buildDeps(withWs, db, (l) => log.push(l), undefined);
    expect(outside.workspaces).toBeUndefined();
    expect(outside.startReaper).toBeUndefined();
    expect(outside.accessRevoked.map((f) => f.name)).toEqual([
      "revokeModelKeyOnAccessEnd",
    ]);
    expect(log).toContain("workspaces: no in-cluster Kubernetes config");
    expect(buildDeps(config, db, () => {}, kc).workspaces).toBeUndefined();
  });
});

test("inClusterConfig is undefined outside a pod", () => {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  delete process.env.KUBERNETES_SERVICE_HOST;
  try {
    expect(inClusterConfig()).toBeUndefined();
  } finally {
    if (host !== undefined) process.env.KUBERNETES_SERVICE_HOST = host;
  }
});
