import {
  accepts,
  automationDesktopRunnerResultSchema,
  automationRunnerEventRequestSchema,
  automationRunnerHeartbeatRequestSchema,
} from "@open-cowork/contract";
import { withTx } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import type { AutomationRow } from "../automations/schema.js";
import type { ServerDeps } from "../deps.js";
import { listRunners, revokeRunner } from "../desktop-runners/registry.js";
import type { RunnerCaller } from "../desktop-runners/tokens.js";
import { createApp } from "../http/app.js";
import { DesktopSessions } from "../remote-sessions/desktop.js";
import {
  seedDesktopAutomation,
  withDesktopAutomations,
} from "../testing/desktop-automations.js";
import {
  AUTOMATION_CAPABILITIES,
  fakeRunner,
  inventory,
  registration,
  STOCK_CAPABILITIES,
} from "../testing/fake-runner.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { enqueueRun, settleRuns } from "./runs.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();
const MINUTE = 60_000;
const WORK = "/v1/automation-runner/work";
const TOKEN = "/v1/automation-runners/token";
const OPS = ["claim", "heartbeat", "events", "complete"] as const;
const path = (id: string, op: (typeof OPS)[number]) =>
  `/v1/automation-runs/${id}/${op}`;

forEachServerEngine("desktop automation runs", ({ db, deps: kit, clock }) => {
  let deps: ServerDeps;
  let app: ReturnType<typeof createApp>;
  let logs: string[];

  beforeEach(async () => {
    logs = [];
    deps = withDesktopAutomations({ ...kit, log: (l) => logs.push(l) });
    app = createApp(deps);
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
  });

  const connect = async (
    { userId = U1, ...over }: { userId?: string; runnerId?: string } = {},
    on = app,
  ) => {
    const runner = fakeRunner(on, await createDesktopSessionRow(db, userId));
    expect((await runner.mintForAutomations(over)).status).toBe(200);
    return runner;
  };
  type Runner = Awaited<ReturnType<typeof connect>>;

  const queue = async (a: AutomationRow) => {
    const run = await withTx(db, (t) =>
      enqueueRun(t, a, { trigger: "manual" }, new Date(clock.now())),
    );
    if (run === null) throw new Error("not queued");
    return run.id;
  };
  const queued = async (
    over: Parameters<typeof seedDesktopAutomation>[2] = {},
  ) => {
    const a = await seedDesktopAutomation(db, U1, over);
    return { a, id: await queue(a) };
  };
  const row = (id: string) =>
    db.kysely
      .selectFrom("app.desktop_automation_runs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const items = async (runner: Runner) => {
    const r = await runner.call("GET", WORK);
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(accepts.runnerWork(body)).toBe(true);
    return body.items;
  };
  const claim = async (runner: Runner, id: string) => {
    const r = await runner.call("POST", path(id, "claim"), {});
    return { status: r.status, body: await json(r) };
  };
  const claimed = async (runner: Runner, id: string) => {
    const { status, body } = await claim(runner, id);
    expect(status).toBe(200);
    return body.assignment;
  };
  const beat = async (runner: Runner, id: string, attempt = 1) => {
    const r = await runner.call("POST", path(id, "heartbeat"), { attempt });
    return { status: r.status, body: await json(r) };
  };
  const result = (over: object = {}) => ({
    attempt: 1,
    status: "succeeded",
    sessionId: "ses_local",
    workspaceId: "ws_1",
    resultSummary: "Three new mails.",
    usage: { inputTokens: 10, outputTokens: 20, costMicros: null },
    error: null,
    ...over,
  });
  const complete = async (runner: Runner, id: string, over: object = {}) =>
    (await runner.call("POST", path(id, "complete"), result(over))).status;
  const event = async (runner: Runner, id: string, body: unknown) =>
    (await runner.call("POST", path(id, "events"), body)).status;

  test("the_bodies_here_are_what_the_client_sends", () => {
    const event = {
      attempt: 1,
      sequence: 1,
      type: "warning",
      payload: {},
      createdAt: 1,
    };
    expect(
      automationDesktopRunnerResultSchema.safeParse(result()).success,
    ).toBe(true);
    expect(
      automationRunnerHeartbeatRequestSchema.safeParse({ attempt: 1 }).success,
    ).toBe(true);
    expect(automationRunnerEventRequestSchema.safeParse(event).success).toBe(
      true,
    );
  });

  test("the_automation_route_takes_the_stock_registration", async () => {
    for (const capabilities of [
      AUTOMATION_CAPABILITIES,
      ["computer_shell_v1", ...AUTOMATION_CAPABILITIES],
    ]) {
      const runner = fakeRunner(app, await createDesktopSessionRow(db, U1));
      const runnerId = `mac-${"r".repeat(70)}${capabilities.length}`;
      const { status, body } = await runner.mintForAutomations({
        capabilities,
        runnerId,
      });
      expect(status).toBe(200);
      expect(accepts.runnerToken(body)).toBe(true);
      expect(body.token?.length).toBeLessThanOrEqual(512);
    }
  });

  test("one_computer_moves_between_the_token_routes", async () => {
    const runner = fakeRunner(app, await createDesktopSessionRow(db, U1));
    await runner.mint();
    const [before] = await listRunners(deps, U1);
    expect(before?.capabilities).toEqual(STOCK_CAPABILITIES);
    const { id } = await queued();
    // It says it takes sessions only, so it is offered no run.
    expect(await items(runner)).toEqual([]);
    await runner.mintForAutomations();
    const after = await listRunners(deps, U1);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before?.id);
    expect(await items(runner)).toEqual([
      { runId: id, executionTarget: "desktop" },
    ]);
  });

  test("a_claim_gives_the_automation_as_it_is_now", async () => {
    const runner = await connect();
    const { a, id } = await queued({
      workspace_id: "ws_1",
      model_variant: "high",
    });
    expect(await items(runner)).toEqual([
      { runId: id, executionTarget: "desktop", workspaceId: "ws_1" },
    ]);
    await db.kysely
      .updateTable("app.automations")
      .set({ prompt: "Edited since" })
      .where("id", "=", a.id)
      .execute();
    const r = await claim(runner, id);
    expect(accepts.desktopRunClaim(r.body)).toBe(true);
    expect(r.body.assignment).toEqual({
      executionTarget: "desktop",
      runId: id,
      automationId: a.id,
      automationName: "Morning brief",
      instructions: "Edited since",
      model: { providerId: "lpr_ocw_llms", modelId: "m1", variant: "high" },
      timeoutMs: 60 * MINUTE,
      leaseExpiresAt: clock.now() + 65 * MINUTE,
      attempt: 1,
      workspaceId: "ws_1",
    });
    expect(await items(runner)).toEqual([]);
    const audit = await db.kysely
      .selectFrom("app.audit_log")
      .selectAll()
      .where("action", "=", "desktop_automation.claim")
      .where("target_id", "=", a.id)
      .execute();
    expect(audit).toHaveLength(1);
    expect(JSON.stringify([audit, logs])).not.toContain("Edited since");
  });

  test("a_model_of_the_desktops_own_provider_keeps_it", async () => {
    const runner = await connect();
    const { id } = await queued({
      model: "big-pickle",
      model_provider: "opencode",
    });
    expect((await claimed(runner, id)).model).toEqual({
      providerId: "opencode",
      modelId: "big-pickle",
      variant: null,
    });
  });

  test("work_lists_only_what_can_be_claimed", async () => {
    const runner = await connect();
    for (const over of [
      { archived_at: new Date() },
      { status: "invalid_model" as const },
      { runner_ref: "desktop-runner-2" },
    ]) {
      const { id } = await queued(over);
      expect(await items(runner), JSON.stringify(over)).toEqual([]);
      expect((await claim(runner, id)).status).not.toBe(200);
    }
    // Run now works on a paused one.
    const { id } = await queued({ enabled: false });
    expect(await items(runner)).toHaveLength(1);
    clock.advance(10 * MINUTE);
    expect(await items(runner)).toEqual([]);
    expect((await claim(runner, id)).status).toBe(409);
  });

  test("the_same_computer_under_its_suffixed_id_takes_the_run", async () => {
    const { id } = await queued();
    const runner = await connect({
      runnerId: `desktop-runner-1:${deps.config.org.id}`,
    });
    await claimed(runner, id);
  });

  test("another_computer_and_another_member_get_404", async () => {
    const mine = await connect();
    const strangers = [
      await connect({ runnerId: "desktop-runner-2" }),
      await connect({ userId: U2 }),
    ];
    const { id } = await queued();
    const tryAll = async () => {
      for (const runner of strangers) {
        expect(await items(runner)).toEqual([]);
        for (const op of OPS) {
          const r = await runner.call("POST", path(id, op), result());
          expect([op, r.status, await json(r)]).toEqual([
            op,
            404,
            { error: "run_not_found" },
          ]);
        }
      }
    };
    await tryAll();
    await claimed(mine, id);
    await tryAll();
    expect((await beat(mine, id)).status).toBe(200);
  });

  test("a_heartbeat_keeps_the_fixed_deadline_and_says_when_to_stop", async () => {
    const runner = await connect();
    const { id } = await queued();
    const { leaseExpiresAt } = await claimed(runner, id);
    clock.advance(5 * MINUTE);
    const r = await beat(runner, id);
    expect(accepts.desktopRunHeartbeat(r.body)).toBe(true);
    expect(r.body).toEqual({
      attempt: 1,
      leaseValid: true,
      cancelRequested: false,
      leaseExpiresAt,
    });
    expect((await row(id)).last_beat_at?.getTime()).toBe(clock.now());
    await db.kysely
      .updateTable("app.desktop_automation_runs")
      .set({ cancel_requested_at: new Date(clock.now()) })
      .execute();
    expect((await beat(runner, id)).body.cancelRequested).toBe(true);
    expect((await beat(runner, id, 2)).status).toBe(409);
  });

  test("a_heartbeat_after_the_deadline_is_refused", async () => {
    const runner = await connect();
    const { id } = await queued();
    await claimed(runner, id);
    clock.advance(64 * MINUTE);
    expect((await beat(runner, id)).status).toBe(200);
    clock.advance(1 * MINUTE);
    // The hold on its token has ended too.
    expect((await beat(runner, id)).status).toBe(401);
    await runner.mintForAutomations();
    expect(await beat(runner, id)).toEqual({
      status: 409,
      body: { error: "runner_lease_lost" },
    });
  });

  test("a_60_minute_run_ends_well_with_computers_on", async () => {
    app = createApp(withDesktopAutomations(deps, { computers: true }));
    const runner = await connect();
    const { id } = await queued();
    await claimed(runner, id);
    const old = { ...runner, token: runner.token };
    const withOld = async (op: (typeof OPS)[number], body: object) =>
      (
        await request(app, "POST", path(id, op), {
          host: PUBLIC,
          bearer: old.token,
          body,
        })
      ).status;
    clock.advance(25 * MINUTE);
    // The computer runner starts using the new token at once, which ends the older one.
    await runner.mintForAutomations();
    expect(
      (await runner.call("GET", "/v1/remote-session-requests/pending")).status,
    ).toBe(200);
    for (let at = 25; at < 59; at += 2) {
      expect(await withOld("heartbeat", { attempt: 1 }), `${at} min`).toBe(200);
      clock.advance(2 * MINUTE);
    }
    expect(await withOld("complete", result())).toBe(200);
    // A lost answer: the desktop sends it once more.
    clock.advance(30_000);
    expect(await withOld("complete", result())).toBe(200);
    expect(await row(id)).toMatchObject({
      status: "succeeded",
      session_id: "ses_local",
      workspace_id: "ws_1",
      result_summary: "Three new mails.",
      input_tokens: 10,
      output_tokens: 20,
      error_code: null,
    });
    // A repeat does not hold the token any longer.
    clock.advance(31_000);
    expect(await withOld("complete", result())).toBe(401);
  });

  test("a_held_token_can_finish_but_not_claim", async () => {
    app = createApp(withDesktopAutomations(deps, { computers: true }));
    const runner = await connect();
    const { id } = await queued();
    await claimed(runner, id);
    const old = runner.token;
    clock.advance(1);
    await runner.mintForAutomations();
    await runner.call("GET", "/v1/remote-session-requests/pending");
    runner.token = old;
    const other = await queued();
    expect(await claim(runner, other.id)).toEqual({
      status: 409,
      body: { error: "token_superseded" },
    });
    await expect(
      new DesktopSessions(deps).claimCommand(
        { heldOnly: true } as RunnerCaller,
        "ses_x",
      ),
    ).rejects.toMatchObject({ status: 409, code: "token_superseded" });
    expect(
      (await runner.call("GET", "/v1/computer-sources/computers")).status,
    ).toBe(401);
    for (const [method, to, body] of [
      ["GET", "/v1/remote-session-requests/pending"],
      ["PUT", "/v1/session-runners/sessions", { access: "off", sessions: [] }],
      ["PUT", "/v1/automation-runner/inventory", inventory()],
    ] as const)
      expect((await runner.call(method, to, body)).status, to).toBe(200);
    const stream = await runner.events();
    await stream.cancel();
    expect((await beat(runner, id)).status).toBe(200);
    // Its question for work says that run is over, so the hold ends too.
    expect(await items(runner)).toEqual([]);
    clock.advance(MINUTE);
    expect((await runner.call("GET", WORK)).status).toBe(401);
  });

  test("a_run_survives_40_minutes_of_silence", async () => {
    const runner = await connect();
    const { id } = await queued();
    await claimed(runner, id);
    clock.advance(40 * MINUTE);
    await settleRuns(deps);
    expect((await beat(runner, id)).status).toBe(200);
    expect(await complete(runner, id)).toBe(200);
    expect((await row(id)).status).toBe("succeeded");
  });

  test("a_work_request_ends_the_run_its_runner_holds", async () => {
    const runner = await connect();
    const other = await connect({ runnerId: "desktop-runner-2" });
    const { id } = await queued();
    await claimed(runner, id);
    clock.advance(1_000);
    await items(other);
    expect((await row(id)).status).toBe("running");
    await items(runner);
    expect(await row(id)).toMatchObject({
      status: "failed",
      error_code: "lease_lost",
      finished_at: new Date(clock.now()),
    });
    // A run whose cancel was asked is cancelled, not failed.
    const second = await queued();
    await claimed(runner, second.id);
    await db.kysely
      .updateTable("app.desktop_automation_runs")
      .set({ cancel_requested_at: new Date(clock.now()) })
      .where("id", "=", second.id)
      .execute();
    clock.advance(1_000);
    await items(runner);
    expect(await row(second.id)).toMatchObject({
      status: "cancelled",
      error_message: "The run was cancelled.",
    });
  });

  test("a_run_ends_with_its_runner", async () => {
    const runner = await connect();
    const { id } = await queued();
    await claimed(runner, id);
    const [r] = await listRunners(deps, U1);
    await revokeRunner(deps, r?.id as string, "session_ended");
    await settleRuns(deps);
    expect(await row(id)).toMatchObject({
      status: "failed",
      error_code: "lease_lost",
    });
  });

  test("a_result_after_the_end_changes_nothing", async () => {
    const runner = await connect();
    const { id } = await queued();
    await claimed(runner, id);
    clock.advance(1_000);
    await items(runner);
    const before = await row(id);
    expect(await complete(runner, id)).toBe(200);
    expect(await row(id)).toEqual(before);
  });

  test("a_failed_or_cancelled_result_is_stored_in_words_a_member_can_read", async () => {
    const runner = await connect();
    for (const [over, stored] of [
      [
        {
          status: "failed",
          error: {
            code: "model_access_lost",
            message: "Gone",
            retryable: false,
          },
        },
        {
          status: "failed",
          error_code: "model_access_lost",
          error_message: "Gone",
        },
      ],
      [
        { status: "failed", error: null },
        {
          status: "failed",
          error_code: "execution_failed",
          error_message: "The run failed on that computer.",
        },
      ],
      [
        {
          status: "cancelled",
          error: { code: "cancelled", message: "socket hang up" },
        },
        {
          status: "cancelled",
          error_code: "cancelled",
          error_message: "The run was cancelled.",
        },
      ],
    ] as const) {
      const { id } = await queued();
      await claimed(runner, id);
      expect(await complete(runner, id, over)).toBe(200);
      expect(await row(id)).toMatchObject(stored);
    }
  });

  test("a_hostile_result_is_stored_clipped", async () => {
    const runner = await connect();
    const { id } = await queued();
    await claimed(runner, id);
    const long = `\u0000${"x".repeat(100_000)}`;
    expect(
      await complete(runner, id, {
        status: "failed",
        sessionId: long,
        workspaceId: "",
        resultSummary: long,
        usage: { inputTokens: 2 ** 40, outputTokens: -1 },
        error: { code: "made_up", message: long, retryable: "no" },
      }),
    ).toBe(200);
    const r = await row(id);
    expect(r).toMatchObject({
      status: "failed",
      workspace_id: null,
      input_tokens: 2 ** 31 - 1,
      output_tokens: null,
      error_code: "execution_failed",
    });
    expect(r.session_id?.length).toBeLessThanOrEqual(240);
    expect(r.result_summary?.length).toBeLessThanOrEqual(20_000);
    expect(r.error_message?.length).toBeLessThanOrEqual(2_000);
    expect(JSON.stringify(r)).not.toContain("\\u0000");
    expect(logs.join()).not.toContain("xxx");
  });

  test("any_event_is_taken_and_only_a_connection_warning_is_kept", async () => {
    const runner = await connect();
    const { id } = await queued();
    await claimed(runner, id);
    for (const body of [
      { type: "user", payload: { text: "Summarise my inbox" } },
      { type: "a_type_from_a_later_client" },
      { type: "warning", payload: { code: "other", connectionId: "c" } },
      null,
    ])
      expect(await event(runner, id, body)).toBe(200);
    expect((await row(id)).connection).toBeNull();
    const payload = {
      code: "connection_action_required",
      connectionId: "con_1",
      connectionName: "x".repeat(300),
      state: "needs_connection",
      secret: "drop me",
    };
    expect(await event(runner, id, { type: "warning", payload })).toBe(200);
    expect((await row(id)).connection).toEqual({
      code: "connection_action_required",
      connectionId: "con_1",
      connectionName: "x".repeat(240),
      state: "needs_connection",
    });
    await complete(runner, id);
    // The desktop's terminal event may come after the end, and must not fail.
    expect(await event(runner, id, { type: "terminal" })).toBe(200);
  });

  test("the_event_stream_wakes_for_a_waiting_run", async () => {
    const runner = await connect();
    await queued();
    const stream = await runner.events();
    expect(await stream.next()).toContain("remote_session_work_available");
    await stream.cancel();
  });

  test("with_the_switch_off_every_route_is_404", async () => {
    const runner = await connect();
    const { id } = await queued();
    const off = createApp(
      withDesktopAutomations(deps, { desktopAutomations: false }),
    );
    const refused = { error: "feature_disabled" };
    const token = await request(off, "POST", TOKEN, {
      host: PUBLIC,
      bearer: runner.session,
      body: registration({ capabilities: AUTOMATION_CAPABILITIES }),
    });
    expect([token.status, await json(token)]).toEqual([404, refused]);
    for (const op of OPS) {
      const r = await request(off, "POST", path(id, op), {
        host: PUBLIC,
        bearer: runner.token,
        body: {},
      });
      expect([op, r.status, await json(r)]).toEqual([op, 404, refused]);
    }
    const work = await request(off, "GET", WORK, {
      host: PUBLIC,
      bearer: runner.token,
    });
    expect((await json(work)).items).toEqual([]);
  });
});
