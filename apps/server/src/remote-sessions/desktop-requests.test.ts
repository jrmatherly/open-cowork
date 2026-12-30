import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  accepts,
  type RemoteSessionAnswerInput,
  type RemoteSessionReadResult,
} from "@open-cowork/contract";
import { listAudit, sql } from "@open-cowork/core";
import {
  forEachPostgresPair,
  testWorkspacesConfig,
} from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { runnerHub } from "../desktop-runners/hub.js";
import {
  listRunners,
  revokeRunner,
  revokeRunnersOnAccessEnd,
} from "../desktop-runners/registry.js";
import { type RunnerCaller, runnerCaller } from "../desktop-runners/tokens.js";
import { createApp } from "../http/app.js";
import { fakeEngine } from "../testing/fake-engine.js";
import { fakeRunner, inventory } from "../testing/fake-runner.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import {
  createDesktopSessionRow,
  seedDesktopSession,
  seedUser,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { withUserLock } from "../workspaces/lock.js";
import { type Caller, DesktopSessions } from "./desktop.js";
import { newMessageId, newSessionId } from "./engine.js";
import { createLock } from "./row.js";
import { RemoteSessions } from "./service.js";
import type { RemoteSessionRow } from "./view.js";

const PENDING = "/v1/remote-session-requests/pending";
const req = (id: string, op: string) =>
  `/v1/remote-session-requests/${id}/${op}`;
const cmd = (id: string, op: string) =>
  `/v1/remote-session-commands/${id}/${op}`;
const TOOL: Caller = { source: "tool", desktopSessionId: null };
const PERMISSION: RemoteSessionAnswerInput = {
  kind: "permission",
  requestId: "per_1",
  decision: "once",
};
const QUESTION: RemoteSessionAnswerInput = {
  kind: "question",
  requestId: "q_1",
  answers: [["ANSWERMARK"]],
};
const transcript = (text: string): RemoteSessionReadResult => ({
  title: "Task",
  status: "idle",
  waitingFor: null,
  lastError: null,
  messageCount: 1,
  from: "end",
  messages: [
    {
      id: "m1",
      role: "assistant",
      createdAt: null,
      text,
      truncated: false,
      toolCalls: [],
      error: null,
    },
  ],
  nextCursor: null,
});
type Assignment = {
  requestId: string;
  action: string;
  input: Record<string, unknown>;
  commandId: string;
  sessionId: string;
  workspaceId: string;
  engine: null;
  expiresAt: number;
};
type Runner = ReturnType<typeof fakeRunner> & {
  id: string;
  sessionId: string;
};

