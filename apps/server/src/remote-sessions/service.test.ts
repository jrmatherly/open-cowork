import { createHash, randomBytes } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import {
  forEachPostgresPair,
  testWorkspacesConfig,
} from "@open-cowork/core/testing";
import { beforeEach, expect, test, vi } from "vitest";
import type { ServerDeps } from "../deps.js";
import { publishModel } from "../testing/agents.js";
import { fakeEngine, seedWorkspace } from "../testing/fake-engine.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { withUserLock } from "../workspaces/lock.js";
import type { EngineField, EngineFile, EngineMessage } from "./engine.js";
import { newMessageId, newSessionId } from "./engine.js";
import { RemoteSessions } from "./service.js";
import {
  type EnginePending,
  pendingOf,
  type RemoteSessionRow,
  runStatusOf,
} from "./view.js";

// PGlite took 9 s to store a 9 MiB file on a CI runner.
const SLOW_STORE_MS = 30_000;
const SLUG = "0123456789";
const LIMIT =
  "You already have 5 cloud tasks running. Stop one or wait for one to finish.";
const POD_MODEL =
  "Your cloud computer doesn't have this model yet. It gets the org's current models the next time it starts. Try again later, or ask an admin to restart it.";
const offered = (ids: string[]) =>
  ({ offeredModels: async () => ids }) as unknown as ServerDeps["models"];

