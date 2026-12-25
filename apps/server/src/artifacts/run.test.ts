import { randomUUID } from "node:crypto";
import { publish, saveDraft, sql, withTx } from "@open-cowork/core";
import { forEachPostgresPair } from "@open-cowork/core/testing";
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import type { ServerDeps } from "../deps.js";
import { ARTIFACT_READ_ONLY_ID, compilePolicy } from "../mcp/cedar/compile.js";
import { findActiveMcpToken } from "../mcp/tokens.js";
import {
  answers,
  type FakeVmcp,
  hangs,
  refuses,
  seedBackends,
  seedPolicy,
  startFakeVmcp,
  structured,
} from "../testing/fake-vmcp.js";
import { seedUser } from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
} from "../testing/kit.js";
import { seedProviders } from "../upstream/providers.js";
import { saveConnection, storeDepsOf } from "../upstream/store.js";
import { liveRunner } from "./run.js";

const NOT_READY =
  "Live artifacts are not ready yet. An administrator must publish the tool policy first.";
const BUSY =
  "Too many live artifacts are loading at once. Open this one again in a moment.";
const BROKEN =
  "This live artifact could not load now. Open it again in a moment.";
const notAvailable = (tool: string) =>
  `${tool} is not available here. It may not be marked read-only, or your organization has not granted it, or its service is not answering.`;

const POLICIES = compilePolicy([], []).policies;
const isForbid = (p: string) => p.startsWith(`@id("${ARTIFACT_READ_ONLY_ID}")`);
const WITHOUT = POLICIES.filter((p) => !isForbid(p)).join("\n");

