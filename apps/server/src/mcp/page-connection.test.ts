import { randomUUID } from "node:crypto";
import { publish, saveDraft, withTx } from "@open-cowork/core";
import type { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { AppEnv } from "../deps.js";
import { createApp } from "../http/app.js";
import {
  answers,
  type FakeVmcp,
  refuses,
  seedBackends,
  seedPolicy,
  startFakeVmcp,
} from "../testing/fake-vmcp.js";
import {
  ADMIN,
  createDesktopSessionRow,
  PUBLIC,
  seedDesktopSession,
  seedUser,
  sessionRow,
} from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { compilePolicy } from "./cedar/compile.js";
import { ASKED } from "./page-connection.js";
import {
  type ClientKind,
  findActiveMcpToken,
  mintAppHostToken,
  mintMcpToken,
} from "./tokens.js";

const VIEW = "ui://a/view.html";
const AT = "/mcp/agent/connections/a";
const MARK = "open-cowork/tool";

/** A tool as our vMCP lists it. */
const listed = (backend: string, name: string, more: object = {}) => ({
  name: `${backend}_${name}`,
  inputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
  _meta: { [MARK]: { backend, name }, ui: { visibility: ["app"] } },
  ...more,
});
const lists = (...tools: object[]) => answers({ tools });
const said = (t: string) => ({ content: [{ type: "text", text: t }] });

forEachServerEngine("a page's connection", ({ db, config }) => {
  const clock = fakeClock();
  const logs: string[] = [];
  let vmcp: FakeVmcp;
  let app: Hono<AppEnv>;
  let user: string;
  let session: string;
  let bearer: string;

  const appWith = (...appResources: { backend: string; uri: string }[]) =>
    createApp(
      makeTestDeps(
        {
          db,
          config: {
            ...config,
            mcp: {
              introspection: { clientId: "vmcp-tools", clientSecret: "s" },
              namespace: "mcp",
              policyName: "mcp-policy",
              vmcpName: "tools",
              internalPort: 8081,
              appResources,
            },
          },
        },
        { now: clock.now, log: (l) => logs.push(l), fetch: vmcp.fetch },
      ),
    );

  beforeAll(async () => {
    vmcp = await startFakeVmcp();
    await seedBackends(db, "a", "a_b");
  });
  afterAll(() => vmcp.close());
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.org_config_versions").execute();
    await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
    await seedPolicy(
      db,
      compilePolicy([], [], [{ backend: "a", uri: VIEW }]).text,
    );
    app = appWith(
      { backend: "a", uri: VIEW },
      { backend: "a_b", uri: "ui://a_b/view.html" },
    );
    vmcp.calls.length = 0;
    vmcp.tools.clear();
    vmcp.tools.set(
      "tools/list",
      lists(listed("a", "count"), listed("a", "b_count"), listed("a_b", "add")),
    );
    vmcp.tools.set("a_count", answers(said("3 beds")));
    logs.length = 0;
    user = randomUUID();
    await seedUser(db, user);
    session = (await sessionRow(db, await createDesktopSessionRow(db, user)))
      .id;
    const now = new Date(clock.now());
    const until = new Date(clock.now() + 3_600_000);
    bearer = (await mintAppHostToken(db, user, session, until, now)).token;
  });

  const post = (body: unknown, path = AT, token = bearer) =>
    request(app, "POST", path, { bearer: token, body });
  const rpc = async (
    method: string,
    params?: object,
    path = AT,
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
  ): Promise<any> => {
    const r = await post({ jsonrpc: "2.0", id: 7, method, params }, path);
    expect(r.status).toBe(200);
    return r.json();
  };
  const call = (name: string, args: object = {}, path = AT) =>
    rpc("tools/call", { name, arguments: args }, path);
  const ownNames = async (path = AT) =>
    (await rpc("tools/list", {}, path)).result.tools.map(
      (t: { name: string }) => t.name,
    );
  const asked = () =>
    vmcp.calls.map(
      (c) => c.body.params.name ?? c.body.params.uri ?? c.body.method,
    );
  const publishRules = (permission: unknown) =>
    withTx(db, async (t) => {
      const { version } = await saveDraft(
        t,
        config.org.id,
        { permission },
        "admin",
      );
      await publish(t, config.org.id, version, "admin");
      return version;
    });

  test("a_post_without_an_origin_passes_here_and_nowhere_new", async () => {
    // `post` sends a bearer and no Origin, as the desktop does.
    expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(
      200,
    );
    for (const path of [
      "/mcp",
      "/mcp/agent",
      "/mcp/agent/connections",
      `${AT}/more`,
      `${AT}/`,
      "/other/mcp/agent/connections/a",
    ])
      expect([path, (await post({}, path)).status]).toEqual([path, 403]);
  });

  test("it_opens_as_an_mcp_server_without_a_session", async () => {
    const r = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    expect(r.headers.get("mcp-session-id")).toBeNull();
    expect(await r.json()).toMatchObject({
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {}, resources: {} },
      },
    });
    const old = await rpc("initialize", { protocolVersion: "1" });
    expect(old.result.protocolVersion).toBe("2025-06-18");
    const note = await post({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect([note.status, await note.text()]).toEqual([202, ""]);
    expect((await rpc("ping")).result).toEqual({});
    for (const method of ["resources/list", "prompts/list", "tools/run"])
      expect((await rpc(method)).error.code).toBe(-32601);
    for (const body of [[], null, { id: 1 }, { jsonrpc: "2.0", id: 1 }])
      expect((await post(body)).status).toBe(400);
    for (const method of ["GET", "DELETE", "PUT"]) {
      const no = await request(app, method, AT, { bearer });
      expect([no.status, no.headers.get("allow")]).toEqual([405, "POST"]);
    }
    expect(vmcp.calls).toEqual([]);
  });

  test("lists_the_services_own_names", async () => {
    // The page a tool opens, who may use it and its annotations decide what the client lets a page do.
    const show = listed("a", "show", {
      title: "Garden",
      annotations: { readOnlyHint: false, destructiveHint: true },
      _meta: {
        [MARK]: { backend: "a", name: "show" },
        ui: { resourceUri: VIEW, visibility: ["model", "app"] },
      },
    });
    const next = answers({ tools: [listed("a", "last")] });
    vmcp.tools.set("tools/list", (res) => {
      const { cursor } = vmcp.calls.at(-1)?.body.params ?? {};
      if (cursor === "two") return next(res);
      return answers({
        tools: [show, { name: "execute_capability", inputSchema: {} }],
        nextCursor: "two",
      })(res);
    });
    const { result } = await rpc("tools/list");
    expect(result).toEqual({
      tools: [
        { ...show, name: "show" },
        { ...listed("a", "last"), name: "last" },
      ],
    });
  });

  test("a_service_whose_name_starts_with_another_is_separate", async () => {
    const b = "/mcp/agent/connections/a_b";
    expect(await ownNames()).toEqual(["count", "b_count"]);
    expect(await ownNames(b)).toEqual(["add"]);
    vmcp.tools.set("a_b_add", answers(said("added")));
    vmcp.tools.set("a_b_count", answers(said("of a")));
    for (const name of ["b_add", "add", "a_b_add", "a_count"])
      expect((await call(name)).error.code, name).toBe(-32602);
    expect((await call("count", {}, b)).error.code).toBe(-32602);
    expect((await call("b_count")).result).toEqual(said("of a"));
    expect((await call("add", {}, b)).result).toEqual(said("added"));
  });

  test("calls_the_full_name_and_answers_the_vendors_result", async () => {
    const launch = {
      connectionId: "a",
      toolName: "count",
      resourceUri: VIEW,
      arguments: {},
    };
    const note = { launch, _meta: { "openwork/mcpApp": launch } };
    const text = said("3 beds");
    const own = { beds: 3 };
    for (const [sent, got] of [
      [text, text],
      // vMCP's note, on a result with and without data of its own.
      [{ ...text, structuredContent: { ...text, ...note } }, text],
      [
        {
          ...text,
          structuredContent: {
            ...own,
            ...text,
            structuredContent: own,
            ...note,
          },
        },
        { ...text, structuredContent: own },
      ],
      // A vendor's own fields of those names are not the note.
      [
        { ...text, structuredContent: { launch: "now", content: 1 } },
        { ...text, structuredContent: { launch: "now", content: 1 } },
      ],
      [
        { ...said("broken"), isError: true },
        { ...said("broken"), isError: true },
      ],
    ]) {
      vmcp.tools.set("a_count", answers(sent));
      expect((await call("count", { q: 1 })).result).toEqual(got);
    }
    expect(vmcp.calls.at(-1)?.body.params).toMatchObject({
      name: "a_count",
      arguments: { q: 1 },
    });
  });

  test("reads_only_the_vetted_page", async () => {
    const page = {
      contents: [{ uri: VIEW, text: "<p>", _meta: { ui: { csp: {} } } }],
    };
    vmcp.tools.set(VIEW, answers(page));
    expect((await rpc("resources/read", { uri: VIEW })).result).toEqual(page);
    vmcp.calls.length = 0;
    for (const uri of [
      "ui://a_b/view.html",
      `${VIEW}?x`,
      "skill://index.json",
      undefined,
    ])
      expect((await rpc("resources/read", { uri })).error.code).toBe(-32002);
    expect(vmcp.calls).toEqual([]);
  });

  test("refuses_a_tool_the_organization_asks_about_or_denies", async () => {
    for (const rules of [
      { tools_a_count: "ask" },
      { tools_a_count: "deny" },
      { "tools_a_*": "ask" },
      "ask",
    ]) {
      await publishRules(rules);
      expect((await call("count")).result, JSON.stringify(rules)).toEqual({
        ...said(ASKED),
        isError: true,
      });
    }
    // Rules of a config that no longer validates can't be read.
    const version = await publishRules({ edit: "ask" });
    await db.kysely
      .updateTable("app.org_config_versions")
      .set({ config: JSON.stringify({ permission: { edit: "allow" } }) })
      .where("version", "=", version)
      .execute();
    expect((await call("count")).result.isError).toBe(true);
    expect(asked()).not.toContain("a_count");
    await publishRules({ tools_a_other: "ask", count: "deny" });
    expect((await call("count")).result).toEqual(said("3 beds"));
  });

  test("a_tool_that_is_not_for_pages_is_not_called", async () => {
    const withUi = (name: string, ui?: unknown) =>
      listed("a", name, { _meta: { [MARK]: { backend: "a", name }, ui } });
    vmcp.tools.set(
      "tools/list",
      lists(
        withUi("model", { visibility: ["model"] }),
        withUi("nobody", { visibility: [] }),
        withUi("odd", { visibility: "app" }),
        withUi("text", "app"),
        withUi("open", { resourceUri: VIEW }),
        withUi("silent"),
      ),
    );
    for (const name of ["model", "nobody", "odd", "text", "open", "silent"])
      vmcp.tools.set(`a_${name}`, answers(said("ran")));
    for (const name of ["model", "nobody", "odd", "text"])
      expect((await call(name)).error.code, name).toBe(-32602);
    for (const name of ["open", "silent"])
      expect((await call(name)).result, name).toEqual(said("ran"));
  });

  test("an_unvetted_backend_is_404", async () => {
    const wants404 = async (path: string) => {
      const r = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, path);
      expect([path, r.status, await r.json()]).toEqual([
        path,
        404,
        { error: "not_found" },
      ]);
    };
    await wants404("/mcp/agent/connections/other");
    await wants404("/mcp/agent/connections/tools");
    app = appWith({ backend: "tools", uri: VIEW });
    await wants404("/mcp/agent/connections/tools");
    app = appWith();
    await wants404(AT);
    app = createApp(makeTestDeps({ db, config }));
    await wants404(AT);
  });

  test("it_is_on_the_public_host_only", async () => {
    const body = { jsonrpc: "2.0", id: 1, method: "ping" };
    const r = await request(app, "POST", AT, { host: ADMIN, bearer, body });
    expect(r.status).toBe(404);
  });

  test("only_a_page_credential_gets_in", async () => {
    const status = async (token: string) =>
      (await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, AT, token))
        .status;
    for (const clientKind of [
      "desktop",
      "cli",
      "workspace",
      "automation",
      "artifact",
    ] satisfies Exclude<ClientKind, "app-host">[]) {
      const { token } = await mintMcpToken(db, {
        userId: user,
        clientKind,
        subjectRef: clientKind === "cli" ? null : session,
        scopes: ["mcp:read"],
        now: new Date(clock.now()),
      });
      expect([clientKind, await status(token)]).toEqual([clientKind, 401]);
    }
    expect(await status("x")).toBe(401);
    expect(await status(bearer)).toBe(200);
    vmcp.calls.length = 0;
    // The member loses access.
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", user)
      .execute();
    expect(await status(bearer)).toBe(401);
    await db.kysely
      .insertInto("app.user_groups")
      .values({ user_id: user, group_name: "cowork_users" })
      .execute();
    expect(await status(bearer)).toBe(200);
    vmcp.calls.length = 0;
    // The session has ended, and its token was not revoked with it.
    await db.kysely
      .updateTable("app.sessions_desktop")
      .set({ revoked_at: new Date(clock.now()) })
      .where("id", "=", session)
      .execute();
    expect(await status(bearer)).toBe(401);
    expect(vmcp.calls).toEqual([]);
  });

  test("the_inner_token_lives_60_seconds_and_has_no_session", async () => {
    await call("count");
    expect(asked()).toEqual(["tools/list", "a_count"]);
    for (const c of vmcp.calls) {
      const token = String(c.headers.authorization).replace("Bearer ", "");
      expect(token).not.toBe(bearer);
      const row = await findActiveMcpToken(db, token, new Date(clock.now()));
      expect(row).toMatchObject({
        user_id: user,
        client_kind: "desktop",
        client_id: "openwork-desktop",
        subject_ref: null,
      });
      expect(row?.expires_at.getTime()).toBe(clock.now() + 60_000);
      expect(c.url).toBe(
        `${new URL(config.publicUrl).origin}/mcp/agent/connections/tools`,
      );
    }
  });

  test("the_701st_request_in_a_minute_is_refused", async () => {
    const ping = () => post({ jsonrpc: "2.0", id: 1, method: "ping" });
    for (let i = 0; i < 700; i++)
      if ((await ping()).status !== 200) throw new Error(`request ${i + 1}`);
    const r = await ping();
    expect([r.status, await r.json()]).toEqual([
      429,
      { error: "rate_limited" },
    ]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    clock.advance(60_000);
    expect((await ping()).status).toBe(200);
  }, 60_000);

  test("a_vendor_sign_in_answer_passes_through", async () => {
    const asks = { ...said("Connect your GitHub account."), isError: true };
    vmcp.tools.set("a_count", answers(asks));
    expect((await call("count")).result).toEqual(asks);
    const error = {
      code: -32042,
      message: "Sign in",
      data: { url: "https://x" },
    };
    vmcp.tools.set("a_count", (res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error }));
    });
    expect(await call("count")).toEqual({ jsonrpc: "2.0", id: 7, error });
  });

  test("an_address_inside_the_cluster_does_not_reach_the_page", async () => {
    vmcp.tools.set("a_count", (res) => {
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32603, message: 'Post "http://a.mcp.svc": refused' },
        }),
      );
    });
    const { error } = await call("count");
    expect(error.code).toBe(-32603);
    expect(error.message).not.toContain("svc");
    expect(logs.join("\n")).toContain('page: a "count" rpc_-32603');
  });

  // vMCP leaves such a service out of a list that still succeeds.
  test("a_service_that_is_down_is_not_an_unknown_tool", async () => {
    vmcp.tools.set("tools/list", lists(listed("a_b", "add")));
    expect((await call("count")).error).toEqual({
      code: -32603,
      message:
        "This service is not available right now. Check that it is connected, then try again.",
    });
    expect(await ownNames()).toEqual([]);
    expect(logs.filter((l) => l === "warn: page a no_tools")).toHaveLength(2);
  });

  test("an_address_two_services_share_opens_only_the_first_ones_page", async () => {
    app = appWith({ backend: "a_b", uri: VIEW }, { backend: "a", uri: VIEW });
    vmcp.tools.set(VIEW, answers({ contents: [] }));
    const b = "/mcp/agent/connections/a_b";
    expect((await rpc("resources/read", { uri: VIEW }, b)).error.code).toBe(
      -32002,
    );
    expect((await rpc("resources/read", { uri: VIEW })).result).toEqual({
      contents: [],
    });
  });

  test("a_17th_open_request_is_refused", async () => {
    const held: (() => void)[] = [];
    vmcp.tools.set("a_count", (res) => {
      held.push(() => answers(said("3 beds"))(res));
    });
    const open = Array.from({ length: 16 }, () => call("count"));
    await vi.waitFor(() => expect(held).toHaveLength(16), 10_000);
    const ping = () => post({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect((await ping()).status).toBe(429);
    const other = randomUUID();
    await seedUser(db, other);
    const now = new Date(clock.now());
    const { token } = await mintAppHostToken(
      db,
      other,
      await seedDesktopSession(db, other),
      new Date(clock.now() + 3_600_000),
      now,
    );
    const theirs = () =>
      post({ jsonrpc: "2.0", id: 1, method: "ping" }, AT, token);
    expect((await theirs()).status).toBe(200);
    for (const go of held) go();
    await Promise.all(open);
    expect((await ping()).status).toBe(200);
    // The limit per minute is each member's own too.
    let last = 200;
    for (let i = 0; i < 700 && last === 200; i++) last = (await ping()).status;
    expect(last).toBe(429);
    expect((await theirs()).status).toBe(200);
  }, 30_000);

  test("a_call_ends_when_the_page_closes_or_after_60_seconds", async () => {
    const closed = vi.fn();
    vmcp.tools.set("a_count", (res) => {
      res.on("close", closed);
    });
    const page = new AbortController();
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "count" },
    };
    const open = app.request(new URL(AT, config.publicUrl), {
      method: "POST",
      signal: page.signal,
      headers: {
        host: PUBLIC,
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    await vi.waitFor(() => expect(asked()).toContain("a_count"));
    expect(closed).not.toHaveBeenCalled();
    page.abort();
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
    await Promise.resolve(open).catch(() => {});

    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(AbortSignal.abort());
    try {
      expect((await call("count")).error.code).toBe(-32603);
      expect(timeout).toHaveBeenCalledWith(60_000);
    } finally {
      timeout.mockRestore();
    }
  });

  test("it_is_closed_until_the_forbid_is_live", async () => {
    await seedPolicy(db, compilePolicy([], []).text, "pending");
    const ping = await post({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(ping.status).toBe(401);
  });

  test("a_gateway_that_fails_is_an_error_without_its_text", async () => {
    vmcp.tools.set("a_count", refuses(403));
    expect((await call("count")).error).toEqual({
      code: -32001,
      message: "no",
    });
    for (const answer of [
      "<html>SECRET",
      '{"error":"SECRET"}',
      "",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: said("z".repeat(9 << 20)),
      }),
    ]) {
      vmcp.tools.set("a_count", (res) => {
        res.writeHead(502);
        res.end(answer);
      });
      const { error } = await call("count");
      expect(error.code).toBe(-32603);
      expect(error.message).not.toContain("SECRET");
      // The vendor may have done it, so nothing here may invite a second try.
      expect(error.message).toContain("may have run");
    }
    vmcp.tools.set("tools/list", (res) => res.destroy());
    expect((await rpc("tools/list")).error).toEqual({
      code: -32603,
      message: "The service could not be reached. Try again.",
    });
  });

  test("no_log_line_holds_an_argument_or_a_result", async () => {
    vmcp.tools.set("a_count", answers(said("SECRET-RESULT")));
    await call("count", { q: "SECRET-ARG" });
    await call("SECRET-NAME");
    vmcp.tools.set("a_count", (res) => res.end("SECRET-RESULT"));
    await call("count", { q: "SECRET-ARG" });
    const text = logs.join("\n");
    expect(text).toContain('page: a "count" ok');
    expect(text).toContain('page: a "count" http_200');
    expect(text).not.toMatch(/SECRET|ocw_m_/);
    // A vendor chooses its tools' names.
    vmcp.tools.set("tools/list", lists(listed("a", "x\npage: forged")));
    await call("x\npage: forged");
    expect(logs.join("\n")).not.toMatch(/^page: forged/m);
  });
});