forEachServerEngine("remote-session actions", ({ db, config, deps, clock }) => {
  let fake: ReturnType<typeof fakeEngine>;
  let ws: ReturnType<typeof fakeWorkspaces>;
  let logs: string[];
  /** Bodies of every request, in order, as `METHOD /path body`. */
  let bodies: string[];
  /** When set, a session create waits for it. */
  let createGate: Promise<void> | undefined;
  /** When set, runs before the fake pod answers. */
  let onFetch: ((method: string, path: string) => Promise<void>) | undefined;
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
    return (await svc.owned(over.user_id ?? U1, id)) as RemoteSessionRow;
  };

  beforeEach(async () => {
    fake = fakeEngine();
    ws = fakeWorkspaces();
    logs = [];
    bodies = [];
    createGate = undefined;
    onFetch = undefined;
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
      await onFetch?.(method, url.pathname);
      return fake.fetch(input, init);
    }) as typeof fetch;
    svc = new RemoteSessions(
      {
        ...deps,
        config: cfg,
        fetch: fetchFn,
        log: (l) => logs.push(l),
        workspaces: ws,
        models: offered(["m1", "m2"]),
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
    // The detached ensure settles inside this test, not in the next one.
    await vi.waitFor(async () => expect((await row(r.id)).state).toBe("error"));
  });

  test("two_creates_start_one_ensure", async () => {
    const release = ws.holdEnsure();
    ws.set(U1, "full");
    const [a, b] = (await Promise.all([
      svc.create(U1, { prompt: "a" }),
      svc.create(U1, { prompt: "b" }),
    ])) as RemoteSessionRow[];
    expect(ws.calls.filter((c) => c.startsWith("ensure"))).toEqual([
      `ensure ${U1}`,
    ]);
    release();
    // One ensure's result moves both queued rows.
    for (const r of [a, b] as RemoteSessionRow[])
      await vi.waitFor(async () =>
        expect((await row(r.id)).error_code).toBe("workspace_full"),
      );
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

  test("a_stop_whose_interrupt_fails_is_request_failed_and_leaves_the_row", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "running" });
    pod().active.add(r.id);
    pod().answer = (method, path) =>
      method === "POST" && path.endsWith("/interrupt")
        ? new Response("{}", { status: 502 })
        : undefined;
    expect(await svc.stop(r)).toMatchObject({
      error: "request_failed",
      retryable: true,
    });
    expect(await row(r.id)).toEqual(r);
  });

  const api = `/workspace/wrk_${SLUG}/opencode2/api`;
  const interrupts = () => fake.calls.filter((c) => c.endsWith("/interrupt"));

  test("stop_interrupts_children_then_parent", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "running" });
    pod().sessions.set("ses_child", { title: "helper" });
    pod().jobs.set(r.id, [
      { id: "job_1", kind: "subagent", childSessionID: "ses_child" },
    ]);
    pod().active.add(r.id).add("ses_child");
    expect(await svc.stop(r)).toEqual({ stopped: true, reason: null });
    expect(interrupts()).toEqual([
      `POST ${api}/session/ses_child/interrupt`,
      `POST ${api}/session/${r.id}/interrupt`,
    ]);
    expect(pod().active.size).toBe(0);
  });

  test("stop_interrupts_parent_when_job_read_fails", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "running" });
    pod().active.add(r.id);
    pod().answer = (method, path) =>
      method === "GET" && path.endsWith("/experimental/job")
        ? new Response("{}", { status: 500 })
        : undefined;
    expect(await svc.stop(r)).toEqual({ stopped: true, reason: null });
    expect(fake.calls).toContain(
      `GET ${api}/experimental/job?sessionID=${r.id}&descendants=true&status=running`,
    );
    expect(interrupts()).toEqual([`POST ${api}/session/${r.id}/interrupt`]);
    expect((await row(r.id)).error_code).toBe("interrupted");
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

  test("dismiss_on_a_permission_rejects_it", async () => {
    const r = await waitingOn("permission");
    expect(
      await svc.answer(r, { kind: "dismiss", requestId: "per_1" }),
    ).toEqual({ requestId: "per_1", alreadyAnswered: false });
    expect(bodies).toContain(
      `POST /workspace/wrk_${SLUG}/opencode2/api/session/${r.id}/permission/per_1/reply {"decision":"reject"}`,
    );
  });

  test("an_answer_keeps_starting_while_a_prompt_is_queued", async () => {
    ws.set(U1, "ready");
    const r = await open({
      state: "waiting",
      waiting_for: "permission",
      pending: [{ kind: "permission", id: "per_1", title: "bash", detail: "" }],
      queued_text: "next",
      queued_message_id: newMessageId(),
      queued_at: new Date(clock.now()),
    });
    pod().permissions.set(r.id, [perm]);
    expect(
      await svc.answer(r, {
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      }),
    ).toEqual({ requestId: "per_1", alreadyAnswered: false });
    expect(await row(r.id)).toMatchObject({
      state: "starting",
      queued_text: "next",
      waiting_for: null,
    });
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

  /** A running row whose helper `ses_child` waits on `per_1`. */
  const helperWaiting = async () => {
    ws.set(U1, "ready");
    const r = await open();
    pod().sessions.set("ses_child", { title: "helper" });
    pod().jobs.set(r.id, [
      { id: "job_1", kind: "subagent", childSessionID: "ses_child" },
    ]);
    pod().permissions.set("ses_child", [perm]);
    return r;
  };
  const childReply = `POST /workspace/wrk_${SLUG}/opencode2/api/session/ses_child/permission/per_1/reply`;

  test("child_permission_is_pending_on_the_row", async () => {
    const r = await helperWaiting();
    await svc.pass();
    const now = await row(r.id);
    expect(now.state).toBe("waiting");
    expect(now.pending?.[0]).toMatchObject({
      kind: "permission",
      id: "per_1",
      sid: "ses_child",
    });
  });

  test("answer_replies_on_the_child_session", async () => {
    const r = await helperWaiting();
    await svc.pass();
    expect(
      await svc.answer(await row(r.id), {
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      }),
    ).toEqual({ requestId: "per_1", alreadyAnswered: false });
    expect(fake.calls).toContain(childReply);
  });

  test("permission_404_still_listed_throws", async () => {
    const r = await helperWaiting();
    await svc.pass();
    pod().answer = (method, path) =>
      method === "POST" && path === childReply.slice(5)
        ? new Response(JSON.stringify({ _tag: "PermissionNotFoundError" }), {
            status: 404,
          })
        : undefined;
    expect(
      await svc.answer(await row(r.id), {
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      }),
    ).toMatchObject({ error: "request_failed" });
  });

  test("permission_404_gone_is_answered", async () => {
    const r = await helperWaiting();
    await svc.pass();
    pod().permissions.set("ses_child", []);
    expect(
      await svc.answer(await row(r.id), {
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      }),
    ).toEqual({ requestId: "per_1", alreadyAnswered: true });
  });

  test("pending_without_sid_uses_row_id", async () => {
    // Stored before pending entries carried a session.
    const r = await waitingOn("permission");
    expect(r.pending?.[0]).not.toHaveProperty("sid");
    await svc.answer(r, {
      kind: "permission",
      requestId: "per_1",
      decision: "once",
    });
    expect(fake.calls).toContain(
      `POST /workspace/wrk_${SLUG}/opencode2/api/session/${r.id}/permission/per_1/reply`,
    );
  });

  test("pending_reads_root_when_job_read_fails", async () => {
    const r = await helperWaiting();
    pod().permissions.set(r.id, [{ ...perm, id: "per_root" }]);
    pod().answer = (_method, path) =>
      path.endsWith("/experimental/job")
        ? new Response(JSON.stringify({ code: "boom" }), { status: 500 })
        : undefined;
    await svc.pass();
    const now = await row(r.id);
    expect(now).toMatchObject({ state: "waiting", error_code: null });
    expect(now.pending?.map((p) => p.id)).toEqual(["per_root"]);
  });

  test("gone_child_does_not_end_the_row", async () => {
    const r = await helperWaiting();
    pod().permissions.set(r.id, [{ ...perm, id: "per_root" }]);
    pod().answer = (_method, path) =>
      path.endsWith("/session/ses_child/permission")
        ? new Response(
            JSON.stringify({ code: "session_unavailable", message: "gone" }),
            { status: 404 },
          )
        : undefined;
    await svc.pass();
    const now = await row(r.id);
    expect(now).toMatchObject({ state: "waiting", error_code: null });
    expect(now.pending?.map((p) => p.id)).toEqual(["per_root"]);
  });

  const failing = (suffix: string) => (_method: string, path: string) =>
    path.endsWith(suffix)
      ? new Response(JSON.stringify({ code: "boom" }), { status: 500 })
      : undefined;

  for (const [name, suffix] of [
    ["job", "/experimental/job"],
    ["helper", "/session/ses_child/permission"],
  ] as const)
    test(`helper_request_survives_a_failed_${name}_read`, async () => {
      const r = await helperWaiting();
      await svc.pass();
      const before = await row(r.id);
      clock.advance(3000);
      pod().answer = failing(suffix);
      expect(await svc.pass()).toBe(0);
      expect(await row(r.id)).toMatchObject({
        state: "waiting",
        pending: before.pending,
        waiting_since: before.waiting_since,
        version: before.version,
      });
    });

  test("a_gone_helper_request_is_dropped", async () => {
    const r = await helperWaiting();
    await svc.pass();
    pod().sessions.delete("ses_child");
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      pending: null,
      error_code: null,
    });
  });

  test("answer_keeps_helper_requests_when_job_read_fails", async () => {
    const r = await helperWaiting();
    pod().permissions.set(r.id, [{ ...perm, id: "per_root" }]);
    await svc.pass();
    pod().answer = failing("/experimental/job");
    expect(
      await svc.answer(await row(r.id), {
        kind: "permission",
        requestId: "per_root",
        decision: "once",
      }),
    ).toEqual({ requestId: "per_root", alreadyAnswered: false });
    expect((await row(r.id)).pending).toEqual([
      expect.objectContaining({ id: "per_1", sid: "ses_child" }),
    ]);
  });

  test("a_form_answer_on_a_gone_helper_does_not_end_the_row", async () => {
    ws.set(U1, "ready");
    const r = await open();
    pod().sessions.set("ses_child", { title: "helper" });
    pod().jobs.set(r.id, [
      { id: "job_1", kind: "subagent", childSessionID: "ses_child" },
    ]);
    pod().forms.set("ses_child", [
      { id: "frm_1", title: "Schedule", fields: [field()] },
    ]);
    await svc.pass();
    expect((await row(r.id)).state).toBe("waiting");
    pod().sessions.delete("ses_child");
    expect(
      await svc.answer(await row(r.id), {
        kind: "question",
        requestId: "frm_1",
        answers: [["Weekly"]],
      }),
    ).toEqual({ requestId: "frm_1", alreadyAnswered: true });
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
      pending: null,
    });
  });

  test("a_helper_id_with_a_nul_is_dropped", async () => {
    ws.set(U1, "ready");
    const r = await open();
    const bad = "ses_\u0000c";
    pod().sessions.set(bad, { title: "helper" });
    pod().jobs.set(r.id, [
      { id: "job_1", kind: "subagent", childSessionID: bad },
    ]);
    pod().permissions.set(bad, [perm]);
    await svc.pass();
    expect(logs.filter((l) => l.includes("pass"))).toEqual([]);
    expect(fake.calls.some((c) => c.includes("%00"))).toBe(false);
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

  // S5 holds: no wake. The desktop blocks a cloud chat's composer on any read error, so it gets a page.
  test("a_cloud_chat_read_while_asleep_opens_with_a_notice_and_wakes_nothing", async () => {
    for (const state of ["suspended", "absent"] as const) {
      ws.set(U1, state);
      const r = await open({ state: "idle", cloud_chat: true });
      const out = await svc.read(r, 30);
      expect(out).toMatchObject({
        status: "idle",
        messages: [
          {
            role: "assistant",
            text: "Your cloud computer is asleep. Send a message to wake it. Earlier messages show once it starts.",
          },
        ],
      });
    }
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
    // FR-I2: the page asked for is the limit plus room for other messages, not 200.
    expect(fake.calls.at(-1)).toMatch(/\/message\?limit=22$/);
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

  // The observer pass (Task 6b).
  const MIN = 60_000;
  const at = { created: 1 };
  const userMsg = (id: string): EngineMessage => ({
    type: "user",
    id,
    time: at,
    text: "hi",
  });
  const idleMsg = (id: string, outcome?: string): EngineMessage => ({
    type: "idle",
    id,
    time: at,
    ...(outcome !== undefined && { outcome }),
  });
  const said = (id: string, text: string): EngineMessage => ({
    type: "assistant",
    id,
    time: at,
    content: [{ type: "text", text }],
  });
  /** A delivered turn whose prompt is on the pod. */
  const delivered = async (over: Parameters<typeof open>[0] = {}) => {
    const m = newMessageId();
    const r = await open({
      state: "running",
      last_message_id: m,
      delivered_at: new Date(clock.now()),
      ...over,
    });
    pod().messages.set(r.id, [userMsg(m)]);
    return r;
  };
  const queuedRow = () =>
    open({
      state: "starting",
      engine_created: false,
      queued_text: "p",
      queued_message_id: newMessageId(),
      queued_at: new Date(clock.now()),
    });
  const RESTARTED = "Your cloud computer restarted, so the task stopped.";
  const LOST =
    "Your last message didn't reach your cloud computer. Send it again.";
  const EXPIRED =
    "No one answered within 30 minutes, so the request was declined.";
  const TIMEOUT = "Your cloud computer didn't start in time. Try again.";
  const UNDELIVERED =
    "Your message couldn't be delivered to your cloud computer. Send it again, with fewer or smaller files if it had any.";

  test("the_pass_delivers_the_queue_when_the_pod_is_ready", async () => {
    const r = (await svc.create(U1, { prompt: "p" })) as RemoteSessionRow;
    ws.set(U1, "ready");
    expect(await svc.pass()).toBe(1);
    expect(fake.calls.map((c) => c.split("/").at(-1))).toEqual([
      "workspaces",
      "session",
      "prompt",
    ]);
    expect(bodies.at(-1)).toContain(r.queued_message_id as string);
    const after = await row(r.id);
    expect(after).toMatchObject({
      state: "running",
      engine_created: true,
      last_message_id: r.queued_message_id,
      queued_text: null,
    });
    expect(after.version).toBeGreaterThan(r.version);
  });

  test("a_running_row_with_a_queue_still_set_is_delivered", async () => {
    ws.set(U1, "ready");
    const m = newMessageId();
    const r = await open({
      state: "running",
      queued_text: "again",
      queued_message_id: m,
      queued_at: new Date(clock.now()),
    });
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      last_message_id: m,
      queued_text: null,
    });
    expect(prompts()).toHaveLength(1);
  });

  test("a_queued_row_on_a_sleeping_pod_wakes_it", async () => {
    const r = await queuedRow();
    expect(await svc.pass()).toBe(0);
    expect(ws.calls).toContain(`ensure ${U1}`);
    expect(fake.calls).toEqual([]);
    expect((await row(r.id)).state).toBe("starting");
  });

  test("the_pass_skips_a_row_whose_lock_is_held", async () => {
    ws.set(U1, "ready");
    const r = await queuedRow();
    let release = () => {};
    const held = withUserLock(
      `remote-session:${r.id}`,
      () =>
        new Promise<void>((res) => {
          release = res;
        }),
    );
    expect(await svc.pass()).toBe(0);
    expect(fake.calls).toEqual([]);
    release();
    await held;
    expect(await svc.pass()).toBe(1);
  });

  test("pass_moves_running_waiting_idle", async () => {
    ws.set(U1, "ready");
    const r = await delivered({ state: "waiting" });
    pod().active.add(r.id);
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");

    const form = { id: "frm_1", title: "Schedule", fields: [field()] };
    pod().forms.set(r.id, [form]);
    await svc.pass();
    const w = await row(r.id);
    expect(w).toMatchObject({
      state: "waiting",
      waiting_for: "question",
      waiting_since: new Date(clock.now()),
    });
    expect(w.pending).toEqual([pendingOf("question", form) as EnginePending]);

    pod().forms.set(r.id, []);
    pod().active.delete(r.id);
    pod().messages.get(r.id)?.push(said("msg_a", "Done."), idleMsg("msg_i"));
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "idle",
      waiting_for: null,
      pending: null,
      preview: "Done.",
      error_code: null,
    });
  });

  test("an_interrupted_outcome_shows_stopped", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().messages.get(r.id)?.push(idleMsg("msg_i", "interrupted"));
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      error_message: "Stopped.",
    });
  });

  test("an_engine_reported_interrupt_reaches_helpers", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().messages.get(r.id)?.push(idleMsg("msg_i", "interrupted"));
    pod().sessions.set("ses_child", { title: "helper" });
    pod().jobs.set(r.id, [
      { id: "job_1", kind: "subagent", childSessionID: "ses_child" },
    ]);
    pod().active.add("ses_child");
    await svc.pass();
    expect(interrupts()[0]).toBe(`POST ${api}/session/ses_child/interrupt`);
    expect(pod().active.has("ses_child")).toBe(false);
    expect((await row(r.id)).error_message).toBe("Stopped.");
  });

  test("a_turn_with_no_idle_message_after_2_minutes_is_interrupted", async () => {
    ws.set(U1, "ready");
    const r = await open({
      state: "running",
      last_message_id: newMessageId(),
      delivered_at: new Date(clock.now()),
    });
    // An older turn's idle message must not end this one.
    pod().messages.set(r.id, [userMsg("msg_old"), idleMsg("msg_i")]);
    clock.advance(2 * MIN - 1000);
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
    expect(fake.calls.some((c) => c.endsWith("limit=100"))).toBe(true);
    clock.advance(1000);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      error_message: LOST,
    });
  });

  test("a_turn_longer_than_the_page_ends_on_its_idle_message", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    clock.advance(20 * MIN);
    const steps = Array.from({ length: 101 }, (_, i) => said(`msg_s${i}`, "…"));
    pod()
      .messages.get(r.id)
      ?.push(...steps, {
        type: "idle",
        id: "msg_end",
        time: { created: clock.now() },
      });
    await svc.pass();
    expect(fake.calls.some((c) => c.endsWith("limit=100"))).toBe(true);
    expect(await row(r.id)).toMatchObject({ state: "idle", error_code: null });
  });

  /** A turn whose root has gone idle, with helper `ses_child` still running as a job. */
  const idleWithHelper = async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().messages.get(r.id)?.push(idleMsg("msg_i"));
    pod().jobs.set(r.id, [
      { id: "job_1", kind: "subagent", childSessionID: "ses_child" },
    ]);
    return r;
  };

  test("stays_running_while_a_helper_runs", async () => {
    const r = await idleWithHelper();
    pod().active.add("ses_child");
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
  });

  /** The helper's job started at `started` and is still listed, but the helper is not in `active`. */
  const deadHelper = (sid: string, started: number) =>
    pod().jobs.set(sid, [
      {
        id: "job_1",
        kind: "subagent",
        childSessionID: "ses_child",
        time: { started },
      },
    ]);
  /** Counts job reads; `nth` answers the read with that number. */
  const onJobRead = (nth: (n: number) => Response | undefined) => {
    let n = 0;
    pod().answer = (_m, path) =>
      path.endsWith("/experimental/job") ? nth(++n) : undefined;
  };

  test("a_dead_job_from_an_earlier_turn_does_not_block", async () => {
    const r = await idleWithHelper();
    deadHelper(r.id, clock.now() - MIN);
    clock.advance(2 * MIN);
    await svc.pass();
    expect((await row(r.id)).state).toBe("idle");
  });

  test("a_dead_helper_from_this_turn_ends_restarted", async () => {
    const r = await idleWithHelper();
    deadHelper(r.id, clock.now() + 1000);
    clock.advance(2 * MIN);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      error_message: RESTARTED,
    });
  });

  test("older_dead_jobs_do_not_crowd_out_this_turns_dead_helper", async () => {
    const r = await idleWithHelper();
    const old = Array.from({ length: 9 }, (_, i) => ({
      id: `job_old${i}`,
      kind: "subagent",
      childSessionID: `ses_old${i}`,
      time: { started: clock.now() - MIN - i },
    }));
    pod().jobs.set(r.id, [
      ...old,
      {
        id: "job_1",
        kind: "subagent",
        childSessionID: "ses_child",
        time: { started: clock.now() + 1000 },
      },
    ]);
    clock.advance(2 * MIN);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_message: RESTARTED,
    });
  });

  test("a_dead_helper_waits_for_liveness", async () => {
    const r = await idleWithHelper();
    deadHelper(r.id, clock.now() + 1000);
    clock.advance(2 * MIN - 1000);
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
  });

  test("a_helper_that_finishes_during_the_check_reads_idle", async () => {
    const r = await idleWithHelper();
    deadHelper(r.id, clock.now() + 1000);
    clock.advance(2 * MIN);
    onJobRead((n) => {
      if (n === 2) pod().jobs.set(r.id, []);
      return undefined;
    });
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
    await svc.pass();
    expect(await row(r.id)).toMatchObject({ state: "idle", error_code: null });
  });

  test("a_helper_back_in_active_on_the_second_read_keeps_running", async () => {
    const r = await idleWithHelper();
    deadHelper(r.id, clock.now() + 1000);
    clock.advance(2 * MIN);
    onJobRead((n) => {
      if (n === 2) pod().active.add("ses_child");
      return undefined;
    });
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
  });

  test("a_failed_second_job_read_keeps_running", async () => {
    const r = await idleWithHelper();
    deadHelper(r.id, clock.now() + 1000);
    clock.advance(2 * MIN);
    onJobRead((n) =>
      n === 2 ? new Response(null, { status: 500 }) : undefined,
    );
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
  });

  test("a_dead_helper_while_waiting_expires_the_request", async () => {
    ws.set(U1, "ready");
    const r = await delivered({
      state: "waiting",
      waiting_for: "permission",
      waiting_since: new Date(clock.now()),
      pending: [{ kind: "permission", id: "per_1", title: "bash", detail: "" }],
    });
    pod().messages.get(r.id)?.push(idleMsg("msg_i"));
    deadHelper(r.id, clock.now() + 1000);
    clock.advance(2 * MIN);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "request_expired",
      error_message:
        "Your cloud computer restarted, so the request was dropped.",
    });
  });

  test("stays_running_while_inbox_holds_a_background_result", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().messages.get(r.id)?.push(idleMsg("msg_i"));
    pod().inbox.set(r.id, 1);
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
  });

  test("ends_idle_when_helpers_and_inbox_are_done", async () => {
    const r = await idleWithHelper();
    pod().active.add("ses_child");
    pod().inbox.set(r.id, 1);
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
    pod().active.delete("ses_child");
    pod().jobs.set(r.id, []);
    pod().inbox.set(r.id, 0);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({ state: "idle", error_code: null });
  });

  test("fresh_active_overrides_cached_snapshot", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().messages.get(r.id)?.push(idleMsg("msg_i"));
    // The pass's cached read sees the root idle; the root starts again before the gate reads.
    let reads = 0;
    onFetch = async (_method, path) => {
      if (path.endsWith("/session/active") && ++reads === 2)
        pod().active.add(r.id);
    };
    await svc.pass();
    expect(reads).toBe(2);
    expect((await row(r.id)).state).toBe("running");
  });

  test("failed_job_read_keeps_running", async () => {
    const r = await idleWithHelper();
    pod().answer = (_method, path) =>
      path.endsWith("/experimental/job")
        ? new Response(JSON.stringify({ code: "boom" }), { status: 500 })
        : undefined;
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
    pod().answer = undefined;
    await svc.pass();
    expect((await row(r.id)).state).toBe("idle");
  });

  test("failed_inbox_read_keeps_running", async () => {
    const r = await idleWithHelper();
    pod().answer = failing("/inbox");
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
  });

  test("failed_active_read_keeps_running", async () => {
    const r = await idleWithHelper();
    // The pass's cached read succeeds; the idle gate's fresh read fails.
    let reads = 0;
    pod().answer = (_method, path) =>
      path.endsWith("/session/active") && ++reads === 2
        ? new Response(JSON.stringify({ code: "boom" }), { status: 500 })
        : undefined;
    await svc.pass();
    expect(reads).toBe(2);
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
  });

  /** FR-I5: the prompt is on the page, the engine restarted and the turn ended without an idle. */
  const abortedTurn = async (over: Parameters<typeof open>[0] = {}) => {
    ws.set(U1, "ready");
    const r = await delivered(over);
    // The engine's own field; EngineMessage doesn't model it.
    const aborted = { ...said("msg_a", ""), finish: "error" };
    pod().messages.get(r.id)?.push(aborted);
    return r;
  };

  test("aborted_turn_ends_interrupted_after_liveness", async () => {
    const r = await abortedTurn();
    clock.advance(2 * MIN);
    expect(await svc.pass()).toBe(1);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      error_message: RESTARTED,
    });
    expect(interrupts()).toEqual([]);
  });

  test("waiting_row_ends_request_expired_when_forms_vanish", async () => {
    const r = await abortedTurn({
      state: "waiting",
      waiting_for: "permission",
      waiting_since: new Date(clock.now()),
      pending: [{ kind: "permission", id: "per_1", title: "bash", detail: "" }],
    });
    clock.advance(10 * MIN);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "request_expired",
      error_message:
        "Your cloud computer restarted, so the request was dropped.",
      pending: null,
      waiting_for: null,
    });
  });

  test("waiting_row_with_a_recent_question_still_ends_request_expired", async () => {
    const r = await abortedTurn({
      state: "waiting",
      waiting_for: "permission",
      waiting_since: new Date(clock.now()),
      pending: [{ kind: "permission", id: "per_1", title: "bash", detail: "" }],
    });
    clock.advance(10 * MIN);
    pod()
      .messages.get(r.id)
      ?.push({
        ...said("msg_q", "May I run bash?"),
        time: { created: clock.now() - 30_000 },
      });
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "request_expired",
    });
  });

  test("liveness_ignores_active_session", async () => {
    const r = await abortedTurn();
    pod().active.add(r.id);
    clock.advance(10 * MIN);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
  });

  test("liveness_waits_for_a_live_helper", async () => {
    const r = await abortedTurn();
    pod().sessions.set("ses_child", { title: "helper" });
    pod().jobs.set(r.id, [
      { id: "job_1", kind: "subagent", childSessionID: "ses_child" },
    ]);
    pod().active.add("ses_child");
    clock.advance(10 * MIN);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
  });

  test("before_liveness_stays_running", async () => {
    const r = await abortedTurn();
    clock.advance(2 * MIN - 1000);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
  });

  test("turn_that_ends_during_the_check_reads_idle", async () => {
    const r = await abortedTurn();
    clock.advance(2 * MIN);
    // The pass reads the page, then the turn ends before workDone's fresh `active` read.
    let reads = 0;
    onFetch = async (_method, path) => {
      if (path.endsWith("/session/active") && ++reads === 2)
        pod().messages.get(r.id)?.push(idleMsg("msg_i"));
    };
    await svc.pass();
    expect(await row(r.id)).toMatchObject({ state: "idle", error_code: null });
  });

  const continuing = () => ({
    ...said("msg_w", "Merging the helper's findings."),
    time: { created: clock.now() },
  });
  // Measured on OpenCode 2.5.1: the delivered result lands as a `synthetic` entry just before the continuation.
  const deliveredResult = () =>
    ({
      type: "synthetic",
      id: "msg_s",
      time: { created: clock.now() },
    }) as unknown as EngineMessage;

  /** D45: the root went idle, then its finished helper's result woke it. Nothing is in `active`. */
  const wokenByHelper = async () => {
    const r = await idleWithHelper();
    pod().active.add("ses_child");
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
    clock.advance(10 * MIN);
    pod().active.delete("ses_child");
    pod().jobs.set(r.id, []);
    pod().messages.get(r.id)?.push(deliveredResult(), continuing());
    return r;
  };

  test("a_woken_root_that_stops_is_interrupted_not_completed", async () => {
    const r = await wokenByHelper();
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
    clock.advance(2 * MIN - 1000);
    await svc.pass();
    expect((await row(r.id)).state).toBe("running");
    clock.advance(1000);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      error_message: RESTARTED,
    });
  });

  test("a_woken_root_that_finishes_reads_idle", async () => {
    const r = await wokenByHelper();
    pod().messages.get(r.id)?.push(idleMsg("msg_j"));
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "idle",
      error_code: null,
      preview: "Merging the helper's findings.",
    });
  });

  test("a_just_woken_root_keeps_its_grace_and_is_not_swept", async () => {
    const r = await wokenByHelper();
    await svc.pass();
    pod().active.add(r.id);
    await svc.pass();
    expect(interrupts()).toEqual([]);
    expect(pod().active.has(r.id)).toBe(true);
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
  });

  test("a_root_woken_during_the_check_stays_running", async () => {
    const r = await idleWithHelper();
    // The page shows the idle; the root wakes before workDone's fresh `active` read.
    let reads = 0;
    onFetch = async (_method, path) => {
      if (path.endsWith("/session/active") && ++reads === 2)
        pod().messages.get(r.id)?.push(deliveredResult(), continuing());
    };
    await svc.pass();
    expect(reads).toBe(2);
    expect((await row(r.id)).state).toBe("running");
  });

  test("a_long_turn_woken_after_its_idle_stays_running", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    const steps = Array.from({ length: 101 }, (_, i) => said(`msg_s${i}`, "…"));
    pod()
      .messages.get(r.id)
      ?.push(...steps, {
        type: "idle",
        id: "msg_end",
        time: { created: clock.now() },
      });
    clock.advance(10 * MIN);
    pod().messages.get(r.id)?.push(deliveredResult(), continuing());
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
    });
  });

  test("pass_bumps_version_only_on_visible_change", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().active.add(r.id);
    pod().messages.get(r.id)?.push(said("msg_a", "Working"));
    expect(await svc.pass()).toBe(1);
    const a = await row(r.id);
    expect(a).toMatchObject({ version: r.version + 1, preview: "Working" });
    clock.advance(3000);
    expect(await svc.pass()).toBe(0);
    const b = await row(r.id);
    expect(b.version).toBe(a.version);
    expect(b.observed_at).toEqual(new Date(clock.now()));

    // A stored request reads back equal, whatever order the database keeps its keys in.
    pod().forms.set(r.id, [
      {
        id: "frm_1",
        title: "Schedule",
        fields: [field({ description: "Pick one" })],
      },
    ]);
    expect(await svc.pass()).toBe(1);
    expect(await svc.pass()).toBe(0);
  });

  test("a_request_that_does_not_parse_is_left_out", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().active.add(r.id);
    pod().forms.set(r.id, [
      { id: "frm_bad", title: "No fields" } as never,
      { id: "frm_1", title: "Schedule", fields: [field()] },
    ]);
    await svc.pass();
    const w = await row(r.id);
    expect(w).toMatchObject({ state: "waiting", waiting_for: "question" });
    expect(w.pending?.map((p) => p.id)).toEqual(["frm_1"]);
    expect(logs).toEqual([]);
  });

  test("a_request_with_a_nul_is_stored_and_its_clock_runs", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().active.add(r.id);
    pod().permissions.set(r.id, [
      { id: "per_1", action: "ba\u0000sh", resources: ["l\u0000s"] },
    ]);
    await svc.pass();
    expect(logs).toEqual([]);
    expect(await row(r.id)).toMatchObject({
      state: "waiting",
      waiting_since: new Date(clock.now()),
      pending: [
        { kind: "permission", id: "per_1", title: "bash", detail: "ls" },
      ],
    });
    clock.advance(30 * MIN);
    await svc.pass();
    expect((await row(r.id)).error_code).toBe("request_expired");
  });

  test("a_new_request_restarts_the_30_minute_clock", async () => {
    const r = await waitingOn("question");
    const t0 = new Date(clock.now());
    clock.advance(20 * MIN);
    await svc.pass();
    expect((await row(r.id)).waiting_since).toEqual(t0);
    pod().forms.set(r.id, [{ id: "frm_2", title: "Next", fields: [field()] }]);
    await svc.pass();
    expect((await row(r.id)).waiting_since).toEqual(new Date(clock.now()));
    clock.advance(20 * MIN);
    await svc.pass();
    expect((await row(r.id)).state).toBe("waiting");
    expect(fake.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  test("an_unanswered_request_is_declined_after_30_minutes", async () => {
    const r = await waitingOn("permission");
    pod().forms.set(r.id, [
      { id: "frm_1", title: "Schedule", fields: [field()] },
    ]);
    pod().active.add(r.id);
    clock.advance(30 * MIN - 1000);
    await svc.pass();
    expect((await row(r.id)).state).toBe("waiting");
    expect(
      fake.calls.some(
        (c) =>
          c.includes("/reply") ||
          c.startsWith("DELETE") ||
          c.endsWith("/interrupt"),
      ),
    ).toBe(false);

    clock.advance(1000);
    expect(await svc.pass()).toBe(1);
    const base = `/workspace/wrk_${SLUG}/opencode2/api/session/${r.id}`;
    expect(bodies).toContain(
      `POST ${base}/permission/per_1/reply {"decision":"reject"}`,
    );
    expect(fake.calls).toContain(`DELETE ${base}/form/frm_1`);
    const interrupt = fake.calls.indexOf(`POST ${base}/interrupt`);
    expect(interrupt).toBeGreaterThan(
      fake.calls.indexOf(`DELETE ${base}/form/frm_1`),
    );
    expect(interrupt).toBeGreaterThan(
      fake.calls.indexOf(`POST ${base}/permission/per_1/reply`),
    );
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "request_expired",
      error_message: EXPIRED,
      waiting_for: null,
      pending: null,
      waiting_since: null,
    });
    const audit = await db.kysely
      .selectFrom("app.audit_log")
      .select(["actor_sub", "actor_kind", "result"])
      .where("target_id", "=", r.id)
      .where("action", "=", "remote_session.request_expired")
      .execute();
    expect(audit).toEqual([
      { actor_sub: null, actor_kind: "system", result: "ok" },
    ]);
  });

  /** Waiting on a permission and a form for 30 minutes, with `fail` answering in place of the pod. */
  const dueBoth = async (
    fail: (method: string, path: string) => Response | undefined,
  ) => {
    const r = await waitingOn("permission");
    pod().forms.set(r.id, [
      { id: "frm_1", title: "Schedule", fields: [field()] },
    ]);
    pod().active.add(r.id);
    pod().answer = fail;
    clock.advance(30 * MIN);
    return r;
  };
  const expiredWithAudit = async (id: string) => {
    expect(await row(id)).toMatchObject({
      state: "error",
      error_code: "request_expired",
      error_message: EXPIRED,
      pending: null,
    });
    const audit = await db.kysely
      .selectFrom("app.audit_log")
      .select("actor_kind")
      .where("target_id", "=", id)
      .where("action", "=", "remote_session.request_expired")
      .execute();
    expect(audit).toEqual([{ actor_kind: "system" }]);
  };

  test("an_expiry_ends_the_row_even_when_a_decline_fails", async () => {
    const r = await dueBoth((method) =>
      method === "DELETE" ? new Response("{}", { status: 504 }) : undefined,
    );
    expect(await svc.pass()).toBe(1);
    const base = `/workspace/wrk_${SLUG}/opencode2/api/session/${r.id}`;
    expect(bodies).toContain(
      `POST ${base}/permission/per_1/reply {"decision":"reject"}`,
    );
    expect(fake.calls).toContain(`POST ${base}/interrupt`);
    expect(logs).toContain(`remote-sessions: form-reject ${r.id} 504`);
    await expiredWithAudit(r.id);
  });

  test("an_expiry_ends_the_row_even_when_the_interrupt_fails", async () => {
    const r = await dueBoth((method, path) =>
      method === "POST" && path.endsWith("/interrupt")
        ? new Response("{}", { status: 502 })
        : undefined,
    );
    expect(await svc.pass()).toBe(1);
    expect(fake.calls.some((c) => c.startsWith("DELETE"))).toBe(true);
    expect(logs).toContain(`remote-sessions: interrupt ${r.id} 502`);
    await expiredWithAudit(r.id);
  });

  test("an_expiry_that_finds_the_row_ended_writes_no_audit", async () => {
    const r = await dueBoth(() => undefined);
    // Access ends while the expiry interrupts the turn.
    onFetch = async (method, path) => {
      if (method === "POST" && path.endsWith("/interrupt"))
        await svc.endOnAccessEnd(U1);
    };
    await svc.pass();
    expect((await row(r.id)).error_code).toBe("revoked");
    const audit = await db.kysely
      .selectFrom("app.audit_log")
      .select("action")
      .where("target_id", "=", r.id)
      .where("action", "=", "remote_session.request_expired")
      .execute();
    expect(audit).toEqual([]);
  });

  test("expire_declines_child_requests_on_child_session", async () => {
    const r = await helperWaiting();
    pod().active.add(r.id).add("ses_child");
    await svc.pass();
    clock.advance(30 * MIN);
    await svc.pass();
    expect(bodies).toContain(`${childReply} {"decision":"reject"}`);
    expect(interrupts()).toEqual([
      `POST ${api}/session/ses_child/interrupt`,
      `POST ${api}/session/${r.id}/interrupt`,
    ]);
    expect((await row(r.id)).error_code).toBe("request_expired");
  });

  /** A row stopped from a ready pod whose parent a helper's late result then wakes. */
  const stoppedThenWoken = async () => {
    ws.set(U1, "ready");
    const r = await open();
    pod().active.add(r.id);
    await svc.stop(r);
    const stopped = await row(r.id);
    pod().active.add(r.id);
    return { r, stopped };
  };

  test("sweep_interrupts_parent_woken_after_stop", async () => {
    const { r, stopped } = await stoppedThenWoken();
    expect(await svc.pass()).toBe(0);
    expect(interrupts()).toEqual([
      `POST ${api}/session/${r.id}/interrupt`,
      `POST ${api}/session/${r.id}/interrupt`,
    ]);
    expect(pod().active.has(r.id)).toBe(false);
    expect(await row(r.id)).toEqual(stopped);
  });

  const webMsg = (id: string): EngineMessage => ({
    type: "user",
    id,
    time: { created: clock.now() },
    text: "hi",
  });

  // The browser workspace runs on the same engine, so its messages never pass through our row.
  test("sweep_leaves_a_turn_the_member_sent_on_the_web_after_the_stop", async () => {
    const { r } = await stoppedThenWoken();
    const before = webMsg("msg_before_the_stop");
    clock.advance(1_000);
    pod().messages.set(r.id, [
      before,
      webMsg("msg_from_the_web"),
      continuing(),
    ]);
    // A read stores the new message count; it must not look like a later stop.
    clock.advance(1_000);
    await svc.read(await row(r.id), 30);
    await svc.pass();
    expect(interrupts()).toHaveLength(1);
    expect(pod().active.has(r.id)).toBe(true);
  });

  test("sweep_interrupts_when_the_web_message_came_before_the_stop", async () => {
    ws.set(U1, "ready");
    const ours = newMessageId();
    const r = await open({ last_message_id: ours });
    pod().messages.set(r.id, [webMsg(ours), webMsg("msg_from_the_web")]);
    clock.advance(1_000);
    pod().active.add(r.id);
    await svc.stop(r);
    clock.advance(1_000);
    pod().messages.get(r.id)?.push(deliveredResult(), continuing());
    pod().active.add(r.id);
    await svc.pass();
    expect(interrupts()).toHaveLength(2);
    expect(pod().active.has(r.id)).toBe(false);
  });

  test("sweep_interrupts_when_the_messages_cannot_be_read", async () => {
    const { r } = await stoppedThenWoken();
    clock.advance(1_000);
    pod().messages.set(r.id, [webMsg("msg_from_the_web")]);
    onFetch = async (_method, path) => {
      if (path.includes(`/session/${r.id}/message`)) throw new Error("down");
    };
    await svc.pass();
    expect(interrupts()).toHaveLength(2);
    expect(pod().active.has(r.id)).toBe(false);
  });

  test("sweep_never_spares_our_own_prompt_on_a_fast_pod_clock", async () => {
    ws.set(U1, "ready");
    const ours = newMessageId();
    const r = await open({ last_message_id: ours });
    pod().messages.set(r.id, [
      { ...webMsg(ours), time: { created: clock.now() + 2_000 } },
    ]);
    pod().active.add(r.id);
    await svc.stop(r);
    pod().active.add(r.id);
    await svc.pass();
    expect(interrupts()).toHaveLength(2);
    expect(pod().active.has(r.id)).toBe(false);
  });

  test("sweep_ignores_rows_older_than_window", async () => {
    const { r, stopped } = await stoppedThenWoken();
    clock.advance(60_001);
    await svc.pass();
    expect(interrupts()).toHaveLength(1);
    expect(pod().active.has(r.id)).toBe(true);
    expect(await row(r.id)).toEqual(stopped);
  });

  test("sweep_skips_sleeping_workspace", async () => {
    const { r } = await stoppedThenWoken();
    ws.set(U1, "suspended");
    const before = [...fake.calls];
    await svc.pass();
    expect(fake.calls).toEqual(before);
    expect(ws.calls).not.toContain(`ensure ${U1}`);
    expect(pod().active.has(r.id)).toBe(true);
  });

  test("a_partly_answered_request_list_keeps_its_clock", async () => {
    ws.set(U1, "ready");
    const t0 = new Date(clock.now());
    const form = { id: "frm_1", title: "Schedule", fields: [field()] };
    const r = await open({
      state: "waiting",
      waiting_for: "permission",
      waiting_since: t0,
      pending: [
        { kind: "permission", id: "per_1", title: "bash", detail: "ls" },
        pendingOf("question", form) as EnginePending,
      ],
    });
    // per_1 was answered elsewhere; frm_1 has been waiting since t0.
    pod().forms.set(r.id, [form]);
    clock.advance(20 * MIN);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "waiting",
      waiting_for: "question",
      waiting_since: t0,
    });
    clock.advance(10 * MIN);
    await svc.pass();
    expect((await row(r.id)).error_code).toBe("request_expired");
  });

  test("a_send_clears_the_expiry_error", async () => {
    ws.set(U1, "ready");
    const r = await open({
      state: "error",
      error_code: "request_expired",
      error_message: EXPIRED,
    });
    const m = newMessageId();
    expect(await svc.send(r, "go on", m)).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(await row(r.id)).toMatchObject({
      state: "running",
      error_code: null,
      error_message: null,
    });
  });

  test("a_waiting_row_whose_pod_suspended_is_request_expired", async () => {
    const r = await open({
      state: "waiting",
      waiting_for: "permission",
      waiting_since: new Date(clock.now()),
      pending: [{ kind: "permission", id: "per_1", title: "bash", detail: "" }],
    });
    expect(await svc.pass()).toBe(1);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "request_expired",
      pending: null,
    });
    expect(fake.calls).toEqual([]);
    expect(ws.calls).not.toContain(`ensure ${U1}`);
  });

  test("a_running_row_whose_pod_went_away_is_interrupted", async () => {
    ws.set(U1, "absent");
    const r = await delivered();
    expect(await svc.pass()).toBe(1);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      error_message: RESTARTED,
    });
    expect(fake.calls).toEqual([]);
  });

  test("a_starting_workspace_moves_nothing", async () => {
    ws.set(U1, "starting");
    const rows = [
      await delivered(),
      await waitingOn("question"),
      await queuedRow(),
    ];
    ws.set(U1, "starting");
    expect(await svc.pass()).toBe(0);
    for (const r of rows) expect(await row(r.id)).toEqual(r);
    expect(fake.calls).toEqual([]);
    expect(ws.calls).not.toContain(`ensure ${U1}`);
  });

  test("a_revoked_workspace_revokes_open_rows", async () => {
    ws.set(U1, "revoked");
    const run = await delivered();
    const q = await queuedRow();
    const done = await open({ state: "idle" });
    expect(await svc.pass()).toBe(2);
    for (const id of [run.id, q.id])
      expect(await row(id)).toMatchObject({
        state: "error",
        error_code: "revoked",
        queued_text: null,
      });
    expect(await row(done.id)).toEqual(done);
    expect(fake.calls).toEqual([]);
  });

  test("a_queue_older_than_5_minutes_fails_even_on_a_ready_pod", async () => {
    ws.set(U1, "ready");
    const r = await queuedRow();
    pod().answer = (method, path) =>
      method === "POST" && path.endsWith("/api/session")
        ? new Response("{}", { status: 503 })
        : undefined;
    expect(await svc.pass()).toBe(0);
    expect(await row(r.id)).toMatchObject({
      state: "starting",
      queued_text: "p",
    });
    clock.advance(5 * MIN);
    expect(await svc.pass()).toBe(1);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "workspace_timeout",
      error_message: UNDELIVERED,
      queued_text: null,
      queued_message_id: null,
      queued_at: null,
    });
  });

  test("a_pod_that_never_gets_ready_times_out_after_5_minutes", async () => {
    ws.set(U1, "starting");
    const r = await queuedRow();
    clock.advance(5 * MIN - 1000);
    await svc.pass();
    expect((await row(r.id)).state).toBe("starting");
    clock.advance(1000);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "workspace_timeout",
      error_message: TIMEOUT,
    });
  });

  test("an_unavailable_engine_session_becomes_unknown_session", async () => {
    ws.set(U1, "ready");
    const r = await delivered();
    pod().sessions.delete(r.id);
    expect(await svc.pass()).toBe(1);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "unknown_session",
    });
  });

  test("one_bad_row_does_not_stop_the_pass", async () => {
    ws.set(U1, "ready");
    const bad = await delivered();
    const good = await delivered({ state: "waiting" });
    pod().active.add(good.id);
    pod().answer = (_m, path) =>
      path.endsWith(`/${bad.id}/message`)
        ? new Response(JSON.stringify({ data: 42 }))
        : undefined;
    expect(await svc.pass()).toBe(1);
    expect((await row(good.id)).state).toBe("running");
    expect(logs).toContain(`remote-sessions: pass ${bad.id} TypeError`);
  });

  test("a_hung_pod_does_not_stall_another_member", async () => {
    const SLUG2 = "9876543210";
    const cfg = { ...config, workspaces: testWorkspacesConfig };
    await seedWorkspace(db, cfg, U2, SLUG2);
    fake.pod(SLUG2);
    ws.set(U1, "ready");
    ws.set(U2, "ready");
    const mine = await delivered({ state: "waiting" });
    pod().active.add(mine.id);
    const theirs = [
      await open({ user_id: U2, last_message_id: newMessageId() }),
      await open({ user_id: U2, last_message_id: newMessageId() }),
    ].map((r) => r.id);
    const hung: string[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input));
      if (
        url.hostname.startsWith(`ws-${SLUG2}`) &&
        url.pathname.includes("/api/session")
      ) {
        hung.push(url.pathname);
        const signal = init?.signal as AbortSignal;
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    const s = new RemoteSessions(
      {
        ...deps,
        config: cfg,
        fetch: fetchFn,
        log: (l) => logs.push(l),
        workspaces: ws,
      },
      { timeoutMs: 20 },
    );
    expect(await s.pass()).toBe(1);
    expect((await row(mine.id)).state).toBe("running");
    // F14: after a member's first timeout, their other rows wait for the next pass.
    expect(
      theirs.filter((id) => hung.some((p) => p.includes(id))),
    ).toHaveLength(1);
    for (const id of theirs)
      expect((await s.owned(U2, id))?.state).toBe("running");
  });

  test("a_pod_that_hangs_on_the_job_read_costs_one_timeout", async () => {
    ws.set(U1, "ready");
    const rows = [await delivered(), await delivered()];
    const hung: string[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/opencode2/")) {
        hung.push(url.pathname);
        const signal = init?.signal as AbortSignal;
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    const s = new RemoteSessions(
      {
        ...deps,
        config: { ...config, workspaces: testWorkspacesConfig },
        fetch: fetchFn,
        log: (l) => logs.push(l),
        workspaces: ws,
      },
      { timeoutMs: 20 },
    );
    expect(await s.pass()).toBe(0);
    expect(hung).toHaveLength(1);
    expect(hung[0]).toMatch(/\/experimental\/job$/);
    for (const r of rows) expect((await row(r.id)).state).toBe("running");
  });

  test("pass_with_nothing_open_makes_no_call", async () => {
    await open({ state: "idle" });
    await open({ state: "error", error_code: "interrupted" });
    expect(await svc.pass()).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(ws.calls).toEqual([]);
  });

  // Cloud chats (D60, D61).
  const audits = (id: string) =>
    db.kysely
      .selectFrom("app.audit_log")
      .select(["action", "actor_sub", "after"])
      .where("target_id", "=", id)
      .execute();
  /** A cloud chat inserted directly, so a test can make more than the rate allows. */
  const chat = async (userId: string, title: string, createdAt: number) => {
    const id = newSessionId();
    await db.kysely
      .insertInto("app.remote_sessions")
      .values({
        id,
        user_id: userId,
        title,
        state: "idle",
        cloud_chat: true,
        created_at: new Date(createdAt),
      })
      .execute();
    return id;
  };
  const switches = () =>
    fake.calls.filter((c) => c.endsWith("/agent") || c.endsWith("/model"));

  test("create_chat_makes_an_idle_row_and_wakes_nothing", async () => {
    const id = newSessionId();
    expect(await svc.createChat(U1, { sessionId: id, title: "Plan" })).toEqual({
      sessionId: id,
      title: "Plan",
    });
    expect(await row(id)).toMatchObject({
      state: "idle",
      cloud_chat: true,
      engine_created: false,
      queued_text: null,
      queued_agent: null,
      queued_model: null,
    });
    expect(ws.calls).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(await audits(id)).toEqual([
      {
        action: "remote_session.create",
        actor_sub: U1,
        after: { title: "Plan", cloudChat: true },
      },
    ]);
  });

  test("create_chat_twice_is_one_row_and_one_audit_row", async () => {
    const id = newSessionId();
    await svc.createChat(U1, { sessionId: id, title: "First" });
    expect(
      await svc.createChat(U1, { sessionId: id, title: "Second" }),
    ).toEqual({ sessionId: id, title: "First" });
    expect(await svc.list(U1, 10)).toHaveLength(1);
    expect(await audits(id)).toHaveLength(1);
  });

  test("create_chat_with_another_members_id_is_exists", async () => {
    const id = newSessionId();
    await svc.createChat(U2, { sessionId: id, title: "Theirs" });
    expect(await svc.createChat(U1, { sessionId: id, title: "Mine" })).toBe(
      "exists",
    );
    expect((await svc.owned(U2, id))?.title).toBe("Theirs");
    // The member's own tool-started session is not echoed as a chat either.
    const tool = await open({ state: "idle" });
    expect(await svc.createChat(U1, { sessionId: tool.id, title: "x" })).toBe(
      "exists",
    );
    expect(await row(tool.id)).toEqual(tool);
  });

  test("the_21st_create_in_a_minute_is_rate_limited", async () => {
    const make = (u: string) =>
      svc.createChat(u, { sessionId: newSessionId(), title: "t" });
    for (let i = 0; i < 20; i++)
      expect(await make(U1)).toMatchObject({ title: "t" });
    expect(await make(U1)).toBe("rate_limited");
    expect(await make(U2)).toMatchObject({ title: "t" });
    clock.advance(60_001);
    expect(await make(U1)).toMatchObject({ title: "t" });
  });

  test("a_retried_create_is_not_rate_limited", async () => {
    const id = newSessionId();
    for (let i = 0; i < 20; i++)
      expect(
        await svc.createChat(U1, { sessionId: newSessionId(), title: "t" }),
      ).toMatchObject({ title: "t" });
    await svc.createChat(U2, { sessionId: id, title: "first" });
    for (let i = 0; i < 25; i++)
      expect(
        await svc.createChat(U2, { sessionId: id, title: "again" }),
      ).toEqual({ sessionId: id, title: "first" });
    expect(
      await svc.createChat(U2, { sessionId: newSessionId(), title: "t" }),
    ).toMatchObject({ title: "t" });
  });

  test("list_chats_pages_newest_first", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 53; i++)
      ids.push(await chat(U1, `c${i}`, clock.now() + i * 1000));
    const first = await svc.listChats(U1, undefined, 50);
    expect(first.chats).toHaveLength(50);
    expect(first.chats[0]).toEqual({ sessionId: ids[52], title: "c52" });
    expect(first.nextCursor).toBe(ids[3]);
    const second = await svc.listChats(U1, first.nextCursor as string, 50);
    expect(second).toEqual({
      chats: [2, 1, 0].map((i) => ({ sessionId: ids[i], title: `c${i}` })),
      nextCursor: null,
    });
  });

  test("list_chats_leaves_out_tool_started_sessions_and_other_members", async () => {
    const mine = await chat(U1, "mine", clock.now());
    await open({ state: "idle" });
    await chat(U2, "theirs", clock.now());
    expect(await svc.listChats(U1, undefined, 50)).toEqual({
      chats: [{ sessionId: mine, title: "mine" }],
      nextCursor: null,
    });
  });

  test("a_foreign_or_unknown_cursor_is_an_empty_page", async () => {
    await chat(U1, "old", clock.now() - 1000);
    const theirs = await chat(U2, "theirs", clock.now());
    const tool = await open({ state: "idle" });
    const empty = { chats: [], nextCursor: null };
    for (const cursor of [theirs, newSessionId(), tool.id])
      expect(await svc.listChats(U1, cursor, 50)).toEqual(empty);
  });

  test("a_first_cloud_send_creates_the_session_with_agent_and_model", async () => {
    ws.set(U1, "ready");
    const r = await open({
      state: "idle",
      engine_created: false,
      cloud_chat: true,
    });
    const m = newMessageId();
    expect(await svc.send(r, "hi", m, { agent: "plan", model: "m2" })).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(pod().sessions.get(r.id)).toEqual({
      title: "Task",
      agent: "plan",
      model: { id: "m2", providerID: "ocw-llms" },
    });
    expect(switches()).toEqual([]);
    expect(prompts()).toHaveLength(1);
  });

  test("a_later_send_switches_before_it_prompts", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle", cloud_chat: true });
    await svc.send(r, "hi", newMessageId(), { agent: "build", model: "m1" });
    expect(fake.calls.map((c) => c.split("/").at(-1))).toEqual([
      "workspaces",
      "agent",
      "model",
      "prompt",
    ]);
    expect(pod().sessions.get(r.id)).toEqual({
      title: "Task",
      agent: "build",
      model: { id: "m1", providerID: "ocw-llms" },
    });
    expect(await row(r.id)).toMatchObject({
      state: "running",
      queued_agent: null,
      queued_model: null,
    });
  });

  test("a_send_without_a_turn_sends_no_agent_or_model", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle", engine_created: false });
    await svc.send(r, "hi", newMessageId());
    const create = bodies.find((b) =>
      b.startsWith(`POST ${api}/session {`),
    ) as string;
    expect(
      Object.keys(JSON.parse(create.split(" ").slice(2).join(" "))),
    ).toEqual(["id", "title"]);
    const again = await open({ state: "idle" });
    await svc.send(again, "hi", newMessageId());
    expect(switches()).toEqual([]);
    expect(prompts()).toHaveLength(2);
  });

  test("a_send_to_a_sleeping_pod_keeps_agent_and_model_until_the_pass", async () => {
    const r = await open({
      state: "idle",
      engine_created: false,
      cloud_chat: true,
    });
    await svc.send(r, "hi", newMessageId(), { agent: "plan", model: "m2" });
    expect(await row(r.id)).toMatchObject({
      state: "starting",
      queued_agent: "plan",
      queued_model: "m2",
    });
    expect(fake.calls).toEqual([]);
    ws.set(U1, "ready");
    await svc.pass();
    expect(pod().sessions.get(r.id)).toMatchObject({
      agent: "plan",
      model: { id: "m2", providerID: "ocw-llms" },
    });
    expect(await row(r.id)).toMatchObject({
      state: "running",
      queued_text: null,
      queued_agent: null,
      queued_model: null,
    });
  });

  test("a_model_the_org_does_not_offer_is_refused_and_nothing_is_queued", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle", cloud_chat: true });
    expect(
      await svc.send(r, "hi", newMessageId(), { agent: "build", model: "m9" }),
    ).toEqual({
      error: "model_unavailable",
      message: "That model isn't available any more. Reload and try again.",
    });
    expect(fake.calls).toEqual([]);
    expect(await row(r.id)).toEqual(r);
  });

  test("a_failed_switch_is_request_failed_and_the_turn_stays_queued", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle", cloud_chat: true });
    pod().answer = (method, path) =>
      method === "POST" && path.endsWith("/agent")
        ? new Response("{}", { status: 502 })
        : undefined;
    expect(
      await svc.send(r, "x", newMessageId(), { agent: "plan", model: "m1" }),
    ).toMatchObject({ error: "request_failed", retryable: true });
    expect(await row(r.id)).toMatchObject({
      state: "starting",
      queued_text: "x",
      queued_agent: "plan",
      queued_model: "m1",
    });
    expect(prompts()).toEqual([]);
  });

  test("a_429_on_a_switch_still_retries", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle", cloud_chat: true });
    pod().answer = (method, path) =>
      method === "POST" && path.endsWith("/model")
        ? new Response("{}", { status: 429 })
        : undefined;
    expect(
      await svc.send(r, "x", newMessageId(), { model: "m1" }),
    ).toMatchObject({ error: "request_failed" });
    expect(await row(r.id)).toMatchObject({
      state: "starting",
      queued_model: "m1",
    });
    pod().answer = undefined;
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "running",
      queued_model: null,
    });
    expect(pod().sessions.get(r.id)?.model).toEqual({
      id: "m1",
      providerID: "ocw-llms",
    });
  });

  test("a_turn_the_pod_ends_with_no_route_is_model_unavailable", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle", cloud_chat: true });
    pod().noRoute.add(r.id);
    const m = newMessageId();
    expect(await svc.send(r, "hi", m, { model: "m2" })).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(await svc.pass()).toBe(1);
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "model_unavailable",
      error_message: POD_MODEL,
    });
    expect(await svc.read(await row(r.id), 30)).toMatchObject({
      status: "error",
      lastError: { code: "model_unavailable", message: POD_MODEL },
    });
  });

  test("a_turn_that_fails_otherwise_still_ends_idle", async () => {
    ws.set(U1, "ready");
    const r = await delivered({ cloud_chat: true });
    pod()
      .messages.get(r.id)
      ?.push({
        type: "idle",
        id: "msg_i",
        time: at,
        outcome: "failed",
        error: { type: "unknown", message: "boom" },
      });
    await svc.pass();
    expect(await row(r.id)).toMatchObject({ state: "idle", error_code: null });
  });

  test("an_error_clears_the_queued_agent_and_model", async () => {
    const r = await open({ state: "idle", cloud_chat: true });
    await svc.send(r, "hi", newMessageId(), { agent: "plan", model: "m1" });
    clock.advance(5 * MIN);
    await svc.pass();
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "workspace_timeout",
      queued_text: null,
      queued_agent: null,
      queued_model: null,
    });
  });

  test("a_send_that_would_open_a_sixth_session_is_refused", async () => {
    for (let i = 0; i < 5; i++) await open({ state: "running" });
    const r = await open({ state: "idle", cloud_chat: true });
    expect(await svc.send(r, "hi", newMessageId(), { agent: "build" })).toEqual(
      { error: "session_limit", message: LIMIT },
    );
    expect(await row(r.id)).toEqual(r);
    expect(ws.calls).toEqual([]);
  });

  test("a_send_to_an_open_session_is_not_counted", async () => {
    for (let i = 0; i < 4; i++) await open({ state: "running" });
    const r = await open({ state: "running", cloud_chat: true });
    const m = newMessageId();
    expect(await svc.send(r, "more", m, { agent: "build" })).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
  });

  test("a_tool_started_send_is_not_counted", async () => {
    for (let i = 0; i < 5; i++) await open({ state: "running" });
    const r = await open({ state: "idle" });
    const m = newMessageId();
    expect(await svc.send(r, "hi", m)).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
  });

  test("a_stop_naming_an_older_turn_is_different_turn", async () => {
    ws.set(U1, "ready");
    const r = await delivered({ cloud_chat: true });
    pod().active.add(r.id);
    expect(await svc.stop(r, newMessageId())).toEqual({
      stopped: false,
      reason: "different_turn",
    });
    expect(interrupts()).toEqual([]);
    expect(await row(r.id)).toEqual(r);
  });

  test("a_stop_naming_the_open_turn_stops_it", async () => {
    ws.set(U1, "ready");
    const r = await delivered({ cloud_chat: true });
    pod().active.add(r.id);
    expect(await svc.stop(r, r.last_message_id as string)).toEqual({
      stopped: true,
      reason: null,
    });
    expect(interrupts()).toEqual([`POST ${api}/session/${r.id}/interrupt`]);
    expect((await row(r.id)).error_code).toBe("interrupted");
  });

  test("a_stop_naming_the_queued_turn_stops_it", async () => {
    const old = newMessageId();
    const m = newMessageId();
    const r = await open({
      state: "starting",
      cloud_chat: true,
      last_message_id: old,
      queued_text: "p",
      queued_message_id: m,
      queued_at: new Date(clock.now()),
      queued_agent: "plan",
    });
    expect(await svc.stop(r, old)).toEqual({
      stopped: false,
      reason: "different_turn",
    });
    expect(await svc.stop(r, m)).toEqual({ stopped: true, reason: null });
    expect(await row(r.id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      queued_text: null,
      queued_agent: null,
    });
  });

  test("a_stop_without_a_message_id_is_unchanged", async () => {
    ws.set(U1, "ready");
    const r = await delivered({ cloud_chat: true });
    pod().active.add(r.id);
    expect(await svc.stop(r)).toEqual({ stopped: true, reason: null });
    expect(interrupts()).toHaveLength(1);
    expect((await row(r.id)).error_code).toBe("interrupted");
  });

  test("a_stop_on_an_ended_row_is_stopped_whatever_the_id", async () => {
    const r = await open({ state: "idle", cloud_chat: true });
    expect(await svc.stop(r, newMessageId())).toEqual({
      stopped: true,
      reason: null,
    });
    expect(await row(r.id)).toEqual(r);
  });

  // Cloud chat files and runs (D62).
  const MIB = 1024 * 1024;
  const file = (
    name: string,
    bytes: number,
    mime = "text/plain",
  ): EngineFile => ({
    name,
    mime,
    data: Buffer.alloc(bytes, name).toString("base64"),
  });
  const two = () => [
    file("a.txt", 3),
    file("b.bin", 5, "application/octet-stream"),
  ];
  const fileRows = (id: string) =>
    db.kysely
      .selectFrom("app.cloud_chat_files")
      .select(["message_id", "idx", "name", "mime"])
      .where("session_id", "=", id)
      .orderBy("message_id")
      .orderBy("idx")
      .execute();
  const runs = (id: string) =>
    db.kysely
      .selectFrom("app.cloud_chat_runs")
      .selectAll()
      .where("session_id", "=", id)
      .orderBy("created_at")
      .execute();
  const runOf = async (id: string, messageId: string) =>
    (await runs(id)).find((x) => x.message_id === messageId);
  /** The files of each prompt the pod got, in order. */
  const promptFiles = () =>
    bodies
      .filter(
        (b) => b.startsWith("POST ") && b.split(" ")[1]?.endsWith("/prompt"),
      )
      .map(
        (b) =>
          (JSON.parse(b.split(" ").slice(2).join(" ")).files ?? []) as {
            uri: string;
            name: string;
          }[],
      );
  const chatRow = () =>
    open({ state: "idle", engine_created: false, cloud_chat: true });

  test("a_cloud_send_with_files_to_a_sleeping_pod_waits_in_postgres", async () => {
    const r = await chatRow();
    const m = newMessageId();
    expect(await svc.send(r, "hi", m, { model: "m2", files: two() })).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(await fileRows(r.id)).toEqual([
      { message_id: m, idx: 0, name: "a.txt", mime: "text/plain" },
      {
        message_id: m,
        idx: 1,
        name: "b.bin",
        mime: "application/octet-stream",
      },
    ]);
    const [run] = await runs(r.id);
    expect(run).toMatchObject({
      message_id: m,
      user_id: U1,
      model_id: "m2",
      status: null,
    });
    expect(run?.id).toMatch(/^run_[a-f0-9]{32}$/);
    expect(runStatusOf(await row(r.id))).toBe("queued");
    expect(ws.calls).toContain(`ensure ${U1}`);
    expect(prompts()).toEqual([]);

    ws.set(U1, "ready");
    await svc.pass();
    expect(promptFiles()).toEqual([
      [
        { uri: `data:text/plain;base64,${two()[0]?.data}`, name: "a.txt" },
        {
          uri: `data:application/octet-stream;base64,${two()[1]?.data}`,
          name: "b.bin",
        },
      ],
    ]);
    expect(await fileRows(r.id)).toEqual([]);
    expect(runStatusOf(await row(r.id))).toBe("running");
    expect(await runs(r.id)).toHaveLength(1);
  });

  test("a_repeated_send_with_files_prompts_once", async () => {
    ws.set(U1, "ready");
    const r = await chatRow();
    const m = newMessageId();
    expect(await svc.send(r, "hi", m, { files: two() })).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(await svc.send(await row(r.id), "hi", m, { files: two() })).toEqual({
      messageId: m,
      alreadyPresent: true,
    });
    expect(prompts()).toHaveLength(1);
    expect(await runs(r.id)).toHaveLength(1);
    expect(await fileRows(r.id)).toEqual([]);
  });

  test("a_send_without_a_model_records_the_org_default", async () => {
    await db.kysely.deleteFrom("app.org_config_versions").execute();
    await publishModel(deps, "ocw-llms/m1");
    try {
      const r = await chatRow();
      const m = newMessageId();
      await svc.send(r, "hi", m, { agent: "plan" });
      expect((await runOf(r.id, m))?.model_id).toBe("m1");
      // No default and no model: the run still counts, with no model.
      const other = await chatRow();
      await db.kysely.deleteFrom("app.org_config_versions").execute();
      const n = newMessageId();
      await svc.send(other, "hi", n);
      expect((await runOf(other.id, n))?.model_id).toBeNull();
    } finally {
      await db.kysely.deleteFrom("app.org_config_versions").execute();
    }
  });

  test("the_newest_run_reads_the_row", async () => {
    const r = await open({ state: "idle", cloud_chat: true });
    expect(runStatusOf(r)).toBe("completed");
    const read = async (over: Partial<RemoteSessionRow>) =>
      runStatusOf({ ...(await row(r.id)), ...over });
    expect(await read({ state: "starting" })).toBe("queued");
    expect(await read({ state: "running", queued_text: "x" })).toBe("queued");
    expect(await read({ state: "running" })).toBe("running");
    expect(await read({ state: "waiting" })).toBe("waiting");
    expect(await read({ state: "error", error_code: "interrupted" })).toBe(
      "cancelled",
    );
    expect(
      await read({ state: "error", error_code: "workspace_timeout" }),
    ).toBe("failed");
    // A stop through the service, then an end through endOnAccessEnd's bulk update.
    ws.set(U1, "ready");
    await svc.send(r, "hi", newMessageId());
    await svc.stop(await row(r.id));
    expect(runStatusOf(await row(r.id))).toBe("cancelled");
    await svc.send(await row(r.id), "again", newMessageId());
    await svc.endOnAccessEnd(U1);
    expect(runStatusOf(await row(r.id))).toBe("failed");
  });

  test("the_next_send_stamps_the_previous_run", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle", cloud_chat: true });
    const [m1, m2, m3] = [newMessageId(), newMessageId(), newMessageId()];
    await svc.send(r, "one", m1);
    await db.kysely
      .updateTable("app.remote_sessions")
      .set({ state: "idle" })
      .where("id", "=", r.id)
      .execute();
    await svc.send(await row(r.id), "two", m2);
    expect((await runOf(r.id, m1))?.status).toBe("completed");
    expect((await runOf(r.id, m2))?.status).toBeNull();
    // A follow-up that steers a running turn.
    expect((await row(r.id)).state).toBe("running");
    await svc.send(await row(r.id), "three", m3);
    expect((await runOf(r.id, m2))?.status).toBe("unknown");
    expect((await runOf(r.id, m3))?.status).toBeNull();
    expect((await runOf(r.id, m1))?.status).toBe("completed");
  });

  test("a_requeue_after_an_error_with_the_same_message_id", async () => {
    const r = await chatRow();
    const m = newMessageId();
    await svc.send(r, "hi", m, { files: two() });
    await svc.stop(await row(r.id), m);
    expect((await row(r.id)).error_code).toBe("interrupted");
    expect(await fileRows(r.id)).toHaveLength(2);
    expect(await svc.send(await row(r.id), "hi", m, { files: two() })).toEqual({
      messageId: m,
      alreadyPresent: false,
    });
    expect(await fileRows(r.id)).toHaveLength(2);
    expect(await runs(r.id)).toHaveLength(1);
    expect(runStatusOf(await row(r.id))).toBe("queued");
    expect((await runOf(r.id, m))?.status).toBeNull();
    ws.set(U1, "ready");
    await svc.pass();
    expect(prompts()).toHaveLength(1);
    expect(promptFiles()[0]).toHaveLength(2);
    expect(await fileRows(r.id)).toEqual([]);
  });

  test("a_message_sent_again_after_a_later_one_is_the_newest_run", async () => {
    const r = await chatRow();
    const [m1, m2] = [newMessageId(), newMessageId()];
    await svc.send(r, "one", m1);
    await svc.stop(await row(r.id), m1);
    await svc.send(await row(r.id), "two", m2);
    await svc.stop(await row(r.id), m2);
    expect((await runOf(r.id, m1))?.status).toBe("cancelled");
    await svc.send(await row(r.id), "one", m1, { model: "m2" });
    expect(await runs(r.id)).toMatchObject([
      { message_id: m2, status: "cancelled" },
      { message_id: m1, status: null, model_id: "m2" },
    ]);
  });

  test(
    "a_file_delivery_waits_for_the_gate",
    async () => {
      const r = await chatRow();
      await svc.send(r, "hi", newMessageId(), {
        files: [file("big.bin", 9 * MIB)],
      });
      const release = svc.fileGate.tryTake() as () => void;
      ws.set(U1, "ready");
      await svc.pass();
      expect(prompts()).toEqual([]);
      expect(await row(r.id)).toMatchObject({
        state: "starting",
        error_code: null,
      });
      expect(await fileRows(r.id)).toHaveLength(1);
      release();
      let held: boolean | undefined;
      fake.pod(SLUG).inspect = () => {
        held = svc.fileGate.tryTake() === null;
      };
      await svc.pass();
      expect(held).toBe(true);
      expect(prompts()).toHaveLength(1);
      expect(await fileRows(r.id)).toEqual([]);
      expect(svc.fileGate.tryTake()).not.toBeNull();
    },
    SLOW_STORE_MS,
  );

  test(
    "a_file_message_that_never_gets_the_gate_ends_undelivered",
    async () => {
      const r = await chatRow();
      await svc.send(r, "hi", newMessageId(), {
        files: [file("big.bin", 9 * MIB)],
      });
      svc.fileGate.tryTake();
      ws.set(U1, "ready");
      clock.advance(5 * MIN);
      await svc.pass();
      expect(await row(r.id)).toMatchObject({
        state: "error",
        error_code: "workspace_timeout",
        error_message: UNDELIVERED,
      });
      expect(logs).toContain(`remote-sessions: queue deadline ${r.id} ready`);
    },
    SLOW_STORE_MS,
  );

  test("a_stopped_messages_files_do_not_ride_on_the_next", async () => {
    const r = await chatRow();
    const m = newMessageId();
    await svc.send(r, "one", m, { files: [file("old.txt", 3)] });
    await svc.stop(await row(r.id), m);
    await svc.send(await row(r.id), "two", newMessageId(), {
      files: [file("new.txt", 3)],
    });
    ws.set(U1, "ready");
    await svc.pass();
    expect(promptFiles()[0]?.map((f) => f.name)).toEqual(["new.txt"]);
  });

  test("a_send_stamps_only_its_own_chats_run", async () => {
    const [a, b] = [await chatRow(), await chatRow()];
    const m = newMessageId();
    await svc.send(a, "one", m);
    await svc.send(b, "two", newMessageId());
    expect((await runOf(a.id, m))?.status).toBeNull();
  });

  test(
    "a_small_file_delivery_skips_the_gate",
    async () => {
      const r = await chatRow();
      await svc.send(r, "hi", newMessageId(), {
        files: [file("small.bin", 8 * MIB)],
      });
      expect(svc.fileGate.tryTake()).not.toBeNull();
      ws.set(U1, "ready");
      await svc.pass();
      expect(prompts()).toHaveLength(1);
      expect((await row(r.id)).state).toBe("running");
    },
    SLOW_STORE_MS,
  );

  test("a_send_to_a_ready_pod_does_not_read_its_files_back", async () => {
    ws.set(U1, "ready");
    const r = await chatRow();
    const from = vi.spyOn(db.kysely, "selectFrom");
    try {
      await svc.send(r, "hi", newMessageId(), { files: two() });
      expect(
        from.mock.calls.filter(([t]) => String(t).includes("cloud_chat_files")),
      ).toEqual([]);
    } finally {
      from.mockRestore();
    }
    expect(promptFiles()[0]?.map((f) => f.uri)).toEqual(
      two().map((f) => `data:${f.mime};base64,${f.data}`),
    );
    expect(await fileRows(r.id)).toEqual([]);
  });

  test("the_pass_delivers_files_as_base64_from_sql", async () => {
    const bytes = randomBytes(MIB);
    const r = await chatRow();
    await svc.send(r, "hi", newMessageId(), {
      files: [
        { name: "r.bin", mime: "image/png", data: bytes.toString("base64") },
      ],
    });
    ws.set(U1, "ready");
    await svc.pass();
    const uri = promptFiles()[0]?.[0]?.uri ?? "";
    expect(uri.startsWith("data:image/png;base64,")).toBe(true);
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    expect(sha(Buffer.from(uri.split(",")[1] ?? "", "base64"))).toBe(
      sha(bytes),
    );
  });

  test("a_failed_file_delivery_waits_30_s", async () => {
    const r = await chatRow();
    await svc.send(r, "hi", newMessageId(), { files: two() });
    ws.set(U1, "ready");
    pod().answer = (method, path) =>
      method === "POST" && path.endsWith("/prompt")
        ? new Response("{}", { status: 500 })
        : undefined;
    await svc.pass();
    expect(prompts()).toHaveLength(1);
    pod().answer = undefined;
    clock.advance(29_000);
    await svc.pass();
    expect(prompts()).toHaveLength(1);
    expect((await row(r.id)).error_code).toBeNull();
    clock.advance(1_000);
    await svc.pass();
    expect(prompts()).toHaveLength(2);
    expect((await row(r.id)).state).toBe("running");
  });

  test("a_new_send_is_not_held_by_an_earlier_file_failure", async () => {
    const r = await chatRow();
    ws.set(U1, "ready");
    pod().answer = (method, path) =>
      method === "POST" && path.endsWith("/prompt")
        ? new Response("{}", { status: 500 })
        : undefined;
    await svc.send(r, "hi", newMessageId(), { files: two() });
    pod().answer = undefined;
    await svc.stop(await row(r.id));
    const m2 = newMessageId();
    expect(
      await svc.send(await row(r.id), "again", m2, { files: two() }),
    ).toEqual({ messageId: m2, alreadyPresent: false });
    expect(prompts()).toHaveLength(2);
    expect((await row(r.id)).state).toBe("running");
  });

  test(
    "a_ready_pod_send_waits_for_a_busy_gate",
    async () => {
      const r = await chatRow();
      ws.set(U1, "ready");
      const release = svc.fileGate.tryTake() as () => void;
      const m = newMessageId();
      expect(
        await svc.send(r, "hi", m, { files: [file("big.bin", 9 * MIB)] }),
      ).toEqual({ messageId: m, alreadyPresent: false });
      expect(prompts()).toEqual([]);
      expect(await fileRows(r.id)).toHaveLength(1);
      release();
      await svc.pass();
      expect(prompts()).toHaveLength(1);
      expect(await fileRows(r.id)).toEqual([]);
    },
    SLOW_STORE_MS,
  );

  test("a_send_to_a_row_that_is_not_a_cloud_chat_keeps_refusing_files", async () => {
    ws.set(U1, "ready");
    const r = await open({ state: "idle" });
    expect(
      await svc.send(r, "hi", newMessageId(), { files: two() }),
    ).toMatchObject({ error: "files_unsupported" });
    expect(await row(r.id)).toEqual(r);
    expect(await fileRows(r.id)).toEqual([]);
    expect(await runs(r.id)).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  test("waiting_files_are_swept_when_the_queue_ends", async () => {
    const r = await chatRow();
    await svc.send(r, "hi", newMessageId(), { files: two() });
    await svc.stop(await row(r.id));
    expect((await row(r.id)).state).toBe("error");
    expect(await fileRows(r.id)).toHaveLength(2);
    await svc.pass();
    expect(await fileRows(r.id)).toEqual([]);
  });

  test("a_cloud_send_with_files_is_audited_by_count_and_size", async () => {
    const r = await chatRow();
    await svc.send(r, "hi", newMessageId(), { files: two() });
    const rows = await audits(r.id);
    expect(rows).toEqual([
      {
        action: "remote_session.send",
        actor_sub: U1,
        after: { files: 2, bytes: 8 },
      },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/a\.txt|b\.bin/);
    expect(logs.join("\n")).not.toMatch(/a\.txt|b\.bin/);
  });
});

forEachPostgresPair("remote-session cap on PostgreSQL", ({ a, b, config }) => {
  beforeEach(async () => {
    await seedUser(a, U1);
  });

  test("parallel_sends_cannot_open_a_sixth", async () => {
    const insert = async (state: "running" | "idle", cloudChat: boolean) => {
      const id = newSessionId();
      await a.kysely
        .insertInto("app.remote_sessions")
        .values({ id, user_id: U1, title: "t", state, cloud_chat: cloudChat })
        .execute();
      return id;
    };
    for (let i = 0; i < 4; i++) await insert("running", false);
    const idle = await Promise.all(
      Array.from({ length: 4 }, () => insert("idle", true)),
    );
    const svcs = [a, b].map(
      (db) =>
        new RemoteSessions({
          ...makeTestDeps({ db, config }),
          workspaces: fakeWorkspaces(),
        }),
    );
    const answers = await Promise.all(
      idle.map(async (id, i) => {
        const s = svcs[i % 2] as RemoteSessions;
        const r = (await s.owned(U1, id)) as RemoteSessionRow;
        return s.send(r, "hi", newMessageId(), { agent: "build" });
      }),
    );
    expect(answers.filter((x) => "error" in x)).toEqual(
      Array.from({ length: 3 }, () => ({
        error: "session_limit",
        message: LIMIT,
      })),
    );
    const { n } = await a.kysely
      .selectFrom("app.remote_sessions")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("state", "in", ["starting", "running", "waiting"])
      .executeTakeFirstOrThrow();
    expect(Number(n)).toBe(5);
  });
});
