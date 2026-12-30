import { createHash, randomUUID } from "node:crypto";
import {
  accepts,
  type ComputerExecution,
  type ComputerToolCall,
  computerActionForToolCall,
} from "@open-cowork/contract";
import { sql, withTx } from "@open-cowork/core";
import { forEachPostgresPair } from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import { seedComputer } from "../testing/computers.js";
import { fakeRunner } from "../testing/fake-runner.js";
import { PUBLIC, seedUser, sessionRow } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import {
  LATE_GRACE_MS,
  PICKUP_MS,
  RETENTION_MS,
  stopWaiting,
  sweepCommands,
} from "./commands.js";
import {
  claim,
  complete,
  enqueue,
  limitersFor,
  PENDING_PER_TARGET,
  PER_DAY,
} from "./queue.js";
import { computerOf, ensureComputer } from "./registry.js";
import type { ComputerCaller } from "./routes.js";

type Mac = Awaited<ReturnType<typeof seedComputer>>;
type Answer = {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
  body: any;
};

const FOLDER = "/Users/a/Projects";
const READ_ONLY = "/Users/a/notes";
const shell = (command = "ls", timeoutMs?: number): ComputerToolCall => ({
  tool: "shell",
  input: {
    command,
    cwd: FOLDER,
    ...(timeoutMs !== undefined && { timeoutMs }),
  },
});
const CALLS: ComputerToolCall[] = [
  shell("echo hi", 5_000),
  { tool: "read", input: { path: `${READ_ONLY}/a`, offset: 2, limit: 3 } },
  { tool: "write", input: { path: `${FOLDER}/a`, content: "x\u0000y" } },
  {
    tool: "edit",
    input: { path: `${FOLDER}/a`, oldString: "x", newString: "" },
  },
  { tool: "glob", input: { path: FOLDER, pattern: "*.ts" } },
  { tool: "grep", input: { path: FOLDER, pattern: "x", literal: true } },
];
const DONE = {
  status: "done",
  exitCode: 0,
  output: "hi\n",
  truncated: false,
} as const;

