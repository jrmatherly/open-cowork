import { createHash, randomUUID } from "node:crypto";
import {
  desktopManagedConfig,
  getValidPublished,
  publish,
  saveDraft,
  sql,
  withTx,
} from "@open-cowork/core";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { ServerDeps } from "../deps.js";
import { NAMED_ONLY_TOOLS } from "../mcp/cedar/compile.js";
import { mintCliToken, mintMcpToken } from "../mcp/tokens.js";
import { MEMBER_TOOLS, memberToolsRpc } from "../member-tools/mcp.js";
import { fakeEngine, seedWorkspace } from "../testing/fake-engine.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import {
  seedDesktopSession,
  seedModelKey,
  seedUser,
} from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
} from "../testing/kit.js";
import { recordAppliedConfig } from "./ask.js";
import { DATA_MARKER } from "./pod.js";
import { WORKSPACE_TOOLS, workspaceTools } from "./tools.js";

const ADMIN_TEXT =
  'An administrator has not turned on "ask before use" for this tool, so it cannot run.';
const RESTART_TEXT =
  "Restart OpenWork so it loads your organization's tool rules, then try again in a minute.";
const DESKTOP_ONLY = "This tool works only in the OpenWork desktop app.";
const MINUTE_TEXT =
  "Too many cloud computer tool calls in the last minute. Wait a minute and try again.";
const PATH_TEXT =
  "A path cannot contain . or .. parts, a backslash, a percent sign or control characters.";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

