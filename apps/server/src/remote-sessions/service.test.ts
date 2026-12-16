import { accepts } from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test, vi } from "vitest";
import { fakeEngine, seedWorkspace } from "../testing/fake-engine.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import type { EngineField, EngineMessage } from "./engine.js";
import { newMessageId, newSessionId } from "./engine.js";
import { RemoteSessions } from "./service.js";
import type { EnginePending, RemoteSessionRow } from "./view.js";

const SLUG = "0123456789";
const LIMIT =
  "You already have 5 cloud tasks running. Stop one or wait for one to finish.";

forEachServerEngine("remote-session actions", ({ db, config, deps, clock }) => {
  let fake: ReturnType<typeof fakeEngine>;
  let ws: ReturnType<typeof fakeWorkspaces>;
  let logs: string[];
  /** Bodies of every request, in order, as `METHOD /path body`. */
  let bodies: string[];
  /** When set, a session create waits for it. */
  let createGate: Promise<void> | undefined;
  let svc: RemoteSessions;

  const pod = () => fake.pod(SLUG);
  const prompts = () => fake.calls.filter((c) => c.endsWith("/prompt"));
  const row = async (id: string) =>
    (await svc.owned(U1, id)) as RemoteSessionRow;
  const open = async (
    over: Partial<Omit<RemoteSessionRow, "pending">> & {
      pending?: EnginePending[];
    } = {},
  ): Promise<RemoteSessionRow> => {
    const id = newSessionId();
    const { pending, ...rest } = over;
    await db.kysely
      .insertInto("app.remote_sessions")
      .values({
        id,
        user_id: U1,
        title: "Task",
        state: "running",
        engine_created: true,
        ...rest,
        ...(pending !== undefined && { pending: JSON.stringify(pending) }),
      })
      .execute();
    if ((over.engine_created ?? true) === true)
      pod().sessions.set(id, { title: "Task" });
    return row(id);
  };

  beforeEach(async () => {
    fake = fakeEngine();
    ws = fakeWorkspaces();
    logs = [];
    bodies = [];
    createGate = undefined;
    const cfg = { ...config, workspaces: testWorkspacesConfig };
    await db.kysely.deleteFrom("app.remote_sessions").execute();
    await db.kysely.deleteFrom("app.workspaces").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    await seedWorkspace(db, cfg, U1, SLUG);
    pod();
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      bodies.push(`${method} ${url.pathname} ${init?.body ?? ""}`);
      if (method === "POST" && url.pathname.endsWith("/api/session"))
        await createGate;
      return fake.fetch(input, init);
    }) as typeof fetch;
    svc = new RemoteSessions(
      {
        ...deps,
        config: cfg,
        fetch: fetchFn,
        log: (l) => logs.push(l),
        workspaces: ws,
      },
      { timeoutMs: 200 },
    );
  });

  test("create_answers_starting_and_queues_the_prompt", async () => {
    const r = (await svc.create(U1, {
      prompt: "Plan the week\nand the next",
    })) as RemoteSessionRow;
    expect(r).toMatchObject({
      user_id: U1,
      state: "starting",
      title: "Plan the week",
      engine_created: false,
      queued_text: "Plan the week\nand the next",
      error_code: null,
    });
    expect(r.id).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(r.queued_message_id).toMatch(/^msg_[0-9a-f]{32}$/);
    const audit = await db.kysely
      .selectFrom("app.audit_log")
      .select(["action", "actor_sub", "actor_kind"])
      .where("target_id", "=", r.id)
      .execute();
    expect(audit).toEqual([
      {
        action: "remote_session.create",
        actor_sub: U1,
        actor_kind: "user",
      },
    ]);
  });

  test("a blank title falls back to the prompt, then to Task, cut to 120", async () => {
    const a = (await svc.create(U1, {
      prompt: "  \nx",
      title: "  ",
    })) as RemoteSessionRow;
    expect(a.title).toBe("Task");
    const b = (await svc.create(U1, {
      prompt: "p",
      title: `  ${"t".repeat(200)}`,
    })) as RemoteSessionRow;
    expect(b.title).toBe("t".repeat(120));
  });

  test("a_sixth_open_session_is_refused", async () => {
    for (let i = 0; i < 5; i++) await svc.create(U1, { prompt: `p${i}` });
    expect(await svc.create(U1, { prompt: "sixth" })).toEqual({
      error: "session_limit",
      message: LIMIT,
    });
    expect(await svc.list(U1, 10)).toHaveLength(5);
  });

  test("two_creates_at_once_cannot_make_a_sixth", async () => {
    for (let i = 0; i < 4; i++) await svc.create(U1, { prompt: `p${i}` });
    const both = await Promise.all([
      svc.create(U1, { prompt: "a" }),
      svc.create(U1, { prompt: "b" }),
    ]);
    expect(both.filter((r) => "error" in r)).toHaveLength(1);
    expect(await svc.list(U1, 10)).toHaveLength(5);
  });

  test("create_returns_before_ensure_settles", async () => {
    const release = ws.holdEnsure();
    ws.set(U1, "full");
    const r = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
    expect(r.state).toBe("starting");
    expect(ws.calls).toContain(`ensure ${U1}`);
    expect((await row(r.id)).state).toBe("starting");
    release();
  });

  test("a_full_cluster_moves_the_row_to_error_when_ensure_settles", async () => {
    ws.set(U1, "full");
    const r = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
    await vi.waitFor(async () => expect((await row(r.id)).state).toBe("error"));
    expect(await row(r.id)).toMatchObject({
      error_code: "workspace_full",
      error_message:
        "All cloud computers are busy right now. Try again in a few minutes.",
      queued_text: null,
      queued_message_id: null,
      queued_at: null,
    });
  });

  test("an_ensure_that_throws_is_logged_and_leaves_the_row", async () => {
    const spy = vi.fn();
    process.on("unhandledRejection", spy);
    try {
      ws.ensureError = new TypeError("boom");
      const r = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
      await vi.waitFor(() =>
        expect(logs).toContain("remote-sessions: ensure TypeError"),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(spy).not.toHaveBeenCalled();
      expect(await row(r.id)).toMatchObject({
        state: "starting",
        queued_text: "p",
      });
    } finally {
      process.off("unhandledRejection", spy);
    }
  });

  test("send_is_idempotent_on_message_id", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle" });
    const m = newMessageId();
    expect(await svc.send(r, "hi", m)).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(await svc.send(await row(r.id), "hi", m)).toEqual({
      messageId: m,
      alreadyPresent: true,
    });
    expect(prompts()).toHaveLength(1);

    ws.set(U1, "suspended");
    const q = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
    expect(await svc.send(q, "p", q.queued_message_id as string)).toMatchObject(
      { alreadyPresent: true },
    );
    expect(prompts()).toHaveLength(1);
  });

  test("send_to_a_ready_pod_delivers_at_once_and_marks_work", async () => {
    ws.set(U1, "ready");
    const r = await open({
      state: "error",
      error_code: "interrupted",
      error_message: "Stopped.",
    });
    clock.advance(60_000);
    const m = newMessageId();
    await svc.send(r, "do it", m);
    expect(await row(r.id)).toMatchObject({
      state: "running",
      last_message_id: m,
      delivered_at: new Date(clock.now()),
      queued_text: null,
      error_code: null,
      error_message: null,
    });
    expect((await row(r.id)).version).toBeGreaterThan(r.version);
    expect(pod().messages.get(r.id)?.at(-1)).toMatchObject({
      id: m,
      text: "do it",
    });
    const w = await db.kysely
      .selectFrom("app.workspaces")
      .select("last_active_at")
      .where("user_id", "=", U1)
      .executeTakeFirstOrThrow();
    expect(w.last_active_at).toEqual(new Date(clock.now()));
  });

  test("send_to_a_sleeping_pod_queues_and_wakes", async () => {
    const r = await open({ state: "idle" });
    const m = newMessageId();
    expect(await svc.send(r, "wake", m)).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(await row(r.id)).toMatchObject({
      state: "starting",
      queued_text: "wake",
      queued_message_id: m,
    });
    expect(ws.calls).toContain(`ensure ${U1}`);
    expect(fake.calls).toEqual([]);
  });

  test("a_second_send_while_starting_is_session_starting", async () => {
    const r = await open({ state: "idle" });
    await svc.send(r, "one", newMessageId());
    expect(await svc.send(await row(r.id), "two", newMessageId())).toEqual({
      error: "session_starting",
      message: "Your cloud computer is still starting. Try again in a moment.",
      retryable: true,
    });
  });

  test("a_send_during_queue_delivery_is_session_starting", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle", engine_created: false });
    let release = () => {};
    createGate = new Promise((res) => {
      release = res;
    });
    const first = svc.send(r, "one", newMessageId());
    await vi.waitFor(async () =>
      expect((await row(r.id)).queued_text).toBe("one"),
    );
    expect(
      await svc.send(await row(r.id), "two", newMessageId()),
    ).toMatchObject({ error: "session_starting" });
    release();
    expect(await first).toMatchObject({ alreadyPresent: false });
    expect(fake.calls.filter((c) => c.endsWith("/api/session"))).toHaveLength(
      1,
    );
    expect(prompts()).toHaveLength(1);
  });

  test("stop_interrupts_and_shows_stopped", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "running" });
    pod().active.add(r.id);
    expect(await svc.stop(r)).toEqual({ stopped: true, reason: null });
    expect(fake.calls.at(-1)).toMatch(/\/interrupt$/);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      error_message: "Stopped.",
    });
  });

  test("stop_before_the_engine_session_exists_makes_no_engine_call", async () => {
    ws.set(U1, "ready");
    const r = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
    expect(await svc.stop(r)).toEqual({ stopped: true, reason: null });
    expect(fake.calls).toEqual([]);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      queued_text: null,
      queued_message_id: null,
      queued_at: null,
    });
  });

  test("a_send_after_that_stop_creates_the_session_then_prompts", async () => {
    ws.set(U1, "ready");
    const r = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
    await svc.stop(r);
    const m = newMessageId();
    expect(await svc.send(await row(r.id), "again", m)).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(fake.calls.map((c) => c.split("/").at(-1))).toEqual([
      "workspaces",
      "session",
      "prompt",
    ]);
    expect(await row(r.id)).toMatchObject({
      state: "running",
      engine_created: true,
      last_message_id: m,
    });
  });

  test("stop_does_not_wake_a_sleeping_pod", async () => {
    const r = await open({ state: "running" });
    expect(await svc.stop(r)).toEqual({ stopped: true, reason: null });
    expect(ws.calls).not.toContain(`ensure ${U1}`);
    expect(fake.calls).toEqual([]);
    expect((await row(r.id)).error_code).toBe("interrupted");
  });

  test("stop on an ended session changes nothing", async () => {
    const r = await open({
      state: "error",
      error_code: "revoked",
      error_message: "Your access has ended.",
    });
    expect(await svc.stop(r)).toEqual({ stopped: true, reason: null });
    expect(await row(r.id)).toEqual(r);
  });

  const perm = { id: "per_1", action: "bash", resources: ["ls"] };
  const field = (over: Partial<EngineField> = {}): EngineField => ({
    key: "freq",
    type: "select",
    title: "How often?",
    options: [
      { value: "w", label: "Weekly" },
      { value: "d", label: "Daily" },
    ],
    ...over,
  });
  const waitingOn = async (
    kind: "permission" | "question",
    fields = [field()],
  ) => {
    ws.set(U1, "ready");
    const form = { id: "frm_1", title: "Schedule", fields };
    const p: EnginePending =
      kind === "permission"
        ? { kind, id: "per_1", title: "bash", detail: "ls" }
        : { kind, id: "frm_1", title: "Schedule", fields };
    const r = await open({
      state: "waiting",
      waiting_for: kind,
      waiting_since: new Date(clock.now()),
      pending: [p],
    });
    if (kind === "permission") pod().permissions.set(r.id, [perm]);
    else pod().forms.set(r.id, [form]);
    return r;
  };

  test("answer_permission_once", async () => {
    const r = await waitingOn("permission");
    expect(
      await svc.answer(r, {
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      }),
    ).toEqual({ requestId: "per_1", alreadyAnswered: false });
    expect(bodies).toContain(
      `POST /workspace/wrk_${SLUG}/opencode2/api/session/${r.id}/permission/per_1/reply {"decision":"once"}`,
    );
    expect(await row(r.id)).toMatchObject({
      state: "running",
      waiting_for: null,
      pending: null,
      waiting_since: null,
    });
    expect((await row(r.id)).version).toBeGreaterThan(r.version);
  });

  test("answer_question_maps_labels_to_values", async () => {
    const r = await waitingOn("question", [
      field(),
      field({ key: "days", type: "multiselect" }),
    ]);
    expect(
      await svc.answer(r, {
        kind: "question",
        requestId: "frm_1",
        answers: [["Weekly"], ["Daily", "Weekly"]],
      }),
    ).toEqual({ requestId: "frm_1", alreadyAnswered: false });
    expect(bodies.find((b) => b.includes("/form/frm_1/reply"))).toMatch(
      /\{"answer":\{"freq":"w","days":\["d","w"\]\}\}$/,
    );
  });

  test("answer_dismiss_rejects_the_form", async () => {
    const r = await waitingOn("question");
    expect(
      await svc.answer(r, { kind: "dismiss", requestId: "frm_1" }),
    ).toEqual({ requestId: "frm_1", alreadyAnswered: false });
    expect(fake.calls).toContain(
      `DELETE /workspace/wrk_${SLUG}/opencode2/api/session/${r.id}/form/frm_1`,
    );
  });

  test("answer_a_settled_form_is_already_answered", async () => {
    const r = await waitingOn("question");
    pod().settled.add("frm_1");
    expect(
      await svc.answer(r, {
        kind: "question",
        requestId: "frm_1",
        answers: [["Weekly"]],
      }),
    ).toEqual({ requestId: "frm_1", alreadyAnswered: true });
  });

  test("a_second_permission_reply_is_already_answered", async () => {
    const r = await waitingOn("permission");
    pod().permissions.set(r.id, []);
    expect(
      await svc.answer(r, {
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      }),
    ).toEqual({ requestId: "per_1", alreadyAnswered: true });
  });

  test("answer_an_unknown_request_is_stale_request", async () => {
    const r = await waitingOn("permission");
    expect(
      await svc.answer(r, {
        kind: "permission",
        requestId: "per_x",
        decision: "once",
      }),
    ).toMatchObject({ error: "stale_request" });
    expect(fake.calls.some((c) => c.includes("/reply"))).toBe(false);
  });

  test("answer_boolean_field_is_answer_unsupported", async () => {
    const r = await waitingOn("question", [field({ type: "boolean" })]);
    expect(
      await svc.answer(r, {
        kind: "question",
        requestId: "frm_1",
        answers: [["yes"]],
      }),
    ).toMatchObject({ error: "answer_unsupported" });
    expect(fake.calls.some((c) => c.includes("/reply"))).toBe(false);
  });

  test("answer_on_an_errored_row_sets_running", async () => {
    ws.set(U1, "ready");
    const r = await open({
      state: "error",
      error_code: "interrupted",
      error_message: "Stopped.",
    });
    // Not on the row: found by re-reading the pod.
    pod().permissions.set(r.id, [perm]);
    expect(
      await svc.answer(r, {
        kind: "permission",
        requestId: "per_1",
        decision: "reject",
      }),
    ).toEqual({ requestId: "per_1", alreadyAnswered: false });
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
      error_message: null,
    });
  });

  test("read_does_not_wake_a_sleeping_pod", async () => {
    const r = await open({ state: "running" });
    expect(await svc.read(r, 30)).toEqual({
      error: "workspace_asleep",
      message: "Your cloud computer is asleep. Send a message to wake it.",
      retryable: false,
    });
    expect(ws.calls).not.toContain(`ensure ${U1}`);
    expect(fake.calls).toEqual([]);
  });

  test("read_while_starting_is_retryable", async () => {
    ws.set(U1, "starting");
    const r = await open({ state: "running" });
    expect(await svc.read(r, 30)).toEqual({
      error: "workspace_starting",
      message: "Your cloud computer is starting. Try again in a moment.",
      retryable: true,
    });
    expect(fake.calls).toEqual([]);
  });

  test("read_maps_the_newest_messages", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle" });
    const t = (n: number) => ({ created: n });
    const msgs: EngineMessage[] = [
      { type: "user", id: "msg_1", time: t(1), text: "first" },
      {
        type: "assistant",
        id: "msg_2",
        time: t(2),
        content: [{ type: "text", text: "reply" }],
      },
      { type: "user", id: "msg_3", time: t(3), text: "second" },
      { type: "idle", id: "msg_4", time: t(4) },
    ];
    pod().messages.set(r.id, msgs);
    const out = await svc.read(r, 2);
    expect(accepts.remoteSessionReadResult(out)).toBe(true);
    expect(
      "messages" in out && out.messages.map((m) => [m.id, m.text]),
    ).toEqual([
      ["msg_2", "reply"],
      ["msg_3", "second"],
    ]);
    expect((await row(r.id)).message_count).toBe(3);
  });

  test("an engine 404 for the session marks it unknown", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "running" });
    pod().sessions.delete(r.id);
    expect(await svc.read(r, 30)).toMatchObject({ error: "unknown_session" });
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "unknown_session",
      error_message: "No such cloud task.",
    });
    expect(await svc.send(await row(r.id), "x", newMessageId())).toMatchObject({
      error: "unknown_session",
    });
  });

  test("a pod error is request_failed and the queue stays", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle" });
    pod().answer = (method, path) =>
      method === "POST" && path.endsWith("/prompt")
        ? new Response("{}", { status: 500 })
        : undefined;
    expect(await svc.send(r, "x", newMessageId())).toEqual({
      error: "request_failed",
      message:
        "Your cloud computer couldn't take the message. Try again in a moment.",
      retryable: true,
    });
    expect((await row(r.id)).queued_text).toBe("x");
  });

  test("access_end_marks_open_sessions_revoked_without_a_pod_call", async () => {
    const q = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
    const run = await open({ state: "running" });
    const done = await open({ state: "idle" });
    ws.calls.length = 0;
    await svc.endOnAccessEnd(U1);
    for (const id of [q.id, run.id])
      expect(await row(id)).toMatchObject({
        state: "error",
        error_code: "revoked",
        error_message: "Your access has ended.",
        queued_text: null,
      });
    expect((await row(done.id)).state).toBe("idle");
    expect(fake.calls).toEqual([]);
    expect(ws.calls).toEqual([]);
  });

  test("foreign_session_is_not_owned", async () => {
    const r = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
    expect(await svc.owned(U2, r.id)).toBeNull();
    expect(await svc.owned(U1, r.id)).toMatchObject({ id: r.id });
    expect(await svc.list(U2, 10)).toEqual([]);
  });
});