forEachServerEngine("computer queue", ({ db, deps: kit, config, clock }) => {
  let deps: ServerDeps;
  let app: Hono<AppEnv>;
  let logs: string[];
  let me: string;
  let source: Mac;
  let target: Mac;

  const call = async (
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
  ): Promise<Answer> => {
    const r = await request(app, method, path, { host: PUBLIC, bearer, body });
    return { status: r.status, body: await r.json() };
  };
  const share = (
    mac: Mac,
    sources: string[],
    folders = [FOLDER, READ_ONLY],
    writableFolders = [FOLDER],
  ) =>
    call("PUT", "/v1/computer-runners/access", mac.bearer, {
      choice: "allow",
      grants: sources.map((id) => ({
        source: { kind: "computer", id },
        folders,
        writableFolders,
      })),
    });
  const poll = (mac = target, waitMs = 0) =>
    call("GET", `/v1/computer-runners/commands?waitMs=${waitMs}`, mac.bearer);
  const send = (
    c: ComputerToolCall = shell(),
    { from = source, to = target.id, waitMs = 0 } = {},
  ) =>
    call("POST", `/v1/computer-sources/computers/${to}/commands`, from.bearer, {
      call: c,
      waitMs,
    });
  const take = (id: string, mac = target) =>
    call("POST", `/v1/computer-commands/${id}/claim`, mac.bearer);
  const finish = (id: string, body: unknown = DONE, mac = target) =>
    call("POST", `/v1/computer-commands/${id}/complete`, mac.bearer, body);
  const ask = (id: string, waitMs = 0, mac = source) =>
    call(
      "GET",
      `/v1/computer-sources/commands/${id}?waitMs=${waitMs}`,
      mac.bearer,
    );
  /** A command the target has claimed. */
  const running = async (c = shell()) => {
    const { id } = (await send(c)).body;
    expect((await take(id)).status).toBe(200);
    return id as string;
  };
  const rows = () =>
    db.kysely
      .selectFrom("app.computer_commands")
      .selectAll()
      .where("user_id", "=", me)
      .orderBy("created_at")
      .execute();
  const row = async (id: string) => (await rows()).find((r) => r.id === id);
  const audits = async (action: string) =>
    (
      await db.kysely
        .selectFrom("app.audit_log")
        .select("after")
        .where("actor_sub", "=", me)
        .where("action", "=", action)
        .orderBy("seq")
        .execute()
    ).map((r) => r.after as Record<string, unknown>);
  const finished = () => audits("computer_command.finished");
  const claimedElsewhere = { status: 409, body: { error: "command_claimed" } };
  const unknownCommand = { status: 404, body: { error: "command_not_found" } };

  beforeEach(async () => {
    logs = [];
    deps = {
      ...kit,
      log: (line) => logs.push(line),
      config: { ...config, desktopRunners: true, computers: true },
    };
    app = createApp(deps);
    // The rate limits are kept in memory, so each test has its own member.
    me = randomUUID();
    await seedUser(db, me);
    source = await seedComputer({ deps, app }, me);
    target = await seedComputer({ deps, app }, me);
    await share(target, [source.id]);
    await poll();
  });

  // Relay

  test("the_assignment_carries_the_call_unchanged", async () => {
    for (const c of CALLS) {
      const { body } = await send(c);
      expect(body).toMatchObject({ state: "running" });
      expect(accepts.computerExecution(body)).toBe(true);
      const { items } = (await poll()).body;
      expect(items).toEqual([
        {
          id: body.id,
          expiresAt: new Date(clock.now() + PICKUP_MS).toISOString(),
        },
      ]);
      const claimed = (await take(body.id)).body;
      expect(accepts.computerCommandClaim(claimed)).toBe(true);
      expect(claimed.assignment).toMatchObject({
        id: body.id,
        source: { id: source.id, kind: "member_machine", ownerMemberId: me },
        scope: {
          surface: "sandbox",
          folders: [FOLDER, READ_ONLY],
          writableFolders: [FOLDER],
        },
      });
      expect(claimed.assignment.call).toEqual(c);
      expect(claimed.assignment.action).toEqual(
        JSON.parse(JSON.stringify(computerActionForToolCall(c))),
      );
      await finish(body.id);
    }
  });

  test("enqueue_refuses_what_the_client_schema_refuses", async () => {
    for (const bad of [
      shell("x".repeat(32_001)),
      shell("ls", 120_001),
      // Each NUL takes six bytes as JSON.
      {
        tool: "write",
        input: { path: `${FOLDER}/a`, content: "\u0000".repeat(32_000) },
      },
      { tool: "shell", input: { command: "ls", cwd: FOLDER, env: {} } },
      { tool: "shell", input: { command: "ls", cwd: `${FOLDER}/../x` } },
    ])
      expect(await send(bad as ComputerToolCall)).toMatchObject({
        status: 400,
        body: { error: "invalid_request" },
      });
    expect(await rows()).toEqual([]);
    expect(await audits("computer_command.queued")).toEqual([]);
  });

  test("only_a_runner_token_enqueues", async () => {
    const { id } = await sessionRow(db, source.session);
    const mcp = (await mintDesktopToken(db, me, id, ["mcp:read"])).token;
    for (const bearer of [source.session, mcp])
      expect(
        await send(shell(), { from: { ...source, bearer } }),
      ).toMatchObject({ status: 401, body: { error: "invalid_token" } });
    expect(
      await call(
        "POST",
        `/v1/computers/${target.id}/commands`,
        source.session,
        { call: shell() },
      ),
    ).toEqual({ status: 404, body: { error: "not_found" } });
    expect(await rows()).toEqual([]);
  });

  // Decision

  test("enqueue_is_refused_without_a_grant_outside_the_folders_and_for_a_write_to_a_read_only_folder", async () => {
    const third = await seedComputer({ deps, app }, me);
    const outside: ComputerToolCall = {
      tool: "read",
      input: { path: "/Users/a/other" },
    };
    const readOnly: ComputerToolCall = {
      tool: "write",
      input: { path: `${READ_ONLY}/a`, content: "" },
    };
    for (const [answer, code] of [
      [await send(shell(), { from: third }), "source_not_allowed"],
      [await send(outside), "folder_not_shared"],
      [await send(readOnly), "folder_read_only"],
    ] as const) {
      expect(answer).toMatchObject({
        status: 200,
        body: { state: "refused", code },
      });
      expect(accepts.computerExecution(answer.body)).toBe(true);
    }
    expect(await rows()).toEqual([]);
  });

  test("enqueue_checks_the_grant_now", async () => {
    await share(target, []);
    expect((await send()).body).toMatchObject({
      state: "refused",
      code: "source_not_allowed",
    });
  });

  test("a_disconnected_source_is_refused", async () => {
    await call(
      "POST",
      `/v1/remote-devices/${source.id}/disconnect`,
      target.session,
    );
    expect((await send()).status).toBe(401);
    // With a token that was checked just before.
    const caller = {
      userId: me,
      computer: await computerOf(deps, me, source.id),
    } as ComputerCaller;
    expect(
      await enqueue(deps, caller, target.id, { call: shell(), waitMs: 0 }),
    ).toMatchObject({ state: "refused", code: "source_not_allowed" });
  });

  test("a_target_that_shares_a_secret_folder_is_refused_with_the_folder_named", async () => {
    await share(target, [source.id], [FOLDER, "/Users/a/.ssh"], [FOLDER]);
    const { body } = await send();
    expect(accepts.computerExecution(body)).toBe(true);
    expect(body).toMatchObject({
      state: "refused",
      layer: "computer",
      code: "computer_not_allowed",
      changeableBy: "computer_owner",
    });
    expect(body.message).toMatch(/keys or passwords \(\/Users\/a\/\.ssh\)/);
    expect(await rows()).toEqual([]);
  });

  test("a_secret_folder_shared_after_the_enqueue_stops_the_claim", async () => {
    const { id } = (await send()).body;
    await share(target, [source.id], [FOLDER, "/Users/a/.ssh"], [FOLDER]);
    expect(await take(id)).toEqual(claimedElsewhere);
    const { body } = await ask(id);
    expect(body).toMatchObject({
      state: "refused",
      code: "computer_not_allowed",
    });
    expect(body.message).toMatch(/keys or passwords/);
    expect((await row(id))?.call_json).toBeNull();
  });

  test("enqueue_to_itself_is_unsupported", async () => {
    const { body } = await send(shell(), { to: source.id });
    expect(body).toEqual({
      state: "unsupported",
      message: "Use this chat's own tools to work on this computer.",
    });
    expect(accepts.computerExecution(body)).toBe(true);
  });

  test("member_b_cannot_enqueue_to_follow_claim_or_complete_member_a's", async () => {
    const other = randomUUID();
    await seedUser(db, other);
    const theirs = await seedComputer({ deps, app }, other);
    const { id } = (await send()).body;
    const before = await rows();
    for (const to of [target.id, randomUUID(), "x", "a%00b"])
      expect(await send(shell(), { from: theirs, to })).toEqual({
        status: 404,
        body: { error: "computer_not_found" },
      });
    for (const one of [id, randomUUID(), "x", "a%00b"])
      for (const attempt of [
        ask(one, 0, theirs),
        take(one, theirs),
        finish(one, DONE, theirs),
      ])
        expect(await attempt).toEqual(unknownCommand);
    expect((await poll(theirs)).body).toEqual({ items: [] });
    expect(await rows()).toEqual(before);
  });

  // Liveness and limits

  test("enqueue_answers_offline_when_the_target_is_not_polling", async () => {
    const quiet = await seedComputer({ deps, app }, me);
    await share(quiet, [source.id]);
    const never = await send(shell(), { to: quiet.id });
    expect(never.body).toMatchObject({ state: "offline", retryable: true });
    expect(accepts.computerExecution(never.body)).toBe(true);
    clock.advance(61_000);
    expect((await send()).body.state).toBe("offline");
    expect(await rows()).toEqual([]);
  });

  test("a_busy_target_is_not_offline_and_the_second_command_expires_unclaimed", async () => {
    const first = await running();
    clock.advance(70_000);
    const { id, state } = (await send()).body;
    expect(state).toBe("running");
    clock.advance(PICKUP_MS);
    await sweepCommands(deps);
    const { body } = await ask(id);
    expect(accepts.computerExecution(body)).toBe(true);
    expect(body.state).toBe("offline");
    expect(body.message).toMatch(/didn't respond.*Nothing ran\./);
    expect((await ask(first)).body.state).toBe("running");
  });

  test("the_61st_command_in_a_minute_and_the_3001st_in_a_day_are_refused_with_the_text", async () => {
    for (let i = 0; i < 60; i++) {
      const { id } = (await send()).body;
      await take(id);
      await finish(id);
    }
    const refused = await send();
    expect(refused).toMatchObject({
      status: 200,
      body: {
        state: "offline",
        message:
          "Too many commands in the last minute. Wait a minute and try again. Nothing ran.",
      },
    });
    expect(accepts.computerExecution(refused.body)).toBe(true);
    expect(await rows()).toHaveLength(60);
    expect(await audits("computer_command.queued")).toHaveLength(60);
    // Another member has their own count.
    const other = randomUUID();
    await seedUser(db, other);
    const from = await seedComputer({ deps, app }, other);
    const to = await seedComputer({ deps, app }, other);
    await share(to, [from.id]);
    await poll(to);
    expect((await send(shell(), { from, to: to.id })).body.state).toBe(
      "running",
    );

    clock.advance(60_001);
    await poll();
    const { day } = limitersFor(deps.now);
    for (let i = 60; i < PER_DAY; i++) day(me);
    expect((await send()).body.message).toBe(
      "The limit of 3,000 commands in 24 hours is reached. Try again later. Nothing ran.",
    );
    expect(await rows()).toHaveLength(60);
  }, 60_000);

  test("the_sixth_pending_command_for_one_target_is_refused", async () => {
    for (let i = 0; i < PENDING_PER_TARGET; i++)
      expect((await send()).body.state).toBe("running");
    const { body } = await send();
    expect(body.state).toBe("offline");
    expect(body.message).toMatch(/has 5 requests waiting/);
    expect(await rows()).toHaveLength(PENDING_PER_TARGET);
    // Nor do they use up the member's rate.
    for (let i = 0; i < 60; i++) await send();
    // Ones nobody will claim any more take no place.
    clock.advance(PICKUP_MS);
    expect((await send()).body.state).toBe("running");
  });

  test("a_target_that_just_finished_a_long_command_is_not_offline", async () => {
    const id = await running();
    clock.advance(70_000);
    await finish(id);
    expect((await send()).body.state).toBe("running");
  });

  test("a_poll_that_ends_counts_as_the_last_one", async () => {
    const waiting = poll(target, 25_000);
    await new Promise((r) => setTimeout(r, 200));
    clock.advance(20_000);
    await send();
    await waiting;
    clock.advance(50_000);
    expect((await send()).body.state).toBe("running");
  });

  // Deadlines

  test("a_command_not_claimed_in_30_s_cannot_be_claimed", async () => {
    const { id } = (await send()).body;
    clock.advance(PICKUP_MS);
    expect((await poll()).body.items).toEqual([]);
    expect(await take(id)).toEqual(claimedElsewhere);
    await sweepCommands(deps);
    expect(await row(id)).toMatchObject({ status: "expired", call_json: null });
    expect(await take(id)).toEqual(claimedElsewhere);
  });

  test("the_assignment_expires_at_claim_plus_budget_plus_margin_and_the_enqueue_answer_outlasts_it", async () => {
    for (const [c, ms] of [
      [shell("ls", 5_000), 35_000],
      [shell(), 150_000],
      [CALLS[1] as ComputerToolCall, 90_000],
    ] as const) {
      const { id, expiresAt } = (await send(c)).body;
      clock.advance(PICKUP_MS - 1);
      const { assignment } = (await take(id)).body;
      expect(Date.parse(assignment.expiresAt)).toBe(clock.now() + ms);
      expect(Date.parse(expiresAt)).toBeGreaterThanOrEqual(
        Date.parse(assignment.expiresAt),
      );
      await finish(id);
      await poll();
    }
  });

  test("rows_are_deleted_15_minutes_after_enqueue", async () => {
    const id = await running();
    await finish(id);
    clock.advance(RETENTION_MS - 1);
    await sweepCommands(deps);
    expect(await rows()).toHaveLength(1);
    clock.advance(1);
    await sweepCommands(deps);
    expect(await rows()).toEqual([]);
    expect(await ask(id)).toEqual(unknownCommand);
  });

  test("what_a_stopped_server_left_open_is_ended_before_it_is_deleted", async () => {
    await send();
    await running();
    clock.advance(RETENTION_MS);
    await sweepCommands(deps);
    expect((await finished()).map((a) => a.outcome).sort()).toEqual([
      "expired",
      "unknown",
    ]);
    expect(await rows()).toEqual([]);
  });

  test("a_claimed_command_with_no_result_reads_unknown_after_the_grace", async () => {
    const id = await running(shell("ls", 5_000));
    clock.advance(35_000 + LATE_GRACE_MS - 1);
    await sweepCommands(deps);
    expect((await ask(id)).body.state).toBe("running");
    clock.advance(1);
    await sweepCommands(deps);
    const { body } = await ask(id);
    expect(accepts.computerExecution(body)).toBe(true);
    expect(body).toMatchObject({ state: "unknown", id });
    expect(body.message).toMatch(/may have run there/);
    expect(await finish(id)).toEqual(claimedElsewhere);
  });

  // A stock Mac stops a command at its deadline and reports only then.
  test("a_result_reported_within_the_grace_reaches_the_source", async () => {
    const id = await running(shell("ls", 5_000));
    clock.advance(35_000 + LATE_GRACE_MS - 1);
    await sweepCommands(deps);
    expect((await finish(id)).status).toBe(200);
    expect((await ask(id)).body.state).toBe("done");
  });

  // Single use

  test("a_second_claim_is_409_and_another_computer's_claim_is_404", async () => {
    const { id } = (await send()).body;
    expect(await take(id, source)).toEqual(unknownCommand);
    expect((await take(id)).status).toBe(200);
    expect(await take(id)).toEqual(claimedElsewhere);
  });

  test("only_the_claimer_completes_and_only_once", async () => {
    const { id } = (await send()).body;
    expect(await finish(id)).toEqual(claimedElsewhere);
    await take(id);
    expect(await finish(id, DONE, source)).toEqual(unknownCommand);
    const done = await finish(id);
    expect(done).toEqual({
      status: 200,
      body: { command: { id, status: "done" } },
    });
    expect(accepts.computerCommandComplete(done.body)).toBe(true);
    expect(await finish(id, { ...DONE, output: "again" })).toEqual(
      claimedElsewhere,
    );
    expect((await ask(id)).body.output).toBe("hi\n");
  });

  test("only_the_source_follows_its_command", async () => {
    const third = await seedComputer({ deps, app }, me);
    const id = await running();
    await finish(id);
    for (const mac of [target, third])
      expect(await ask(id, 0, mac)).toEqual(unknownCommand);
    expect((await ask(id)).body.state).toBe("done");
  });

  test("a_refreshed_token_completes_what_its_computer_claimed", async () => {
    const id = await running();
    const runner = fakeRunner(app, target.session);
    const { capabilities } = await db.kysely
      .selectFrom("app.desktop_runners")
      .select("capabilities")
      .where("id", "=", target.runnerId)
      .executeTakeFirstOrThrow();
    await runner.mint({ runnerId: target.runnerRef, capabilities });
    expect(runner.token).not.toBe(target.bearer);
    expect(
      (await finish(id, DONE, { ...target, bearer: runner.token })).status,
    ).toBe(200);
  });

  test("the_grant_is_checked_again_at_claim", async () => {
    const { id } = (await send()).body;
    await share(target, []);
    expect(await take(id)).toEqual(claimedElsewhere);
    expect((await ask(id)).body).toMatchObject({
      state: "refused",
      code: "source_not_allowed",
    });
    expect(await finished()).toEqual([
      { commandId: id, outcome: "refused", refusalCode: "source_not_allowed" },
    ]);
  });

  test("a_poll_ends_the_command_its_computer_dropped", async () => {
    const id = await running();
    await poll(source);
    expect((await ask(id)).body.state).toBe("running");
    const waiting = ask(id, 20_000);
    await poll();
    expect((await waiting).body).toMatchObject({ state: "unknown", id });
    expect(await finished()).toEqual([{ commandId: id, outcome: "unknown" }]);
    expect(await finish(id)).toEqual(claimedElsewhere);
    expect(await finished()).toHaveLength(1);
  });

  // Result

  test("a_complete_over_32000_bytes_is_refused", async () => {
    const id = await running();
    for (const output of ["x".repeat(32_001), "\u20ac".repeat(32_000)])
      expect(await finish(id, { ...DONE, output })).toMatchObject({
        status: 400,
      });
    expect((await row(id))?.status).toBe("claimed");
    expect(
      (await finish(id, { ...DONE, output: "x".repeat(32_000) })).status,
    ).toBe(200);
  });

  test("the_source_reads_the_output_once", async () => {
    const id = await running();
    await finish(id);
    const first = (await ask(id)).body;
    expect(first).toEqual({
      state: "done",
      id,
      exitCode: 0,
      output: "hi\n",
      truncated: false,
    });
    const again = (await ask(id)).body;
    expect(again).toMatchObject({ state: "unknown", id });
    for (const e of [first, again])
      expect(accepts.computerExecution(e)).toBe(true);
    expect(await row(id)).toMatchObject({ status: "done", result_json: null });
  });

  test("output_with_a_nul_or_a_lone_surrogate_reaches_the_source", async () => {
    const output = "a\u0000b\ud800c";
    const id = await running();
    expect((await finish(id, { ...DONE, output })).status).toBe(200);
    expect((await ask(id)).body.output).toBe(output);
  });

  test("failed_and_refused_results_reach_the_source_as_the_client_expects", async () => {
    const error = { code: "tool_failed", message: "No such file" };
    const failed = await running();
    await finish(failed, { status: "failed", error });
    const refused = await running();
    await finish(refused, {
      status: "refused",
      layer: "source",
      code: "folder_not_shared",
    });
    const answers = [(await ask(failed)).body, (await ask(refused)).body];
    expect(answers).toEqual([
      { state: "failed", id: failed, error },
      expect.objectContaining({
        state: "refused",
        layer: "source",
        code: "folder_not_shared",
        changeableBy: "computer_owner",
      }),
    ]);
    for (const e of answers) expect(accepts.computerExecution(e)).toBe(true);
    // The tool's own words, so they go once read, as output does.
    expect(await row(failed)).toMatchObject({
      status: "failed",
      result_json: null,
    });
    expect((await ask(failed)).body).toMatchObject({ state: "unknown" });
  });

  // Retention and audit

  test("the_call_text_is_null_from_the_claim_on", async () => {
    const { id } = (await send()).body;
    expect((await row(id))?.call_json).toBe(JSON.stringify(shell()));
    await take(id);
    expect((await row(id))?.call_json).toBeNull();
  });

  test("each_command_has_one_queued_and_one_finished_audit_row", async () => {
    const ids: string[] = [];
    for (const body of [
      { ...DONE, exitCode: 3, output: "\u20ac" },
      { status: "failed", error: { code: "tool_failed", message: "m" } },
      { status: "refused", layer: "source", code: "folder_not_shared" },
    ]) {
      const id = await running();
      ids.push(id);
      await finish(id, body);
    }
    const dropped = await running();
    await poll();
    const { id: late } = (await send()).body;
    clock.advance(PICKUP_MS);
    await sweepCommands(deps);
    ids.push(dropped, late);

    const json = JSON.stringify(shell());
    expect(await audits("computer_command.queued")).toEqual(
      ids.map((commandId) => ({
        commandId,
        sourceComputerId: source.id,
        sourceRunnerRef: source.runnerRef,
        targetRunnerRef: target.runnerRef,
        callSha256: createHash("sha256").update(json).digest("hex"),
        callBytes: Buffer.byteLength(json),
      })),
    );
    expect(await finished()).toEqual([
      { commandId: ids[0], outcome: "done", exitCode: 3, outputBytes: 3 },
      { commandId: ids[1], outcome: "failed", errorCode: "tool_failed" },
      {
        commandId: ids[2],
        outcome: "refused",
        refusalCode: "folder_not_shared",
      },
      { commandId: dropped, outcome: "unknown" },
      { commandId: late, outcome: "expired" },
    ]);
    const lines = logs.filter((l) => l.startsWith("computers: "));
    expect(lines).toHaveLength(5);
    expect(lines.at(-1)).toBe(
      `computers: shell ${me} ${late} expired ${PICKUP_MS}ms`,
    );
  });

  test("no_audit_row_or_log_line_holds_text", async () => {
    const MARK = "zq-marker";
    const folder = `/Users/a/${MARK}`;
    await share(target, [source.id], [folder], [folder]);
    for (const c of [
      { tool: "shell", input: { command: MARK, cwd: folder } },
      { tool: "write", input: { path: `${folder}/a`, content: MARK } },
      {
        tool: "edit",
        input: { path: `${folder}/a`, oldString: MARK, newString: MARK },
      },
      { tool: "grep", input: { path: folder, pattern: MARK, include: MARK } },
    ] satisfies ComputerToolCall[]) {
      const id = await running(c);
      await finish(id, { ...DONE, output: MARK });
      expect((await ask(id)).body.output).toBe(MARK);
    }
    const failed = await running({
      tool: "read",
      input: { path: `${folder}/a` },
    });
    await finish(failed, {
      status: "failed",
      error: { code: "tool_failed", message: MARK },
    });
    const { rows: audit } = await sql<{ text: string }>`
      select a::text as text from app.audit_log a where actor_sub = ${me}`.execute(
      db.kysely,
    );
    expect(audit.length).toBeGreaterThan(10);
    for (const text of [...audit.map((r) => r.text), ...logs])
      expect(text).not.toContain(MARK);
  });

  test("a_failed_audit_write_stops_the_enqueue", async () => {
    await sql`alter table app.audit_log add constraint no_queue check (action <> 'computer_command.queued') not valid`.execute(
      db.kysely,
    );
    try {
      expect((await send()).status).toBe(500);
      expect(await rows()).toEqual([]);
    } finally {
      await sql`alter table app.audit_log drop constraint no_queue`.execute(
        db.kysely,
      );
    }
  });

  // Revocation

  test("removing_or_disconnecting_a_device_expires_its_pending_commands_as_source_and_as_target", async () => {
    for (const cut of ["remove", "disconnect"]) {
      for (const role of ["source", "target"]) {
        const [from, to, by] = [
          await seedComputer({ deps, app }, me),
          await seedComputer({ deps, app }, me),
          await seedComputer({ deps, app }, me),
        ];
        await share(to, [from.id, by.id]);
        await poll(to);
        const { id } = (await send(shell(), { from, to: to.id })).body;
        const kept = (await send(shell(), { from: by, to: to.id })).body.id;
        const gone = role === "source" ? from : to;
        const r = await (cut === "remove"
          ? call("DELETE", `/v1/remote-devices/${gone.id}`, by.session)
          : call(
              "POST",
              `/v1/remote-devices/${gone.id}/disconnect`,
              by.session,
            ));
        expect(r.status).toBe(200);
        expect([cut, role, await row(id)]).toMatchObject([
          cut,
          role,
          { status: "expired", call_json: null },
        ]);
        expect((await row(kept))?.status).toBe(
          role === "source" ? "pending" : "expired",
        );
      }
    }
  });

  test("a_source_cut_off_while_it_waits_gets_no_output", async () => {
    for (const cut of ["disconnect", "remove"]) {
      const from = await seedComputer({ deps, app }, me);
      await share(target, [from.id]);
      const { id } = (await send(shell(), { from })).body;
      await take(id);
      const waiting = ask(id, 20_000, from);
      await new Promise((r) => setTimeout(r, 200));
      await (cut === "remove"
        ? call("DELETE", `/v1/remote-devices/${from.id}`, target.session)
        : call(
            "POST",
            `/v1/remote-devices/${from.id}/disconnect`,
            target.session,
          ));
      expect((await finish(id)).status).toBe(200);
      expect([cut, await waiting]).toEqual([cut, unknownCommand]);
    }
  });

  test("a_removed_mac_back_under_a_new_id_reaches_nothing", async () => {
    await call("DELETE", `/v1/remote-devices/${source.id}`, target.session);
    const back = await ensureComputer(
      deps,
      { userId: me, runnerRef: source.runnerRef },
      {
        label: "Back",
        platform: "darwin",
        appVersion: "0.18.82",
        sessionId: (await sessionRow(db, source.session)).id,
        machineKey: source.machineKey,
      },
    );
    expect(back.id).not.toBe(source.id);
    const runner = fakeRunner(app, source.session);
    await runner.mint({ runnerId: source.runnerRef });
    const from = { ...source, id: back.id, bearer: runner.token };
    expect((await send(shell(), { from })).body).toMatchObject({
      state: "refused",
      code: "source_not_allowed",
    });
    // Until the owner allows the new id.
    await share(target, [back.id]);
    expect((await send(shell(), { from })).body.state).toBe("running");
  });

  test("a_claimed_command_survives_removal_until_it_completes_or_times_out", async () => {
    const id = await running();
    await call("DELETE", `/v1/remote-devices/${source.id}`, target.session);
    expect((await row(id))?.status).toBe("claimed");
    expect((await finish(id)).status).toBe(200);

    const again = await seedComputer({ deps, app }, me);
    await share(target, [again.id]);
    const late = (await send(shell("ls", 5_000), { from: again })).body.id;
    await take(late);
    await call("DELETE", `/v1/remote-devices/${target.id}`, again.session);
    expect((await ask(late, 0, again)).body.state).toBe("running");
    clock.advance(35_000 + LATE_GRACE_MS);
    await sweepCommands(deps);
    expect((await ask(late, 0, again)).body.state).toBe("unknown");
  });

  // Waiting

  test("a_poll_that_is_waiting_returns_when_a_command_is_queued", async () => {
    const waiting = poll(target, 25_000);
    const started = performance.now();
    // Long enough for the poll to have read an empty list.
    await new Promise((r) => setTimeout(r, 200));
    const { id } = (await send()).body;
    expect((await waiting).body.items).toMatchObject([{ id }]);
    expect(performance.now() - started).toBeLessThan(4_000);
  });

  test("a_follow_that_is_waiting_returns_when_the_command_completes", async () => {
    const held = send(shell(), { waitMs: 20_000 });
    const { items } = (await poll(target, 25_000)).body;
    const id = items[0].id;
    await take(id);
    const waiting = ask(id, 20_000);
    const started = performance.now();
    await new Promise((r) => setTimeout(r, 200));
    await finish(id);
    const states = [(await held).body, (await waiting).body].map(
      (e: ComputerExecution) => e.state,
    );
    // The output goes to one of them.
    expect(states.sort()).toEqual(["done", "unknown"]);
    expect(performance.now() - started).toBeLessThan(4_000);
  });

  test("a_poll_started_after_the_enqueue_lists_it", async () => {
    const { id } = (await send()).body;
    expect((await poll(target, 25_000)).body.items).toMatchObject([{ id }]);
  });

  test("a_poll_lists_waiting_commands_oldest_first", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await send()).body.id);
      clock.advance(1);
    }
    const { items } = (await poll()).body;
    expect(items.map((c: { id: string }) => c.id)).toEqual(ids);
  });
});

