import { setTimeout as sleep } from "node:timers/promises";
import { accepts, type RemoteSessionReadResult } from "@open-cowork/contract";
import { type Config, listAudit } from "@open-cowork/core";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { listRunners } from "../desktop-runners/registry.js";
import { createApp } from "../http/app.js";
import { internalApp } from "../mcp/internal-app.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import { fakeEngine } from "../testing/fake-engine.js";
import { fakeRunner, inventory } from "../testing/fake-runner.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedDesktopSession,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { RemoteSessions } from "./service.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
type Json = any;
const NEEDS_PERSON =
  "A permission on a computer can be answered only by a person, at that computer or in the OpenWork app.";
const withMcp = (config: Config): Config => ({
  ...config,
  workspaces: testWorkspacesConfig,
  desktopRunners: true,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "intro" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    exchangeClientSecret: "x",
    internalPort: 8081,
  },
});
const transcript: RemoteSessionReadResult = {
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
      text: "Done.",
      truncated: false,
      toolCalls: [],
      error: null,
    },
  ],
  nextCursor: null,
};
type Computer = ReturnType<typeof fakeRunner> & {
  id: string;
  sessionId: string;
};

forEachServerEngine("a member's computers as task targets", (ctx) => {
  const { db, clock } = ctx;
  let on: ServerDeps;
  let app: Hono<AppEnv>;
  let internal: Hono<AppEnv>;
  let mac: Computer;
  /** A tool token of another of U1's desktops, and that desktop's own bearer. */
  let agent: string;
  let phone: string;
  let n = 0;

  const connect = async (userId: string, runnerId: string) => {
    const runner = fakeRunner(app, await createDesktopSessionRow(db, userId));
    await runner.mint({ runnerId });
    const row = (await listRunners(on, userId)).find(
      (r) => r.runner_ref === runnerId,
    );
    if (!row?.session_id) throw new Error("no runner");
    return Object.assign(runner, { id: row.id, sessionId: row.session_id });
  };
  const allow = async (c: Computer, over: Record<string, unknown> = {}) => {
    await c.call("PUT", "/v1/session-runners/sessions", {
      access: "created",
      chosen: true,
    });
    await c.call("PUT", "/v1/automation-runner/inventory", inventory(over));
  };
  const toolToken = async (userId: string, sessionId: string) =>
    (
      await mintDesktopToken(
        db,
        userId,
        sessionId,
        ["mcp:read", "mcp:write"],
        new Date(clock.now()),
      )
    ).token;

  beforeEach(async () => {
    on = makeTestDeps(
      { db, config: withMcp(ctx.config) },
      {
        now: clock.now,
        models: {
          offeredModels: async () => ["m1"],
        } as unknown as ServerDeps["models"],
      },
    );
    on.remoteSessions = new RemoteSessions({
      ...on,
      fetch: fakeEngine().fetch,
      workspaces: fakeWorkspaces(),
    });
    app = createApp(on);
    internal = internalApp(on);
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    mac = await connect(U1, "desktop-runner-1");
    await allow(mac);
    agent = await toolToken(U1, await seedDesktopSession(db, U1));
    phone = await createDesktopSessionRow(db, U1);
  });

  const tool = async (name: string, args: object = {}, bearer = agent) => {
    const r = await request(internal, "POST", "/mcp/remote-session", {
      host: "open-cowork-internal.open-cowork.svc.cluster.local:8081",
      bearer,
      body: {
        jsonrpc: "2.0",
        id: ++n,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });
    const { result } = (await r.json()) as Json;
    return result.isError === true
      ? { refused: result.content[0].text as string }
      : result.structuredContent;
  };
  const act = async (
    action: string,
    body: object,
    bearer = phone,
    env?: { wsOwner: string },
  ) => {
    const r = await request(app, "POST", `/v1/remote-sessions/${action}`, {
      host: PUBLIC,
      bearer,
      body,
      env,
      headers: { "content-length": String(JSON.stringify(body).length) },
    });
    return { status: r.status, body: (await r.json()) as Json };
  };
  const status = async (body: object, bearer = phone) => {
    const r = await act("status", body, bearer);
    expect(r.status).toBe(200);
    expect(accepts.remoteSessionStatusResult(r.body)).toBe(true);
    return r.body.threads;
  };
  const cmd = (id: string, op: string, body?: object) =>
    mac.call("POST", `/v1/remote-session-commands/${id}/${op}`, body);
  const create = async (over: object = {}) =>
    tool("create", { prompt: "go\nnow", computerId: mac.id, ...over });
  const running = async (): Promise<string> => {
    const { sessionId } = await create();
    await cmd(sessionId, "claim");
    await cmd(sessionId, "complete", {
      status: "delivered",
      sessionId: "native_1",
      workspaceId: "ws_1",
    });
    return sessionId;
  };
  const report = (id: string, body: object) =>
    cmd(id, "session", { observedAt: clock.now(), ...body });
  const asksPermission = async () => {
    const id = await running();
    await report(id, {
      status: "waiting",
      waitingFor: "permission",
      pending: {
        kind: "permission",
        requestId: "per_1",
        title: "bash",
        detail: "ls",
      },
    });
    return id;
  };
  /** The computer takes the next request and answers it. */
  const serve = async (action: string, result: object) => {
    const path = "/v1/remote-session-requests";
    for (let i = 0; i < 200; i++) {
      const { items } = (await (
        await mac.call("GET", `${path}/pending`)
      ).json()) as Json;
      const id = items[0]?.requestId;
      if (id !== undefined) {
        const { assignment } = (await (
          await mac.call("POST", `${path}/${id}/claim`)
        ).json()) as Json;
        expect(assignment.action).toBe(action);
        const done = await mac.call("POST", `${path}/${id}/complete`, {
          status: "done",
          outcome: { action, result },
        });
        expect(done.status).toBe(200);
        return assignment.input;
      }
      await sleep(5);
    }
    throw new Error("no request reached the computer");
  };
  /** Both sides of one follow-up: what the computer read, and what the caller got. */
  const relayed = async <T>(call: Promise<T>, action: string, res: object) => {
    const [input, out] = await Promise.all([serve(action, res), call]);
    return { input, out };
  };
  const rows = () =>
    db.kysely.selectFrom("app.remote_sessions").select("id").execute();

  test("computers_lists_only_the_callers_runners", async () => {
    const theirs = await connect(U2, "desktop-runner-2");
    await allow(theirs);
    expect(await tool("computers")).toEqual({
      computers: [
        {
          computerId: mac.id,
          label: "Studio",
          platform: "darwin",
          appVersion: "0.18.82",
          connected: true,
          allowsTasks: true,
          thisComputer: false,
          workspaces: [{ workspaceId: "ws_1", name: "Notes", active: true }],
        },
      ],
    });
  });

  test("computers_marks_the_computer_the_chat_runs_on", async () => {
    const other = await connect(U1, "desktop-runner-2");
    const { computers } = await tool(
      "computers",
      {},
      await toolToken(U1, mac.sessionId),
    );
    const mine = Object.fromEntries(
      computers.map((c: Json) => [c.computerId, c.thisComputer]),
    );
    expect(mine).toEqual({ [mac.id]: true, [other.id]: false });
  });

  test("computers_shows_one_that_has_not_reported_or_went_quiet", async () => {
    const fresh = await connect(U1, "desktop-runner-2");
    clock.advance(10 * 60_000 + 1);
    await fresh.mint({ runnerId: "desktop-runner-2" });
    const { computers } = await tool(
      "computers",
      {},
      await toolToken(U1, await seedDesktopSession(db, U1)),
    );
    expect(computers).toMatchObject([
      {
        computerId: fresh.id,
        label: null,
        connected: true,
        allowsTasks: false,
        workspaces: [],
      },
      { computerId: mac.id, connected: false, allowsTasks: true },
    ]);
  });

  test("computers_is_empty_with_the_switch_off", async () => {
    on.config.desktopRunners = false;
    expect(await tool("computers")).toEqual({ computers: [] });
  });

  test("create_with_a_computer_id_answers_the_desktop_shape", async () => {
    const out = await create();
    expect(out).toEqual({
      target: "desktop",
      commandId: out.sessionId,
      sessionId: expect.stringMatching(/^ses_/),
      computerId: mac.id,
      workspaceId: "ws_1",
      state: "starting",
      title: "go",
    });
  });

  test("create_passes_the_workspace_and_the_callers_own_session", async () => {
    expect(await create({ workspaceId: "ws_9" })).toEqual({
      refused: "That computer has no such workspace.",
    });
    expect(
      await tool(
        "create",
        { prompt: "go", computerId: mac.id },
        await toolToken(U1, mac.sessionId),
      ),
    ).toEqual({
      refused: "That is the computer you are using. Pick another one.",
    });
    expect(await rows()).toEqual([]);
  });

  test("a_workspace_id_without_a_computer_is_refused", async () => {
    const out = await tool("create", { prompt: "go", workspaceId: "ws_1" });
    expect(out.refused).toMatch(/computerId/);
    expect((await tool("create", { prompt: "go", computerId: "x" })).refused)
      // Not a uuid.
      .toBeTypeOf("string");
    expect(await rows()).toEqual([]);
  });

  test("status_read_send_stop_and_answer_work_on_a_desktop_task", async () => {
    const sessionId = await running();
    const shape = {
      target: "desktop",
      commandId: sessionId,
      sessionId,
      computerId: mac.id,
      workspaceId: "ws_1",
    };
    const { threads } = await tool("status", { sessionIds: [sessionId] });
    expect(threads).toMatchObject([
      { ref: sessionId, state: "running", computerLabel: "Studio" },
    ]);

    const read = await relayed(
      tool("read", { sessionId, limit: 5 }),
      "read",
      // What the computer sends can't name another task.
      { ...transcript, target: "cloud", sessionId: "ses_x", commandId: "x" },
    );
    expect(read.input).toEqual({ from: "end", cursor: null, limit: 5 });
    expect(read.out).toEqual({ ...transcript, ...shape });

    const sent = await relayed(
      tool("send", { sessionId, prompt: "and then?" }),
      "send",
      { messageId: null, alreadyPresent: false },
    );
    expect(sent.input.prompt).toBe("and then?");
    expect(sent.out).toEqual({
      ...shape,
      messageId: sent.input.messageId,
      state: "sent",
    });

    await report(sessionId, {
      status: "waiting",
      waitingFor: "question",
      pending: {
        kind: "question",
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
    const answered = await relayed(
      tool("answer", {
        sessionId,
        requestId: "q_1",
        kind: "question",
        answers: [["yes"]],
      }),
      "answer",
      { requestId: "q_1", alreadyAnswered: false },
    );
    expect(answered.out).toEqual({
      ...shape,
      answeredRequestId: "q_1",
      state: "answered",
    });

    // Someone typed at the computer since our last message, so the turn there is theirs.
    const kept = { stopped: false, reason: "different_turn" };
    const theirs = await relayed(tool("stop", { sessionId }), "stop", kept);
    expect(theirs.out).toEqual({ ...shape, ...kept });
    const stopped = await relayed(tool("stop", { sessionId }), "stop", {
      stopped: true,
      reason: null,
    });
    expect(stopped.out).toEqual({ ...shape, stopped: true });
    for (const action of ["create", "send", "answer", "stop"])
      expect(
        (
          await listAudit(db, { limit: 1, action: `remote_session.${action}` })
        ).at(0)?.after,
      ).toMatchObject({ source: "tool", callerSession: expect.any(String) });
  });

  test("the_tools_name_the_session_they_run_in", async () => {
    const sessionId = await running();
    const own = await toolToken(U1, mac.sessionId);
    const refused =
      "This task runs on the computer you are using. Work with it there.";
    for (const [name, args] of [
      ["read", {}],
      ["send", { prompt: "x" }],
      ["answer", { requestId: "q_1", kind: "dismiss" }],
    ] as const)
      expect(await tool(name, { sessionId, ...args }, own)).toEqual({
        refused,
      });
  });

  test("a_permission_answer_by_the_tool_is_refused_for_a_desktop_task", async () => {
    const sessionId = await asksPermission();
    for (const decision of ["once", "reject"])
      expect(
        await tool("answer", {
          sessionId,
          requestId: "per_1",
          kind: "permission",
          decision,
        }),
      ).toEqual({ refused: NEEDS_PERSON });
  });

  test("status_by_command_id_finds_a_desktop_task", async () => {
    const id = await running();
    const [thread] = await status({ threads: [{ commandId: id }] });
    expect(thread).toMatchObject({
      ref: id,
      target: "desktop",
      state: "running",
      sessionId: id,
      computerId: mac.id,
      computerLabel: "Studio",
      workspaceId: "ws_1",
    });
    const named = [{ commandId: id, version: thread.version }];
    expect(await status({ threads: named })).toEqual([
      { ref: id, changed: false, version: thread.version },
    ]);
    // The long poll returns when a report moves the row.
    const poll = status({ threads: named, waitMs: 20_000 });
    await report(id, { status: "idle", finalText: "Done." });
    expect(await poll).toMatchObject([
      { ref: id, changed: true, state: "idle", preview: "Done." },
    ]);
  });

  test("the_action_route_relays_to_the_computer", async () => {
    const sessionId = await asksPermission();
    const { out } = await relayed(
      act("answer", {
        sessionId,
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      }),
      "answer",
      { requestId: "per_1", alreadyAnswered: false },
    );
    expect(out).toEqual({
      status: 200,
      body: { requestId: "per_1", alreadyAnswered: false },
    });
    const read = await relayed(act("read", { sessionId }), "read", transcript);
    expect(read.out.body).toEqual(transcript);
    const messageId = "msg_1";
    const sent = await relayed(
      act("send", { sessionId, prompt: "more", messageId }),
      "send",
      { messageId, alreadyPresent: false },
    );
    expect(sent.out.body).toEqual({ messageId, alreadyPresent: false });
    const stop = { stopped: true, reason: null };
    const stopped = await relayed(
      act("stop", { sessionId, messageId: "msg_typed_there" }),
      "stop",
      stop,
    );
    // The computer stops nothing when this is not its newest message.
    expect(stopped.input).toEqual({ messageId: "msg_typed_there" });
    expect(stopped.out.body).toEqual(stop);
    for (const action of ["answer", "send", "stop"])
      expect(
        (
          await listAudit(db, { limit: 1, action: `remote_session.${action}` })
        ).at(0)?.after,
      ).toMatchObject({ source: "app", callerSession: expect.any(String) });
  });

  test("a_workspace_session_and_the_tasks_own_computer_are_refused", async () => {
    const sessionId = await asksPermission();
    const answer = {
      sessionId,
      kind: "permission",
      requestId: "per_1",
      decision: "once",
    };
    const browser = await createDesktopSessionRow(db, U1, "workspace");
    const refused = await act("answer", answer, browser, { wsOwner: U1 });
    expect(refused.body).toMatchObject({ error: "permission_needs_person" });
    // The computer's own sign-in.
    const own = await act("answer", answer, mac.session);
    expect(own.body).toMatchObject({ error: "own_computer" });
    for (const [action, more] of [
      ["read", {}],
      ["send", { prompt: "x", messageId: "msg_1" }],
    ] as const)
      expect(
        (await act(action, { sessionId, ...more }, mac.session)).body,
      ).toMatchObject({ error: "own_computer" });
  });

  test("another_members_desktop_task_is_404", async () => {
    const id = await running();
    const theirs = await createDesktopSessionRow(db, U2);
    for (const [action, more] of [
      ["read", {}],
      ["send", { prompt: "x", messageId: "msg_1" }],
      ["stop", {}],
      ["answer", { kind: "dismiss", requestId: "q" }],
    ] as const)
      expect(
        (await act(action, { sessionId: id, ...more }, theirs)).status,
      ).toBe(404);
    const [thread] = await status({ threads: [{ commandId: id }] }, theirs);
    expect(thread).toMatchObject({
      ref: id,
      error: { code: "unknown_session", message: "No such task." },
    });
  });
});
