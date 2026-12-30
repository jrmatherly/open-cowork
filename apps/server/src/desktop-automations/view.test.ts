import { randomBytes } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { testAutomationsConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { AutomationService } from "../automations/service.js";
import { createApp } from "../http/app.js";
import {
  seedDesktopAutomation,
  withDesktopAutomations,
} from "../testing/desktop-automations.js";
import { AUTOMATION_CAPABILITIES } from "../testing/fake-runner.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  sessionRow,
  U1,
  U2,
} from "../testing/identity.js";
import {
  FakeAutomationCluster,
  forEachServerEngine,
  request,
} from "../testing/kit.js";
import { fakeModels } from "../testing/workspaces.js";
import { desktopAutomationPass } from "./schedule.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();
const MINUTE = 60_000;

forEachServerEngine("desktop automation views", ({ db, deps: kit, clock }) => {
  let u1: string;
  let u2: string;
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    u1 = await createDesktopSessionRow(db, U1);
    u2 = await createDesktopSessionRow(db, U2);
  });

  function setup(on = true) {
    const cluster = new FakeAutomationCluster();
    const deps = withDesktopAutomations(kit, {
      automations: testAutomationsConfig,
      desktopAutomations: on,
    });
    deps.automations = {
      cluster,
      service: new AutomationService({
        db,
        config: deps.config,
        cluster,
        keys: fakeModels().models.keys,
        offered: async () => ["m1"],
        now: clock.now,
        log: () => {},
      }),
    };
    const app = createApp(deps);
    const get = async (path: string, bearer = u1) => {
      const r = await request(app, "GET", path, { host: PUBLIC, bearer });
      return { status: r.status, body: await json(r) };
    };
    return { cluster, get, deps };
  }

  const seedRun = async (automation_id: string, over: object = {}) => {
    const id = `drun_${randomBytes(16).toString("hex")}`;
    const now = new Date(clock.now());
    await db.kysely
      .insertInto("app.desktop_automation_runs")
      .values({
        id,
        automation_id,
        trigger: "scheduled",
        scheduled_for: now,
        status: "succeeded",
        revision_id: "rev_1",
        model: "m1",
        created_at: now,
        expires_at: now,
        ...over,
      })
      .execute();
    return id;
  };
  const started = () => ({
    started_at: new Date(clock.now()),
    last_beat_at: new Date(clock.now()),
    finished_at: new Date(clock.now() + MINUTE),
  });

  test("a_desktop_rows_detail_says_where_and_with_what_it_runs", async () => {
    const due = new Date(clock.now() + MINUTE);
    const a = await seedDesktopAutomation(db, U1, {
      workspace_id: "ws_1",
      model: "big-pickle",
      model_provider: "opencode",
      model_variant: "high",
      next_due_at: due,
    });
    const model = {
      providerId: "opencode",
      modelId: "big-pickle",
      variant: "high",
    };
    const { body } = await setup().get(`/v1/automations/${a.id}`);
    expect(accepts.automationDetail(body)).toBe(true);
    expect(body.automation).toMatchObject({
      state: "active",
      nextDueAt: due.getTime(),
      needsAttentionReason: null,
    });
    expect(body.revision).toMatchObject({
      executionTarget: "desktop",
      workspaceId: "ws_1",
      model,
      action: { kind: "agent", model },
      maximumRuntimeMs: 60 * MINUTE,
    });
    expect(body.latestRun).toBeNull();
  });

  test("with_the_switch_off_the_row_says_so", async () => {
    const a = await seedDesktopAutomation(db, U1, {
      next_due_at: new Date(clock.now() + MINUTE),
    });
    const s = setup(false);
    const { body } = await s.get(`/v1/automations/${a.id}`);
    expect(accepts.automationDetail(body)).toBe(true);
    expect(body.automation).toMatchObject({
      state: "needs_attention",
      nextDueAt: null,
      needsAttentionReason: {
        code: "execution_runtime_unavailable",
        message: "Desktop automations are turned off on this server.",
      },
    });
    await db.kysely
      .updateTable("app.automations")
      .set({ archived_at: new Date(clock.now()), enabled: false })
      .execute();
    const archived = await s.get(`/v1/automations/${a.id}`);
    expect(archived.body.automation.state).toBe("archived");
  });

  test("a_missed_run_reads_as_missed_and_a_finished_one_links_its_chat", async () => {
    const s = setup();
    const a = await seedDesktopAutomation(db, U1);
    const missed = await seedRun(a.id, {
      status: "skipped",
      finished_at: new Date(clock.now()),
      error_code: "runner_unavailable",
      error_message: "Not started",
    });
    const read = async (id: string) => {
      const { body } = await s.get(`/v1/automation-runs/${id}`);
      expect(accepts.automationRunReceipt(body)).toBe(true);
      return body;
    };
    expect((await read(missed)).run).toMatchObject({
      status: "skipped",
      attemptCount: 0,
      startedAt: null,
      error: { code: "runner_unavailable", message: "Not started" },
      executionThread: null,
    });

    const b = await seedDesktopAutomation(db, U1);
    const done = await seedRun(b.id, {
      ...started(),
      session_id: "ses_local",
      workspace_id: "ws_1",
      result_summary: "Three new mails.",
      input_tokens: 10,
      output_tokens: 20,
    });
    const receipt = await read(done);
    expect(receipt.events).toEqual([]);
    expect(receipt.run).toMatchObject({
      attemptCount: 1,
      executionTarget: "desktop",
      resultSummary: "Three new mails.",
      usage: { inputTokens: 10, outputTokens: 20, costMicros: null },
      executionThread: {
        id: done,
        threadKind: "automation",
        executionLocation: "desktop",
        automationId: b.id,
        automationRunId: done,
        engineKind: "opencode",
        nativeThreadId: "ses_local",
        workspaceId: "ws_1",
      },
    });
    const c = await seedDesktopAutomation(db, U1);
    const long = await seedRun(c.id, {
      ...started(),
      session_id: "s".repeat(161),
      workspace_id: "ws_1",
    });
    expect((await read(long)).run.executionThread).toBeNull();
  });

  test("a_receipt_carries_the_connection_to_fix", async () => {
    const a = await seedDesktopAutomation(db, U1);
    const connection = {
      code: "connection_action_required",
      connectionId: "con_1",
      connectionName: "Linear",
      state: "needs_connection",
    };
    const id = await seedRun(a.id, {
      ...started(),
      status: "failed",
      error_code: "connection_action_required",
      error_message: "Connect Linear",
      connection: JSON.stringify(connection),
    });
    const { body } = await setup().get(`/v1/automation-runs/${id}`);
    expect(accepts.automationRunReceipt(body)).toBe(true);
    expect(body.events).toMatchObject([
      { runId: id, type: "warning", payload: connection },
    ]);
  });

  test("the_list_and_the_history_show_desktop_runs", async () => {
    const s = setup();
    const a = await seedDesktopAutomation(db, U1);
    const theirs = await seedDesktopAutomation(db, U2);
    const old = await seedRun(a.id, started());
    clock.advance(MINUTE);
    // Never started, yet older than what follows it.
    const missed = await seedRun(a.id, {
      status: "skipped",
      finished_at: new Date(clock.now()),
    });
    clock.advance(MINUTE);
    const last = await seedRun(a.id, started());
    const other = await seedRun(theirs.id, started());

    const list = await s.get("/v1/automations");
    expect(accepts.automationList(list.body)).toBe(true);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].latestRun.id).toBe(last);
    expect(list.body.items[0].automation.latestRunAt).toBe(clock.now());
    const runs = await s.get(`/v1/automations/${a.id}/runs`);
    expect(accepts.automationRunList(runs.body)).toBe(true);
    expect(runs.body.items.map((r: { id: string }) => r.id)).toEqual([
      last,
      missed,
      old,
    ]);
    expect((await s.get(`/v1/automation-runs/${other}`)).status).toBe(404);
    expect((await s.get(`/v1/automation-runs/${last}`, u2)).status).toBe(404);
  });

  test("a_desktop_row_is_readable_while_the_cluster_is_down", async () => {
    const s = setup();
    const a = await seedDesktopAutomation(db, U1);
    s.cluster.listJobs = async () => {
      throw new Error("down");
    };
    for (const path of ["", "/runs"])
      expect((await s.get(`/v1/automations/${a.id}${path}`)).status).toBe(200);
  });

  test("presence_is_whether_a_computer_was_just_seen", async () => {
    const PRESENCE = "/v1/automation-runners/presence";
    const s = setup();
    const { body: none } = await s.get(PRESENCE);
    expect(none).toEqual({ connected: false, lastSeenAt: null });
    const seen = clock.now();
    await db.kysely
      .insertInto("app.desktop_runners")
      .values({
        user_id: U1,
        runner_ref: "desktop-runner-1",
        session_id: (await sessionRow(db, u1)).id,
        capabilities: AUTOMATION_CAPABILITIES,
        platform: "darwin",
        app_version: "0.18.82",
        last_seen_at: new Date(seen),
      })
      .execute();
    clock.advance(3 * MINUTE);
    const { body } = await s.get(PRESENCE);
    expect(accepts.runnerPresence(body)).toBe(true);
    expect(body).toEqual({ connected: true, lastSeenAt: seen });
    expect((await s.get(PRESENCE, u2)).body.connected).toBe(false);
    clock.advance(1);
    expect((await s.get(PRESENCE)).body.connected).toBe(false);
    expect((await setup(false).get(PRESENCE)).status).toBe(404);
  });

  test("the_flag_is_on_for_a_desktop_with_the_switch_on", async () => {
    const flag = async (on: boolean, bearer: string, env?: object) => {
      const r = await request(
        createApp(setup(on).deps),
        "GET",
        "/v1/me/desktop-config",
        { host: PUBLIC, bearer, ...(env ? { env } : {}) },
      );
      const body = await json(r);
      expect(accepts.desktopConfigFields(body)).toBe(true);
      return body.desktopAutomationsEnabled;
    };
    const pod = await createDesktopSessionRow(db, U1, "workspace");
    expect(await flag(true, u1)).toBe(true);
    expect(await flag(false, u1)).toBe(false);
    expect(await flag(true, pod, { wsOwner: U1 })).toBe(false);
  });

  test("a_failed_run_stays_the_latest_while_the_next_one_waits", async () => {
    const s = setup();
    const a = await seedDesktopAutomation(db, U1);
    const failed = await seedRun(a.id, {
      ...started(),
      status: "failed",
      error_code: "lease_lost",
      error_message: "Interrupted",
    });
    clock.advance(MINUTE);
    const waiting = await seedRun(a.id, { status: "queued" });
    const latest = async () =>
      (await s.get(`/v1/automations/${a.id}`)).body.latestRun.id;
    expect(await latest()).toBe(failed);
    // One the member just started is what they want to see.
    await db.kysely
      .updateTable("app.desktop_automation_runs")
      .set({ trigger: "manual" })
      .where("id", "=", waiting)
      .execute();
    expect(await latest()).toBe(waiting);
  });

  // Last, because it moves the suite's clock past the life of a session.
  test("a_missed_run_stays_the_latest_until_the_next_one_starts", async () => {
    const s = setup();
    const a = await seedDesktopAutomation(db, U1, {
      next_due_at: new Date(clock.now()),
    });
    const latest = async () => {
      const list = await s.get("/v1/automations");
      const one = await s.get(`/v1/automations/${a.id}`);
      expect(one.body.latestRun).toEqual(list.body.items[0].latestRun);
      return one.body.latestRun;
    };
    await desktopAutomationPass(s.deps);
    expect((await latest()).status).toBe("queued");
    // The wait of one ends as the next is due, and the app's notice reads only the latest run.
    clock.advance(24 * 60 * MINUTE);
    await desktopAutomationPass(s.deps);
    const missed = await latest();
    expect(missed).toMatchObject({
      status: "skipped",
      error: { code: "runner_unavailable" },
    });
    const runs = await s.get(`/v1/automations/${a.id}/runs`);
    expect(runs.body.items.map((r: { status: string }) => r.status)).toEqual([
      "queued",
      "skipped",
    ]);
    // Back from sleep, the computer takes the next run before the app has asked for the list.
    await db.kysely
      .updateTable("app.desktop_automation_runs")
      .set({ status: "running", started_at: new Date(clock.now()) })
      .where("status", "=", "queued")
      .execute();
    expect((await latest()).id).toBe(missed.id);
    clock.advance(2 * MINUTE);
    expect((await latest()).status).toBe("running");
  });
});
