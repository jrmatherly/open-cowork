import { createHash, randomUUID } from "node:crypto";
import {
  accepts,
  type RemoteSessionPending as Pending,
} from "@open-cowork/contract";
import { listAudit } from "@open-cowork/core";
import {
  forEachPostgresPair,
  testWorkspacesConfig,
} from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { listRunners } from "../desktop-runners/registry.js";
import type { RunnerCaller } from "../desktop-runners/tokens.js";
import { createApp } from "../http/app.js";
import { UpstreamUnavailable } from "../models/errors.js";
import { fakeEngine } from "../testing/fake-engine.js";
import { fakeRunner, inventory } from "../testing/fake-runner.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import {
  createDesktopSessionRow,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { type Caller, DesktopSessions } from "./desktop.js";
import { newMessageId, newSessionId } from "./engine.js";
import type { ActionResult } from "./row.js";
import { RemoteSessions } from "./service.js";
import { pendingView, type RemoteSessionRow, threadOf } from "./view.js";

const PROVIDER = "lpr_ocw_llms";
const MIN = 60_000;
const APP: Caller = { source: "app", desktopSessionId: null };
const PROMPT = "Tidy the invoices\nand say nothing";
const WORK = "/v1/automation-runner/work";
const cmd = (id: string, op: string) =>
  `/v1/remote-session-commands/${id}/${op}`;
const offered = (ids: string[]) =>
  ({ offeredModels: async () => ids }) as unknown as ServerDeps["models"];
const model = (modelId: string, providerId = PROVIDER) => ({
  providerId,
  modelId,
  name: modelId,
});
const workspace = (over: Record<string, unknown> = {}) => ({
  ...inventory().workspaces[0],
  ...over,
});

type Runner = ReturnType<typeof fakeRunner> & {
  id: string;
  sessionId: string;
};
const codeOf = (r: ActionResult<RemoteSessionRow>) =>
  "error" in r ? r.error : r.state;