forEachServerEngine("a live artifact's run", ({ db, config }) => {
  const clock = fakeClock();
  const logs: string[] = [];
  let vmcp: FakeVmcp;
  let deps: ServerDeps;
  let viewer: string;

  beforeAll(async () => {
    vmcp = await startFakeVmcp();
    await seedBackends(db, "mail", "linear");
    await seedProviders(db, config);
  });
  afterAll(() => vmcp.close());
  beforeEach(async () => {
    vi.restoreAllMocks();
    // New deps are a new server: nothing kept, no turn taken.
    deps = makeTestDeps(
      { db, config },
      { now: clock.now, log: (l) => logs.push(l), fetch: vmcp.fetch },
    );
    logs.length = 0;
    vmcp.calls.length = 0;
    vmcp.tools.clear();
    vmcp.tools.set("mail_read", structured({ hello: "you" }));
    await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
    await db.kysely.deleteFrom("app.org_config_versions").execute();
    await seedPolicy(db);
    viewer = randomUUID();
    await seedUser(db, viewer);
  });

  const artifact = (
    ...calls: (string | [string, Record<string, unknown>])[]
  ) => ({
    id: randomUUID(),
    revision_id: randomUUID(),
    query: {
      timeZone: "UTC",
      calls: calls.map((c) =>
        typeof c === "string"
          ? { tool: c, arguments: {} }
          : { tool: c[0], arguments: c[1] },
      ),
    },
  });
  const open = (row: ReturnType<typeof artifact>, who = viewer) =>
    liveRunner(deps)(who, row);
  const READ = { tool: "mail_read", ok: true, data: { hello: "you" } };

  test("a_call_carries_a_short_read_only_token_of_the_viewer", async () => {
    await open(artifact("mail_read"));
    const [, token = ""] =
      /^Bearer (.+)$/.exec(String(vmcp.calls[0]?.headers.authorization)) ?? [];
    const row = await findActiveMcpToken(db, token, new Date(clock.now()));
    expect(row).toMatchObject({
      user_id: viewer,
      client_kind: "artifact",
      client_id: `artifact:${viewer}`,
      subject_ref: null,
      scopes: ["mcp:read"],
    });
    expect(row?.expires_at.getTime()).toBe(clock.now() + 15_000);
  });

  test("each_call_is_one_request_without_a_session", async () => {
    const today = new Date(clock.now()).toISOString().slice(0, 10);
    expect(
      await open(artifact(["mail_read", { since: "{{today}}" }], "mail_read")),
    ).toEqual({ results: [READ, READ] });
    expect(vmcp.calls.map((c) => [c.method, c.body.method])).toEqual([
      ["POST", "tools/call"],
      ["POST", "tools/call"],
    ]);
    const c = vmcp.calls.find((x) => "since" in x.body.params.arguments);
    expect(c?.url).toBe(
      `${new URL(config.publicUrl).origin}/mcp/agent/connections/tools`,
    );
    expect(c?.headers).toMatchObject({
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "mail_read",
    });
    expect(c?.headers).not.toHaveProperty("mcp-session-id");
    expect(c?.body.params).toMatchObject({
      name: "mail_read",
      arguments: { since: today },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    });
  });

  test("data_is_the_structure_else_the_first_text", async () => {
    const text = (t: string) => ({ type: "text", text: t });
    const cases: [string, unknown, unknown][] = [
      ["a", { structuredContent: { n: 1 }, content: [text("2")] }, { n: 1 }],
      [
        "b",
        { content: [{ type: "image" }, text('{"n":2}'), text("3")] },
        { n: 2 },
      ],
      ["c", { content: [text("plain words")] }, "plain words"],
    ];
    for (const [name, result] of cases)
      vmcp.tools.set(`mail_${name}`, answers(result));
    vmcp.tools.set("mail_d", (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"n":4}}}\n\n',
      );
    });
    expect(
      await open(artifact("mail_a", "mail_b", "mail_c", "mail_d")),
    ).toEqual({
      results: [
        ...cases.map(([name, , data]) => ({
          tool: `mail_${name}`,
          ok: true,
          data,
        })),
        { tool: "mail_d", ok: true, data: { n: 4 } },
      ],
    });
  });

  test("a_failed_entry_leaves_the_others", async () => {
    vmcp.tools.set(
      "mail_error",
      answers({
        isError: true,
        content: [{ type: "text", text: "SECRET at 12:01" }],
      }),
    );
    vmcp.tools.set("mail_500", refuses(500));
    vmcp.tools.set("mail_junk", (res) => res.end("<html>"));
    vmcp.tools.set("mail_empty", answers({ content: [] }));
    const run = await open(
      artifact("mail_send", "mail_error", "mail_500", "mail_junk", "mail_read"),
    );
    expect(run).toEqual({
      results: [
        { tool: "mail_send", ok: false, error: notAvailable("mail_send") },
        {
          tool: "mail_error",
          ok: false,
          error: "mail_error reported an error.",
        },
        { tool: "mail_500", ok: false, error: "mail_500 could not be read." },
        { tool: "mail_junk", ok: false, error: "mail_junk could not be read." },
        READ,
      ],
    });
    expect(await open(artifact("mail_empty"))).toEqual({
      results: [
        {
          tool: "mail_empty",
          ok: false,
          error: "mail_empty returned nothing a page can show.",
        },
      ],
    });
  });

  test("a_result_over_256_kib_fails_and_one_of_256_kib_does_not", async () => {
    // {"x":"…"} is 8 bytes around the text.
    const x = (bytes: number) => ({ x: "y".repeat(bytes - 8) });
    vmcp.tools.set("mail_fits", structured(x(256 * 1024)));
    vmcp.tools.set("mail_big", structured(x(256 * 1024 + 1)));
    expect(await open(artifact("mail_fits", "mail_big"))).toEqual({
      results: [
        { tool: "mail_fits", ok: true, data: x(256 * 1024) },
        {
          tool: "mail_big",
          ok: false,
          error: "mail_big returned more than 256 KiB.",
        },
      ],
    });
  });

  test("an_answer_over_1_mib_is_dropped_while_it_is_read", async () => {
    let sent = 0;
    const closed = new Promise<void>((resolve) => {
      vmcp.tools.set("mail_file", (res) => {
        res.writeHead(200, { "content-type": "application/json" });
        const more = () => {
          // 200 MiB in all, if nobody hangs up.
          while (sent < 200 && !res.destroyed) {
            sent += 1;
            if (!res.write("z".repeat(1024 * 1024))) {
              res.once("drain", more);
              return;
            }
          }
          res.end();
        };
        res.on("close", resolve);
        more();
      });
    });
    expect(await open(artifact("mail_file"))).toEqual({
      results: [
        {
          tool: "mail_file",
          ok: false,
          error: "mail_file returned more than 256 KiB.",
        },
      ],
    });
    await closed;
    expect(sent).toBeLessThan(100);
    // Its data would fit, so only the limit on the whole answer can refuse this one.
    vmcp.tools.set(
      "mail_file",
      answers({
        content: [{ type: "text", text: "z".repeat(1024 * 1024) }],
        structuredContent: { small: true },
      }),
    );
    expect(await open(artifact("mail_file"))).toMatchObject({
      results: [{ ok: false }],
    });
  });

  test("a_results_size_is_counted_in_bytes", async () => {
    vmcp.tools.set("mail_read", structured({ x: "é".repeat(150 * 1024) }));
    expect(await open(artifact("mail_read"))).toMatchObject({
      results: [{ ok: false, error: "mail_read returned more than 256 KiB." }],
    });
  });

  test("a_403_for_a_service_the_viewer_has_not_connected_says_so", async () => {
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: true })
      .where("id", "=", "linear")
      .execute();
    const said = async () => {
      const run = await open(artifact("linear_list"));
      return "results" in run && !run.results[0]?.ok && run.results[0]?.error;
    };
    expect(await said()).toBe(
      `Connect Linear on ${new URL(config.publicUrl).origin}/connections to see this.`,
    );
    await saveConnection(storeDepsOf(deps), viewer, "linear", {
      accessToken: "x",
      accessExpiresAt: new Date(Date.now() + 3_600_000),
      refreshToken: null,
      refreshExpiresAt: null,
      scopes: [],
      account: { id: null, label: null },
    });
    expect(await said()).toBe(notAvailable("linear_list"));
    await db.kysely
      .updateTable("app.upstream_connections")
      .set({ status: "reconnect_required" })
      .where("user_id", "=", viewer)
      .execute();
    expect(await said()).toContain("Connect Linear on ");
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: false })
      .where("id", "=", "linear")
      .execute();
    expect(await said()).toBe(notAvailable("linear_list"));
  });

  test("a_hanging_call_fails_alone_within_9_seconds", {
    timeout: 30_000,
  }, async () => {
    vmcp.tools.set("mail_slow", hangs);
    vmcp.tools.set("mail_stall", (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"jsonrpc":"2.0",');
    });
    const late = (tool: string) => ({
      tool,
      ok: false,
      error: `${tool} did not answer in time.`,
    });
    // With the two below, these six take every turn for the first 3 seconds.
    const g = gate();
    const held = Array.from({ length: 6 }, () => open(artifact("mail_hold")));
    setTimeout(g.open, 3_000);
    const started = performance.now();
    const runs = await Promise.all([
      open(artifact("mail_slow", "mail_read", "mail_stall")),
      open(artifact("mail_slow", "mail_slow")),
      // Its wait for a turn counts toward the same 9 seconds.
      open(artifact("mail_slow", "mail_read")),
    ]);
    expect(await Promise.all(held)).toEqual(Array(6).fill(HELD));
    const took = performance.now() - started;
    expect(runs).toEqual([
      { results: [late("mail_slow"), READ, late("mail_stall")] },
      { results: [late("mail_slow"), late("mail_slow")] },
      { results: [late("mail_slow"), READ] },
    ]);
    expect(took).toBeGreaterThan(8_000);
    expect(took).toBeLessThan(10_500);
  });

  /** `mail_hold` answers only once `open()` is called; `peak` is the most calls seen at once. */
  const gate = () => {
    const held: (() => void)[] = [];
    const g = { active: 0, peak: 0, isOpen: false, open: () => {} };
    g.open = () => {
      g.isOpen = true;
      for (const go of held.splice(0)) go();
    };
    vmcp.tools.set("mail_hold", (res) => {
      g.active += 1;
      g.peak = Math.max(g.peak, g.active);
      const go = () => {
        g.active -= 1;
        structured(1)(res);
      };
      if (g.isOpen) setTimeout(go, 5);
      else held.push(go);
    });
    return g;
  };
  const HELD = { results: [{ tool: "mail_hold", ok: true, data: 1 }] };

  test("at_most_8_runs_go_on_and_the_others_wait", async () => {
    const g = gate();
    const runs = Array.from({ length: 20 }, () => open(artifact("mail_hold")));
    await vi.waitFor(() => expect(g.active).toBe(8), 5_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(g.active).toBe(8);
    g.open();
    expect(await Promise.all(runs)).toEqual(Array(20).fill(HELD));
    expect(g.peak).toBe(8);
  });

  test("a_run_that_gets_no_turn_is_a_notice_and_leaves_the_queue", async () => {
    const g = gate();
    const runs = Array.from({ length: 8 }, () => open(artifact("mail_hold")));
    await vi.waitFor(() => expect(g.active).toBe(8), 5_000);
    const real = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementationOnce(() => real(50));
    expect(await open(artifact("mail_hold"))).toEqual({ notice: BUSY });
    expect(timeout).toHaveBeenCalledWith(9_000);
    g.open();
    expect(await Promise.all(runs)).toEqual(Array(8).fill(HELD));
    // Every turn came back: eight can go on again.
    const again = gate();
    const next = Array.from({ length: 8 }, () => open(artifact("mail_hold")));
    await vi.waitFor(() => expect(again.active).toBe(8), 5_000);
    again.open();
    expect(await Promise.all(next)).toEqual(Array(8).fill(HELD));
  });

  test("a_run_that_breaks_is_a_notice_and_gives_its_turn_back", async () => {
    const row = artifact("mail_read");
    // No such user, so no token can be made.
    for (let i = 0; i < 9; i++)
      expect(await open(row, "nobody")).toEqual({ notice: BROKEN });
    expect(logs[0]).toMatch(/^error: artifact live run [0-9a-f-]{36} \w+$/);
    expect(await open(row)).toEqual({ results: [READ] });
  });

  test("no_run_until_a_policy_with_the_exact_forbid_is_applied", async () => {
    const line = POLICIES.find(isForbid) ?? "";
    const older = line.replace(
      ' && !(resource in [Tool::"execute_capability"',
      ' && !(resource in [Tool::"x"',
    );
    expect(older).not.toBe(line);
    for (const text of [
      null,
      WITHOUT,
      `${WITHOUT}\n// ${line}`,
      `${WITHOUT}\n@id("${ARTIFACT_READ_ONLY_ID}")`,
      `${WITHOUT}\n${older}`,
    ]) {
      await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
      if (text !== null) await seedPolicy(db, text);
      expect(await open(artifact("mail_read")), text ?? "none").toEqual({
        notice: NOT_READY,
      });
    }
    expect(vmcp.calls).toEqual([]);
  });

  test("the_newest_applied_policy_decides", async () => {
    await seedPolicy(db, WITHOUT, "applied", new Date(Date.now() + 1_000));
    expect(await open(artifact("mail_read"))).toEqual({ notice: NOT_READY });
    expect(vmcp.calls).toEqual([]);
  });

  test("no_run_while_a_policy_without_the_forbid_is_being_applied", async () => {
    await seedPolicy(db, compilePolicy([], []).text, "pending");
    expect(await open(artifact("mail_read"))).toEqual({ results: [READ] });
    vmcp.calls.length = 0;
    await seedPolicy(db, WITHOUT, "pending");
    expect(await open(artifact("mail_read"))).toEqual({ notice: NOT_READY });
    expect(vmcp.calls).toEqual([]);
  });

  const publishRules = (permission: unknown) =>
    withTx(db, async (t) => {
      const { version } = await saveDraft(
        t,
        config.org.id,
        { permission },
        viewer,
      );
      await publish(t, config.org.id, version, viewer);
      return version;
    });

  test("a_tool_an_organization_rule_asks_about_is_not_called", async () => {
    await publishRules({ "tools_mail_read*": "ask" });
    vmcp.tools.set("mail_list", structured(1));
    const run = await open(artifact("mail_read", "mail_list", "crm_read"));
    expect(run).toMatchObject({
      results: [{ ok: false }, { ok: true }, { ok: false }],
    });
    expect(vmcp.calls.map((c) => c.body.params.name)).toEqual(["mail_list"]);
  });

  test("rules_that_no_longer_validate_refuse_every_tool", async () => {
    const version = await publishRules({ edit: "ask" });
    await db.kysely
      .updateTable("app.org_config_versions")
      .set({ config: JSON.stringify({ permission: { edit: "allow" } }) })
      .where("version", "=", version)
      .execute();
    expect(await open(artifact("mail_read"))).toMatchObject({
      results: [{ ok: false }],
    });
    expect(vmcp.calls).toEqual([]);
  });

  test("opens_of_one_revision_by_one_viewer_share_a_run_for_60_seconds", async () => {
    const other = randomUUID();
    await seedUser(db, other);
    const row = artifact("mail_read");
    const [a, b] = await Promise.all([open(row), open(row)]);
    expect(b).toEqual(a);
    clock.advance(59_999);
    expect(await open(row)).toEqual(a);
    expect(vmcp.calls).toHaveLength(1);
    await open(row, other);
    expect(vmcp.calls).toHaveLength(2);
    await open({ ...row, revision_id: randomUUID() });
    expect(vmcp.calls).toHaveLength(3);
    clock.advance(1);
    await open(row);
    expect(vmcp.calls).toHaveLength(4);
  });

  test("the_60_seconds_start_when_the_rules_were_checked", async () => {
    vmcp.tools.set("mail_read", (res) => {
      clock.advance(8_000);
      structured({ hello: "you" })(res);
    });
    const row = artifact("mail_read");
    await open(row);
    await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
    clock.advance(51_999);
    expect(await open(row)).toEqual({ results: [READ] });
    clock.advance(1);
    expect(await open(row)).toEqual({ notice: NOT_READY });
  });

  test("a_run_with_a_failed_entry_is_shared_but_not_kept", async () => {
    vmcp.tools.set("mail_later", refuses(500));
    const row = artifact("mail_read", "mail_later");
    const [a, b] = await Promise.all([open(row), open(row)]);
    expect(a).toEqual(b);
    expect(vmcp.calls).toHaveLength(2);
    vmcp.tools.set("mail_later", structured(5));
    expect(await open(row)).toEqual({
      results: [READ, { tool: "mail_later", ok: true, data: 5 }],
    });
  });

  test("the_61st_run_in_a_minute_is_a_notice", {
    timeout: 30_000,
  }, async () => {
    const first = artifact("mail_read");
    for (let i = 0; i < 60; i++) {
      const run = await open(i === 0 ? first : artifact("mail_read"));
      expect(run).toEqual({ results: [READ] });
    }
    // A kept result costs nothing.
    expect(await open(first)).toEqual({ results: [READ] });
    expect(await open(artifact("mail_read"))).toEqual({
      notice:
        "You opened too many live artifacts in the last minute. Wait a minute, then open this one again.",
    });
    expect(vmcp.calls).toHaveLength(60);
    const other = randomUUID();
    await seedUser(db, other);
    expect(await open(artifact("mail_read"), other)).toEqual({
      results: [READ],
    });
    clock.advance(60_001);
    expect(await open(artifact("mail_read"))).toEqual({ results: [READ] });
  });

  test("kept_results_stay_under_16_mib_and_the_oldest_go_first", {
    timeout: 60_000,
  }, async () => {
    const big = { x: "y".repeat(250 * 1024) };
    vmcp.tools.set("mail_big", structured(big));
    const rows = Array.from({ length: 16 }, () =>
      artifact(...Array<string>(5).fill("mail_big")),
    );
    for (const row of rows) await open(row);
    vmcp.calls.length = 0;
    let kept = 0;
    for (const row of rows.toReversed()) {
      await open(row);
      if (vmcp.calls.length > 0) break;
      kept += 1;
    }
    const runBytes = 5 * 250 * 1024;
    expect(kept * runBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(kept).toBeGreaterThanOrEqual(12);
  });

  test("the_log_names_the_artifact_and_counts_and_nothing_else", async () => {
    vmcp.tools.set("mail_read", structured({ body: "SECRET-RESULT" }));
    const row = artifact(["mail_read", { q: "SECRET-ARGUMENT" }], "mail_send");
    await open(row);
    expect(logs).toEqual([
      expect.stringMatching(
        new RegExp(
          `^artifact: live run ${row.id} ok=1 failed=1 refused=1 ms=\\d+$`,
        ),
      ),
    ]);
  });

  test("the_log_says_why_calls_failed", async () => {
    vmcp.tools.set("mail_down", refuses(502));
    vmcp.tools.set("mail_error", answers({ isError: true, content: [] }));
    vmcp.tools.set("mail_odd", answers("SECRET-SHAPE"));
    await open(
      artifact("mail_down", "mail_down", "mail_error", "mail_odd", "x_y"),
    );
    expect(logs).toHaveLength(1);
    expect(
      logs[0]
        ?.replace(/ ms=\d+$/, "")
        .split(" ")
        .slice(4)
        .sort(),
    ).toEqual([
      "ZodError=1",
      "failed=5",
      "http_502=2",
      "ok=0",
      "rule=1",
      "tool_error=1",
    ]);
  });

  test("what_only_an_administrator_can_fix_is_logged", async () => {
    const row = artifact("mail_read");
    await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
    await open(row);
    expect(logs).toEqual([`warn: artifact live run ${row.id} not_ready`]);
  });
});

