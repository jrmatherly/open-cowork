import { randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { objectName } from "../automations/render.js";
import { createApp } from "../http/app.js";
import { introspectionResponse } from "../mcp/introspect-route.js";
import { EMPTY_CATALOG } from "../skills/catalog.js";
import { publishModel, testAgents, testSkill } from "../testing/agents.js";
import {
  auditCount,
  createDesktopSessionRow,
  lastAudit,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { storable } from "./view.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const DAILY_9 = { kind: "daily", timezone: "UTC", hour: 9, minute: 0 };

const NEW_BRIEF =
  "This agent has no job yet. The person will say what they want in the chat.";

const MCP = {
  introspection: { clientId: "vmcp", clientSecret: "s".repeat(32) },
  namespace: "mcp",
  policyName: "mcp-policy",
  vmcpName: "tools",
  internalPort: 8081,
};
const LISTED = [
  { name: "context7_query-docs", annotations: { readOnlyHint: true } },
  { name: "context7_resolve", annotations: { readOnlyHint: true } },
  { name: "GitHub_create_issue" },
  { name: "search_capabilities" },
];

forEachServerEngine("personal agent routes", ({ db, config, clock }) => {
  let u1: string;
  let u2: string;
  beforeAll(async () => {
    await seedUser(db, U1);
    await seedUser(db, U2);
    u1 = await createDesktopSessionRow(db, U1);
    u2 = await createDesktopSessionRow(db, U2);
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.org_config_versions").execute();
    await db.kysely.deleteFrom("app.automations").execute();
    await db.kysely.deleteFrom("app.personal_agents").execute();
  });

  function setup(
    o: { agentLimitPerUser?: number; on?: boolean; vmcp?: typeof fetch } = {},
  ) {
    const { deps, cluster } = testAgents({
      db,
      config,
      now: clock.now,
      agentLimitPerUser: o.agentLimitPerUser,
    });
    if (o.on === false) {
      deps.agents = undefined;
      deps.automations = undefined;
    }
    if (o.vmcp !== undefined) {
      deps.config = { ...deps.config, mcp: MCP };
      deps.fetch = o.vmcp;
    }
    const app = createApp(deps);
    const call = (method: string, path: string, body?: unknown, bearer = u1) =>
      request(app, method, path, { host: PUBLIC, bearer, body });
    const anon = (method: string, path: string, body?: unknown) =>
      request(app, method, path, { host: PUBLIC, body });
    const create = async (over: Record<string, unknown> = {}, bearer = u1) =>
      json(
        await call(
          "POST",
          "/v1/personal-agents",
          { name: "New agent", brief: NEW_BRIEF, ...over },
          bearer,
        ),
      );
    return { deps, cluster, call, anon, create };
  }

  const rows = () =>
    db.kysely.selectFrom("app.personal_agents").selectAll().execute();

  test("create_returns_the_whole_detail", async () => {
    const s = setup();
    const r = await s.call("POST", "/v1/personal-agents", {
      name: "New agent",
      brief: NEW_BRIEF,
      idempotencyKey: randomUUID(),
    });
    expect(r.status).toBe(201);
    const body = await json(r);
    expect(accepts.personalAgentDetail(body)).toBe(true);
    expect(body.routines).toEqual([]);
    expect(body.routineCount).toBe(0);
    expect(body.openRequestCount).toBe(0);
    expect(body.owner.memberId).toBe(U1);
    const audit = await lastAudit(db);
    expect(audit?.action).toBe("personal_agent.create");
    expect(audit?.actorSub).toBe(U1);
    expect(JSON.stringify(audit?.after)).not.toContain("brief");
  });

  test("create_with_the_same_key_returns_the_same_agent", async () => {
    const s = setup();
    const key = randomUUID();
    const first = await s.create({ idempotencyKey: key });
    const audits = await auditCount(db);
    const r = await s.call("POST", "/v1/personal-agents", {
      name: "Other",
      brief: NEW_BRIEF,
      idempotencyKey: key,
    });
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(body.agent.id).toBe(first.agent.id);
    expect(body.agent.name).toBe("New agent");
    expect(await rows()).toHaveLength(1);
    expect(await auditCount(db)).toBe(audits);
  });

  test("two_creates_racing_on_one_key", async () => {
    const s = setup();
    const key = randomUUID();
    const [a, b] = await Promise.all([
      s.create({ idempotencyKey: key }),
      s.create({ idempotencyKey: key }),
    ]);
    expect(await rows()).toHaveLength(1);
    expect(a.agent.id).toBe(b.agent.id);
  });

  test("create_takes_the_proposal_cards_body", async () => {
    const s = setup();
    const r = await s.call("POST", "/v1/personal-agents", {
      name: "Notion helper",
      brief: "Keep my notes tidy.",
      never: [{ app: "Slack" }],
      allow: [{ app: "Notion", action: "create pages" }],
      connectorNames: ["Notion"],
    });
    expect(r.status).toBe(201);
  });

  test("never_is_kept_as_the_briefs_last_line", async () => {
    const s = setup();
    const d = await s.create({
      brief: "Keep my notes tidy.",
      never: [{ app: "Slack" }, { app: "Notion", action: "delete pages" }],
    });
    expect(d.revision.brief).toBe(
      "Keep my notes tidy.\nNever: Slack; Notion delete pages",
    );
    const long = await s.call("POST", "/v1/personal-agents", {
      name: "Long",
      brief: "x".repeat(19_990),
      never: [{ app: "Slack", action: "post messages" }],
    });
    expect(long.status).toBe(400);
    const e = await json(long);
    expect(e.error).toBe("invalid_request");
    expect(typeof e.message).toBe("string");
    expect(
      (
        await s.call("POST", "/v1/personal-agents", {
          name: "Bad",
          brief: "b",
          never: [{ app: "Slack", extra: 1 }],
        })
      ).status,
    ).toBe(400);
  });

  test("create_refuses_a_bad_body", async () => {
    const s = setup();
    for (const body of [
      { name: "A" },
      { name: "x".repeat(121), brief: "b" },
      { name: "A", brief: "b", extra: 1 },
      { name: "A", brief: "b", defaultExecutionTarget: "desktop" },
      { name: "A\u0000B", brief: "b" },
      { name: "A\uD800", brief: "b" },
      { name: "A", brief: "b\u0000" },
      { name: "A", brief: "b\uDC00" },
    ]) {
      const r = await s.call("POST", "/v1/personal-agents", body);
      expect(r.status).toBe(400);
      const e = await json(r);
      expect(e.error).toBe("invalid_request");
      expect(typeof e.message).toBe("string");
    }
    expect(await rows()).toHaveLength(0);
  });

  test("list_returns_only_the_callers_live_agents", async () => {
    const s = setup();
    const keep = await s.create({ name: "Keep" });
    const gone = await s.create({ name: "Gone" });
    await s.call("DELETE", `/v1/personal-agents/${gone.agent.id}`);
    await s.create({ name: "Theirs" }, u2);
    const owner = vi.spyOn(s.cluster, "listOwnerJobs");
    const perAutomation = vi.spyOn(s.cluster, "listJobs");
    const r = await s.call("GET", "/v1/personal-agents?limit=100");
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(accepts.personalAgentList(body)).toBe(true);
    expect(body.nextCursor).toBeNull();
    expect(
      body.items.map((d: { agent: { id: string } }) => d.agent.id),
    ).toEqual([keep.agent.id]);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(perAutomation).not.toHaveBeenCalled();
  });

  test("patch_accepts_budget", async () => {
    const s = setup();
    const r = await s.call("POST", "/v1/personal-agents", {
      name: "N",
      brief: "B",
      monthlyBudgetMicros: 7_000_000,
    });
    expect(r.status).toBe(201);
    const a = await json(r);
    expect(accepts.personalAgentDetail(a)).toBe(true);
    expect(a.revision.monthlyBudgetMicros).toBe(7_000_000);
    expect(a.spend).toMatchObject({
      monthMicros: 0,
      budgetMicros: 7_000_000,
      overBudget: false,
    });
    await db.kysely
      .insertInto("app.usage_events")
      .values({
        ts: new Date(clock.now()),
        user_id: U1,
        model: "m",
        provider: "p",
        cost_usd: "2.5",
        agent_id: a.agent.id,
      })
      .execute();
    const path = `/v1/personal-agents/${a.agent.id}`;
    const lowered = await s.call("PATCH", path, {
      monthlyBudgetMicros: 2_000_000,
    });
    expect(lowered.status).toBe(200);
    const d = await json(lowered);
    expect(accepts.personalAgentDetail(d)).toBe(true);
    expect(d.revision.monthlyBudgetMicros).toBe(2_000_000);
    expect(d.revision.id).not.toBe(a.revision.id);
    expect(d.spend).toEqual({
      monthMicros: 2_500_000,
      unpricedTokens: 0,
      budgetMicros: 2_000_000,
      ownerBudgetMicros: 2_000_000,
      adminBudgetMicros: null,
      overBudget: true,
    });
    const stored = await db.kysely
      .selectFrom("app.personal_agents")
      .select("monthly_budget_micros")
      .where("id", "=", a.agent.id)
      .executeTakeFirstOrThrow();
    expect(Number(stored.monthly_budget_micros)).toBe(2_000_000);
  });

  test("patch_edits_name_brief_policy_and_budget", async () => {
    const s = setup();
    const a = await s.create({ monthlyBudgetMicros: null });
    expect(a.revision.monthlyBudgetMicros).toBeNull();
    expect(a.spend.budgetMicros).toBeNull();
    const path = `/v1/personal-agents/${a.agent.id}`;
    const patch = async (body: unknown) => {
      clock.advance(1000);
      const r = await s.call("PATCH", path, body);
      expect(r.status).toBe(200);
      const d = await json(r);
      expect(accepts.personalAgentDetail(d)).toBe(true);
      expect("request" in d).toBe(false);
      expect(d.agent.updatedAt).toBe(new Date(clock.now()).toISOString());
      return d;
    };
    const renamed = await patch({ name: "Renamed" });
    expect(renamed.agent.name).toBe("Renamed");
    expect(renamed.revision.id).toBe(a.revision.id);
    const briefed = await patch({ brief: "New brief" });
    expect(briefed.revision.brief).toBe("New brief");
    expect(briefed.revision.id).not.toBe(a.revision.id);
    const policy = await patch({
      toolPolicy: { connections: { c1: "allow" } },
    });
    expect(policy.revision.toolPolicy).toEqual({
      connections: { c1: "allow" },
      tools: {},
    });
    const cleared = await patch({ monthlyBudgetMicros: null });
    expect(cleared.revision.monthlyBudgetMicros).toBeNull();
    expect(cleared.spend.ownerBudgetMicros).toBeNull();
    const all = await patch({
      name: "All",
      brief: "All brief",
      toolPolicy: { tools: { c1: { t: "ask" } } },
      monthlyBudgetMicros: null,
    });
    expect(all.agent.name).toBe("All");
    expect(all.revision.toolPolicy).toEqual({
      connections: {},
      tools: { c1: { t: "ask" } },
    });
    expect(all.revision.monthlyBudgetMicros).toBeNull();
    expect((await s.call("PATCH", path, {})).status).toBe(400);
    for (const body of [
      { name: "A\u0000B" },
      { name: "A\uD800" },
      { brief: "b\u0000" },
      { brief: "b\uDC00" },
    ]) {
      const r = await s.call("PATCH", path, body);
      expect(r.status).toBe(400);
      expect((await json(r)).error).toBe("invalid_request");
    }
  });

  test("delete_archives", async () => {
    const s = setup();
    const a = await s.create();
    const path = `/v1/personal-agents/${a.agent.id}`;
    const r = await s.call("DELETE", path);
    expect(r.status).toBe(200);
    const d = await json(r);
    expect(accepts.personalAgentDetail(d)).toBe(true);
    expect(d.agent.state).toBe("archived");
    const list = await json(await s.call("GET", "/v1/personal-agents"));
    expect(list.items).toEqual([]);
    const again = await s.call("DELETE", path);
    expect(again.status).toBe(200);
    const archives = await db.kysely
      .selectFrom("app.audit_log")
      .select("seq")
      .where("action", "=", "personal_agent.archive")
      .where("target_id", "=", a.agent.id)
      .execute();
    expect(archives).toHaveLength(1);
    const p = await s.call("PATCH", path, { name: "Back" });
    expect(p.status).toBe(409);
    const e = await json(p);
    expect(e.error).toBe("personal_agent_archived");
    expect(typeof e.message).toBe("string");
  });

  test("review_fixes_racing_deletes_target_only_patch_and_policy_bounds", async () => {
    const s = setup();
    const a = await s.create();
    const path = `/v1/personal-agents/${a.agent.id}`;
    const before = await auditCount(db);
    const only = await s.call("PATCH", path, {
      defaultExecutionTarget: "cloud",
    });
    expect(only.status).toBe(200);
    expect(await auditCount(db)).toBe(before);
    const blocks = Object.fromEntries(
      Array.from({ length: 201 }, (_, i) => [`t${i}`, "block"]),
    );
    const tooMany = await s.call("PATCH", path, {
      toolPolicy: { tools: { c1: blocks } },
    });
    expect(tooMany.status).toBe(400);
    const asks = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, "ask"]));
    const tooManyAsks = await s.call("PATCH", path, {
      toolPolicy: { tools: { c1: asks(101), c2: asks(100) } },
    });
    expect(tooManyAsks.status).toBe(400);
    const lone = await s.call("PATCH", path, {
      toolPolicy: { tools: { c1: { "a\uD800": "ask" } } },
    });
    expect(lone.status).toBe(400);
    const [x, y, z] = await Promise.all([
      s.call("DELETE", path),
      s.call("DELETE", path),
      s.call("PATCH", path, { name: "Late" }),
    ]);
    expect([x.status, y.status]).toEqual([200, 200]);
    // The PATCH may win the lock first; either way nothing is written after the archive.
    expect([200, 409]).toContain(z.status);
    const archives = await db.kysely
      .selectFrom("app.audit_log")
      .select("seq")
      .where("action", "=", "personal_agent.archive")
      .where("target_id", "=", a.agent.id)
      .execute();
    expect(archives).toHaveLength(1);
    expect((await rows())[0]?.name).toBe(
      z.status === 200 ? "Late" : "New agent",
    );
    expect((await s.call("PATCH", path, { name: "After" })).status).toBe(409);
  });

  test("the_limit_refuses_the_next_create", async () => {
    const s = setup({ agentLimitPerUser: 2 });
    const a = await s.create();
    await s.create();
    const r = await s.call("POST", "/v1/personal-agents", {
      name: "Third",
      brief: "b",
    });
    expect(r.status).toBe(409);
    const e = await json(r);
    expect(e.error).toBe("personal_agent_limit_reached");
    expect(e.message).toContain("limit of 2 agents");
    expect(
      (
        await s.call(
          "POST",
          "/v1/personal-agents",
          { name: "U2", brief: "b" },
          u2,
        )
      ).status,
    ).toBe(201);
    await s.call("DELETE", `/v1/personal-agents/${a.agent.id}`);
    expect(
      (
        await s.call("POST", "/v1/personal-agents", {
          name: "Third",
          brief: "b",
        })
      ).status,
    ).toBe(201);
  });

  test("the_total_cap_counts_archived_agents", async () => {
    const s = setup({ agentLimitPerUser: 1 });
    for (let i = 0; i < 2; i++) {
      const a = await s.create();
      await s.call("DELETE", `/v1/personal-agents/${a.agent.id}`);
    }
    const r = await s.call("POST", "/v1/personal-agents", {
      name: "A",
      brief: "b",
    });
    expect(r.status).toBe(409);
    expect((await json(r)).message).toContain("deleted agents");
  });

  test("a_limit_of_zero_says_agents_are_off", async () => {
    const s = setup({ agentLimitPerUser: 0 });
    const r = await s.call("POST", "/v1/personal-agents", {
      name: "A",
      brief: "b",
    });
    expect(r.status).toBe(409);
    const e = await json(r);
    expect(e.error).toBe("personal_agent_limit_reached");
    expect(e.message).toBe("Creating agents is turned off on this server.");
  });

  test("two_creates_racing_at_the_limit", async () => {
    const s = setup({ agentLimitPerUser: 1 });
    const send = () =>
      s.call("POST", "/v1/personal-agents", {
        name: "A",
        brief: "b",
        idempotencyKey: randomUUID(),
      });
    const statuses = (await Promise.all([send(), send()])).map((r) => r.status);
    expect(statuses.sort()).toEqual([201, 409]);
  });

  test("another_users_agent_is_404_on_every_route", async () => {
    const s = setup();
    const a = await s.create();
    const audits = await auditCount(db);
    const before = await rows();
    for (const id of [a.agent.id, randomUUID(), "x"]) {
      for (const [method, path, body] of [
        ["PATCH", `/v1/personal-agents/${id}`, { name: "Mine" }],
        ["DELETE", `/v1/personal-agents/${id}`],
        [
          "PUT",
          `/v1/personal-agents/${id}/chat`,
          { workspaceId: "w", sessionId: "s" },
        ],
        ["GET", `/v1/personal-agents/${id}/tools`],
        ["PUT", `/v1/personal-agents/${id}/skills/pdf`, { granted: false }],
        ["GET", `/v1/personal-agents/${id}/memory`],
        [
          "PUT",
          `/v1/personal-agents/${id}/memory`,
          { notes: "x", expectedVersion: 0 },
        ],
        ["POST", `/v1/personal-agents/${id}/memory/notes`, { note: "x" }],
        ["POST", `/v1/personal-agents/${id}/duplicate`],
        ["GET", `/v1/personal-agents/${id}/standing-chat`],
        [
          "POST",
          `/v1/personal-agents/${id}/standing-chat`,
          { clientMessageId: "c-1", message: "hi" },
        ],
        ["POST", `/v1/personal-agents/${id}/standing-chat/stop`],
        [
          "POST",
          `/v1/personal-agents/${id}/routines`,
          { name: "R", instructions: "I", schedule: DAILY_9 },
        ],
        [
          "PATCH",
          `/v1/personal-agents/${id}/routines/${randomUUID()}`,
          { active: false },
        ],
        ["POST", `/v1/personal-agents/${id}/run`, {}],
        ["GET", `/v1/personal-agents/${id}/runs`],
        ["GET", `/v1/personal-agents/${id}/runs/run-1`],
        ["GET", `/v1/personal-agents/${id}/requests`],
        [
          "POST",
          `/v1/personal-agents/${id}/requests/${randomUUID()}/decision`,
          { decision: "approve" },
        ],
      ] as const) {
        const r = await s.call(method, path, body, u2);
        expect([method, path, r.status]).toEqual([method, path, 404]);
        expect(await r.text()).toBe('{"error":"not_found"}');
      }
    }
    expect(await rows()).toEqual(before);
    expect(await auditCount(db)).toBe(audits);
    expect(
      await db.kysely.selectFrom("app.agent_turns").selectAll().execute(),
    ).toEqual([]);
  });

  test("archiving_stops_the_running_turn", async () => {
    const s = setup();
    await publishModel(s.deps, "ocw-llms/m1");
    const a = await s.create();
    const r = await s.call(
      "POST",
      `/v1/personal-agents/${a.agent.id}/standing-chat`,
      { clientMessageId: "c-1", message: "hello" },
    );
    expect(r.status).toBe(201);
    const { turn } = await json(r);
    // The route does not await the start; let it settle.
    await vi.waitFor(() =>
      expect(s.cluster.ops).toContain(`createJob turn-${turn.id}`),
    );
    expect(
      (await s.call("DELETE", `/v1/personal-agents/${a.agent.id}`)).status,
    ).toBe(200);
    const row = await db.kysely
      .selectFrom("app.agent_turns")
      .select(["status", "error"])
      .where("id", "=", turn.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: "failed", error: "stopped" });
    expect(s.cluster.ops).toContain(`deleteJob turn-${turn.id} Foreground`);
  });

  test("archiving_an_agent_archives_its_routines", async () => {
    const s = setup();
    await publishModel(s.deps, "ocw-llms/m1");
    const a = await s.create();
    const ids: string[] = [];
    for (const name of ["One", "Two"]) {
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a.agent.id}/routines`,
        { name, instructions: "Do it.", schedule: DAILY_9 },
      );
      expect(r.status).toBe(201);
      ids.push((await json(r)).automation.id);
    }
    expect(
      (await s.call("DELETE", `/v1/personal-agents/${a.agent.id}`)).status,
    ).toBe(200);
    const list = await json(await s.call("GET", "/v1/automations"));
    for (const id of ids) {
      const item = list.items.find(
        (i: { automation: { id: string } }) => i.automation.id === id,
      );
      expect(item.automation.state).toBe("archived");
      const row = await db.kysely
        .selectFrom("app.automations")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(s.cluster.cronJobs.get(objectName(row))?.spec?.suspend).toBe(true);
    }
  });

  test("a_routine_archive_that_throws_is_retried_by_a_second_delete", async () => {
    const s = setup();
    await publishModel(s.deps, "ocw-llms/m1");
    const a = await s.create();
    const ids: string[] = [];
    for (const name of ["One", "Two", "Three"]) {
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a.agent.id}/routines`,
        { name, instructions: "Do it.", schedule: DAILY_9 },
      );
      ids.push((await json(r)).automation.id);
    }
    // biome-ignore lint/style/noNonNullAssertion: testAgents sets it.
    const svc = s.deps.automations!.service;
    const archive = svc.archive.bind(svc);
    const spy = vi
      .spyOn(svc, "archive")
      .mockImplementation(async (id, actor) => {
        if (id === ids[1]) throw new Error("apiserver 500");
        return archive(id, actor);
      });
    const archived = async () =>
      (
        await db.kysely
          .selectFrom("app.automations")
          .select(["id", "archived_at"])
          .where("id", "in", ids)
          .execute()
      )
        .filter((r) => r.archived_at !== null)
        .map((r) => r.id)
        .sort();
    const path = `/v1/personal-agents/${a.agent.id}`;
    expect((await s.call("DELETE", path)).status).toBe(200);
    expect(await archived()).toEqual([ids[0], ids[2]].sort());
    spy.mockRestore();
    expect((await s.call("DELETE", path)).status).toBe(200);
    expect(await archived()).toEqual([...ids].sort());
  });

  test("a_job_list_that_fails_answers_with_no_latest_run", async () => {
    const s = setup();
    await publishModel(s.deps, "ocw-llms/m1");
    const a = await s.create();
    const r = await s.call(
      "POST",
      `/v1/personal-agents/${a.agent.id}/routines`,
      { name: "One", instructions: "Do it.", schedule: DAILY_9 },
    );
    expect(r.status).toBe(201);
    vi.spyOn(s.cluster, "listOwnerJobs").mockRejectedValue(
      new Error("apiserver 500"),
    );
    const list = await s.call("GET", "/v1/personal-agents");
    expect(list.status).toBe(200);
    const body = await json(list);
    expect(accepts.personalAgentList(body)).toBe(true);
    expect(body.items[0].routines[0].latestRun).toBeNull();
    const path = `/v1/personal-agents/${a.agent.id}`;
    const created = await s.call("POST", "/v1/personal-agents", {
      name: "Two",
      brief: "B",
    });
    expect(created.status).toBe(201);
    expect(accepts.personalAgentDetail(await json(created))).toBe(true);
    const patched = await s.call("PATCH", path, { name: "Renamed" });
    expect(patched.status).toBe(200);
    expect(accepts.personalAgentDetail(await json(patched))).toBe(true);
    const deleted = await s.call("DELETE", path);
    expect(deleted.status).toBe(200);
    expect(accepts.personalAgentDetail(await json(deleted))).toBe(true);
  });

  test("the_stub_answers_match_the_client", async () => {
    const s = setup();
    const a = await s.create();
    const base = `/v1/personal-agents/${a.agent.id}`;
    const chat = await s.call("PUT", `${base}/chat`, {
      workspaceId: "ws1",
      sessionId: "ses1",
    });
    expect(chat.status).toBe(200);
    const c = await json(chat);
    expect(accepts.personalAgentChat(c)).toBe(true);
    expect(c.chat.agentId).toBe(a.agent.id);
    const tools = await json(await s.call("GET", `${base}/tools`));
    expect(accepts.personalAgentToolCatalog(tools)).toBe(true);
    expect(tools).toEqual({ connections: [], skills: [] });
    const empty = await s.call("PUT", `${base}/chat`, {
      workspaceId: "ws1",
      sessionId: "",
    });
    expect(empty.status).toBe(400);
  });

  describe("memory", () => {
    const memOf = (id: string) =>
      db.kysely
        .selectFrom("app.agent_memory")
        .selectAll()
        .where("agent_id", "=", id)
        .executeTakeFirst();

    test("memory_starts_empty_and_editable", async () => {
      const s = setup();
      const a = await s.create();
      const r = await s.call("GET", `/v1/personal-agents/${a.agent.id}/memory`);
      expect(r.status).toBe(200);
      const m = await json(r);
      expect(accepts.personalAgentMemory(m)).toBe(true);
      expect(m).toEqual({
        notes: "",
        version: 0,
        updatedAt: null,
        updatedBy: null,
        canEdit: true,
        routines: [],
      });
    });

    test("the_owner_saves_and_reads_back", async () => {
      const s = setup();
      const a = await s.create();
      const path = `/v1/personal-agents/${a.agent.id}/memory`;
      const put = await s.call("PUT", path, {
        notes: "  Prefers mornings.\n",
        expectedVersion: 0,
      });
      expect(put.status).toBe(200);
      const saved = await json(put);
      expect(accepts.personalAgentMemory(saved)).toBe(true);
      expect(saved).toMatchObject({
        notes: "  Prefers mornings.\n",
        version: 1,
        updatedAt: new Date(clock.now()).toISOString(),
        updatedBy: { memberId: U1 },
        canEdit: true,
      });
      expect(await json(await s.call("GET", path))).toEqual(saved);
      const cleared = await s.call("PUT", path, {
        notes: "",
        expectedVersion: 1,
      });
      expect(await json(cleared)).toMatchObject({ notes: "", version: 2 });
    });

    test("a_stale_save_is_a_409_with_the_clients_code", async () => {
      const s = setup();
      const a = await s.create();
      const path = `/v1/personal-agents/${a.agent.id}/memory`;
      await s.call("PUT", path, { notes: "one", expectedVersion: 0 });
      const r = await s.call("PUT", path, { notes: "two", expectedVersion: 0 });
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_memory_conflict");
      expect(await memOf(a.agent.id)).toMatchObject({
        notes: "one",
        version: 1,
      });
    });

    test("notes_of_20001_characters_are_a_400", async () => {
      const s = setup();
      const a = await s.create();
      const path = `/v1/personal-agents/${a.agent.id}/memory`;
      const r = await s.call("PUT", path, {
        notes: "a".repeat(20_001),
        expectedVersion: 0,
      });
      expect(r.status).toBe(400);
      const ok = await s.call("PUT", path, {
        notes: "a".repeat(20_000),
        expectedVersion: 0,
      });
      expect(ok.status).toBe(200);
    });

    test("unstorable_notes_are_a_400", async () => {
      const s = setup();
      const a = await s.create();
      const path = `/v1/personal-agents/${a.agent.id}/memory`;
      for (const notes of ["a\u0000b", "a\ud800b"]) {
        const r = await s.call("PUT", path, { notes, expectedVersion: 0 });
        expect([notes, r.status]).toEqual([notes, 400]);
      }
      for (const body of [
        { notes: "x" },
        { notes: "x", expectedVersion: -1 },
        { notes: "x", expectedVersion: 1.5 },
        { notes: "x", expectedVersion: 2 ** 31 },
        { notes: "x", expectedVersion: 0, extra: 1 },
      ]) {
        expect((await s.call("PUT", path, body)).status).toBe(400);
      }
      expect(await memOf(a.agent.id)).toBeUndefined();
    });

    test("an_archived_agent_reads_but_does_not_save", async () => {
      const s = setup();
      const a = await s.create();
      const path = `/v1/personal-agents/${a.agent.id}/memory`;
      await s.call("PUT", path, { notes: "kept", expectedVersion: 0 });
      await s.call("DELETE", `/v1/personal-agents/${a.agent.id}`);
      const got = await json(await s.call("GET", path));
      expect(accepts.personalAgentMemory(got)).toBe(true);
      expect(got).toMatchObject({ notes: "kept", version: 1, canEdit: false });
      const r = await s.call("PUT", path, { notes: "new", expectedVersion: 1 });
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_archived");
    });

    test("the_owner_adds_a_note_at_once", async () => {
      const s = setup();
      const a = await s.create();
      const base = `/v1/personal-agents/${a.agent.id}/memory`;
      await s.call("PUT", base, { notes: "first", expectedVersion: 0 });
      const r = await s.call("POST", `${base}/notes`, { note: "  second  " });
      expect(r.status).toBe(200);
      const m = await json(r);
      expect(accepts.personalAgentMemory(m)).toBe(true);
      expect(m).toMatchObject({
        notes: "first\nsecond",
        version: 2,
        updatedBy: { memberId: U1 },
      });
      expect(await lastAudit(db)).toMatchObject({
        action: "personal_agent.memory_write",
        after: { source: "note", version: 2, chars: 12 },
      });
    });

    test("another_members_put_and_note_are_not_found", async () => {
      const s = setup();
      const a = await s.create();
      const base = `/v1/personal-agents/${a.agent.id}/memory`;
      await s.call("PUT", base, { notes: "mine", expectedVersion: 0 });
      const audits = await auditCount(db);
      const put = await s.call(
        "PUT",
        base,
        { notes: "theirs", expectedVersion: 1 },
        u2,
      );
      const note = await s.call(
        "POST",
        `${base}/notes`,
        { note: "theirs" },
        u2,
      );
      for (const r of [put, note]) {
        expect(r.status).toBe(404);
        expect(await r.text()).toBe('{"error":"not_found"}');
      }
      expect(await memOf(a.agent.id)).toMatchObject({
        notes: "mine",
        version: 1,
      });
      expect(await auditCount(db)).toBe(audits);
    });

    test("an_unstorable_note_is_a_400", async () => {
      const s = setup();
      const a = await s.create();
      const path = `/v1/personal-agents/${a.agent.id}/memory/notes`;
      for (const note of ["a\u0000b", "a\ud800b", "   ", "a".repeat(2_001)]) {
        const r = await s.call("POST", path, { note });
        expect([note.slice(0, 8), r.status]).toEqual([note.slice(0, 8), 400]);
      }
      expect(await memOf(a.agent.id)).toBeUndefined();
    });

    test("a_note_with_inner_newlines_is_stored_as_one_line", async () => {
      const s = setup();
      const a = await s.create();
      const path = `/v1/personal-agents/${a.agent.id}/memory/notes`;
      expect((await s.call("POST", path, { note: "a\r\nb" })).status).toBe(200);
      expect(await memOf(a.agent.id)).toMatchObject({ notes: "a b" });
    });

    test("a_note_to_an_archived_agent_is_a_409", async () => {
      const s = setup();
      const a = await s.create();
      await s.call("DELETE", `/v1/personal-agents/${a.agent.id}`);
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a.agent.id}/memory/notes`,
        { note: "late" },
      );
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_archived");
      expect(await memOf(a.agent.id)).toBeUndefined();
    });

    test("a_note_that_does_not_fit_is_a_409", async () => {
      const s = setup();
      const a = await s.create();
      const base = `/v1/personal-agents/${a.agent.id}/memory`;
      await s.call("PUT", base, {
        notes: "a".repeat(19_999),
        expectedVersion: 0,
      });
      const r = await s.call("POST", `${base}/notes`, { note: "b" });
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_memory_full");
      expect(await memOf(a.agent.id)).toMatchObject({ version: 1 });
    });
  });

  describe("duplicate", () => {
    test("duplicate_copies_the_job_and_the_notes", async () => {
      const s = setup();
      await publishModel(s.deps, "ocw-llms/m1");
      const a = await s.create({
        name: "Inbox helper",
        brief: "Sort the inbox.",
        toolPolicy: { connections: { c1: "block" } },
        monthlyBudgetMicros: 3_000_000,
      });
      const base = `/v1/personal-agents/${a.agent.id}`;
      expect(
        (
          await s.call("POST", `${base}/routines`, {
            name: "Daily",
            instructions: "Sort it.",
            schedule: DAILY_9,
          })
        ).status,
      ).toBe(201);
      await s.call("PUT", `${base}/memory`, {
        notes: "Prefers mornings.\nLikes tea.",
        expectedVersion: 0,
      });
      const before = await rows();
      const r = await s.call("POST", `${base}/duplicate`);
      expect(r.status).toBe(201);
      const d = await json(r);
      expect(accepts.personalAgentDetail(d)).toBe(true);
      expect(d.agent.id).not.toBe(a.agent.id);
      expect(d.agent.name).toBe("Inbox helper copy");
      expect(d.revision.brief).toBe("Sort the inbox.");
      expect(d.revision.toolPolicy).toEqual(a.revision.toolPolicy);
      expect(d.revision.toolPolicy.connections).toEqual({ c1: "block" });
      expect(d.revision.monthlyBudgetMicros).toBe(3_000_000);
      expect(d.routines).toEqual([]);
      const mem = await json(
        await s.call("GET", `/v1/personal-agents/${d.agent.id}/memory`),
      );
      expect(mem).toMatchObject({
        notes: "Prefers mornings.\nLikes tea.",
        version: 1,
      });
      expect(mem.updatedBy.memberId).toBe(U1);
      const after = await rows();
      expect(after.find((x) => x.id === a.agent.id)).toEqual(
        before.find((x) => x.id === a.agent.id),
      );
      const src = await json(await s.call("GET", `${base}/memory`));
      expect(src.version).toBe(1);
    });

    test("duplicate_without_notes_writes_no_memory", async () => {
      const s = setup();
      const a = await s.create();
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a.agent.id}/duplicate`,
      );
      expect(r.status).toBe(201);
      const d = await json(r);
      const mem = await json(
        await s.call("GET", `/v1/personal-agents/${d.agent.id}/memory`),
      );
      expect(mem).toMatchObject({ notes: "", version: 0 });
    });

    test("duplicate_of_a_long_name_fits", async () => {
      const s = setup({ agentLimitPerUser: 8 });
      for (const [name, want] of [
        ["a".repeat(120), `${"a".repeat(115)} copy`],
        [`${"a".repeat(114)} bbbbb`, `${"a".repeat(114)} copy`],
        [`${"a".repeat(114)}😀bbbb`, `${"a".repeat(114)} copy`],
        ["😀".repeat(60), `${"😀".repeat(57)} copy`],
      ] as const) {
        expect(name.length).toBe(120);
        const a = await s.create({ name });
        const r = await s.call(
          "POST",
          `/v1/personal-agents/${a.agent.id}/duplicate`,
        );
        expect(r.status).toBe(201);
        const d = await json(r);
        expect(accepts.personalAgentDetail(d)).toBe(true);
        expect(d.agent.name).toBe(want);
        expect(d.agent.name.length).toBeLessThanOrEqual(120);
        expect(storable(d.agent.name)).toBe(true);
      }
    });

    test("duplicate_still_answers_when_the_notes_copy_fails", async () => {
      const s = setup();
      const a = await s.create();
      const base = `/v1/personal-agents/${a.agent.id}`;
      await s.call("PUT", `${base}/memory`, {
        notes: "Likes tea.",
        expectedVersion: 0,
      });
      // Transactions share Kysely's prototype, so this reaches the write inside auditedWrite.
      const proto = Object.getPrototypeOf(db.kysely);
      const insertInto = proto.insertInto;
      const spy = vi.spyOn(proto, "insertInto").mockImplementation(function (
        this: unknown,
        table: unknown,
      ) {
        if (table === "app.agent_memory") throw new TypeError("boom");
        return insertInto.call(this, table);
      });
      const log = vi.spyOn(s.deps, "log");
      try {
        const r = await s.call("POST", `${base}/duplicate`);
        expect(r.status).toBe(201);
        const d = await json(r);
        const mem = await json(
          await s.call("GET", `/v1/personal-agents/${d.agent.id}/memory`),
        );
        expect(mem.notes).toBe("");
        expect(log).toHaveBeenCalledWith(
          `error: agents duplicate memory ${d.agent.id} TypeError`,
        );
        expect(JSON.stringify(log.mock.calls)).not.toContain("boom");
      } finally {
        spy.mockRestore();
      }
    });

    test("duplicate_at_the_limit_is_refused", async () => {
      const s = setup({ agentLimitPerUser: 1 });
      const a = await s.create();
      const before = await rows();
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a.agent.id}/duplicate`,
      );
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_limit_reached");
      expect(await rows()).toEqual(before);
    });

    test("duplicate_of_an_archived_agent_is_refused", async () => {
      const s = setup();
      const a = await s.create();
      await s.call("DELETE", `/v1/personal-agents/${a.agent.id}`);
      const before = await rows();
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a.agent.id}/duplicate`,
      );
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_archived");
      expect(await rows()).toEqual(before);
    });

    test("another_members_agent_is_not_found", async () => {
      const s = setup();
      const a = await s.create();
      const before = await rows();
      const audits = await auditCount(db);
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a.agent.id}/duplicate`,
        undefined,
        u2,
      );
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('{"error":"not_found"}');
      expect(await rows()).toEqual(before);
      expect(await auditCount(db)).toBe(audits);
    });
  });

  describe("tool catalogue", () => {
    type Seen = { bearer: string; client: string; scope: string };
    /** vMCP: introspects the bearer as the real one does, then lists `LISTED`. */
    const fakeVmcp =
      (seen: Seen[]): typeof fetch =>
      async (_input, init) => {
        if (init?.method === "DELETE") return new Response(null);
        const bearer =
          new Headers(init?.headers)
            .get("authorization")
            ?.replace(/^Bearer /, "") ?? "";
        const who = await introspectionResponse(
          db,
          config,
          bearer,
          new Date(clock.now()),
        );
        if (!who.active) return new Response(null, { status: 401 });
        const body = JSON.parse(String(init?.body));
        if (body.method === "notifications/initialized")
          return new Response(null, { status: 202 });
        if (body.method === "initialize")
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: {} },
            { headers: { "mcp-session-id": "s1" } },
          );
        seen.push({ bearer, client: who.client_id, scope: who.scope });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: LISTED },
        });
      };
    const catalogueTokens = () =>
      db.kysely
        .selectFrom("app.mcp_tokens")
        .select(["created_at", "expires_at", "revoked_at"])
        .where("subject_ref", "=", `catalogue:${U1}`)
        .execute();
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const summary = (body: any) =>
      body.connections.map(
        // biome-ignore lint/suspicious/noExplicitAny: as above.
        (c: any) => [
          c.connectionId,
          c.blocked,
          // biome-ignore lint/suspicious/noExplicitAny: as above.
          c.tools.map((t: any) => [t.name, t.access, t.chosen, t.write]),
        ],
      );

    beforeEach(async () => {
      await db.kysely.deleteFrom("app.mcp_backends").execute();
      await db.kysely
        .insertInto("app.mcp_backends")
        .values([
          { id: "context7", kind: "entry", cr_name: "c", title: "C" },
          { id: "GitHub", kind: "entry", cr_name: "g", title: "G" },
        ])
        .execute();
      await db.kysely
        .deleteFrom("app.mcp_tokens")
        .where("subject_ref", "=", `catalogue:${U1}`)
        .execute();
    });

    test("catalogue_route_lists_tools_through_a_revoked_token", async () => {
      const seen: Seen[] = [];
      const s = setup({ vmcp: fakeVmcp(seen) });
      const a = await s.create({
        toolPolicy: { tools: { context7: { "query-docs": "block" } } },
      });
      const r = await s.call("GET", `/v1/personal-agents/${a.agent.id}/tools`);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.personalAgentToolCatalog(body)).toBe(true);
      expect(summary(body)).toEqual([
        ["GitHub", false, [["create_issue", "allow", null, true]]],
        [
          "context7",
          false,
          [
            ["query-docs", "block", "block", false],
            ["resolve", "allow", null, false],
          ],
        ],
      ]);
      // Not the agent's own principal, so its blocks don't hide the tools the owner may unblock.
      expect(seen.map((x) => [x.client, x.scope])).toEqual([
        [`automation:catalogue:${U1}`, "mcp:read mcp:write"],
      ]);
      const dead = await introspectionResponse(
        db,
        config,
        seen[0]?.bearer ?? "",
        new Date(clock.now()),
      );
      expect(dead.active).toBe(false);
      const [row, ...more] = await catalogueTokens();
      expect(more).toEqual([]);
      expect(row?.revoked_at).toBeInstanceOf(Date);
      expect(
        Number(row?.expires_at) - Number(row?.created_at),
      ).toBeLessThanOrEqual(60_000);
    });

    test("catalogue_route_caches_the_list_but_not_the_policy", async () => {
      const seen: Seen[] = [];
      const s = setup({ vmcp: fakeVmcp(seen) });
      const a = await s.create();
      const path = `/v1/personal-agents/${a.agent.id}`;
      await s.call("GET", `${path}/tools`);
      await s.call("PATCH", path, {
        toolPolicy: { connections: { GitHub: "block" } },
      });
      const after = await json(await s.call("GET", `${path}/tools`));
      expect(seen).toHaveLength(1);
      expect(summary(after)[0]).toEqual([
        "GitHub",
        true,
        [["create_issue", "block", null, true]],
      ]);
      clock.advance(61_000);
      await s.call("GET", `${path}/tools`);
      expect(seen).toHaveLength(2);
    });

    test("catalogue_route_answers_empty_when_vmcp_is_down", async () => {
      const s = setup({
        vmcp: async () => {
          throw new TypeError("fetch failed");
        },
      });
      const a = await s.create();
      const r = await s.call("GET", `/v1/personal-agents/${a.agent.id}/tools`);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.personalAgentToolCatalog(body)).toBe(true);
      expect(body).toEqual({ connections: [], skills: [] });
      const rows = await catalogueTokens();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.revoked_at).toBeInstanceOf(Date);
    });
  });

  describe("skill switches", () => {
    const POLICY = { connections: {}, tools: {} };
    /** An agent of U1 on a server whose catalogue holds the skills `s.offer` last named. */
    async function skillSetup() {
      const s = setup({
        vmcp: async () => {
          throw new TypeError("fetch failed");
        },
      });
      let names = ["brand", "pdf"];
      s.deps.skills = {
        current: () => ({
          ...EMPTY_CATALOG,
          skills: names.map((n) => testSkill(n)),
        }),
      };
      const id: string = (await s.create()).agent.id;
      const base = `/v1/personal-agents/${id}`;
      return {
        ...s,
        id,
        base,
        offer: (...n: string[]) => {
          names = n;
        },
        put: (name: string, granted: unknown, bearer = u1) =>
          s.call("PUT", `${base}/skills/${name}`, { granted }, bearer),
        share: async (role: string) =>
          expect(
            (await s.call("PUT", `${base}/shares/${U2}`, { role })).status,
          ).toBe(200),
      };
    }
    const switches = async (r: Response) => {
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.personalAgentToolCatalog(body)).toBe(true);
      return Object.fromEntries(
        body.skills.map((k: { name: string; granted: boolean }) => [
          k.name,
          k.granted,
        ]),
      );
    };
    const offOf = async (id: string) =>
      (await rows()).find((r) => r.id === id)?.skills_off;

    test("the_catalogue_route_lists_every_org_skill_on", async () => {
      const s = await skillSetup();
      expect(await switches(await s.call("GET", `${s.base}/tools`))).toEqual({
        brand: true,
        pdf: true,
      });
    });

    test("turning_a_skill_off_answers_the_catalogue_with_it_off", async () => {
      const s = await skillSetup();
      const off = { brand: true, pdf: false };
      expect(await switches(await s.put("pdf", false))).toEqual(off);
      expect(await switches(await s.put("pdf", false))).toEqual(off);
      expect(await offOf(s.id)).toEqual(["pdf"]);
      expect(await switches(await s.call("GET", `${s.base}/tools`))).toEqual(
        off,
      );
      const on = { brand: true, pdf: true };
      expect(await switches(await s.put("pdf", true))).toEqual(on);
      expect(await switches(await s.put("pdf", true))).toEqual(on);
      expect(await offOf(s.id)).toEqual([]);
    });

    test("two_quick_switches_both_count", async () => {
      const s = await skillSetup();
      await Promise.all([s.put("pdf", false), s.put("brand", false)]);
      expect(await offOf(s.id)).toEqual(["brand", "pdf"]);
    });

    test("a_switch_takes_only_granted", async () => {
      const s = await skillSetup();
      expect((await s.put("pdf", "no")).status).toBe(400);
      const extra = await s.call("PUT", `${s.base}/skills/pdf`, {
        granted: false,
        extra: 1,
      });
      expect(extra.status).toBe(400);
      expect(await offOf(s.id)).toEqual([]);
    });

    test("a_tool_change_with_an_old_policy_keeps_the_skill_off", async () => {
      const s = await skillSetup();
      const off = { brand: true, pdf: false };
      await s.put("pdf", false);
      const r = await s.call("PATCH", s.base, { toolPolicy: POLICY });
      expect(r.status).toBe(200);
      expect(await r.text()).not.toContain("skills_off");
      const tools = `${s.base}/tools`;
      expect(await switches(await s.call("GET", tools))).toEqual(off);

      // A manager's change is applied when the owner approves it.
      await s.share("manager");
      const toolPolicy = { connections: { github: "block" }, tools: {} };
      const asked = await s.call("PATCH", s.base, { toolPolicy }, u2);
      expect(asked.status).toBe(202);
      const { id } = (await json(asked)).request;
      const decided = await s.call(
        "POST",
        `${s.base}/requests/${id}/decision`,
        { decision: "approve" },
      );
      expect(decided.status).toBe(200);
      expect((await rows())[0]?.tool_policy).toEqual(toolPolicy);
      expect(await switches(await s.call("GET", tools))).toEqual(off);
    });

    test("a_manager_switches_a_skill_at_once", async () => {
      const s = await skillSetup();
      await s.share("manager");
      expect(await switches(await s.put("pdf", false, u2))).toEqual({
        brand: true,
        pdf: false,
      });
      expect(await offOf(s.id)).toEqual(["pdf"]);
      expect(
        await db.kysely.selectFrom("app.agent_requests").selectAll().execute(),
      ).toEqual([]);
    });

    test("a_collaborator_cannot_switch_a_skill", async () => {
      const s = await skillSetup();
      await s.share("collaborator");
      const before = await rows();
      const audits = await auditCount(db);
      const r = await s.put("pdf", false, u2);
      expect(r.status).toBe(403);
      expect((await json(r)).error).toBe("personal_agent_role_required");
      expect(await rows()).toEqual(before);
      expect(await auditCount(db)).toBe(audits);
    });

    test("a_stranger_or_an_archived_agent_gets_no_switch", async () => {
      const s = await skillSetup();
      const stranger = await s.put("pdf", false, u2);
      expect(stranger.status).toBe(404);
      await s.call("DELETE", s.base);
      const archived = await s.put("pdf", false);
      expect(archived.status).toBe(409);
      expect((await json(archived)).error).toBe("personal_agent_archived");
      expect(await offOf(s.id)).toEqual([]);
    });

    test("an_unknown_skill_is_not_found", async () => {
      const s = await skillSetup();
      const audits = await auditCount(db);
      const r = await s.put("nope", false);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('{"error":"not_found"}');
      expect(await offOf(s.id)).toEqual([]);
      expect(await auditCount(db)).toBe(audits);
    });

    test("a_skill_that_left_the_catalogue_stays_off_and_unlisted", async () => {
      const s = await skillSetup();
      await s.put("pdf", false);
      s.offer("brand");
      expect(await switches(await s.put("brand", false))).toEqual({
        brand: false,
      });
      expect(await offOf(s.id)).toEqual(["brand", "pdf"]);
      s.offer("brand", "pdf");
      expect(await switches(await s.call("GET", `${s.base}/tools`))).toEqual({
        brand: false,
        pdf: false,
      });
    });

    test("duplicate_copies_the_skills_that_are_off", async () => {
      const s = await skillSetup();
      await s.put("pdf", false);
      await s.share("collaborator");
      for (const bearer of [u1, u2]) {
        const r = await s.call(
          "POST",
          `${s.base}/duplicate`,
          undefined,
          bearer,
        );
        expect(r.status).toBe(201);
        expect(await offOf((await json(r)).agent.id)).toEqual(["pdf"]);
      }
    });

    test("the_audit_row_names_the_skill_and_the_choice", async () => {
      const s = await skillSetup();
      await s.put("pdf", false);
      const audit = await lastAudit(db);
      expect(audit?.action).toBe("personal_agent.update");
      expect(audit?.after).toEqual({
        fields: ["skill"],
        skill: "pdf",
        granted: false,
      });
    });
  });

  test("routes_answer_503_when_agents_are_off", async () => {
    const s = setup({ on: false });
    const id = randomUUID();
    const routes = [
      ["GET", "/v1/personal-agents"],
      ["POST", "/v1/personal-agents", { name: "A", brief: "b" }],
      ["PATCH", `/v1/personal-agents/${id}`, { name: "A" }],
      ["DELETE", `/v1/personal-agents/${id}`],
      [
        "PUT",
        `/v1/personal-agents/${id}/chat`,
        { workspaceId: "w", sessionId: "s" },
      ],
      ["GET", `/v1/personal-agents/${id}/tools`],
      ["PUT", `/v1/personal-agents/${id}/skills/pdf`, { granted: false }],
      ["GET", `/v1/personal-agents/${id}/memory`],
      [
        "PUT",
        `/v1/personal-agents/${id}/memory`,
        { notes: "x", expectedVersion: 0 },
      ],
      ["POST", `/v1/personal-agents/${id}/memory/notes`, { note: "x" }],
      ["POST", `/v1/personal-agents/${id}/duplicate`],
      ["GET", `/v1/personal-agents/${id}/standing-chat`],
      [
        "POST",
        `/v1/personal-agents/${id}/standing-chat`,
        { clientMessageId: "c-1", message: "hi" },
      ],
      ["POST", `/v1/personal-agents/${id}/standing-chat/stop`],
      [
        "POST",
        `/v1/personal-agents/${id}/routines`,
        { name: "R", instructions: "I", schedule: DAILY_9 },
      ],
      [
        "PATCH",
        `/v1/personal-agents/${id}/routines/${randomUUID()}`,
        { active: false },
      ],
      ["POST", `/v1/personal-agents/${id}/run`, {}],
      ["GET", `/v1/personal-agents/${id}/runs`],
      ["GET", `/v1/personal-agents/${id}/runs/run-1`],
      ["GET", `/v1/personal-agents/${id}/requests`],
      [
        "POST",
        `/v1/personal-agents/${id}/requests/${randomUUID()}/decision`,
        { decision: "approve" },
      ],
    ] as const;
    for (const [method, path, body] of routes) {
      const r = await s.call(method, path, body);
      expect([method, path, r.status]).toEqual([method, path, 503]);
      expect((await json(r)).error).toBe("automations_not_configured");
      expect((await s.anon(method, path, body)).status).toBe(401);
    }
    expect(s.cluster.ops).toEqual([]);
  });
});
