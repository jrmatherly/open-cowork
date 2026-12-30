import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { KubeConfig } from "@kubernetes/client-node";
import type { Config } from "@open-cowork/core";
import {
  testAutomationsConfig,
  testCpaConfig,
} from "@open-cowork/core/testing";
import { beforeEach, expect, test, vi } from "vitest";
import type { ServerDeps } from "../deps.js";
import { endAccess } from "../identity/access.js";
import { buildDeps } from "../main.js";
import { introspectionResponse } from "../mcp/introspect-route.js";
import { revokeWorkloadTokens } from "../mcp/tokens.js";
import { BudgetNotConfigured, SeatLimitError } from "../models/errors.js";
import { makeAdmin, seedUser, U1 } from "../testing/identity.js";
import {
  FakeAutomationCluster,
  forEachServerEngine,
  makeTestDeps,
} from "../testing/kit.js";
import {
  onKeyChanged,
  type ReconcileDeps,
  reconcileAutomations,
  rotateDueTokens,
  startAutomationLoops,
  suspendOnAccessEnd,
} from "./reconcile.js";
import { objectName } from "./render.js";
import type { AutomationInput } from "./schema.js";
import { AutomationService } from "./service.js";

const MODEL = "claude-sonnet-5-5";
const HOUR = 3600_000;

/** P5's key service as P8 sees it: `revoke` and `rotate` emit `key-changed` as P5 does. */
class FakeKeys {
  plaintext = new Map<string, string>();
  ensureKeyCalls = 0;
  refuse: Error | null = null;
  #n = 0;
  constructor(readonly events: EventEmitter) {}
  async ensureKey(userId: string) {
    this.ensureKeyCalls++;
    if (this.refuse) throw this.refuse;
    const created = !this.plaintext.has(userId);
    if (created) this.plaintext.set(userId, `ocw_k_${++this.#n}`);
    return { llmKeyId: "k", created };
  }
  async getActiveKeyPlaintext(userId: string) {
    return this.plaintext.get(userId) ?? null;
  }
  revoke(userId: string) {
    this.plaintext.delete(userId);
    this.events.emit("key-changed", { userId, reason: "revoked" });
  }
  rotate(userId: string) {
    this.plaintext.set(userId, `ocw_k_${++this.#n}`);
    this.events.emit("key-changed", { userId, reason: "rotated" });
  }
}

const input: AutomationInput = {
  name: "daily-digest",
  schedule: "0 9 * * *",
  timeZone: "UTC",
  prompt: "Summarise my inbox",
  model: MODEL,
  enabled: true,
  activeDeadlineSeconds: 1800,
  ownerUserId: U1,
};

const secretData = (cluster: FakeAutomationCluster, name: string) =>
  Object.fromEntries(
    Object.entries(cluster.secrets.get(name)?.data ?? {}).map(([k, v]) => [
      k,
      Buffer.from(v, "base64").toString(),
    ]),
  );