forEachPostgresPair("computer queue on PostgreSQL", ({ a, b, config }) => {
  const me = "u-queue-1";
  let on: (i: number) => ServerDeps;
  let source: ComputerCaller;
  let target: ComputerCaller;

  beforeEach(async () => {
    const pools = [a, b].map((db) => makeTestDeps({ db, config }));
    on = (i) => pools[i % 2] as ServerDeps;
    await seedUser(a, me);
    const mac = async (runnerRef: string): Promise<ComputerCaller> => ({
      runnerId: randomUUID(),
      runnerRef,
      sessionId: "s",
      userId: me,
      capabilities: [],
      tokenSha256: Buffer.alloc(32),
      heldOnly: false,
      computer: await ensureComputer(
        on(0),
        { userId: me, runnerRef },
        {
          label: runnerRef,
          platform: "darwin",
          appVersion: "0.18.82",
          sessionId: randomUUID(),
        },
      ),
    });
    source = await mac("desktop-source");
    target = await mac("desktop-target");
    await a.kysely
      .updateTable("app.computers")
      .set({ last_poll_at: new Date(), access_choice: "allow" })
      .execute();
    for (const [t, s] of [
      [target, source],
      [source, target],
    ] as const)
      await a.kysely
        .insertInto("app.computer_grants")
        .values({
          user_id: me,
          target_id: t.computer.id,
          source_id: s.computer.id,
          folders: [FOLDER],
          writable_folders: [],
          reported_at: new Date(),
        })
        .execute();
  });

  const send = async (i = 0, from = source, to = target) => {
    const e = await enqueue(on(i), from, to.computer.id, {
      call: shell(),
      waitMs: 0,
    });
    if (e.state !== "running") throw new Error(e.state);
    return e.id;
  };
  const finished = () =>
    a.kysely
      .selectFrom("app.audit_log")
      .select("after")
      .where("action", "=", "computer_command.finished")
      .execute();
  const outcomes = async (runs: Promise<unknown>[]) => {
    const settled = await Promise.allSettled(runs);
    const refused = settled.flatMap((s) =>
      s.status === "rejected" ? [s.reason] : [],
    );
    for (const e of refused)
      expect(e).toMatchObject({ status: 409, code: "command_claimed" });
    return settled.length - refused.length;
  };

  test("twenty_claims_from_two_pools_claim_once", async () => {
    const id = await send();
    const runs = Array.from({ length: 20 }, (_, i) => claim(on(i), target, id));
    expect(await outcomes(runs)).toBe(1);
    const row = await a.kysely
      .selectFrom("app.computer_commands")
      .select(["status", "call_json"])
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: "claimed", call_json: null });
  }, 20_000);

  test("two_completes_from_two_pools_complete_once", async () => {
    const id = await send();
    await claim(on(0), target, id);
    const runs = [0, 1].map((i) => complete(on(i), target, id, DONE));
    expect(await outcomes(runs)).toBe(1);
    expect(await finished()).toHaveLength(1);
  }, 20_000);

  test("two_computers_that_send_to_each_other_do_not_deadlock", async () => {
    for (let round = 0; round < 10; round++) {
      await Promise.all([send(0), send(1, target, source)]);
      await a.kysely.deleteFrom("app.computer_commands").execute();
    }
  }, 20_000);

  test("a_target_cut_off_during_the_enqueue_gets_nothing", async () => {
    for (const column of ["disconnected_at", "removed_at"] as const) {
      let sending: ReturnType<typeof enqueue> | undefined;
      await withTx(a, async (t) => {
        await t
          .updateTable("app.computers")
          .set({ [column]: new Date() })
          .where("id", "=", target.computer.id)
          .execute();
        sending = enqueue(on(1), source, target.computer.id, {
          call: shell(),
          waitMs: 0,
        });
        // Long enough for the enqueue to reach the row this transaction holds.
        await new Promise((r) => setTimeout(r, 300));
      });
      expect(await sending).toMatchObject({ state: "offline" });
      await a.kysely
        .updateTable("app.computers")
        .set({ [column]: null })
        .execute();
    }
    expect(
      await a.kysely.selectFrom("app.computer_commands").selectAll().execute(),
    ).toEqual([]);
  }, 20_000);

  test("sends_at_once_stay_within_the_pending_cap", async () => {
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        enqueue(on(i), source, target.computer.id, {
          call: shell(),
          waitMs: 0,
        }),
      ),
    );
    expect(answers.filter((e) => e.state === "running")).toHaveLength(
      PENDING_PER_TARGET,
    );
  }, 20_000);
});

