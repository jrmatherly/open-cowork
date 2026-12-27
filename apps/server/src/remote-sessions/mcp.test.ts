import { accepts } from "@open-cowork/contract";
import type { Config } from "@open-cowork/core";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { internalApp } from "../mcp/internal-app.js";
import { mintCliToken, mintMcpToken } from "../mcp/tokens.js";
import { fakeEngine, seedWorkspace } from "../testing/fake-engine.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import { seedModelKey, seedUser, U1, U2, U3 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { newSessionId } from "./engine.js";
import { remoteSessionRpc, type ToolCaller } from "./mcp.js";
import { RemoteSessions } from "./service.js";
import type { EnginePending, RemoteSessionRow } from "./view.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const HOST = "open-cowork-internal.open-cowork.svc.cluster.local:8081";
const PATH = "/mcp/remote-session";
const SLUG = "0123456789";
const SIGN_IN = "Sign in again to use this tool.";
const NO_SUCH = "No such task.";
const DESKTOP_ONLY = "This tool works only in the OpenWork desktop app.";
const TOOLS = [
  "create",
  "status",
  "read",
  "send",
  "stop",
  "answer",
  "computers",
];

const withMcp = (config: Config): Config => ({
  ...config,
  workspaces: testWorkspacesConfig,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "intro" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    exchangeClientSecret: "x",
    internalPort: 8081,
  },
});

/** What the desktop's `remoteSessionOutputMatchesCall` checks per action (L/remote-session-thread.ts:234-259). */
const uiAccepts = (action: string, r: Record<string, unknown>): boolean => {
  if (typeof r.error === "string") return false;
  const id = typeof r.sessionId === "string" && r.sessionId !== "";
  switch (action) {
    case "create":
      return (
        !("requestId" in r) &&
        !("answeredRequestId" in r) &&
        r.target === "cloud" &&
        id
      );
    case "send":
      return (r.state === "sent" || typeof r.messageId === "string") && id;
    case "answer":
      return r.state === "answered" || typeof r.answeredRequestId === "string";
    case "status":
      return Array.isArray(r.threads);
    case "read":
      return Array.isArray(r.messages);
    // Not matched to its call; the thread card finds it by target and sessionId (:210-232).
    case "stop":
      return r.target === "cloud" && id;
    default:
      return false;
  }
};