forEachServerEngine("follow-ups on a computer", (ctx) => {
  const { db, config, deps, clock } = ctx;
  let logs: string[];
  let on: ServerDeps;
  let app: Hono<AppEnv>;
  let svc: RemoteSessions;
  let mac: Runner;
  let other: Runner;
  let phone: Caller;

  const connect = async (runnerId: string): Promise<Runner> => {
    const runner = fakeRunner(app, await createDesktopSessionRow(db, U1));
    await runner.mint({ runnerId });
    await runner.call("PUT", "/v1/session-runners/sessions", {
      access: "created",
      chosen: true,
    });
    await runner.call("PUT", "/v1/automation-runner/inventory", inventory());
    const row = (await listRunners(on, U1)).find(
      (r) => r.runner_ref === runnerId,
    );
    if (!row?.session_id) throw new Error("no runner");
    return Object.assign(runner, { id: row.id, sessionId: row.session_id });
  };
  const service = (opts: { requestWaitMs?: number } = {}) =>
    new RemoteSessions(
      { ...on, fetch: fakeEngine().fetch, workspaces: fakeWorkspaces() },
      opts,
    );

  beforeEach(async () => {
    logs = [];
    on = {
      ...deps,
      config: {
        ...config,
        workspaces: testWorkspacesConfig,
        desktopRunners: true,
      },
      models: {
        offeredModels: async () => ["m1"],
      } as unknown as ServerDeps["models"],
      log: (l) => logs.push(l),
    };
    svc = service();
    on.remoteSessions = svc;
    app = createApp(on);
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    mac = await connect("desktop-runner-1");
    other = await connect("desktop-runner-2");
    phone = {
      source: "app",
      desktopSessionId: await seedDesktopSession(db, U1),
    };
  });

  const row = async (id: string) =>
    (await svc.owned(U1, id)) as RemoteSessionRow;
  const queued = async () => {
    const r = await svc.create(U1, { prompt: "go", computerId: mac.id });
    if ("error" in r) throw new Error(r.error);
    return r;
  };
  const deliver = (id: string) =>
    mac.call("POST", cmd(id, "complete"), {
      status: "delivered",
      sessionId: "native_1",
      workspaceId: "ws_1",
    });
  const running = async () => {
    const { id } = await queued();
    await mac.call("POST", cmd(id, "claim"));
    expect((await deliver(id)).status).toBe(200);
    return row(id);
  };
  const report = async (id: string, body: object) =>
    mac.call("POST", cmd(id, "session"), { observedAt: clock.now(), ...body });
  const waitingFor = async (kind: "permission" | "question") => {
    const r = await running();
    await report(r.id, {
      status: "waiting",
      waitingFor: kind,
      pending:
        kind === "permission"
          ? { kind, requestId: "per_1", title: "bash", detail: "ls" }
          : {
              kind,
              requestId: "q_1",
              questions: [
                {
                  header: "H",
                  question: "Q",
                  options: [],
                  multiple: false,
                  custom: true,
                },
              ],
            },
    });
    return row(r.id);
  };
  const pending = async (runner = mac) =>
    (await (await runner.call("GET", PENDING)).json()) as {
      items: { kind: string; requestId: string }[];
    };
  /** The computer picks up the next request, as the desktop's poll does. */
  const take = async (): Promise<Assignment> => {
    for (let i = 0; i < 200; i++) {
      const body = await pending();
      expect(accepts.remoteSessionRequestPending(body)).toBe(true);
      const id = body.items[0]?.requestId;
      if (id !== undefined) {
        const claimed = (await (
          await mac.call("POST", req(id, "claim"))
        ).json()) as { assignment: Assignment };
        expect(accepts.remoteSessionRequestClaim(claimed)).toBe(true);
        return claimed.assignment;
      }
      await sleep(5);
    }
    throw new Error("no request reached the computer");
  };
  const done = (a: Assignment, result: object) =>
    mac.call("POST", req(a.requestId, "complete"), {
      status: "done",
      outcome: { action: a.action, result },
    });
  const requests = () =>
    db.kysely
      .selectFrom("app.remote_session_requests")
      .selectAll()
      .orderBy("created_at")
      .execute();
  const audits = async (action: string) =>
    listAudit(db, { limit: 50, action: `remote_session.${action}` });

  test("a_send_reaches_the_computer_and_its_result_comes_back", async () => {
    const r = await running();
    await report(r.id, { status: "idle" });
    const messageId = newMessageId();
    const call = svc.send(r, "and then?", messageId, undefined, {}, phone);
    await expect.poll(async () => (await pending()).items.length).toBe(1);
    const work = (await (
      await mac.call("GET", "/v1/automation-runner/work")
    ).json()) as { items: { kind: string }[] };
    expect(work.items.map((i) => i.kind)).toEqual(["remote_session_request"]);
    expect(accepts.runnerWork(work)).toBe(true);
    const a = await take();
    expect(a).toMatchObject({
      action: "send",
      input: { prompt: "and then?", messageId, model: null },
    });
    const ack = await done(a, { messageId, alreadyPresent: false });
    const body = await ack.json();
    expect(accepts.remoteSessionRequestAck(body)).toBe(true);
    expect(body).toEqual({ request: { id: a.requestId, status: "done" } });
    expect(await call).toEqual({ messageId, alreadyPresent: false });
    expect(await row(r.id)).toMatchObject({
      state: "running",
      last_message_id: messageId,
    });
    expect((await requests())[0]).toMatchObject({
      status: "done",
      input: null,
    });
    // The same message again never reaches the computer twice.
    expect(
      await svc.send(await row(r.id), "x", messageId, undefined, {}, phone),
    ).toEqual({ messageId, alreadyPresent: true });
  });

  test("the_request_assignment_is_what_the_desktop_parses", async () => {
    const r = await waitingFor("question");
    const calls: [Promise<unknown>, string][] = [
      [svc.read(r, 500, phone), "read"],
      [svc.send(r, "hi", newMessageId(), undefined, {}, phone), "send"],
      [svc.answer(r, QUESTION, phone), "answer"],
      [svc.stop(r, undefined, phone), "stop"],
    ];
    const seen = new Map<string, Assignment>();
    // `take` checks each against the client's own parser.
    for (const _ of calls) {
      const a = await take();
      seen.set(a.action, a);
      expect(a.engine).toBeNull();
      await mac.call("POST", req(a.requestId, "complete"), {
        status: "failed",
        error: { code: "nope", message: "No." },
      });
    }
    await Promise.all(calls.map(([p]) => p));
    expect([...seen.keys()].sort()).toEqual(["answer", "read", "send", "stop"]);
    expect(seen.get("read")?.input).toEqual({
      from: "end",
      cursor: null,
      limit: 100,
    });
    expect(seen.get("stop")?.input).toEqual({ messageId: null });
    expect(seen.get("answer")?.input).toEqual(QUESTION);
  });

  test("a_request_names_only_the_session_its_command_created", async () => {
    const r = await running();
    const call = svc.read(r, 10, phone);
    const a = await take();
    expect(a).toMatchObject({
      commandId: r.id,
      sessionId: "native_1",
      workspaceId: "ws_1",
      expiresAt: clock.now() + 30_000,
    });
    await done(a, transcript("x"));
    await call;
  });

  test("another_runner_cannot_see_claim_or_complete_it_and_it_is_claimed_once", async () => {
    const r = await running();
    const call = svc.read(r, 10, phone);
    await expect.poll(async () => (await pending()).items.length).toBe(1);
    const id = (await pending()).items[0]?.requestId as string;
    expect((await pending(other)).items).toEqual([]);
    const complete = { status: "failed", error: { code: "x", message: "y" } };
    const answers = async (runner: Runner, op: string, body?: object) => {
      const res = await runner.call("POST", req(id, op), body);
      return [res.status, ((await res.json()) as { error?: string }).error];
    };
    expect(await answers(other, "claim")).toEqual([404, "request_not_found"]);
    expect(await answers(mac, "complete", complete)).toEqual([
      409,
      "request_not_claimed",
    ]);
    await take();
    expect(await answers(mac, "claim")).toEqual([409, "request_claimed"]);
    expect(await answers(other, "complete", complete)).toEqual([
      404,
      "request_not_found",
    ]);
    expect((await answers(mac, "complete", complete))[0]).toBe(200);
    // A repeat answers what was stored.
    const again = await mac.call("POST", req(id, "complete"), {
      status: "done",
      outcome: { action: "read", result: transcript("x") },
    });
    expect(await again.json()).toEqual({ request: { id, status: "failed" } });
    expect(await call).toEqual({ error: "x", message: "y" });
  });

  test("a_result_for_another_action_is_refused", async () => {
    const r = await running();
    const call = svc.read(r, 10, phone);
    const a = await take();
    const wrong = await mac.call("POST", req(a.requestId, "complete"), {
      status: "done",
      outcome: { action: "stop", result: { stopped: true, reason: null } },
    });
    expect(wrong.status).toBe(400);
    await done(a, transcript("x"));
    expect(await call).toMatchObject({ messageCount: 1 });
    expect((await row(r.id)).state).toBe("running");
  });

  test("a_read_result_is_relayed_and_never_stored", async () => {
    const r = await running();
    const text = `READMARK${"x".repeat(250_000)}`;
    const call = svc.read(r, 10, phone);
    await done(await take(), transcript(text));
    const out = await call;
    expect(out).toEqual(transcript(text));
    expect(accepts.remoteSessionReadResult(transcript("READMARK"))).toBe(true);
    const stored = await Promise.all(
      [
        "app.remote_sessions",
        "app.remote_session_requests",
        "app.audit_log",
        "app.desktop_runners",
      ].map(async (t) =>
        JSON.stringify(
          (await sql`select * from ${sql.table(t)}`.execute(db.kysely)).rows,
        ),
      ),
    );
    expect(stored.join()).not.toContain("READMARK");
    expect(logs.join()).not.toContain("READMARK");
  });

  test("a_result_that_is_too_large_is_refused_and_its_failure_settles_the_call", async () => {
    const r = await running();
    const call = svc.read(r, 10, phone);
    const a = await take();
    expect((await done(a, transcript("x".repeat(300_000)))).status).toBe(400);
    await mac.call("POST", req(a.requestId, "complete"), {
      status: "failed",
      error: { code: "result_rejected", message: "Too large." },
    });
    expect(await call).toEqual({
      error: "result_rejected",
      message: "Too large.",
    });
  });

  test("a_read_result_cannot_pose_as_a_refusal", async () => {
    const r = await running();
    const call = svc.read(r, 10, phone);
    const a = await take();
    expect((await done(a, { ...transcript("x"), error: "e" })).status).toBe(
      400,
    );
    await done(a, transcript("x"));
    await call;
  });

  test("the_answer_tool_never_answers_a_permission_on_a_computer", async () => {
    const r = await waitingFor("permission");
    // A dismissal or an answer that names the permission is one too.
    for (const by of [TOOL, { ...phone, source: "tool" as const }, undefined])
      for (const a of [
        PERMISSION,
        { kind: "dismiss" as const, requestId: "per_1" },
        { ...QUESTION, requestId: "per_1" },
      ])
        expect(await svc.answer(r, a, by)).toMatchObject({
          error: "permission_needs_person",
        });
    expect(await requests()).toEqual([]);
    expect((await audits("answer")).filter((x) => x.targetId === r.id)).toEqual(
      [],
    );
  });

  test("the_tool_answers_a_question_and_a_dismissal", async () => {
    for (const a of [
      QUESTION,
      { kind: "dismiss" as const, requestId: "q_1" },
    ]) {
      const r = await waitingFor("question");
      const call = svc.answer(r, a, TOOL);
      const got = await take();
      expect(got.input).toEqual(a);
      await done(got, { requestId: "q_1", alreadyAnswered: false });
      expect(await call).toEqual({ requestId: "q_1", alreadyAnswered: false });
      expect(await row(r.id)).toMatchObject({
        state: "running",
        waiting_for: null,
        pending: null,
      });
    }
  });

  test("the_app_answers_a_permission_only_for_a_real_desktop_session", async () => {
    const r = await waitingFor("permission");
    expect(
      await svc.answer(r, PERMISSION, {
        source: "app",
        desktopSessionId: null,
      }),
    ).toMatchObject({ error: "permission_needs_person" });
    const call = svc.answer(r, PERMISSION, phone);
    await done(await take(), { requestId: "per_1", alreadyAnswered: false });
    expect(await call).toEqual({ requestId: "per_1", alreadyAnswered: false });
    const [line] = (await audits("answer")).filter((x) => x.targetId === r.id);
    expect(line?.after).toEqual({
      target: "desktop",
      runnerId: mac.id,
      source: "app",
      callerSession: phone.desktopSessionId,
      kind: "permission",
      requestId: "per_1",
    });
  });

  test("the_computer_a_task_runs_on_cannot_read_send_or_answer_it", async () => {
    const r = await waitingFor("permission");
    const own: Caller = { source: "app", desktopSessionId: mac.sessionId };
    for (const answer of [
      await svc.read(r, 10, own),
      await svc.send(r, "hi", newMessageId(), undefined, {}, own),
      await svc.answer(r, PERMISSION, own),
    ])
      expect(answer).toMatchObject({ error: "own_computer" });
    const call = svc.stop(r, undefined, own);
    await done(await take(), { stopped: true, reason: null });
    expect(await call).toEqual({ stopped: true, reason: null });
  });

  test("a_stop_ends_the_row_whichever_way_its_reports_arrive", async () => {
    const failure = {
      status: "error",
      error: { code: "execution_failed", message: "Step interrupted" },
    };
    const stopped = { state: "error", error_code: "interrupted" };
    const stop = async (r: RemoteSessionRow, before = async () => {}) => {
      const call = svc.stop(r, undefined, phone);
      const a = await take();
      await before();
      await done(a, { stopped: true, reason: null });
      expect(await call).toEqual({ stopped: true, reason: null });
      expect(await row(r.id)).toMatchObject(stopped);
    };
    const first = await running();
    const sentBefore = clock.now();
    clock.advance(1_000);
    await stop(first);
    // A report from before the stop doesn't reopen the task, and the stopped turn's own failure keeps it stopped.
    expect(
      (await report(first.id, { status: "running", observedAt: sentBefore }))
        .status,
    ).toBe(409);
    clock.advance(1_000);
    expect((await report(first.id, failure)).status).toBe(200);
    expect(await row(first.id)).toMatchObject(stopped);
    // The failure may also arrive before the stop is confirmed.
    const second = await running();
    await stop(second, async () => void (await report(second.id, failure)));
  });

  test("a_stop_that_finds_a_finished_or_another_turn_changes_nothing", async () => {
    const r = await running();
    const call = svc.stop(r, "msg_old", phone);
    const a = await take();
    expect(a.input).toEqual({ messageId: "msg_old" });
    await done(a, { stopped: false, reason: "different_turn" });
    expect(await call).toEqual({ stopped: false, reason: "different_turn" });
    expect((await row(r.id)).state).toBe("running");
    const late = svc.stop(r, undefined, phone);
    const b = await take();
    await report(r.id, { status: "idle" });
    await done(b, { stopped: true, reason: null });
    await late;
    expect((await row(r.id)).state).toBe("idle");
    // Nothing runs, so the computer isn't asked.
    expect(await svc.stop(r, undefined, phone)).toEqual({
      stopped: true,
      reason: null,
    });
    expect((await pending()).items).toEqual([]);
  });

  test("a_stop_that_finds_nothing_running_ends_the_task", async () => {
    const r = await running();
    const stop = async (stopped: boolean) => {
      const call = svc.stop(r, undefined, phone);
      await done(await take(), { stopped, reason: null });
      expect(await call).toEqual({ stopped: true, reason: null });
      expect(await row(r.id)).toMatchObject({
        state: "error",
        error_code: "interrupted",
      });
    };
    await stop(true);
    // Stopped before its first reply, the client reports it as running.
    clock.advance(1_000);
    await report(r.id, { status: "running" });
    expect((await row(r.id)).state).toBe("running");
    await stop(false);
  });

  test("a_second_stop_nobody_answers_does_not_claim_the_task_stopped", async () => {
    const r = await running();
    const quick = service({ requestWaitMs: 20 });
    for (let i = 0; i < 2; i++)
      expect(await quick.stop(r, undefined, phone)).toMatchObject({
        error: "desktop_unreachable",
      });
  });

  test("a_stop_follows_a_message_still_on_its_way_to_a_finished_task", async () => {
    const r = await running();
    await report(r.id, { status: "idle" });
    const messageId = newMessageId();
    const send = svc.send(r, "more", messageId, undefined, {}, phone);
    const first = await take();
    const stop = svc.stop(r, undefined, phone);
    await done(first, { messageId, alreadyPresent: false });
    await send;
    const second = await take();
    expect(second.action).toBe("stop");
    await done(second, { stopped: true, reason: null });
    expect(await stop).toEqual({ stopped: true, reason: null });
    expect((await row(r.id)).error_code).toBe("interrupted");
    // Nor does it claim success when nobody answers it.
    await report(r.id, { status: "idle" });
    void svc.send(r, "again", newMessageId(), undefined, {}, phone);
    await take();
    expect(
      await service({ requestWaitMs: 20 }).stop(r, undefined, phone),
    ).toMatchObject({ error: "desktop_unreachable" });
  });

  test("a_stop_after_a_slow_start_timed_out_still_stops_the_late_task", async () => {
    const r = await queued();
    await mac.call("POST", cmd(r.id, "claim"));
    clock.advance(10 * 60_000);
    await svc.desktop.pass();
    expect((await row(r.id)).error_code).toBe("desktop_timeout");
    await svc.stop(r, undefined, phone);
    expect((await row(r.id)).error_code).toBe("interrupted");
    await deliver(r.id);
    expect((await take()).action).toBe("stop");
  });

  test("a_stop_the_computer_can_no_longer_take_frees_the_slot", async () => {
    for (const code of [
      "remote_access_off",
      "unknown_receipt",
      "command_session_retired",
    ]) {
      const r = await running();
      const call = svc.stop(r, undefined, phone);
      const a = await take();
      await mac.call("POST", req(a.requestId, "complete"), {
        status: "failed",
        error: { code, message: "No." },
      });
      expect(await call).toEqual({ error: code, message: "No." });
      const after = await row(r.id);
      expect(after.error_code).toBe("desktop_unreachable");
      expect(after.error_message).toContain("may still be running there");
      clock.advance(61_000);
    }
    const r = await running();
    const call = svc.stop(r, undefined, phone);
    const a = await take();
    await mac.call("POST", req(a.requestId, "complete"), {
      status: "failed",
      error: { code: "local_runtime_unreachable", message: "No." },
    });
    await call;
    expect((await row(r.id)).state).toBe("running");
  });

  test("a_permission_reported_since_the_row_was_read_is_still_a_persons", async () => {
    const r = await running();
    await report(r.id, {
      status: "waiting",
      waitingFor: "permission",
      pending: {
        kind: "permission",
        requestId: "per_1",
        title: "bash",
        detail: "ls",
      },
    });
    expect(
      await svc.answer(r, { kind: "dismiss", requestId: "per_1" }, TOOL),
    ).toMatchObject({ error: "permission_needs_person" });
  });

  test("a_request_nobody_claims_times_out_as_pending", async () => {
    const r = await running();
    const quick = service({ requestWaitMs: 30 });
    expect(
      await quick.send(r, "PROMPTMARK", newMessageId(), undefined, {}, phone),
    ).toEqual({
      error: "desktop_request_pending",
      message:
        "That computer hasn't confirmed yet. Check the task before sending it again.",
    });
    clock.advance(30_000);
    expect((await pending()).items).toEqual([]);
    const [q] = await requests();
    expect((await mac.call("POST", req(q?.id ?? "", "claim"))).status).toBe(
      409,
    );
    await svc.desktop.pass();
    expect((await requests())[0]).toMatchObject({
      status: "expired",
      input: null,
    });
    // Not the clock: the sign-ins the other tests use would expire.
    await db.kysely
      .updateTable("app.remote_session_requests")
      .set({ created_at: new Date(clock.now() - 24 * 3_600_000) })
      .execute();
    await svc.desktop.pass();
    expect(await requests()).toEqual([]);
  });

  test("a_claimed_request_that_expired_still_takes_its_outcome", async () => {
    const r = await running();
    const call = service({ requestWaitMs: 60 }).stop(r, undefined, phone);
    const a = await take();
    expect(await call).toMatchObject({ error: "desktop_unreachable" });
    clock.advance(89_999);
    await svc.desktop.pass();
    expect((await requests())[0]?.status).toBe("claimed");
    clock.advance(1);
    await svc.desktop.pass();
    expect((await requests())[0]).toMatchObject({
      status: "expired",
      input: null,
    });
    expect((await done(a, { stopped: true, reason: null })).status).toBe(200);
    expect((await row(r.id)).error_code).toBe("interrupted");
  });

  test("a_stop_nobody_claims_ends_the_row_and_a_later_report_moves_it_again", async () => {
    const r = await running();
    const quick = service({ requestWaitMs: 30 });
    const message =
      "That computer didn't answer, so the task may still be running there. It no longer counts toward your limit.";
    expect(await quick.stop(r, undefined, phone)).toEqual({
      error: "desktop_unreachable",
      message,
    });
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "desktop_unreachable",
      error_message: message,
    });
    clock.advance(31_000);
    // It may still run there, so a second stop goes to the computer.
    const again = svc.stop(r, undefined, phone);
    const a = await take();
    await report(r.id, { status: "running" });
    expect((await row(r.id)).state).toBe("running");
    await done(a, { stopped: true, reason: null });
    await again;
    expect((await row(r.id)).error_code).toBe("interrupted");
  });

  test("a_stop_before_delivery_ends_the_row_without_a_request", async () => {
    const r = await queued();
    for (const refused of [
      await svc.read(r, 10, phone),
      await svc.send(r, "hi", newMessageId(), undefined, {}, phone),
      await svc.answer(r, QUESTION, phone),
    ])
      expect(refused).toMatchObject({ error: "session_starting" });
    expect(await svc.stop(r, undefined, phone)).toEqual({
      stopped: true,
      reason: null,
    });
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      queued_text: null,
    });
    expect(await requests()).toEqual([]);
    expect((await mac.call("POST", cmd(r.id, "claim"))).status).toBe(409);
    expect((await audits("stop")).some((x) => x.targetId === r.id)).toBe(true);
    // Never started, so there is nothing to read; the answer says how it ended.
    expect(await svc.read(r, 10, phone)).toEqual({
      error: "interrupted",
      message: "Stopped.",
    });
  });

  test("a_task_stopped_while_it_was_starting_is_stopped_once_it_has", async () => {
    const r = await queued();
    await mac.call("POST", cmd(r.id, "claim"));
    await svc.stop(r, undefined, phone);
    expect((await deliver(r.id)).status).toBe(200);
    const a = await take();
    expect(a).toMatchObject({
      action: "stop",
      sessionId: "native_1",
      input: { messageId: null },
    });
    await done(a, { stopped: true, reason: null });
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
    });
  });

  test("a_task_stopped_while_it_was_starting_stays_stopped_when_the_start_fails", async () => {
    const r = await queued();
    await mac.call("POST", cmd(r.id, "claim"));
    await svc.stop(r, undefined, phone);
    const failed = await mac.call("POST", cmd(r.id, "complete"), {
      status: "failed",
      error: { code: "boom", message: "it broke" },
    });
    expect(await failed.json()).toMatchObject({
      command: { status: "failed" },
    });
    expect(await row(r.id)).toMatchObject({
      error_code: "interrupted",
      error_message: "Stopped.",
    });
  });

  test("send_stop_and_answer_are_audited_with_hash_and_source_and_a_read_is_not", async () => {
    const r = await waitingFor("question");
    const prompt = "PROMPTMARK";
    const quick = service({ requestWaitMs: 20 });
    await quick.send(r, prompt, newMessageId(), undefined, {}, phone);
    await quick.answer(r, QUESTION, TOOL);
    await quick.read(r, 10, phone);
    await quick.stop(r, undefined, phone);
    const mine = (await listAudit(db, { limit: 500 })).filter(
      (x) => x.targetId === r.id && x.action !== "remote_session.create",
    );
    const base = {
      target: "desktop",
      runnerId: mac.id,
      source: "app",
      callerSession: phone.desktopSessionId,
    };
    expect(Object.fromEntries(mine.map((x) => [x.action, x.after]))).toEqual({
      "remote_session.send": {
        ...base,
        promptSha256: createHash("sha256").update(prompt).digest("hex"),
        promptBytes: 10,
      },
      "remote_session.answer": {
        ...base,
        source: "tool",
        callerSession: null,
        kind: "question",
        requestId: "q_1",
      },
      "remote_session.stop": base,
    });
    const said = JSON.stringify([mine, logs]);
    expect(said).not.toContain("PROMPTMARK");
    expect(said).not.toContain("ANSWERMARK");
  });

  test("the_61st_follow_up_in_a_minute_is_refused", async () => {
    const r = await running();
    const quick = service({ requestWaitMs: 1 });
    for (let i = 0; i < 60; i++) {
      expect(await quick.read(r, 1, phone)).toMatchObject({
        error: "desktop_request_pending",
      });
      if (i % 5 === 4)
        await db.kysely.deleteFrom("app.remote_session_requests").execute();
    }
    expect(await quick.read(r, 1, phone)).toMatchObject({
      error: "rate_limited",
    });
  });

  test("a_stop_is_never_refused_for_what_else_was_asked", async () => {
    const r = await running();
    const quick = service({ requestWaitMs: 1 });
    for (let i = 0; i < 60; i++) {
      await quick.read(r, 1, phone);
      if (i % 5 === 4 && i < 59)
        await db.kysely.deleteFrom("app.remote_session_requests").execute();
    }
    expect(await quick.read(r, 1, phone)).toMatchObject({
      error: "rate_limited",
    });
    // Five reads still wait for the computer, too.
    expect(await requests()).toHaveLength(5);
    await quick.stop(r, undefined, phone);
    expect((await requests()).map((q) => q.action)).toContain("stop");
  });

  test("the_61st_stop_of_one_task_in_a_minute_is_refused_and_another_task_can_still_be_stopped", async () => {
    const [r, second] = [await running(), await running()];
    const quick = service({ requestWaitMs: 1 });
    for (let i = 0; i < 60; i++)
      expect(await quick.stop(r, undefined, phone)).toMatchObject({
        error: "desktop_unreachable",
      });
    expect(await quick.stop(r, undefined, phone)).toMatchObject({
      error: "rate_limited",
    });
    expect(await quick.stop(second, undefined, phone)).toMatchObject({
      error: "desktop_unreachable",
    });
  });

  test("a_request_nobody_answers_or_that_fails_leaves_a_log_line_without_the_computers_words", async () => {
    const r = await running();
    await service({ requestWaitMs: 1 }).read(r, 1, phone);
    expect(logs).toContain(`remote-sessions: desktop read ${r.id} timeout`);
    await db.kysely.deleteFrom("app.remote_session_requests").execute();
    const call = svc.read(r, 1, phone);
    const a = await take();
    await mac.call("POST", req(a.requestId, "complete"), {
      status: "failed",
      error: { code: "CODEMARK", message: "TEXTMARK" },
    });
    await call;
    expect(logs).toContain(`remote-sessions: desktop read ${r.id} failed`);
    const { id } = await queued();
    await mac.call("POST", cmd(id, "claim"));
    await mac.call("POST", cmd(id, "complete"), {
      status: "failed",
      error: { code: "CODEMARK", message: "TEXTMARK" },
    });
    expect(logs).toContain(`remote-sessions: desktop create ${id} failed`);
    expect(logs.join()).not.toMatch(/CODEMARK|TEXTMARK/);
  });

  test("a_request_of_a_task_whose_access_ended_is_not_handed_out_and_its_result_changes_nothing", async () => {
    const r = await running();
    void svc.send(r, "more", newMessageId(), undefined, {}, phone);
    const claimed = await take();
    void svc.read(r, 1, phone);
    await expect.poll(async () => (await pending()).items.length).toBe(1);
    const waiting = (await pending()).items[0]?.requestId ?? "";
    await svc.endOnAccessEnd(U1);
    expect((await pending()).items).toEqual([]);
    expect((await mac.call("POST", req(waiting, "claim"))).status).toBe(409);
    await done(claimed, { messageId: "msg_1", alreadyPresent: false });
    expect((await row(r.id)).error_code).toBe("revoked");
  });

  test("the_sixth_unclaimed_item_is_refused", async () => {
    const r = await running();
    await queued();
    const quick = service({ requestWaitMs: 1 });
    for (let i = 0; i < 4; i++) await quick.read(r, 1, phone);
    expect(await quick.read(r, 1, phone)).toMatchObject({
      error: "desktop_busy",
    });
    expect(await requests()).toHaveLength(4);
  });

  test("a_failed_completion_is_an_error_result_in_the_computers_words_clipped", async () => {
    const r = await running();
    const call = svc.read(r, 10, phone);
    const a = await take();
    await mac.call("POST", req(a.requestId, "complete"), {
      status: "failed",
      error: { code: "c".repeat(100), message: `\0${"m".repeat(5_000)}` },
    });
    expect(await call).toEqual({
      error: "c".repeat(60),
      message: "m".repeat(1_999),
    });
    expect((await row(r.id)).state).toBe("running");
  });

  test("a_revoked_runner_ends_the_call_at_once_and_the_task_with_the_next", async () => {
    const r = await running();
    const gone = {
      error: "unknown_session",
      message: "That computer was disconnected from your account.",
    };
    const call = svc.read(r, 10, phone);
    await expect.poll(async () => (await requests()).length).toBe(1);
    const started = Date.now();
    await revokeRunner(on, mac.id, "device_removed");
    expect(await call).toEqual(gone);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await svc.stop(r, undefined, phone)).toEqual(gone);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "revoked",
      error_message: gone.message,
    });
  });

  test("a_runner_revoked_just_before_the_call_waits_ends_it_at_once", async () => {
    const r = await running();
    let call: Promise<unknown> | undefined;
    // The call has checked its runner and waits for the member's lock.
    await withUserLock(createLock(U1), async () => {
      call = svc.read(r, 10, phone);
      await sleep(100);
      await revokeRunner(on, mac.id, "device_removed");
    });
    expect(await Promise.race([call, sleep(1_000, "still waiting")])).toEqual({
      error: "unknown_session",
      message: "That computer was disconnected from your account.",
    });
  });

  test("a_call_cut_off_by_a_restart_does_not_say_the_computer_is_gone", async () => {
    const r = await running();
    vi.spyOn(runnerHub, "waitFor").mockResolvedValueOnce("stopping");
    expect(await svc.stop(r, undefined, phone)).toMatchObject({
      error: "desktop_request_pending",
    });
    // The computer can still take the stop once the server is back.
    expect((await row(r.id)).state).toBe("running");
    expect((await take()).action).toBe("stop");
  });

  test("the_stream_announces_tasks_and_follow_ups", async () => {
    const stream = await mac.events();
    const { id } = await queued();
    expect(await stream.next()).toContain("remote_session_work_available");
    await mac.call("POST", cmd(id, "claim"));
    // Stopped while it starts there: the stop is queued as it is delivered, and lives 30 s, less than the poll.
    await svc.stop(await row(id), undefined, phone);
    await deliver(id);
    expect(await stream.next()).toContain("remote_session_work_available");
    expect((await take()).action).toBe("stop");
    await stream.cancel();
  });

  test("a_new_stream_announces_work_that_already_waits", async () => {
    const idle = await mac.events();
    expect(await idle.next(50)).toBe("silent");
    await idle.cancel();
    await queued();
    const stream = await mac.events();
    expect(await stream.next()).toContain("remote_session_work_available");
    await stream.cancel();
  });

  test("a_stream_that_fails_to_open_ends_and_logs_only_the_errors_name", async () => {
    vi.spyOn(svc.desktop, "work").mockRejectedValueOnce(new Error("DBTEXT"));
    const stream = await mac.events();
    expect(await stream.next()).toBeNull();
    expect(logs).toContain("error: desktop-runners events Error");
    expect(logs.join("\n")).not.toContain("DBTEXT");
  });

  test("open_tasks_of_a_revoked_runner_end_revoked", async () => {
    const [started, waiting] = [await running(), await queued()];
    const kept = await svc.create(U1, { prompt: "go", computerId: other.id });
    if ("error" in kept) throw new Error(kept.error);
    await svc.pass();
    expect((await row(started.id)).state).toBe("running");
    await revokeRunner(on, mac.id, "session_ended");
    await svc.pass();
    for (const { id, version } of [started, waiting])
      expect(await row(id)).toMatchObject({
        state: "error",
        error_code: "revoked",
        error_message: "That computer was disconnected from your account.",
        queued_text: null,
        version: version + 1,
      });
    expect((await row(kept.id)).state).toBe("starting");
  });

  test("access_end_revokes_every_runner_of_the_member", async () => {
    const r = await running();
    await revokeRunnersOnAccessEnd(on)(U1);
    for (const runner of [mac, other])
      expect(
        (await runner.call("GET", "/v1/automation-runner/work")).status,
      ).toBe(401);
    await svc.pass();
    expect((await row(r.id)).error_code).toBe("revoked");
  });

  test("after_revocation_progress_answers_command_session_retired", async () => {
    const r = await running();
    const caller = await runnerCaller(on, mac.token);
    if (caller === null) throw new Error("no caller");
    await revokeRunner(on, mac.id, "device_removed");
    await svc.pass();
    // A report that passed the token check just before.
    await expect(
      svc.desktop.reportProgress(caller, r.id, {
        status: "running",
        observedAt: clock.now(),
      }),
    ).rejects.toMatchObject({ status: 409, code: "command_session_retired" });
  });

  test("a_task_that_ended_with_a_disconnect_asks_its_computer_nothing", async () => {
    const r = await running();
    // The switch went off, a follow-up ended the task, and the switch came back on.
    on.config = { ...on.config, desktopRunners: false };
    await service().read(r, 10, phone);
    on.config = { ...on.config, desktopRunners: true };
    expect((await row(r.id)).error_code).toBe("revoked");
    expect(
      await service({ requestWaitMs: 20 }).send(
        r,
        "hi",
        newMessageId(),
        undefined,
        {},
        phone,
      ),
    ).toMatchObject({ error: "unknown_session" });
    expect(await requests()).toEqual([]);
  });

  test("request_routes_answer_nothing_without_remote_sessions", async () => {
    app = createApp({ ...on, remoteSessions: undefined });
    mac = await connect("desktop-runner-3");
    expect(await pending()).toEqual({ items: [] });
    for (const op of ["claim", "complete"]) {
      const r = await mac.call("POST", req("req_x", op), {});
      expect([r.status, await r.json()]).toEqual([
        404,
        { error: "request_not_found" },
      ]);
    }
  });
});