forEachServerEngine("tasks on a computer", ({ db, config, deps, clock }) => {
  let ws: ReturnType<typeof fakeWorkspaces>;
  let engine: ReturnType<typeof fakeEngine>;
  let logs: string[];
  let on: ServerDeps;
  let app: Hono<AppEnv>;
  let svc: RemoteSessions;
  let mac: Runner;

  /** A connected computer whose owner allowed tasks, unless told otherwise. */
  const connect = async (
    userId: string,
    runnerId: string,
    { access = "created", inv = inventory() as unknown } = {},
  ): Promise<Runner> => {
    const runner = fakeRunner(app, await createDesktopSessionRow(db, userId));
    expect((await runner.mint({ runnerId })).status).toBe(200);
    const row = (await listRunners(on, userId)).find(
      (r) => r.runner_ref === runnerId,
    );
    if (row === undefined) throw new Error("no runner");
    if (access !== "")
      await runner.call("PUT", "/v1/session-runners/sessions", {
        access,
        chosen: true,
      });
    if (inv !== null)
      await runner.call("PUT", "/v1/automation-runner/inventory", inv);
    return Object.assign(runner, {
      id: row.id,
      sessionId: row.session_id as string,
    });
  };

  beforeEach(async () => {
    ws = fakeWorkspaces();
    engine = fakeEngine();
    logs = [];
    on = {
      ...deps,
      config: {
        ...config,
        workspaces: testWorkspacesConfig,
        desktopRunners: true,
      },
      models: offered(["m1", "m2"]),
      log: (l) => logs.push(l),
    };
    svc = new RemoteSessions({ ...on, fetch: engine.fetch, workspaces: ws });
    on.remoteSessions = svc;
    app = createApp(on);
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    mac = await connect(U1, "desktop-runner-1");
  });

  const create = (over: Record<string, unknown> = {}, by = APP) =>
    svc.create(U1, { prompt: PROMPT, computerId: mac.id, ...over }, by);
  const queued = async (over: Record<string, unknown> = {}) => {
    const r = await create(over);
    if ("error" in r) throw new Error(r.error);
    return r;
  };
  const row = async (id: string) =>
    (await svc.owned(U1, id)) as RemoteSessionRow;
  const json = async (r: Response) => [r.status, await r.json()] as const;
  const work = async (runner: Runner = mac) =>
    (await (await runner.call("GET", WORK)).json()) as {
      items: { kind: string; commandId: string }[];
      sessionAccess: unknown;
    };
  const claim = (id: string, runner = mac) =>
    runner.call("POST", cmd(id, "claim"));
  const delivered = {
    status: "delivered",
    sessionId: "s1",
    workspaceId: "ws_1",
  };
  const running = async () => {
    const { id } = await queued();
    expect((await claim(id)).status).toBe(200);
    expect(
      (await mac.call("POST", cmd(id, "complete"), delivered)).status,
    ).toBe(200);
    return id;
  };
  const report = async (id: string, body: object, runner = mac) =>
    json(
      await runner.call("POST", cmd(id, "session"), {
        observedAt: clock.now(),
        ...body,
      }),
    );
  /** A cloud row in `state`, as the pod side leaves it. */
  const cloudRow = async (state: "starting" | "running") => {
    const id = newSessionId();
    await db.kysely
      .insertInto("app.remote_sessions")
      .values({
        id,
        user_id: U1,
        title: "Cloud",
        state,
        ...(state === "starting" && {
          queued_text: "hi",
          queued_message_id: newMessageId(),
          queued_at: new Date(clock.now()),
        }),
      })
      .execute();
    return id;
  };
  const sessionRows = () =>
    db.kysely.selectFrom("app.remote_sessions").select("id").execute();

  test("a_task_is_queued_for_one_named_runner", async () => {
    const other = await connect(U1, "desktop-runner-2");
    const r = await queued({ title: "Invoices" });
    expect(r).toMatchObject({
      target: "desktop",
      runner_id: mac.id,
      runner_label: "Studio",
      state: "starting",
      title: "Invoices",
      queued_text: PROMPT,
      queued_model: "m1",
      desktop_workspace_id: "ws_1",
      claimed_at: null,
    });
    expect((await work()).items).toEqual([
      { kind: "remote_session_create", commandId: r.id },
    ]);
    expect((await work(other)).items).toEqual([]);
  });

  test("every_work_response_carries_the_policy_and_no_engine_policy", async () => {
    const policy = { optIn: true, ceiling: "created" };
    const check = async (runner: Runner, items: number) => {
      const body = await work(runner);
      expect(body.sessionAccess).toEqual(policy);
      expect(Object.keys(body).sort()).toEqual(["items", "sessionAccess"]);
      expect(body.items).toHaveLength(items);
      expect(accepts.runnerWork(body)).toBe(true);
    };
    await check(mac, 0);
    await queued();
    await check(mac, 1);
    app = createApp({ ...on, remoteSessions: undefined });
    await check(await connect(U1, "desktop-runner-3"), 0);
  });

  test("a_failed_work_lookup_is_a_500_and_never_an_answer_without_the_policy", async () => {
    vi.spyOn(svc.desktop, "work").mockRejectedValueOnce(new Error("DBTEXT"));
    const r = await mac.call("GET", WORK);
    expect(r.status).toBe(500);
    expect(await r.text()).not.toContain("DBTEXT");
  });

  test("work_never_lists_an_attach", async () => {
    await queued();
    await queued();
    expect(new Set((await work()).items.map((i) => i.kind))).toEqual(
      new Set(["remote_session_create"]),
    );
  });

  test("another_members_computer_is_unknown", async () => {
    const theirs = await connect(U2, "desktop-runner-1");
    for (const computerId of [theirs.id, "not-a-uuid"])
      expect(await create({ computerId })).toEqual({
        error: "unknown_computer",
        message: "No such computer. List your computers and pick one.",
      });
    expect(await sessionRows()).toEqual([]);
  });

  test("an_admin_cannot_target_or_read_another_members_computer", async () => {
    const { id } = await queued();
    await db.kysely
      .updateTable("app.memberships")
      .set({ role: "admin" })
      .where("user_id", "=", U2)
      .execute();
    const r = await svc.create(U2, { prompt: PROMPT, computerId: mac.id }, APP);
    expect(codeOf(r)).toBe("unknown_computer");
    expect(await svc.owned(U2, id)).toBeNull();
    expect(await svc.rows(U2, [id])).toEqual([]);
    const audit = await listAudit(db, {
      limit: 500,
      action: "remote_session.create",
    });
    expect(audit.filter((a) => a.actorSub === U2)).toEqual([]);
  });

  test("the_switch_off_knows_no_computer", async () => {
    const off = new RemoteSessions({ ...on, config, workspaces: ws });
    const r = await off.create(U1, { prompt: PROMPT, computerId: mac.id });
    expect(codeOf(r)).toBe("unknown_computer");
  });

  test("the_callers_own_computer_is_refused", async () => {
    const own = { ...APP, desktopSessionId: mac.sessionId };
    expect(codeOf(await create({}, own))).toBe("own_computer");
    expect(codeOf(await create())).toBe("starting");
  });

  test("a_computer_whose_owner_has_not_allowed_it_is_refused", async () => {
    mac = await connect(U1, "desktop-runner-2", { access: "" });
    expect(codeOf(await create())).toBe("desktop_access_off");
    const allow = (access: string) =>
      mac.call("PUT", "/v1/session-runners/sessions", { access });
    await allow("off");
    expect(codeOf(await create())).toBe("desktop_access_off");
    await allow("created");
    expect(codeOf(await create())).toBe("starting");
  });

  test("a_computer_that_is_not_ready_says_what_to_do", async () => {
    mac = await connect(U1, "desktop-runner-2", { inv: null });
    expect(await create()).toMatchObject({
      error: "desktop_not_ready",
      message:
        "That computer hasn't finished connecting. Try again in a minute.",
    });
    await mac.call(
      "PUT",
      "/v1/automation-runner/inventory",
      inventory({ workspaces: [] }),
    );
    expect(await create()).toMatchObject({
      error: "desktop_not_ready",
      message: "Open OpenWork on that computer and create a workspace first.",
    });
  });

  test("the_assignment_is_what_the_desktop_parses", async () => {
    const r = await queued({ title: "😀".repeat(120) });
    const body = (await (await claim(r.id)).json()) as {
      assignment: Record<string, unknown>;
    };
    expect(accepts.remoteSessionCommandClaim(body)).toBe(true);
    expect(Object.keys(body.assignment).sort()).toEqual(
      [
        "commandId",
        "kind",
        "title",
        "prompt",
        "model",
        "expiresAt",
        "workspaceId",
      ].sort(),
    );
    expect(body.assignment).toMatchObject({
      commandId: r.id,
      kind: "remote_session_create",
      prompt: PROMPT,
      model: { providerId: PROVIDER, modelId: "m1", variant: null },
      expiresAt: (r.queued_at as Date).getTime() + 10 * MIN,
      workspaceId: "ws_1",
    });
  });

  test("the_workspace_and_model_come_from_the_inventory", async () => {
    const report = (workspaces: unknown[]) =>
      mac.call(
        "PUT",
        "/v1/automation-runner/inventory",
        inventory({ workspaces }),
      );
    await report([
      workspace({ active: false }),
      workspace({
        workspaceId: "ws_2",
        defaultModel: { providerId: PROVIDER, modelId: "m2" },
        models: [model("m1"), model("m2")],
      }),
      workspace({
        workspaceId: "ws_3",
        active: false,
        defaultModel: { providerId: "own", modelId: "m1" },
        models: [model("m1", "own"), model("gone"), model("m2")],
      }),
      workspace({
        workspaceId: "ws_4",
        active: false,
        models: [model("m1", "own"), model("gone")],
      }),
    ]);
    expect(await create()).toMatchObject({
      desktop_workspace_id: "ws_2",
      queued_model: "m2",
    });
    expect(await create({ workspaceId: "ws_3" })).toMatchObject({
      desktop_workspace_id: "ws_3",
      queued_model: "m2",
    });
    expect(codeOf(await create({ workspaceId: "ws_4" }))).toBe(
      "model_unavailable",
    );
    expect(codeOf(await create({ workspaceId: "ws_9" }))).toBe(
      "unknown_workspace",
    );
  });

  test("a_model_list_out_of_reach_is_a_refusal", async () => {
    const down = new RemoteSessions({
      ...on,
      workspaces: ws,
      models: {
        offeredModels: () => Promise.reject(new UpstreamUnavailable()),
      } as unknown as ServerDeps["models"],
    });
    const r = await down.create(U1, { prompt: PROMPT, computerId: mac.id });
    expect(r).toEqual({
      error: "model_unavailable",
      message:
        "Your organization's models can't be reached right now. Try again in a moment.",
      retryable: true,
    });
  });

  test("a_command_is_claimed_once", async () => {
    const other = await connect(U1, "desktop-runner-2");
    const { id } = await queued();
    const missing = [404, { error: "command_not_found" }];
    expect(await json(await claim(id, other))).toEqual(missing);
    expect(await json(await claim("ses_nope"))).toEqual(missing);
    expect((await claim(id)).status).toBe(200);
    expect(await json(await claim(id))).toEqual([
      409,
      { error: "command_claimed" },
    ]);
    expect((await work()).items).toEqual([]);
  });

  test("another_runner_cannot_complete_or_report_a_command", async () => {
    const other = await connect(U1, "desktop-runner-2");
    const { id } = await queued();
    await claim(id);
    const missing = [404, { error: "command_not_found" }];
    expect(
      await json(await other.call("POST", cmd(id, "complete"), delivered)),
    ).toEqual(missing);
    expect(await report(id, { status: "idle" }, other)).toEqual(missing);
    expect((await row(id)).state).toBe("starting");
  });

  test("a_command_must_be_claimed_before_it_is_completed", async () => {
    const { id } = await queued();
    expect(
      await json(await mac.call("POST", cmd(id, "complete"), delivered)),
    ).toEqual([409, { error: "command_not_claimed" }]);
  });

  test("delivered_moves_the_row_to_running_and_clears_the_prompt", async () => {
    const r = await queued();
    await claim(r.id);
    const [status, body] = await json(
      await mac.call("POST", cmd(r.id, "complete"), delivered),
    );
    expect(status).toBe(200);
    expect(accepts.remoteSessionCommandAck(body)).toBe(true);
    expect(body).toEqual({
      command: {
        id: r.id,
        status: "delivered",
        sessionId: "s1",
        workspaceId: "ws_1",
      },
    });
    const now = await row(r.id);
    expect(now).toMatchObject({
      state: "running",
      version: r.version + 1,
      engine_created: true,
      desktop_session_id: "s1",
      last_message_id: r.queued_message_id,
      queued_text: null,
      queued_message_id: null,
      queued_at: null,
      queued_model: null,
    });
    // A repeat, whatever it says, answers what was stored.
    const again = await json(
      await mac.call("POST", cmd(r.id, "complete"), {
        status: "failed",
        error: { code: "x", message: "y" },
      }),
    );
    expect(again).toEqual([200, body]);
    expect(await row(r.id)).toEqual(now);
  });

  test("delivered_for_another_workspace_is_refused", async () => {
    const { id } = await queued();
    await claim(id);
    const r = await mac.call("POST", cmd(id, "complete"), {
      ...delivered,
      workspaceId: "ws_2",
    });
    expect(r.status).toBe(400);
    expect((await row(id)).state).toBe("starting");
  });

  test("failed_ends_the_row_with_the_computers_error_clipped", async () => {
    const { id } = await queued();
    await claim(id);
    const [status, body] = await json(
      await mac.call("POST", cmd(id, "complete"), {
        status: "failed",
        error: { code: "c".repeat(100), message: `\0${"m".repeat(5_000)}` },
      }),
    );
    expect(status).toBe(200);
    expect(accepts.remoteSessionCommandAck(body)).toBe(true);
    expect(body).toEqual({
      command: { id, status: "failed", sessionId: null, workspaceId: null },
    });
    const r = await row(id);
    expect(r).toMatchObject({
      state: "error",
      error_code: "c".repeat(60),
      queued_text: null,
      queued_model: null,
    });
    expect(r.error_message).toMatch(/^m{1999}$/);
    expect(
      await json(await mac.call("POST", cmd(id, "complete"), delivered)),
    ).toEqual([200, body]);
    expect((await row(id)).state).toBe("error");
  });

  test("a_computer_cannot_write_the_servers_own_error_codes", async () => {
    for (const code of [
      "revoked",
      "unknown_session",
      "interrupted",
      "desktop_timeout",
      "desktop_unreachable",
    ]) {
      const error = { code, message: "m" };
      const { id } = await queued();
      await claim(id);
      await mac.call("POST", cmd(id, "complete"), { status: "failed", error });
      // Not reopened: the computer's own outcome stands.
      await mac.call("POST", cmd(id, "complete"), delivered);
      expect(await row(id), code).toMatchObject({
        state: "error",
        error_code: "desktop_error",
      });
      clock.advance(MIN);
    }
    const id = await running();
    await report(id, {
      status: "error",
      error: { code: "revoked", message: "m" },
    });
    expect((await report(id, { status: "running" }))[0]).toBe(200);
  });

  test("a_blank_error_still_makes_a_status_the_client_accepts", async () => {
    const id = await running();
    await report(id, { status: "error", error: { code: " ", message: "\n" } });
    const thread = threadOf(await row(id), true);
    expect(
      accepts.remoteSessionStatusResult({
        threads: [thread],
        retryAfterMs: null,
      }),
    ).toBe(true);
    expect(thread.error?.code).toBe("desktop_error");
  });

  test("a_long_detail_never_hides_the_command_being_approved", async () => {
    const id = await running();
    await report(id, {
      status: "waiting",
      waitingFor: "permission",
      pending: {
        kind: "permission",
        requestId: "p",
        title: "bash",
        detail: "d".repeat(2_000),
        command: "rm -rf build",
      },
    });
    const { pendingDetail } = threadOf(await row(id), true);
    expect(accepts.remoteSessionPending(pendingDetail)).toBe(true);
    expect(pendingDetail).toMatchObject({
      detail: expect.stringMatching(/d\nrm -rf build$/),
    });
  });

  test("a_command_too_long_to_show_says_it_is_cut", async () => {
    const id = await running();
    const shown = async (command: string) => {
      await report(id, {
        status: "waiting",
        waitingFor: "permission",
        pending: {
          kind: "permission",
          requestId: "p",
          title: "bash",
          detail: "",
          command,
        },
      });
      const { pendingDetail } = threadOf(await row(id), true);
      expect(accepts.remoteSessionPending(pendingDetail)).toBe(true);
      return pendingDetail?.kind === "permission" ? pendingDetail.detail : "";
    };
    expect(await shown("c".repeat(1_999))).toBe(`\n${"c".repeat(1_999)}`);
    expect(await shown("c".repeat(2_000))).toMatch(
      /c\n\[Cut here\. See the whole command on that computer\.\]$/,
    );
  });

  test("progress_updates_the_row_and_its_version", async () => {
    const id = await running();
    const step = async (body: object) => {
      const before = await row(id);
      expect(await report(id, body)).toEqual([200, { ok: true }]);
      const after = await row(id);
      expect(after.version).toBe(before.version + 1);
      return threadOf(after, true);
    };
    expect(
      await step({
        status: "running",
        messageCount: 2,
        latestStep: "Reading files",
      }),
    ).toMatchObject({
      state: "running",
      messageCount: 2,
      latestStep: "Reading files",
      observedAt: clock.now(),
    });
    // The same report again changes nothing a member sees.
    const { version } = await row(id);
    await report(id, {
      status: "running",
      messageCount: 2,
      latestStep: "Reading files",
    });
    expect((await row(id)).version).toBe(version);

    const permission: Pending = {
      kind: "permission",
      requestId: "per_1",
      title: "bash",
      detail: "Run a command",
    };
    const waiting = await step({
      status: "waiting",
      waitingFor: "permission",
      pending: permission,
    });
    expect(waiting).toMatchObject({
      state: "waiting",
      waitingFor: "permission",
      messageCount: 2,
      pendingDetail: permission,
    });
    const withCommand = await step({
      status: "waiting",
      waitingFor: "permission",
      pending: { ...permission, command: "ls -la" },
    });
    expect(withCommand.pendingDetail).toMatchObject({
      detail: "Run a command\nls -la",
    });
    const question: Pending = {
      kind: "question",
      requestId: "q_1",
      questions: [
        {
          header: "Colour",
          question: "Which colour?",
          options: [
            { label: "Red", description: "Warm" },
            { label: "Blue", description: "" },
          ],
          multiple: false,
          custom: true,
        },
        {
          header: "",
          question: "Which sizes?",
          options: [{ label: "S", description: "Small" }],
          multiple: true,
          custom: false,
        },
      ],
    };
    await step({
      status: "waiting",
      waitingFor: "question",
      pending: question,
    });
    expect((await row(id)).pending?.map(pendingView)).toEqual([question]);
    expect(
      await step({ status: "idle", finalText: "x".repeat(300) }),
    ).toMatchObject({
      state: "idle",
      waitingFor: null,
      pending: null,
      preview: "x".repeat(280),
    });
    expect(await step({ status: "error" })).toMatchObject({
      state: "error",
      error: {
        code: "desktop_error",
        message: "The task failed on that computer.",
      },
    });
    expect(await step({ status: "running" })).toMatchObject({
      state: "running",
      error: null,
    });
  });

  test("progress_refusals_use_the_clients_codes", async () => {
    expect(await report("ses_nope", { status: "idle" })).toEqual([
      404,
      { error: "command_not_found" },
    ]);
    const early = await queued();
    await claim(early.id);
    expect(await report(early.id, { status: "idle" })).toEqual([
      409,
      { error: "command_session_conflict" },
    ]);
    const id = await running();
    const at = clock.now();
    await report(id, { status: "running", observedAt: at });
    // A number: the client drops the whole refusal when this is a string.
    expect(await report(id, { status: "idle", observedAt: at - 1 })).toEqual([
      409,
      { error: "command_session_stale", lastObservedAt: at },
    ]);
    await svc.endOnAccessEnd(U1);
    expect(await report(id, { status: "idle" })).toEqual([
      409,
      { error: "command_session_retired" },
    ]);
    expect((await row(id)).error_code).toBe("revoked");
  });

  test("a_start_reported_after_the_access_ended_leaves_the_task_ended", async () => {
    const { id } = await queued();
    await claim(id);
    await svc.endOnAccessEnd(U1);
    const r = await mac.call("POST", cmd(id, "complete"), delivered);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "command_session_retired" });
    expect((await row(id)).error_code).toBe("revoked");
  });

  test("with_the_switch_off_open_tasks_end_and_free_their_places", async () => {
    const id = await running();
    const cloud = await cloudRow("running");
    expect(await svc.desktop.pass()).toBe(0);
    const off = new DesktopSessions({
      ...on,
      config: { ...on.config, desktopRunners: false },
    });
    expect(await off.pass()).toBe(1);
    expect((await row(id)).error_code).toBe("revoked");
    expect((await row(cloud)).state).toBe("running");
  });

  test("a_report_dated_ahead_is_clamped", async () => {
    const id = await running();
    const tomorrow = clock.now() + 86_400_000;
    await report(id, { status: "running", observedAt: tomorrow });
    expect((await row(id)).observed_at?.getTime()).toBe(clock.now());
    clock.advance(1_000);
    expect(
      (await report(id, { status: "idle", observedAt: tomorrow }))[0],
    ).toBe(200);
  });

  test("only_a_waiting_report_leaves_a_request_waiting", async () => {
    const id = await running();
    await report(id, {
      status: "idle",
      waitingFor: "question",
      pending: { kind: "permission", requestId: "p", title: "t", detail: "d" },
    });
    expect(await row(id)).toMatchObject({
      state: "idle",
      waiting_for: null,
      pending: null,
    });
  });

  test("a_report_after_a_stop_keeps_the_task_stopped", async () => {
    const id = await running();
    await db.kysely
      .updateTable("app.remote_sessions")
      .set({
        state: "error",
        error_code: "interrupted",
        error_message: "Stopped.",
      })
      .where("id", "=", id)
      .execute();
    // As measured on a stock desktop: no finalText key.
    const [status] = await report(id, {
      status: "error",
      error: { code: "execution_failed", message: "Step interrupted" },
    });
    expect(status).toBe(200);
    expect(await row(id)).toMatchObject({
      state: "error",
      error_code: "interrupted",
      error_message: "Stopped.",
    });
    await report(id, { status: "running" });
    expect((await row(id)).state).toBe("running");
  });

  test("a_hostile_report_is_stored_clipped_or_refused_never_a_500", async () => {
    const id = await running();
    const options = Array.from({ length: 60 }, (_, i) => ({
      label: `\0${i}${"l".repeat(300)}`,
      description: "d".repeat(2_000),
    }));
    const [status] = await report(id, {
      status: "waiting",
      waitingFor: "question",
      latestStep: `\0${"s".repeat(5_000)}`,
      pending: {
        kind: "question",
        requestId: "q",
        questions: [
          {
            header: "\0",
            question: "\ud800",
            options,
            multiple: false,
            custom: false,
          },
        ],
      },
    });
    expect(status).toBe(200);
    const thread = threadOf(await row(id), true);
    expect(accepts.remoteSessionPending(thread.pendingDetail)).toBe(true);
    expect(thread.latestStep?.length).toBeLessThanOrEqual(240);
    for (const bad of [
      { status: "running", messageCount: 3_000_000_000 },
      { status: "running", observedAt: -1 },
      { status: "made_up" },
      {
        status: "waiting",
        pending: { kind: "permission", requestId: "\0", title: "", detail: "" },
      },
    ])
      expect((await report(id, bad))[0]).toBe(400);
  });

  test("a_tail_is_never_stored", async () => {
    const id = await running();
    const [status, body] = await report(id, {
      status: "running",
      tail: { title: "TAILMARK", messages: [{ text: "TAILMARK" }] },
    });
    expect(status).toBe(200);
    expect(accepts.remoteSessionProgressAck(body)).toBe(true);
    expect(JSON.stringify(await row(id))).not.toContain("TAILMARK");
  });

  test("desktop_rows_count_toward_the_five", async () => {
    for (let i = 0; i < 4; i++) await cloudRow("running");
    await queued();
    expect(codeOf(await create())).toBe("session_limit");
    expect(codeOf(await svc.create(U1, { prompt: "hi" }))).toBe(
      "session_limit",
    );
  });

  test("the_sixth_waiting_item_for_one_runner_is_refused", async () => {
    const first = await queued();
    await queued();
    for (let i = 0; i < 3; i++)
      await db.kysely
        .insertInto("app.remote_session_requests")
        .values({
          id: `req_${String(i).repeat(32)}`,
          session_id: first.id,
          action: "read",
          status: "queued",
          created_at: new Date(clock.now()),
          expires_at: new Date(clock.now() + 30_000),
        })
        .execute();
    expect(await create()).toMatchObject({ error: "desktop_busy" });
    await claim(first.id);
    expect(codeOf(await create())).toBe("starting");
  });

  test("the_sixth_create_in_a_minute_and_the_101st_in_a_day_are_refused", async () => {
    const theirs = await connect(U2, "desktop-runner-1");
    const clear = () => db.kysely.deleteFrom("app.remote_sessions").execute();
    for (let i = 0; i < 100; i++) {
      if (i > 0 && i % 5 === 0) {
        await clear();
        expect(codeOf(await create())).toBe("rate_limited");
        clock.advance(MIN);
      }
      await queued();
    }
    await clear();
    clock.advance(MIN);
    expect(codeOf(await create())).toBe("rate_limited");
    const r = await svc.create(U2, { prompt: "hi", computerId: theirs.id });
    expect(codeOf(r)).toBe("starting");
  });

  test("an_unclaimed_command_expires_after_ten_minutes_and_frees_its_slot", async () => {
    for (let i = 0; i < 4; i++) await cloudRow("running");
    const { id } = await queued();
    clock.advance(10 * MIN - 1);
    expect(await svc.desktop.pass()).toBe(0);
    clock.advance(1);
    expect((await work()).items).toEqual([]);
    expect((await claim(id)).status).toBe(409);
    expect(await svc.desktop.pass()).toBe(1);
    expect(await row(id)).toMatchObject({
      state: "error",
      error_code: "desktop_timeout",
      error_message:
        "That computer didn't pick up the task within 10 minutes. Check that OpenWork is open there.",
      queued_text: null,
    });
    expect(codeOf(await create())).toBe("starting");
  });

  test("a_claimed_command_that_never_starts_expires_and_a_late_delivery_still_counts", async () => {
    const { id } = await queued();
    await claim(id);
    clock.advance(10 * MIN);
    await svc.desktop.pass();
    expect(await row(id)).toMatchObject({
      error_code: "desktop_timeout",
      error_message:
        "That computer took the task but didn't start it. Try again.",
    });
    const r = await mac.call("POST", cmd(id, "complete"), delivered);
    expect(r.status).toBe(200);
    expect(await row(id)).toMatchObject({
      state: "running",
      error_code: null,
      error_message: null,
    });
  });

  test("the_pod_pass_never_touches_a_desktop_row", async () => {
    const { id } = await queued();
    const live = await running();
    ws.set(U1, "ready");
    ws.calls.length = 0;
    await svc.pass();
    expect(ws.calls).toEqual([]);
    expect(engine.calls).toEqual([]);
    expect((await row(id)).queued_text).toBe(PROMPT);
    expect((await row(live)).state).toBe("running");
    // The sweep that stops a woken parent on the pod leaves it alone too.
    await db.kysely
      .updateTable("app.remote_sessions")
      .set({
        state: "error",
        error_code: "interrupted",
        updated_at: new Date(clock.now()),
      })
      .where("id", "=", live)
      .execute();
    await svc.pass();
    expect(ws.calls).toEqual([]);
  });

  test("the_pass_expires_a_waiting_task", async () => {
    const { id } = await queued();
    clock.advance(10 * MIN);
    await svc.pass();
    expect((await row(id)).error_code).toBe("desktop_timeout");
  });

  test("a_full_cluster_never_ends_a_desktop_row", async () => {
    const { id } = await queued();
    ws.set(U1, "full");
    const cloud = await svc.create(U1, { prompt: "hi" });
    if ("error" in cloud) throw new Error(cloud.error);
    await expect
      .poll(async () => (await row(cloud.id)).error_code)
      .toBe("workspace_full");
    expect(await row(id)).toMatchObject({
      state: "starting",
      queued_text: PROMPT,
    });
  });

  test("a_cloud_row_is_never_in_a_runners_work", async () => {
    const id = await cloudRow("starting");
    expect((await work()).items).toEqual([]);
    expect((await claim(id)).status).toBe(404);
  });

  test("a_create_wakes_the_runner_after_the_row_is_there", async () => {
    const { runnerHub } = await import("../desktop-runners/hub.js");
    let seen: Promise<unknown[]> | undefined;
    const off = runnerHub.subscribe(
      mac.id,
      () => {
        seen = work().then((w) => w.items);
      },
      () => {},
    );
    await queued();
    off();
    expect(await seen).toHaveLength(1);
  });

  test("a_create_is_audited_without_its_prompt_or_title", async () => {
    const r = await create(
      { title: "TITLEMARK" },
      { source: "app", desktopSessionId: U2 },
    );
    if ("error" in r) throw new Error(r.error);
    const audit = await listAudit(db, { limit: 500 });
    const mine = audit.find((a) => a.targetId === r.id);
    expect(mine).toMatchObject({
      action: "remote_session.create",
      actorSub: U1,
      after: {
        target: "desktop",
        runnerId: mac.id,
        source: "app",
        callerSession: U2,
        promptSha256: createHash("sha256").update(PROMPT).digest("hex"),
        promptBytes: Buffer.byteLength(PROMPT),
      },
    });
    const said = JSON.stringify([
      audit.filter((a) => a.targetId === r.id || a.targetId === mac.id),
      logs,
    ]);
    for (const secret of ["Tidy the invoices", "TITLEMARK", "Studio"])
      expect(said).not.toContain(secret);
  });

  test("command_routes_answer_404_without_remote_sessions", async () => {
    const { id } = await queued();
    app = createApp({ ...on, remoteSessions: undefined });
    const runner = await connect(U1, "desktop-runner-4");
    for (const op of ["claim", "session", "complete"])
      expect(await json(await runner.call("POST", cmd(id, op), {}))).toEqual([
        404,
        { error: "command_not_found" },
      ]);
  });
});

forEachPostgresPair("claims on PostgreSQL", ({ a, b, config }) => {
  test("two_claims_at_once_give_one_assignment", async () => {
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
    const both = [a, b].map(
      (db) => new DesktopSessions(makeTestDeps({ db, config })),
    ) as [DesktopSessions, DesktopSessions];
    for (let i = 0; i < 10; i++) {
      const id = newSessionId();
      await a.kysely
        .insertInto("app.remote_sessions")
        .values({
          id,
          user_id: U1,
          title: "t",
          state: "starting",
          target: "desktop",
          runner_id: runnerId,
          queued_text: "hi",
          queued_message_id: newMessageId(),
          queued_at: new Date(),
          queued_model: "m1",
          desktop_workspace_id: "ws_1",
        })
        .execute();
      const got = await Promise.allSettled(
        both.map((d) => d.claimCommand(runner, id)),
      );
      expect(got.map((g) => g.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(got.find((g) => g.status === "rejected")).toMatchObject({
        reason: { status: 409, code: "command_claimed" },
      });
    }
  });
});