forEachServerEngine("remote-session agent tools", ({ db, config }) => {
  let app: Hono<AppEnv>;
  let fake: ReturnType<typeof fakeEngine>;
  let ws: ReturnType<typeof fakeWorkspaces>;
  let logs: string[];
  let n = 0;

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    const cfg = withMcp(config);
    await seedWorkspace(db, cfg, U1, SLUG);
    fake = fakeEngine();
    fake.pod(SLUG);
    ws = fakeWorkspaces();
    logs = [];
    const deps = makeTestDeps(
      { db, config: cfg },
      { log: (l) => logs.push(l) },
    );
    deps.remoteSessions = new RemoteSessions(
      { ...deps, fetch: fake.fetch, workspaces: ws },
      { timeoutMs: 200 },
    );
    app = internalApp(deps);
  });

  const token = async (
    userId: string,
    kind: "desktop" | "workspace" | "automation" | "artifact" = "desktop",
  ) =>
    (
      await mintMcpToken(db, {
        userId,
        clientKind: kind,
        subjectRef:
          kind === "desktop" ? null : kind === "workspace" ? userId : "s",
        scopes: ["mcp:read", "mcp:write"],
      })
    ).token;

  const rpc = (body: unknown, bearer?: string) =>
    request(app, "POST", PATH, { host: HOST, bearer, body });
  const call = async (
    name: string,
    args: unknown,
    bearer: string | undefined,
  ) => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: ++n,
        method: "tools/call",
        params: { name, arguments: args },
      },
      bearer,
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.error).toBeUndefined();
    return body.result as {
      content: { type: string; text: string }[];
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
  };
  /** A successful result: structuredContent, and the same JSON as text. */
  const ok = async (name: string, args: unknown, bearer: string) => {
    const r = await call(name, args, bearer);
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual(r.structuredContent);
    const out = r.structuredContent as Record<string, unknown>;
    expect(uiAccepts(name, out)).toBe(true);
    return out;
  };
  const refused = async (
    name: string,
    args: unknown,
    bearer: string | undefined,
  ) => {
    const r = await call(name, args, bearer);
    expect(r.isError).toBe(true);
    expect(r).not.toHaveProperty("structuredContent");
    return r.content[0]?.text;
  };
  const open = async (
    userId: string,
    over: Partial<Omit<RemoteSessionRow, "pending">> & {
      pending?: EnginePending[];
    } = {},
  ): Promise<string> => {
    const id = newSessionId();
    const { pending, ...rest } = over;
    await db.kysely
      .insertInto("app.remote_sessions")
      .values({
        id,
        user_id: userId,
        title: "Task",
        state: "running",
        engine_created: true,
        ...rest,
        ...(pending !== undefined && { pending: JSON.stringify(pending) }),
      })
      .execute();
    fake.pod(SLUG).sessions.set(id, { title: "Task" });
    return id;
  };
  const rowsOf = (userId: string) =>
    db.kysely
      .selectFrom("app.remote_sessions")
      .selectAll()
      .where("user_id", "=", userId)
      .execute();

  test("initialize_and_tools_list", async () => {
    const init = await json(
      await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      }),
    );
    expect(init.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
    });
    const list = await json(
      await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    );
    const tools = list.result.tools as {
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      annotations: { readOnlyHint: boolean };
    }[];
    expect(tools.map((t) => t.name)).toEqual(TOOLS);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema).not.toHaveProperty("$schema");
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.annotations.readOnlyHint).toBe(
        ["status", "read", "computers"].includes(t.name),
      );
    }
    const create = tools.find((t) => t.name === "create");
    expect(create?.description).toMatch(/cloud computer/);
    expect(create?.description).toMatch(/minute/);
    expect(create?.inputSchema.required).toEqual(["prompt"]);
  });

  test("tools_list_works_without_a_bearer", async () => {
    for (const bearer of [undefined, "ocw-probe"]) {
      const init = await rpc(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        bearer,
      );
      expect(init.status).toBe(200);
      const list = await json(
        await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, bearer),
      );
      expect(list.result.tools).toHaveLength(TOOLS.length);
      expect(
        (
          await json(
            await rpc({ jsonrpc: "2.0", id: 3, method: "ping" }, bearer),
          )
        ).result,
      ).toEqual({});
      const note = await rpc(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        bearer,
      );
      expect(note.status).toBe(202);
    }
    for (const method of ["GET", "DELETE"])
      expect((await request(app, method, PATH, { host: HOST })).status).toBe(
        405,
      );
  });

  test("tools_call_without_a_bearer_is_an_error_result", async () => {
    for (const bearer of [undefined, "ocw-probe", `ocw_m_${"a".repeat(43)}`])
      expect(await refused("create", { prompt: "hi" }, bearer)).toBe(SIGN_IN);
    expect(await rowsOf(U1)).toHaveLength(0);
  });

  test("tools_call_with_a_workspace_token_is_an_error_result", async () => {
    await seedModelKey(db, U1);
    await seedUser(db, U3, { groups: [] });
    for (const t of [
      await token(U1, "workspace"),
      await token(U1, "automation"),
      await token(U1, "artifact"),
      (await mintCliToken(db, U1)).token,
    ]) {
      expect(await refused("create", { prompt: "hi" }, t)).toBe(DESKTOP_ONLY);
      expect(await refused("status", {}, t)).toBe(DESKTOP_ONLY);
    }
    const nonMember = await token(U3);
    expect(await refused("create", { prompt: "hi" }, nonMember)).toBe(SIGN_IN);
    expect(await refused("status", {}, nonMember)).toBe(SIGN_IN);
    expect(await rowsOf(U1)).toHaveLength(0);
    expect(logs.join("\n")).not.toMatch(/ocw_m_/);
  });

  test("create_result_is_a_cloud_card", async () => {
    const t = await token(U1);
    const out = await ok(
      "create",
      { prompt: "Plan the week", title: "Week" },
      t,
    );
    expect(out).toEqual({
      target: "cloud",
      sessionId: expect.stringMatching(/^ses_/),
      state: "starting",
      title: "Week",
    });
    const [row] = await rowsOf(U1);
    expect(row).toMatchObject({
      id: out.sessionId,
      title: "Week",
      queued_text: "Plan the week",
    });
    expect(ws.calls).toContain(`ensure ${U1}`);
    // F15: a blank title falls back to the prompt's first line.
    const blank = await ok(
      "create",
      { prompt: "  First line\nmore", title: "   " },
      t,
    );
    expect(blank.title).toBe("First line");
    // vMCP's composite steps pass arguments as a JSON string.
    const str = await ok(
      "create",
      JSON.stringify({ prompt: "From a string" }),
      t,
    );
    expect(str.title).toBe("From a string");
  });

  test("tool_input_errors_are_error_results", async () => {
    const t = await token(U1);
    for (const args of [
      {},
      { prompt: "" },
      { prompt: "   " },
      { prompt: "x".repeat(16_001) },
      { prompt: "x", title: "t".repeat(121) },
      // PostgreSQL refuses a NUL in text.
      { prompt: "a\u0000b" },
      { prompt: "x", title: "t\u0000" },
      "{not json",
    ])
      expect(await refused("create", args, t)).toBeTypeOf("string");
    expect(await refused("read", { sessionId: 1 }, t)).toBeTypeOf("string");
    const nul = { sessionId: "ses_a", requestId: "f", answers: [["a\u0000"]] };
    expect(await refused("answer", { ...nul, kind: "question" }, t)).not.toBe(
      "No such task.",
    );
    expect(
      await refused("status", { sessionIds: Array(11).fill("ses_a") }, t),
    ).toBeTypeOf("string");
    expect(await rowsOf(U1)).toHaveLength(0);
    const unknown = await json(
      await rpc(
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "attach", arguments: {} },
        },
        t,
      ),
    );
    expect(unknown.error.code).toBe(-32602);
  });

  test("service_refusals_are_error_results", async () => {
    const t = await token(U1);
    for (let i = 0; i < 5; i++) await open(U1);
    expect(await refused("create", { prompt: "sixth" }, t)).toBe(
      "You already have 5 tasks running. Stop one or wait for one to finish.",
    );
    // S5: read never wakes a pod.
    const id = await open(U1, { state: "idle" });
    expect(await refused("read", { sessionId: id }, t)).toMatch(/asleep/);
  });

  test("send_and_answer_results_match_what_the_ui_reads", async () => {
    const t = await token(U1);
    ws.set(U1, "ready");
    const id = await open(U1, { state: "idle" });
    const sent = await ok("send", { sessionId: id, prompt: "Go on" }, t);
    expect(sent).toEqual({
      target: "cloud",
      sessionId: id,
      messageId: expect.stringMatching(/^msg_/),
      state: "sent",
    });
    expect(
      fake
        .pod(SLUG)
        .messages.get(id)
        ?.map((m) => [m.id, m.type]),
    ).toEqual([[sent.messageId, "user"]]);

    const per = { id: "per_1", action: "bash", resources: ["ls"] };
    const waiting = await open(U1, {
      state: "waiting",
      waiting_for: "permission",
      pending: [
        { kind: "permission", id: "per_1", title: "bash", detail: "ls" },
      ],
    });
    fake.pod(SLUG).permissions.set(waiting, [per]);
    expect(
      await refused(
        "answer",
        { sessionId: waiting, requestId: "per_1", kind: "permission" },
        t,
      ),
    ).toMatch(/decision/);
    expect(
      await refused(
        "answer",
        { sessionId: waiting, requestId: "per_1", kind: "question" },
        t,
      ),
    ).toMatch(/answers/);
    const answered = await ok(
      "answer",
      {
        sessionId: waiting,
        requestId: "per_1",
        kind: "permission",
        decision: "once",
      },
      t,
    );
    expect(answered).toEqual({
      target: "cloud",
      sessionId: waiting,
      answeredRequestId: "per_1",
      state: "answered",
    });
    expect(fake.pod(SLUG).permissions.get(waiting)).toEqual([]);

    const status = await ok("status", { sessionIds: [id, waiting] }, t);
    expect(
      accepts.remoteSessionStatusResult({ ...status, retryAfterMs: null }),
    ).toBe(true);
    expect((status.threads as { ref: string }[]).map((x) => x.ref)).toEqual([
      id,
      waiting,
    ]);
    const all = await ok("status", {}, t);
    expect(all.threads).toHaveLength(2);

    const read = await ok("read", { sessionId: id, limit: 5 }, t);
    expect(read).toMatchObject({ target: "cloud", sessionId: id });
    expect((read.messages as { text: string }[]).map((m) => m.text)).toEqual([
      "Go on",
    ]);

    expect(await ok("stop", { sessionId: id }, t)).toEqual({
      target: "cloud",
      sessionId: id,
      stopped: true,
    });
  });

  test("the_answer_tool_cannot_approve_an_organization_tool", async () => {
    const t = await token(U1);
    ws.set(U1, "ready");
    const action = "tools_github_push_files";
    const id = await open(U1, {
      state: "waiting",
      waiting_for: "permission",
      pending: [
        { kind: "permission", id: "per_1", title: action, detail: "*" },
      ],
    });
    const engine = fake.pod(SLUG).permissions;
    // per_2 is not in the row yet, so only the pod knows what it asks for.
    engine.set(id, [
      { id: "per_1", action, resources: ["*"] },
      { id: "per_2", action, resources: ["*"] },
      // With no recorded action, it could be an organization tool.
      { id: "per_3", action: "", resources: ["*"] },
    ]);
    const answer = { sessionId: id, kind: "permission" };
    for (const requestId of ["per_1", "per_2", "per_3"])
      expect(
        await refused("answer", { ...answer, requestId, decision: "once" }, t),
      ).toBe(
        "Only you can approve this. Open the cloud task in OpenWork and answer it there.",
      );
    expect(engine.get(id)).toHaveLength(3);

    await ok(
      "answer",
      { ...answer, requestId: "per_1", decision: "reject" },
      t,
    );
    expect(engine.get(id)).toHaveLength(2);
  });

  test("foreign_session_tool_call_is_an_error_result", async () => {
    const t = await token(U1);
    ws.set(U1, "ready");
    const theirs = await open(U2);
    for (const sessionId of [
      theirs,
      "ses_unknown",
      "not-a-session",
      "ses_a\u0000b",
    ]) {
      expect(await refused("read", { sessionId }, t)).toBe(NO_SUCH);
      expect(await refused("send", { sessionId, prompt: "x" }, t)).toBe(
        NO_SUCH,
      );
      expect(await refused("stop", { sessionId }, t)).toBe(NO_SUCH);
      expect(
        await refused(
          "answer",
          { sessionId, requestId: "r", kind: "dismiss" },
          t,
        ),
      ).toBe(NO_SUCH);
      // T8-m4: an unknown id answers the same whatever the rest of the input lacks.
      expect(
        await refused(
          "answer",
          { sessionId, requestId: "r", kind: "permission" },
          t,
        ),
      ).toBe(NO_SUCH);
      const status = await ok("status", { sessionIds: [sessionId] }, t);
      expect(status.threads).toEqual([
        expect.objectContaining({
          ref: sessionId,
          state: "error",
          error: { code: "unknown_session", message: NO_SUCH },
        }),
      ]);
    }
    const [row] = await rowsOf(U2);
    expect(row).toMatchObject({ state: "running", queued_text: null });
  });
});

test("only_tools_call_resolves_the_caller", async () => {
  const caller = vi.fn(
    async (): Promise<ToolCaller | "desktop_only" | null> => null,
  );
  const deps = {} as ServerDeps;
  for (const method of ["initialize", "ping", "tools/list"])
    await remoteSessionRpc(deps, caller, { jsonrpc: "2.0", id: 1, method });
  expect(caller).not.toHaveBeenCalled();
  const out = await remoteSessionRpc(deps, caller, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "status", arguments: {} },
  });
  expect(caller).toHaveBeenCalledTimes(1);
  expect(out.body).toMatchObject({ result: { isError: true } });
});