test("the_hub_settles_a_wait_once_and_closing_a_runner_ends_only_its_own", async () => {
  const failed = {
    status: "failed" as const,
    error: { code: "x", message: "y" },
  };
  const a = runnerHub.waitFor("r1", "a", 1_000);
  const b = runnerHub.waitFor("r1", "b", 1_000);
  const c = runnerHub.waitFor("r2", "c", 20);
  runnerHub.settle("a", failed);
  runnerHub.settle("a", failed);
  runnerHub.settle("nobody", failed);
  runnerHub.close("r1");
  expect(await Promise.all([a, b, c])).toEqual([failed, "closed", "timeout"]);
});

forEachPostgresPair("request claims on PostgreSQL", ({ a, b, config }) => {
  test("two_claims_of_a_request_at_once_give_one_assignment", async () => {
    await seedUser(a, U1);
    const { id: runnerId } = await a.kysely
      .insertInto("app.desktop_runners")
      .values({
        user_id: U1,
        runner_ref: "desktop-runner-1",
        capabilities: [],
        platform: "darwin",
        app_version: "0.18.82",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const runner: RunnerCaller = {
      runnerId,
      runnerRef: "desktop-runner-1",
      sessionId: randomUUID(),
      userId: U1,
      capabilities: [],
      tokenSha256: Buffer.alloc(32),
      heldOnly: false,
    };
    const session = newSessionId();
    await a.kysely
      .insertInto("app.remote_sessions")
      .values({
        id: session,
        user_id: U1,
        title: "t",
        state: "running",
        target: "desktop",
        runner_id: runnerId,
        desktop_session_id: "native_1",
        desktop_workspace_id: "ws_1",
      })
      .execute();
    const both = [a, b].map(
      (db) => new DesktopSessions(makeTestDeps({ db, config })),
    );
    for (let i = 0; i < 10; i++) {
      const id = `req_${String(i).repeat(32)}`;
      await a.kysely
        .insertInto("app.remote_session_requests")
        .values({
          id,
          session_id: session,
          action: "stop",
          input: JSON.stringify({ messageId: null }),
          status: "queued",
          created_at: new Date(),
          expires_at: new Date(Date.now() + 30_000),
        })
        .execute();
      const got = await Promise.allSettled(
        both.map((d) => d.claimRequest(runner, id)),
      );
      expect(got.map((g) => g.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(got.find((g) => g.status === "rejected")).toMatchObject({
        reason: { status: 409, code: "request_claimed" },
      });
    }
  });
});