// Last: once stopped, nothing waits again.
forEachServerEngine("computer queue as the server stops", ({ db, deps }) => {
  test("stopping_the_server_ends_held_polls_and_follows_at_once", async () => {
    const me = randomUUID();
    await seedUser(db, me);
    const on = {
      ...deps,
      config: { ...deps.config, desktopRunners: true, computers: true },
    };
    const app = createApp(on);
    const source = await seedComputer({ deps: on, app }, me);
    const target = await seedComputer({ deps: on, app }, me, {
      sharing: { folders: [FOLDER], sources: [source.id] },
    });
    const get = async (path: string, bearer: string) =>
      (await request(app, "GET", path, { host: PUBLIC, bearer })).json();
    const poll = () =>
      get("/v1/computer-runners/commands?waitMs=25000", target.bearer);
    await get("/v1/computer-runners/commands", target.bearer);
    const caller = {
      userId: me,
      computer: await computerOf(on, me, source.id),
    } as ComputerCaller;
    const queued = await enqueue(on, caller, target.id, {
      call: shell(),
      waitMs: 0,
    });
    if (queued.state !== "running") throw new Error(queued.state);
    const { id } = queued;
    await db.kysely
      .updateTable("app.computer_commands")
      .set({ status: "claimed", call_json: null, claimed_at: new Date() })
      .where("id", "=", id)
      .execute();
    const started = performance.now();
    const follow = get(
      `/v1/computer-sources/commands/${id}?waitMs=20000`,
      source.bearer,
    );
    const other = get(
      "/v1/computer-runners/commands?waitMs=25000",
      source.bearer,
    );
    await new Promise((r) => setTimeout(r, 200));
    stopWaiting();
    expect(await follow).toMatchObject({ state: "running", id });
    expect(await other).toEqual({ items: [] });
    // Its token was being checked as the server stopped.
    expect(await poll()).toEqual({ items: [] });
    expect(performance.now() - started).toBeLessThan(4_000);
  });
});