forEachServerEngine("automation reconciler", ({ db, config: base, clock }) => {
  let config: Config;
  let cluster: FakeAutomationCluster;
  let events: EventEmitter;
  let keys: FakeKeys;
  let offered: () => Promise<string[]>;
  let lines: string[];
  let deps: ReconcileDeps;
  let server: ServerDeps;
  let id: string;
  let name: string;

  const build = (cfg: Config): ReconcileDeps => {
    const log = (l: string) => lines.push(l);
    const service = new AutomationService({
      db,
      config: cfg,
      cluster,
      keys,
      offered: () => offered(),
      now: clock.now,
      log,
    });
    return {
      db,
      config: cfg,
      log,
      now: clock.now,
      automations: { service, cluster },
      models: { keys, offeredModels: () => offered() },
    };
  };

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.automations").execute();
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.usage_events").execute();
    await db.kysely.deleteFrom("app.personal_agents").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    config = { ...base, automations: testAutomationsConfig };
    cluster = new FakeAutomationCluster();
    events = new EventEmitter();
    keys = new FakeKeys(events);
    offered = async () => [MODEL];
    lines = [];
    deps = build(config);
    // P5's handler revokes the key before P8's runs, as buildDeps orders them.
    server = makeTestDeps(
      { db, config },
      {
        now: clock.now,
        accessRevoked: [async (u) => keys.revoke(u), suspendOnAccessEnd(deps)],
      },
    );
    const v = await deps.automations.service.create(input, { userId: U1 });
    id = v.id;
    name = objectName({ id, name: input.name } as never);
    cluster.ops = [];
    keys.ensureKeyCalls = 0;
    lines = [];
  });

  const getRow = (rowId = id) =>
    db.kysely
      .selectFrom("app.automations")
      .selectAll()
      .where("id", "=", rowId)
      .executeTakeFirstOrThrow();

  const secretWrites = () =>
    cluster.ops.filter((o) => o === `applySecret ${name}`).length;
  const tokenCount = async () =>
    (await db.kysely.selectFrom("app.mcp_tokens").select("id").execute())
      .length;
  const introspect = (token: string) =>
    introspectionResponse(db, config, token, new Date(clock.now()));

  const removeMember = async () => {
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U1)
      .execute();
    await endAccess(server, U1, "not_member");
  };
  const restoreAccess = () =>
    db.kysely
      .insertInto("app.user_groups")
      .values({ user_id: U1, group_name: "cowork_users" })
      .execute();

  /** An agent with a $1 budget, one routine of it, and this month's spend. */
  const agentRoutine = async (cost: string) => {
    const agentId = randomUUID();
    await db.kysely
      .insertInto("app.personal_agents")
      .values({
        id: agentId,
        org_id: config.org.id,
        user_id: U1,
        name: "A",
        brief: "B",
        monthly_budget_micros: 1_000_000,
      })
      .execute();
    await db.kysely
      .insertInto("app.usage_events")
      .values({
        ts: new Date(clock.now()),
        user_id: U1,
        model: "m",
        provider: "p",
        in_tok: 1,
        out_tok: 1,
        cache_read_tok: 0,
        cache_write_tok: 0,
        cost_usd: cost,
        agent_id: agentId,
      })
      .execute();
    const v = await deps.automations.service.create(
      { ...input, name: "routine", agentId },
      { userId: U1 },
    );
    cluster.ops = [];
    return {
      agentId,
      id: v.id,
      name: objectName({ id: v.id, name: "routine" } as never),
    };
  };
  const setBudget = (agentId: string, micros: number | null) =>
    db.kysely
      .updateTable("app.personal_agents")
      .set({ monthly_budget_micros: micros })
      .where("id", "=", agentId)
      .execute();

  test("over_budget_agent_routines_suspend", async () => {
    const r = await agentRoutine("1");
    expect((await reconcileAutomations(deps)).suspended).toBe(1);
    expect(cluster.cronJobs.get(r.name)?.spec?.suspend).toBe(true);
    expect(await getRow(r.id)).toMatchObject({
      status: "suspended_over_budget",
      status_reason: null,
    });
    // A run already going keeps its Secret, token and Job: its work is not thrown away.
    expect(cluster.ops).toEqual([`applyCronJob ${r.name}`]);
    expect(
      await db.kysely
        .selectFrom("app.mcp_tokens")
        .select("id")
        .where("subject_ref", "=", r.id)
        .where("revoked_at", "is", null)
        .execute(),
    ).toHaveLength(1);
  });

  test("non_agent_automation_unaffected", async () => {
    await agentRoutine("1");
    await reconcileAutomations(deps);
    expect(await getRow()).toMatchObject({ status: "ok" });
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(false);
  });

  test("an agent routine under its budget stays ok", async () => {
    const r = await agentRoutine("0.5");
    await reconcileAutomations(deps);
    expect(await getRow(r.id)).toMatchObject({ status: "ok" });
  });

  test("routines_resume_in_new_month", async () => {
    const d = new Date(clock.now());
    const first = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    clock.advance(first - 60_000 - clock.now()); // the last day, 23:59 UTC
    const r = await agentRoutine("1");
    await reconcileAutomations(deps);
    expect(await getRow(r.id)).toMatchObject({
      status: "suspended_over_budget",
    });
    clock.advance(2 * 60_000); // 00:01 UTC on the 1st
    expect((await reconcileAutomations(deps)).resumed).toBe(1);
    expect(await getRow(r.id)).toMatchObject({ status: "ok" });
    expect(cluster.cronJobs.get(r.name)?.spec?.suspend).toBe(false);
  });

  test("a raised or removed budget resumes routines on the next pass", async () => {
    const r = await agentRoutine("1");
    await reconcileAutomations(deps);
    await setBudget(r.agentId, 2_000_000);
    expect((await reconcileAutomations(deps)).resumed).toBe(1);
    expect(await getRow(r.id)).toMatchObject({ status: "ok" });
    await setBudget(r.agentId, 1_000_000);
    await reconcileAutomations(deps);
    expect(await getRow(r.id)).toMatchObject({
      status: "suspended_over_budget",
    });
    await setBudget(r.agentId, null);
    await reconcileAutomations(deps);
    expect(await getRow(r.id)).toMatchObject({ status: "ok" });
    expect(cluster.cronJobs.get(r.name)?.spec?.suspend).toBe(false);
  });

  test("agent_routine_config_denies_blocked_tools", async () => {
    await db.kysely.deleteFrom("app.mcp_backends").execute();
    await db.kysely
      .insertInto("app.mcp_backends")
      .values({ id: "context7", kind: "entry", cr_name: "c", title: "C" })
      .execute();
    const r = await agentRoutine("0");
    const permission = () =>
      JSON.parse(secretData(cluster, r.name).OPENCODE_CONFIG_CONTENT ?? "{}")
        .permission;
    await reconcileAutomations(deps);
    expect(permission()).toEqual({ external_directory: "allow" });
    await db.kysely
      .updateTable("app.personal_agents")
      .set({
        tool_policy: JSON.stringify({
          connections: {},
          tools: { context7: { "query-docs": "block" } },
        }),
      })
      .where("id", "=", r.agentId)
      .execute();
    // A policy edit re-renders the Secret on the next pass.
    expect((await reconcileAutomations(deps)).applied).toBe(1);
    expect(permission()).toEqual({
      external_directory: "allow",
      "tools_context7_query-docs": "deny",
    });
    // A plain automation is untouched.
    expect(
      JSON.parse(secretData(cluster, name).OPENCODE_CONFIG_CONTENT ?? "{}")
        .permission,
    ).toEqual({ external_directory: "allow" });
    await db.kysely.deleteFrom("app.mcp_backends").execute();
  });

  test("a_routine_is_rendered_again_when_a_skill_is_switched", async () => {
    const r = await agentRoutine("0");
    const off = () =>
      JSON.parse(
        secretData(cluster, r.name).OPENCODE_CONFIG_CONTENT ?? "{}",
      ).plugins.find(
        (p: { package?: string }) =>
          p.package === "/data/.config/opencode/skills",
      )?.options.off;
    const switchOff = (skills_off: string[]) =>
      db.kysely
        .updateTable("app.personal_agents")
        .set({ skills_off })
        .where("id", "=", r.agentId)
        .execute();
    await reconcileAutomations(deps);
    expect(off()).toBeUndefined();
    await switchOff(["beta"]);
    expect((await reconcileAutomations(deps)).applied).toBe(1);
    expect(off()).toEqual(["beta"]);
    expect((await reconcileAutomations(deps)).applied).toBe(0);
    await switchOff([]);
    expect((await reconcileAutomations(deps)).applied).toBe(1);
    expect(off()).toBeUndefined();
  });

  test("the key check wins over the budget check", async () => {
    const r = await agentRoutine("1");
    keys.revoke(U1);
    keys.refuse = new SeatLimitError();
    await reconcileAutomations(deps);
    expect(await getRow(r.id)).toMatchObject({
      status: "suspended_no_key",
      status_reason: "seat_limit_pending_d7",
    });
  });

  test("a reconcile pass applies an automation whose create apply failed", async () => {
    const real = cluster.applySecret.bind(cluster);
    cluster.applySecret = async () => {
      cluster.applySecret = real;
      throw new Error("apiserver down");
    };
    const v = await deps.automations.service.create(
      { ...input, name: "second" },
      { userId: U1 },
    );
    const second = objectName({ id: v.id, name: "second" } as never);
    cluster.ops = [];
    await reconcileAutomations(deps);
    expect(cluster.ops).toEqual([
      `applySecret ${second}`,
      `applyCronJob ${second}`,
    ]);
  });

  test("rotates tokens expiring within 24 h on start", async () => {
    const oldToken = secretData(cluster, name).COWORK_MCP_TOKEN ?? "";
    clock.advance(62 * HOUR); // 10 h left
    expect(await rotateDueTokens(deps, new Date(clock.now()))).toBe(1);
    expect(secretWrites()).toBe(1);
    const fresh = secretData(cluster, name).COWORK_MCP_TOKEN ?? "";
    expect(fresh).not.toBe(oldToken);
    expect((await introspect(fresh)).active).toBe(true);
    clock.advance(11 * 60_000);
    expect((await introspect(oldToken)).active).toBe(true); // not shortened (R3)
    clock.advance(10 * HOUR);
    expect(await introspect(oldToken)).toEqual({ active: false });
  });

  test("leaves tokens with more than 24 h alone", async () => {
    clock.advance(47 * HOUR); // 25 h left
    expect(await rotateDueTokens(deps)).toBe(0);
    expect(cluster.ops).toEqual([]);
    expect(await tokenCount()).toBe(1);
  });

  test("a token that expired or was revoked while the server was down is re-minted on start", async () => {
    clock.advance(73 * HOUR);
    expect(await rotateDueTokens(deps)).toBe(1);
    const afterExpiry = secretData(cluster, name).COWORK_MCP_TOKEN ?? "";
    expect((await introspect(afterExpiry)).active).toBe(true);

    await revokeWorkloadTokens(
      db,
      { kind: "automation", subjectRef: id },
      new Date(clock.now()),
    );
    expect(await rotateDueTokens(deps)).toBe(1);
    expect(secretWrites()).toBe(2);
    const afterRevoke = secretData(cluster, name).COWORK_MCP_TOKEN ?? "";
    expect(afterRevoke).not.toBe(afterExpiry);
    expect((await introspect(afterRevoke)).active).toBe(true);
  });

  test("a key-changed handler that fails logs and does not throw", async () => {
    events.on("key-changed", onKeyChanged(deps));
    vi.spyOn(cluster, "applyCronJob").mockRejectedValue(new TypeError("boom"));
    keys.revoke(U1);
    await vi.waitFor(() =>
      expect(lines).toEqual([
        `error: automations key-changed revoked ${id} TypeError`,
      ]),
    );
  });

  test("a reconcile pass that throws logs and the next pass runs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const list = vi
        .spyOn(cluster, "listManagedCronJobs")
        .mockRejectedValueOnce(new TypeError("down"));
      const stop = startAutomationLoops(deps);
      await vi.waitFor(() =>
        expect(lines).toContain("error: automations reconcile TypeError"),
      );
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(list).toHaveBeenCalledTimes(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test("rotation runs before the first reconcile at start", async () => {
    clock.advance(62 * HOUR);
    // The reconcile pass would mint too, so record what had happened when it began.
    let before: string[] | undefined;
    const real = cluster.listManagedCronJobs.bind(cluster);
    vi.spyOn(cluster, "listManagedCronJobs").mockImplementation(async () => {
      before ??= [...cluster.ops];
      return real();
    });
    const stop = startAutomationLoops(deps);
    await vi.waitFor(() => expect(before).toBeDefined());
    expect(before).toContain(`applySecret ${name}`);
    stop();
  });

  test("suspends automations of a user without an active key", async () => {
    keys.revoke(U1);
    keys.refuse = new SeatLimitError();
    const r = await reconcileAutomations(deps);
    expect(r.suspended).toBe(1);
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
    expect(await getRow()).toMatchObject({
      status: "suspended_no_key",
      status_reason: "seat_limit_pending_d7",
    });
    expect(keys.ensureKeyCalls).toBe(1);
    expect(cluster.ops).toEqual([`applyCronJob ${name}`]); // Secret left alone
  });

  const liveTokens = async () =>
    (
      await db.kysely
        .selectFrom("app.mcp_tokens")
        .select("id")
        .where("client_kind", "=", "automation")
        .where("subject_ref", "=", id)
        .where("revoked_at", "is", null)
        .execute()
    ).length;

  test("suspended_no_key revokes the automation's tokens", async () => {
    expect(await liveTokens()).toBe(1);
    keys.revoke(U1);
    keys.refuse = new SeatLimitError();
    await reconcileAutomations(deps);
    expect((await getRow()).status).toBe("suspended_no_key");
    expect(await liveTokens()).toBe(0);
  });

  test("suspended_no_key revokes the tokens even when the CronJob write fails", async () => {
    keys.revoke(U1);
    keys.refuse = new SeatLimitError();
    vi.spyOn(cluster, "applyCronJob").mockRejectedValue(new TypeError("down"));
    await reconcileAutomations(deps);
    expect(await liveTokens()).toBe(0);
  });

  test("suspends automations of a user removed from cowork_users", async () => {
    await removeMember();
    expect((await getRow()).status).toBe("suspended_access");
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
    await reconcileAutomations(deps);
    expect((await getRow()).status).toBe("suspended_access"); // not suspended_no_key
    expect(keys.ensureKeyCalls).toBe(0); // no key for a non-member
  });

  test("access restored → automation resumes", async () => {
    await removeMember();
    await reconcileAutomations(deps);
    expect((await getRow()).status).toBe("suspended_access");
    await restoreAccess(); // no key exists yet
    const r = await reconcileAutomations(deps);
    expect(keys.ensureKeyCalls).toBe(1);
    expect(r.resumed).toBe(1);
    expect(await getRow()).toMatchObject({ status: "ok", status_reason: null });
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(false);
    const data = secretData(cluster, name);
    expect(data.TOKEN).toBe(keys.plaintext.get(U1));
    expect((await introspect(data.COWORK_MCP_TOKEN ?? "")).active).toBe(true);
  });

  test("ensureKey refusal names the reason, and the next reconcile resumes once it succeeds", async () => {
    keys.plaintext.delete(U1);
    keys.refuse = new BudgetNotConfigured();
    await reconcileAutomations(deps);
    expect(await getRow()).toMatchObject({
      status: "suspended_no_key",
      status_reason: "budget_not_configured",
    });
    keys.refuse = null;
    const r = await reconcileAutomations(deps);
    expect(r.resumed).toBe(1);
    expect(await getRow()).toMatchObject({ status: "ok", status_reason: null });
  });

  test("suspends an automation whose model is no longer offered", async () => {
    offered = async () => ["other-model"];
    const r = await reconcileAutomations(deps);
    expect(r.suspended).toBe(1);
    expect((await getRow()).status).toBe("invalid_model");
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
  });

  test("CPA outage does not suspend automations", async () => {
    offered = async () => {
      throw new TypeError("down");
    };
    expect(await reconcileAutomations(deps)).toMatchObject({
      suspended: 0,
      applied: 0,
    });
    expect(lines).toContain("warn: automations offered_models_unavailable");
    offered = async () => [];
    await reconcileAutomations(deps);
    expect((await getRow()).status).toBe("ok");
    expect(cluster.ops).toEqual([]);
  });

  test("invalid_model resumes when the model returns, and not during an outage", async () => {
    offered = async () => ["other-model"];
    await reconcileAutomations(deps);
    offered = async () => [];
    await reconcileAutomations(deps);
    expect((await getRow()).status).toBe("invalid_model");
    offered = async () => [MODEL];
    const r = await reconcileAutomations(deps);
    expect(r.resumed).toBe(1);
    expect((await getRow()).status).toBe("ok");
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(false);
  });

  test("resumes when the key returns", async () => {
    keys.revoke(U1);
    keys.refuse = new SeatLimitError();
    await reconcileAutomations(deps);
    keys.refuse = null;
    const r = await reconcileAutomations(deps);
    expect(r.resumed).toBe(1);
    expect(await getRow()).toMatchObject({ status: "ok", status_reason: null });
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(false);
    expect(secretData(cluster, name).TOKEN).toBe(keys.plaintext.get(U1));
  });

  test("a publicUrl change re-applies", async () => {
    await reconcileAutomations(deps);
    const before = await tokenCount();
    const moved = build({ ...config, publicUrl: "https://cowork.other" });
    const r = await reconcileAutomations(moved);
    expect(r.applied).toBe(1);
    expect(secretWrites()).toBe(1);
    expect(secretData(cluster, name).OPENCODE_CONFIG_CONTENT).toContain(
      "https://cowork.other:10444/",
    );
    expect(await tokenCount()).toBe(before + 1);
    cluster.ops = [];
    expect((await reconcileAutomations(moved)).applied).toBe(0);
    expect(cluster.ops).toEqual([]);
  });

  test("an unchanged automation is not re-applied and mints nothing", async () => {
    const r = await reconcileAutomations(deps);
    expect(r).toEqual({
      applied: 0,
      suspended: 0,
      resumed: 0,
      deletedOrphans: 0,
    });
    expect(cluster.ops).toEqual([]);
    expect(await tokenCount()).toBe(1);
  });

  test("deletes managed CronJobs with no row", async () => {
    await cluster.applyCronJob({
      metadata: {
        name: "auto-deadbeef-gone",
        labels: { "app.kubernetes.io/managed-by": "open-cowork" },
      },
      spec: { schedule: "0 9 * * *", jobTemplate: {} },
    });
    cluster.ops = [];
    const r = await reconcileAutomations(deps);
    expect(r.deletedOrphans).toBe(1);
    expect(cluster.ops).toEqual(["deleteAll auto-deadbeef-gone"]);
    expect(cluster.cronJobs.has(name)).toBe(true);
  });

  test("re-creates a CronJob and Secret deleted out of band", async () => {
    const oldToken = secretData(cluster, name).COWORK_MCP_TOKEN;
    cluster.cronJobs.delete(name);
    cluster.secrets.delete(name);
    const r = await reconcileAutomations(deps);
    expect(r.applied).toBe(1);
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(false);
    const fresh = secretData(cluster, name).COWORK_MCP_TOKEN ?? "";
    expect(fresh).not.toBe(oldToken);
    expect((await introspect(fresh)).active).toBe(true);
  });

  test("a key that returns does not resume an automation whose model was dropped", async () => {
    events.on("key-changed", onKeyChanged(deps));
    keys.revoke(U1);
    await vi.waitFor(async () =>
      expect((await getRow()).status).toBe("suspended_no_key"),
    );
    offered = async () => ["other-model"];
    keys.rotate(U1);
    await vi.waitFor(async () =>
      expect((await getRow()).status).toBe("invalid_model"),
    );
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
  });

  test("key-changed revoked suspends; rotated re-applies with the new key", async () => {
    events.on("key-changed", onKeyChanged(deps));
    keys.revoke(U1);
    await vi.waitFor(async () =>
      expect(await getRow()).toMatchObject({
        status: "suspended_no_key",
        status_reason: "key_unavailable",
      }),
    );
    await vi.waitFor(() =>
      expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(true),
    );
    keys.rotate(U1);
    await vi.waitFor(() =>
      expect(secretData(cluster, name).TOKEN).toBe(keys.plaintext.get(U1)),
    );
    await vi.waitFor(async () => expect((await getRow()).status).toBe("ok"));
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(false);
    expect(lines).toEqual([]);
  });

  test("a revoked event that arrives after a new key exists does not suspend", async () => {
    keys.revoke(U1); // no listener yet: the event is lost
    await keys.ensureKey(U1);
    onKeyChanged(deps)({ userId: U1, reason: "revoked" });
    await new Promise((r) => setTimeout(r, 30));
    expect((await getRow()).status).toBe("ok");
    expect(lines).toEqual([]);
  });

  test("one automation's failure does not stop the owner's others", async () => {
    const second = await deps.automations.service.create(
      { ...input, name: "second" },
      { userId: U1 },
    );
    const fail = vi
      .spyOn(cluster, "applyCronJob")
      .mockRejectedValueOnce(new Error("boom"));
    await removeMember();
    expect(fail).toHaveBeenCalled();
    // The status is written before the apply, so both rows show whether the loop went on.
    expect((await getRow()).status).toBe("suspended_access");
    expect((await getRow(second.id)).status).toBe("suspended_access");
    expect(
      lines.some((l) => l.startsWith("error: automations access-end")),
    ).toBe(true);
  });

  test("buildDeps turns automations on only with config.automations, config.mcp, models and a Kubernetes config", () => {
    const kc = new KubeConfig();
    kc.loadFromOptions({
      clusters: [{ name: "c", server: "https://k8s.test" }],
      users: [{ name: "u" }],
      contexts: [{ name: "x", cluster: "c", user: "u" }],
      currentContext: "x",
    });
    const full: Config = {
      ...config,
      cpa: testCpaConfig,
      mcp: {
        introspection: { clientId: "vmcp", clientSecret: "s" },
        namespace: "mcp",
        policyName: "p",
        vmcpName: "v",
        internalPort: 8081,
      },
    };
    const built = buildDeps(full, db, () => {}, kc);
    expect(built.automations).toBeDefined();
    expect(built.startAutomations).toBeDefined();
    // C2's agents ride on automations (S2).
    expect(built.agents?.turns).toBeDefined();
    expect(built.startAgents).toBeDefined();
    // After P5's key revoke, so the owner already has no key when P8 suspends; the vendors' revoke is last.
    expect(built.accessRevoked.map((f) => f.name)).toEqual([
      "endArtifactsOnAccessEnd",
      "revokeModelKeyOnAccessEnd",
      "suspendAutomationsOnAccessEnd",
      "stopAgentTurnsOnAccessEnd",
      "endRunsOnAccessEnd",
      "revokeUpstreamOnAccessEnd",
    ]);
    // Also with its switch off, so what was open still ends.
    expect(built.startDesktopAutomations).toBeDefined();
    expect(built.models?.events.listenerCount("key-changed")).toBe(1);

    const log: string[] = [];
    const outside = buildDeps(full, db, (l) => log.push(l), undefined);
    expect(outside.automations).toBeUndefined();
    expect(outside.startAutomations).toBeUndefined();
    expect(outside.agents).toBeUndefined();
    expect(log).toContain("automations: no in-cluster Kubernetes config");
    const saysOff = (cfg: Partial<Config>, cube?: KubeConfig) => {
      const lines: string[] = [];
      buildDeps({ ...full, ...cfg }, db, (l) => lines.push(l), cube);
      return lines.includes(
        "desktop-automations: off, needs DESKTOP_RUNNERS and automations",
      );
    };
    const both = { desktopAutomations: true, desktopRunners: true };
    expect(saysOff({ desktopAutomations: true }, kc)).toBe(true);
    expect(saysOff(both)).toBe(true);
    expect(saysOff(both, kc)).toBe(false);
    expect(saysOff({}, kc)).toBe(false);
    expect(
      buildDeps({ ...full, mcp: undefined }, db, () => {}, kc).automations,
    ).toBeUndefined();
    expect(
      buildDeps({ ...full, cpa: undefined }, db, () => {}, kc).automations,
    ).toBeUndefined();
  });

  const onDesktop = (over: Partial<AutomationInput> = {}): AutomationInput => ({
    ...input,
    name: "on-my-mac",
    placement: {
      target: "desktop",
      runnerRef: "desktop-runner-1",
      workspaceId: null,
      modelProvider: null,
      modelVariant: null,
    },
    ...over,
  });
  const workloadTokens = (subject: string) =>
    db.kysely
      .selectFrom("app.mcp_tokens")
      .select("id")
      .where("client_kind", "=", "automation")
      .where("subject_ref", "=", subject)
      .where("revoked_at", "is", null)
      .execute();

  test("a_desktop_row_never_reaches_the_cluster", async () => {
    const { service } = deps.automations;
    const actor = { userId: U1 };
    const a = await service.create(onDesktop(), actor);
    const mac = objectName(await service.row(a.id));
    const clean = async (step: string) => {
      expect([...cluster.cronJobs.keys()], step).not.toContain(mac);
      expect([...cluster.secrets.keys()], step).not.toContain(mac);
      expect(await workloadTokens(a.id), step).toEqual([]);
    };
    const steps: [string, () => Promise<unknown>][] = [
      ["create", async () => {}],
      ["edit", () => service.update(a.id, { prompt: "Other" }, actor)],
      ["pause", () => service.update(a.id, { enabled: false }, actor)],
      ["activate", () => service.update(a.id, { enabled: true }, actor)],
      ["rotate", () => rotateDueTokens(deps)],
      [
        "key change",
        async () => {
          onKeyChanged(deps)({ userId: U1, reason: "rotated" } as never);
          await vi.waitFor(async () => {
            const cloud = await deps.automations.service.row(id);
            expect(cloud.status).toBe("ok");
          });
        },
      ],
      ["reconcile", () => reconcileAutomations(deps)],
      [
        "access end",
        async () => {
          await db.kysely.deleteFrom("app.user_groups").execute();
          await suspendOnAccessEnd(deps)(U1);
        },
      ],
      ["reconcile after it", () => reconcileAutomations(deps)],
    ];
    for (const [step, run] of steps) {
      await run();
      await clean(step);
    }
    expect((await service.row(a.id)).status).toBe("suspended_access");
  });

  test("a_desktop_row_needs_no_model_key", async () => {
    const { service } = deps.automations;
    const a = await service.create(onDesktop(), { userId: U1 });
    keys.plaintext.clear();
    keys.refuse = new SeatLimitError();
    await reconcileAutomations(deps);
    expect((await service.row(a.id)).status).toBe("ok");
  });

  test("a_model_of_its_own_ends_with_the_administrator_role", async () => {
    const { service } = deps.automations;
    const placement = {
      ...onDesktop().placement,
      modelProvider: "opencode",
    } as AutomationInput["placement"];
    const a = await service.create(onDesktop({ placement, model: "x" }), {
      userId: U1,
    });
    await reconcileAutomations(deps);
    expect((await service.row(a.id)).status).toBe("invalid_model");
    await makeAdmin(db, U1);
    await reconcileAutomations(deps);
    expect((await service.row(a.id)).status).toBe("ok");
  });

  test("a_cronjob_left_by_a_failed_move_goes_on_the_next_pass", async () => {
    const { service } = deps.automations;
    expect(cluster.cronJobs.has(name)).toBe(true);
    const broken = vi
      .spyOn(cluster, "deleteAll")
      .mockRejectedValueOnce(new Error("down"));
    await service.update(
      id,
      { placement: onDesktop().placement },
      { userId: U1 },
    );
    expect(cluster.cronJobs.has(name)).toBe(true);
    expect(await workloadTokens(id)).toEqual([]);
    broken.mockRestore();
    await reconcileAutomations(deps);
    expect(cluster.cronJobs.has(name)).toBe(false);
    expect(cluster.secrets.has(name)).toBe(false);
  });
});