forEachServerEngine("workspace tools", ({ db, config }) => {
  const clock = fakeClock();
  let fake: ReturnType<typeof fakeEngine>;
  let ws: ReturnType<typeof fakeWorkspaces>;
  let deps: ServerDeps;
  let logs: string[];
  const cfg = (tools = true) => ({
    ...config,
    workspaces: { ...testWorkspacesConfig, tools },
  });

  beforeAll(async () => {
    const cfgAsk = { permission: { "tools_member-tools_*": "ask" } };
    const admin = randomUUID();
    await seedUser(db, admin);
    await withTx(db, async (t) => {
      const { version } = await saveDraft(t, config.org.id, cfgAsk, admin);
      await publish(t, config.org.id, version, admin);
    });
  });
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    fake = fakeEngine();
    ws = fakeWorkspaces();
    logs = [];
    deps = makeTestDeps(
      { db, config: cfg() },
      { now: clock.now, log: (l) => logs.push(l) },
    );
    deps.fetch = fake.fetch;
    deps.workspaces = ws as unknown as ServerDeps["workspaces"];
  });

  /** The hash of the config the desktop would apply now. */
  const published = () =>
    getValidPublished(db, config.org.id, { origin: config.publicUrl });
  const currentHash = async () => {
    const row = await published();
    return row?.config
      ? (desktopManagedConfig(row.config, row.version)?.hash ?? "")
      : "";
  };

  /** A fresh member (the limiter is in memory) with a ready pod and an applied ask. */
  const member = async (opts: { pod?: boolean; applied?: boolean } = {}) => {
    const userId = randomUUID();
    const slug = String(Math.floor(Math.random() * 1e10)).padStart(10, "0");
    await seedUser(db, userId);
    if (opts.pod !== false) {
      await seedWorkspace(db, cfg(), userId, slug);
      fake.pod(slug);
      ws.set(userId, "ready");
    } else ws.set(userId, "absent");
    const session = await seedDesktopSession(db, userId);
    if (opts.applied !== false)
      recordAppliedConfig(session, await currentHash());
    const token = (
      await mintMcpToken(db, {
        userId,
        clientKind: "desktop",
        subjectRef: session,
        scopes: ["mcp:read", "mcp:write"],
      })
    ).token;
    return { userId, slug, token, session };
  };

  let n = 0;
  const rpc = (bearer: string, method: string, params?: object) =>
    memberToolsRpc(
      deps,
      bearer,
      { jsonrpc: "2.0", id: ++n, method, ...(params && { params }) },
      [...MEMBER_TOOLS, ...workspaceTools(deps)],
    );
  const call = async (bearer: string, name: string, args: unknown) => {
    const reply = await rpc(bearer, "tools/call", { name, arguments: args });
    expect(reply.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const body = reply.body as any;
    return {
      error: body.error as { code: number; message: string } | undefined,
      isError: body.result?.isError === true,
      text: (body.result?.content?.[0]?.text ?? "") as string,
    };
  };
  test("an_artifact_token_is_refused_by_every_member_tool", async () => {
    const { userId } = await member();
    const { token } = await mintMcpToken(db, {
      userId,
      clientKind: "artifact",
      subjectRef: null,
      scopes: ["mcp:read"],
      now: new Date(clock.now()),
    });
    const tools = [...MEMBER_TOOLS, ...workspaceTools(deps)];
    expect(tools).toHaveLength(MEMBER_TOOLS.length + WORKSPACE_TOOLS.length);
    for (const { name } of tools) {
      const r = await call(token, name, {});
      expect([name, r.isError, r.text]).toEqual([
        name,
        true,
        expect.stringMatching(/^This tool works only in /),
      ]);
    }
  });
  const audits = (userId: string) =>
    db.kysely
      .selectFrom("app.audit_log")
      .select(["action", "target_id", "after"])
      .where("actor_sub", "=", userId)
      .where("action", "like", "workspace_tool.%")
      .orderBy("seq")
      .execute();
  const podCalls = () => fake.calls.filter((c) => !c.endsWith(" /workspaces"));

  test("the_switch_off_lists_no_workspace_tool", async () => {
    const m = await member();
    deps.config = cfg(false);
    expect(workspaceTools(deps)).toEqual([]);
    deps.config = cfg(true);
    const saved = deps.workspaces;
    deps.workspaces = undefined;
    expect(workspaceTools(deps)).toEqual([]);
    const r = await call(m.token, "workspace_shell", { command: "ls" });
    expect(r.error?.code).toBe(-32602);
    expect(r.error?.message).toMatch(/Unknown tool/);
    deps.workspaces = saved;
  });

  test("the_switch_on_lists_five_tools_with_their_hints", async () => {
    const m = await member();
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const tools = ((await rpc(m.token, "tools/list")).body as any).result
      .tools as {
      name: string;
      annotations: { readOnlyHint: boolean };
      inputSchema: object;
    }[];
    const pod = tools.filter((t) => t.name.startsWith("workspace_"));
    expect(pod.map((t) => t.name).sort()).toEqual([
      "workspace_find_files",
      "workspace_list_files",
      "workspace_read_file",
      "workspace_shell",
      "workspace_write_file",
    ]);
    const hint = Object.fromEntries(
      pod.map((t) => [t.name, t.annotations.readOnlyHint]),
    );
    expect(hint).toEqual({
      workspace_find_files: true,
      workspace_list_files: true,
      workspace_read_file: true,
      workspace_shell: false,
      workspace_write_file: false,
    });
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const t of pod) expect(t.inputSchema).toHaveProperty("type", "object");
  });

  test("a_desktop_runs_a_command_in_its_own_pod", async () => {
    const m = await member();
    const commands: string[] = [];
    fake.pod(m.slug).shell = (i) => {
      commands.push(i.command);
      return { status: "exited", exit: 0, output: "hi\n" };
    };
    const r = await call(m.token, "workspace_shell", { command: "echo hi" });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(`${DATA_MARKER}\n\nExit code: 0\n\nhi\n`);
    expect(commands).toEqual(["echo hi"]);
  });

  test("only_the_callers_pod_is_called", async () => {
    const a = await member();
    const b = await member();
    fake.pod(a.slug).files.set("a.txt", new Uint8Array());
    fake.pod(b.slug).files.set("b.txt", new Uint8Array());
    const r = await call(b.token, "workspace_list_files", {});
    expect(r.text).toContain("file b.txt");
    expect(r.text).not.toContain("a.txt");
    expect(new Set(fake.hosts)).toEqual(new Set([`ws-${b.slug}`]));
  });

  test("other_client_kinds_are_refused_before_anything_happens", async () => {
    const m = await member();
    const tokens = [
      ...(["workspace", "automation"] as const).map(
        async (kind) =>
          (
            await mintMcpToken(db, {
              userId: m.userId,
              clientKind: kind,
              subjectRef: m.userId,
              scopes: ["mcp:read", "mcp:write"],
            })
          ).token,
      ),
      seedModelKey(db, m.userId).then(
        async () => (await mintCliToken(db, m.userId)).token,
      ),
    ];
    for (const bearer of await Promise.all(tokens)) {
      const r = await call(bearer, "workspace_list_files", {});
      expect(r.isError).toBe(true);
      expect(r.text).toBe(DESKTOP_ONLY);
    }
    const catalogue = (
      await mintMcpToken(db, {
        userId: m.userId,
        clientKind: "automation",
        subjectRef: "catalogue:x",
        scopes: ["mcp:read"],
      })
    ).token;
    expect((await call(catalogue, "workspace_list_files", {})).isError).toBe(
      true,
    );
    expect(await audits(m.userId)).toEqual([]);
    expect(ws.calls.filter((c) => c.startsWith("resume"))).toEqual([]);
    expect(podCalls()).toEqual([]);
  });

  test("shell_and_write_need_the_ask_in_force", async () => {
    const m = await member({ applied: false });
    for (const [name, args] of [
      ["workspace_shell", { command: "ls" }],
      ["workspace_write_file", { path: "a", content: "x" }],
    ] as const) {
      const r = await call(m.token, name, args);
      expect(r.isError).toBe(true);
      expect(r.text).toBe(RESTART_TEXT);
    }
    expect(podCalls()).toEqual([]);
    expect(await audits(m.userId)).toEqual([]);
    expect((await call(m.token, "workspace_list_files", {})).isError).toBe(
      false,
    );
  });

  test("no_ask_rule_answers_the_administrator_text", async () => {
    const m = await member();
    const admin = randomUUID();
    await seedUser(db, admin);
    const before = await published();
    const swap = async (cfg: object) =>
      withTx(db, async (t) => {
        const { version } = await saveDraft(t, config.org.id, cfg, admin);
        await publish(t, config.org.id, version, admin);
      });
    await swap({});
    try {
      const r = await call(m.token, "workspace_shell", { command: "ls" });
      expect(r.text).toBe(ADMIN_TEXT);
      expect(ws.calls.filter((c) => c.startsWith("resume"))).toEqual([]);
      expect(await audits(m.userId)).toEqual([]);
    } finally {
      await swap(before?.config ?? {});
    }
  });

  test("a_sleeping_pod_is_resumed_and_the_call_runs", async () => {
    const m = await member();
    let polls = 0;
    ws.status = async (u: string) => {
      ws.calls.push(`status ${u}`);
      return polls++ === 0 ? "suspended" : "ready";
    };
    deps.workspaces = ws as unknown as ServerDeps["workspaces"];
    // The 2 s poll is real time here; one poll keeps the test short.
    const r = await call(m.token, "workspace_list_files", {});
    expect(r.isError).toBe(false);
    expect(ws.calls).toContain(`resume ${m.userId}`);
    expect(await audits(m.userId)).toHaveLength(1);
  }, 10_000);

  test("no_workspace_row_answers_the_absent_text", async () => {
    const m = await member({ pod: false });
    const r = await call(m.token, "workspace_list_files", {});
    expect(r.text).toBe(
      "You have no cloud computer yet. Open your browser workspace once to create it.",
    );
    const rows = await audits(m.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.target_id).toBeNull();
  });

  test("a_call_that_reaches_a_ready_pod_moves_last_active_at", async () => {
    const m = await member();
    const at = () =>
      db.kysely
        .selectFrom("app.workspaces")
        .select("last_active_at")
        .where("user_id", "=", m.userId)
        .executeTakeFirstOrThrow()
        .then((r) => r.last_active_at?.getTime() ?? null);
    clock.advance(60_000);
    ws.set(m.userId, "absent");
    await call(m.token, "workspace_list_files", {});
    expect(await at()).not.toBe(clock.now());
    ws.set(m.userId, "ready");
    // A pod's error answer is still the member using it.
    for (const [path, status] of [
      ["/fs/read/", 404],
      ["/fs/list", 502],
    ] as const) {
      clock.advance(60_000);
      fake.pod(m.slug).answer = (_m, p) =>
        p.includes(path) ? new Response("x", { status }) : undefined;
      await call(
        m.token,
        path === "/fs/list" ? "workspace_list_files" : "workspace_read_file",
        path === "/fs/list" ? {} : { path: "a" },
      );
      expect(await at(), path).toBe(clock.now());
    }
  });

  test("activity_is_recorded_before_a_long_command_runs", async () => {
    const m = await member();
    clock.advance(60_000);
    let during: Promise<number | null> = Promise.resolve(null);
    fake.pod(m.slug).shell = () => {
      // Read while the command "runs": the reaper looks at this value then.
      during = db.kysely
        .selectFrom("app.workspaces")
        .select("last_active_at")
        .where("user_id", "=", m.userId)
        .executeTakeFirstOrThrow()
        .then((r) => r.last_active_at?.getTime() ?? null);
      return { status: "exited", exit: 0, output: "" };
    };
    await call(m.token, "workspace_shell", { command: "x" });
    expect(await during).toBe(clock.now());
  });

  test("each_shell_end_has_its_own_text", async () => {
    const m = await member();
    for (const [run, head] of [
      [{ status: "exited", exit: 3 }, "Exit code: 3"],
      [{ status: "timeout" }, "Stopped after 30 s (timeout)."],
      [
        { status: "killed" },
        "Stopped: the command was killed in the cloud computer.",
      ],
    ] as const) {
      fake.pod(m.slug).shell = () => ({ ...run, output: "o" });
      const r = await call(m.token, "workspace_shell", { command: "x" });
      expect(r.text, run.status).toBe(`${DATA_MARKER}\n\n${head}\n\no`);
    }
  });

  // Only Date is faked: the pg pool runs on real timers, and a jump in them drops its connections.
  const jump = (ms: number) => vi.setSystemTime(Date.now() + ms);

  test("a_command_still_running_at_the_deadline_says_so", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const m = await member();
    fake.pod(m.slug).shell = () => ({ status: "running", output: "" });
    fake.pod(m.slug).answer = (method, path) => {
      if (method === "GET" && /\/shell\/sh_\w+$/.test(path)) jump(10_000);
      return undefined;
    };
    const r = await call(m.token, "workspace_shell", {
      command: "x",
      timeoutSeconds: 1,
    });
    expect(r.text).toBe(
      `${DATA_MARKER}\n\nStopped: the command was still running after 1 s.\n\n`,
    );
  });

  test("a_pod_still_starting_after_a_minute_answers_the_starting_text", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const m = await member();
    let polls = 0;
    ws.status = async () => {
      if (polls++ === 1) jump(61_000);
      return "starting";
    };
    // One real 2 s poll.
    expect(await call(m.token, "workspace_list_files", {})).toMatchObject({
      isError: true,
      text: "Your cloud computer is starting. Try again in about a minute.",
    });
  }, 10_000);

  test("a_cluster_error_while_waking_is_an_error_result", async () => {
    const m = await member();
    ws.status = async () => {
      throw new Error("kube down");
    };
    const r = await call(m.token, "workspace_list_files", {});
    expect(r).toMatchObject({
      isError: true,
      text: "Your cloud computer could not be reached. Try again in a moment.",
    });
    expect(await audits(m.userId)).toHaveLength(1);
    expect(logs).toContain(`workspace-tools: wake ${m.userId} Error`);
    expect(
      logs.some((l) =>
        l.includes(`workspace_list_files ${m.userId} workspace_unreachable`),
      ),
    ).toBe(true);
  });

  test("an_empty_file_says_so", async () => {
    const m = await member();
    fake.pod(m.slug).files.set("e.txt", new Uint8Array());
    expect(
      (await call(m.token, "workspace_read_file", { path: "e.txt" })).text,
    ).toBe("The file is empty.");
  });

  test("the_3001st_call_in_a_day_is_refused", async () => {
    const m = await member();
    for (let i = 0; i < 3_000; i++) {
      if (i > 0 && i % 60 === 0) clock.advance(60_001);
      expect(
        (await call(m.token, "workspace_list_files", {})).isError,
        String(i),
      ).toBe(false);
    }
    clock.advance(60_001);
    expect((await call(m.token, "workspace_list_files", {})).text).toBe(
      "The limit of 3,000 cloud computer tool calls in 24 hours is reached. Try again later.",
    );
  }, 120_000);

  test("each_accepted_call_writes_one_audit_row_first", async () => {
    const m = await member();
    fake.pod(m.slug).shell = () => ({
      status: "exited",
      exit: 0,
      output: "OUT-TEXT",
    });
    fake.pod(m.slug).files.set("r.txt", new TextEncoder().encode("FILE-TEXT"));
    await call(m.token, "workspace_shell", { command: "echo SECRET-CMD" });
    await call(m.token, "workspace_read_file", { path: "r.txt" });
    await call(m.token, "workspace_list_files", { path: "d" });
    await call(m.token, "workspace_find_files", { query: "r", type: "file" });
    await call(m.token, "workspace_write_file", {
      path: "w.txt",
      content: "WRITTEN-TEXT",
    });
    const rows = await audits(m.userId);
    expect(rows.map((r) => r.action)).toEqual([
      "workspace_tool.shell",
      "workspace_tool.read_file",
      "workspace_tool.list_files",
      "workspace_tool.find_files",
      "workspace_tool.write_file",
    ]);
    expect(rows.every((r) => r.target_id === m.slug)).toBe(true);
    expect(rows.map((r) => r.after)).toEqual([
      {
        commandSha256: sha256("echo SECRET-CMD"),
        commandBytes: 15,
        cwd: null,
        timeoutSeconds: 30,
      },
      { path: "r.txt", offset: 0, limit: 65_536 },
      { path: "d" },
      { query: "r", type: "file" },
      { path: "w.txt", bytes: 12, contentSha256: sha256("WRITTEN-TEXT") },
    ]);
    const all = JSON.stringify(rows);
    for (const secret of [
      "SECRET-CMD",
      "OUT-TEXT",
      "FILE-TEXT",
      "WRITTEN-TEXT",
    ])
      expect(all).not.toContain(secret);
  });

  test("a_failed_audit_write_stops_the_call", async () => {
    const m = await member();
    // A trigger that refuses this member's audit insert stands in for a failed write.
    await sql
      .raw(
        `create or replace function app.wt_refuse() returns trigger language plpgsql as $$ begin if new.actor_sub = '${m.userId}' then raise exception 'blocked'; end if; return new; end $$`,
      )
      .execute(db.kysely);
    await sql
      .raw(
        "create trigger wt_refuse before insert on app.audit_log for each row execute function app.wt_refuse()",
      )
      .execute(db.kysely);
    try {
      await expect(call(m.token, "workspace_list_files", {})).rejects.toThrow();
      expect(podCalls()).toEqual([]);
    } finally {
      await sql
        .raw("drop trigger wt_refuse on app.audit_log")
        .execute(db.kysely);
    }
  });

  test("a_pod_failure_is_an_error_result", async () => {
    const m = await member();
    fake.pod(m.slug).answer = (_m, p) =>
      p.endsWith("/fs/list") ? new Response("x", { status: 502 }) : undefined;
    const r = await call(m.token, "workspace_list_files", {});
    expect(r).toMatchObject({
      isError: true,
      text: "Your cloud computer did not answer. Try again in a moment.",
    });
    deps.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect((await call(m.token, "workspace_list_files", {})).isError).toBe(
      true,
    );
  });

  test("the_61st_call_in_a_minute_is_refused", async () => {
    const m = await member();
    const other = await member();
    for (let i = 0; i < 60; i++)
      expect((await call(m.token, "workspace_list_files", {})).isError).toBe(
        false,
      );
    const before = fake.calls.length;
    const r = await call(m.token, "workspace_list_files", {});
    expect(r.text).toBe(MINUTE_TEXT);
    expect(fake.calls.length).toBe(before);
    expect(await audits(m.userId)).toHaveLength(60);
    expect((await call(other.token, "workspace_list_files", {})).isError).toBe(
      false,
    );
    clock.advance(60_001);
    expect((await call(m.token, "workspace_list_files", {})).isError).toBe(
      false,
    );
  });

  test("write_over_64_kib_is_refused", async () => {
    const m = await member();
    const r = await call(m.token, "workspace_write_file", {
      path: "a",
      content: "é".repeat(40_000),
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("at most 64 KiB");
    expect(await audits(m.userId)).toEqual([]);
  });

  test("paths_with_dot_segments_are_refused_by_every_tool", async () => {
    const m = await member();
    for (const path of ["../x", "a/./b", "a\\..\\b", "%2e%2e/x", "a\u0007b"]) {
      for (const [name, args] of [
        ["workspace_read_file", { path }],
        ["workspace_list_files", { path }],
        ["workspace_write_file", { path, content: "x" }],
        ["workspace_shell", { command: "ls", cwd: path }],
      ] as const) {
        const r = await call(m.token, name, args);
        expect(r.isError, `${name} ${path}`).toBe(true);
        expect(r.text, `${name} ${path}`).toContain(PATH_TEXT);
      }
    }
    expect(await audits(m.userId)).toEqual([]);
    expect(ws.calls.filter((c) => c.startsWith("resume"))).toEqual([]);
    expect(podCalls()).toEqual([]);
  });

  test("a_desktop_kind_token_from_a_workspace_session_cannot_run_shell_or_write", async () => {
    // The session never applied the hash: only a `via: "desktop"` read records it (me.test.ts).
    const m = await member({ applied: false });
    for (const [name, args] of [
      ["workspace_shell", { command: "ls" }],
      ["workspace_write_file", { path: "a", content: "x" }],
    ] as const)
      expect((await call(m.token, name, args)).text).toBe(RESTART_TEXT);
    expect(await audits(m.userId)).toEqual([]);
    expect((await call(m.token, "workspace_list_files", {})).isError).toBe(
      false,
    );
  });

  test("pod_content_is_marked_as_data", async () => {
    const m = await member();
    fake.pod(m.slug).files.set("r.txt", new TextEncoder().encode("x"));
    for (const [name, args] of [
      ["workspace_shell", { command: "ls" }],
      ["workspace_read_file", { path: "r.txt" }],
      ["workspace_list_files", {}],
      ["workspace_find_files", { query: "r" }],
    ] as const)
      expect(
        (await call(m.token, name, args)).text.startsWith(DATA_MARKER),
        name,
      ).toBe(true);
    const write = await call(m.token, "workspace_write_file", {
      path: "w",
      content: "x",
    });
    expect(write.text.startsWith(DATA_MARKER)).toBe(false);
    const refused = await call(m.token, "workspace_read_file", {
      path: "../x",
    });
    expect(refused.text.startsWith(DATA_MARKER)).toBe(false);
  });

  test("the_registry_matches_the_named_only_list", () => {
    expect(WORKSPACE_TOOLS.map((t) => t.name).sort()).toEqual(
      NAMED_ONLY_TOOLS["member-tools"],
    );
  });

  test("arguments_with_a_nul_or_a_blank_command_are_refused", async () => {
    const m = await member();
    for (const [name, args] of [
      ["workspace_shell", { command: "   " }],
      ["workspace_shell", { command: "echo a\u0000b" }],
      ["workspace_read_file", { path: "a\u0000b" }],
      ["workspace_find_files", { query: "a\u0000" }],
    ] as const)
      expect((await call(m.token, name, args)).isError, name).toBe(true);
    expect(await audits(m.userId)).toEqual([]);
  });
});