forEachPostgresPair("a live run on PostgreSQL", ({ a, b, config }) => {
  test("a_stuck_database_still_answers_before_the_desktop_gives_up", async () => {
    const vmcp = await startFakeVmcp();
    onTestFinished(() => vmcp.close());
    const viewer = randomUUID();
    await seedUser(a, viewer);
    await seedBackends(a, "mail");
    await seedPolicy(a);
    const deps = makeTestDeps({ db: b, config }, { fetch: vmcp.fetch });
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const locked = Promise.withResolvers<void>();
    const holder = withTx(a, async (t) => {
      await sql`lock table app.mcp_tokens in access exclusive mode`.execute(t);
      locked.resolve();
      await held;
    });
    await locked.promise;
    // A run that waits for the lock must fail this test, not hang the suite.
    const giveUp = setTimeout(release, 12_000);
    const started = performance.now();
    try {
      expect(
        await liveRunner(deps)(viewer, {
          id: randomUUID(),
          revision_id: randomUUID(),
          query: {
            timeZone: "UTC",
            calls: [{ tool: "mail_read", arguments: {} }],
          },
        }),
      ).toEqual({ notice: BROKEN });
      expect(performance.now() - started).toBeLessThan(11_900);
    } finally {
      clearTimeout(giveUp);
      release();
      await holder;
    }
  }, 20_000);
});
