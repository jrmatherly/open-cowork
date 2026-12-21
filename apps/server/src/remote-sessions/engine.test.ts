import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeEach, describe, expect, test } from "vitest";
import type { ServerDeps } from "../deps.js";
import { fakeEngine, seedWorkspace } from "../testing/fake-engine.js";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import {
  EngineError,
  type EngineFile,
  engineFor,
  newMessageId,
  newSessionId,
  stripInlineData,
} from "./engine.js";

const SLUG = "0123456789";
const SID = "ses_0123456789abcdef0123456789abcdef";

describe("ids", () => {
  test("ses_ and msg_ ids carry 32 hex characters", () => {
    expect(newSessionId()).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(newMessageId()).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(newSessionId()).not.toBe(newSessionId());
  });
});

describe("stripInlineData", () => {
  async function* chunks(...parts: string[]) {
    for (const part of parts) yield new TextEncoder().encode(part);
  }
  const strip = (...parts: string[]) =>
    stripInlineData(chunks(...parts), 1024 * 1024);

  test("a_value_ending_in_a_backslash_ends_at_its_quote", async () => {
    const body = JSON.stringify({ data: `${"A".repeat(2000)}\\`, next: 1 });
    expect(JSON.parse(await strip(body))).toEqual({ data: "", next: 1 });
  });

  test("strip_works_across_chunk_boundaries", async () => {
    expect(await strip('{"da', `ta":"${"A".repeat(2000)}`, '"}')).toBe(
      '{"data":""}',
    );
  });

  test("a_short_data_value_is_kept", async () => {
    expect(await strip('{"data":"abc"}')).toBe('{"data":"abc"}');
  });

  test("an_escaped_quote_does_not_end_a_long_value", async () => {
    const value = `${"A".repeat(1000)}\\"${"B".repeat(1000)}`;
    const out = await strip(`{"data":"${value}","next":1}`);
    expect(JSON.parse(out)).toEqual({ data: "", next: 1 });
  });

  test("an_escape_split_across_chunks_does_not_end_a_long_value", async () => {
    const out = await strip(
      `{"data":"${"A".repeat(1000)}\\`,
      `"${"B".repeat(1000)}","next":1}`,
    );
    expect(JSON.parse(out)).toEqual({ data: "", next: 1 });
  });

  test("a_value_of_1024_bytes_is_kept_and_1025_is_dropped", async () => {
    const at = (n: number) => strip(`{"data":"${"A".repeat(n)}"}`);
    expect(JSON.parse(await at(1024)).data).toHaveLength(1024);
    expect(JSON.parse(await at(1025)).data).toBe("");
  });

  test("many_short_values_strip_exactly_at_the_cap", async () => {
    const body = `[${Array(20_000).fill('{"data":""}').join(",")}]`;
    expect(JSON.parse(await strip(body))).toHaveLength(20_000);
    await expect(
      stripInlineData(chunks(body), body.length - 1),
    ).rejects.toMatchObject({ code: "response_too_large" });
  });

  test("output_over_the_cap_is_too_large", async () => {
    await expect(
      stripInlineData(chunks(`{"text":"${"A".repeat(2000)}"}`), 1000),
    ).rejects.toMatchObject({ status: 502, code: "response_too_large" });
  });
});

forEachServerEngine("engine client", ({ db, config }) => {
  let fake: ReturnType<typeof fakeEngine>;
  let logs: string[];
  const deps = (): Pick<ServerDeps, "db" | "config" | "fetch" | "log"> => ({
    db,
    config: { ...config, workspaces: testWorkspacesConfig },
    fetch: fake.fetch,
    log: (l) => logs.push(l),
  });
  const engine = (opts?: { timeoutMs?: number }) =>
    engineFor(deps(), U1, SLUG, opts);
  const errorOf = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e,
    );

  beforeEach(async () => {
    fake = fakeEngine();
    logs = [];
    await db.kysely.deleteFrom("app.workspaces").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedWorkspace(db, deps().config, U1, SLUG);
    fake.pod(SLUG).wsId = "wrk_7";
  });

  test("calls_go_through_the_proxy_with_the_bearer", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    await e.active();
    expect(fake.calls[0]).toBe("GET /workspaces");
    for (const c of fake.calls.slice(1))
      expect(c.split(" ")[1]).toMatch(/^\/workspace\/wrk_7\/opencode2\/api\//);
    fake.pod(SLUG).token = "another";
    const err = await errorOf(engine());
    expect(err).toBeInstanceOf(EngineError);
    expect(err).toMatchObject({ status: 401, code: "unauthorized" });
  });

  test("the active workspace is read on every engineFor call", async () => {
    await engine();
    fake.pod(SLUG).wsId = "wrk_8";
    await (await engine()).active();
    expect(fake.calls).toEqual([
      "GET /workspaces",
      "GET /workspaces",
      "GET /workspace/wrk_8/opencode2/api/session/active",
    ]);
  });

  test("create_sends_our_id", async () => {
    const e = await engine();
    await e.createSession(SID, "Plan the week");
    expect(fake.calls.at(-1)).toBe(
      "POST /workspace/wrk_7/opencode2/api/session",
    );
    expect(fake.pod(SLUG).sessions.get(SID)).toEqual({
      title: "Plan the week",
    });
  });

  test("create_sends_agent_and_model_only_when_given", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    expect(fake.pod(SLUG).sessions.get(SID)).toStrictEqual({ title: "t" });
    const other = newSessionId();
    const model = { id: "m1", providerID: "ocw-llms" };
    await e.createSession(other, "u", { agent: "plan", model });
    expect(fake.pod(SLUG).sessions.get(other)).toStrictEqual({
      title: "u",
      agent: "plan",
      model,
    });
  });

  test("a_repeated_create_keeps_the_first_agent", async () => {
    const e = await engine();
    await e.createSession(SID, "t", { agent: "plan" });
    await e.createSession(SID, "t", { agent: "build" });
    expect(fake.pod(SLUG).sessions.get(SID)?.agent).toBe("plan");
  });

  test("switch_agent_and_model_post_to_the_session", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const model = { id: "m2", providerID: "ocw-llms" };
    await e.switchAgent(SID, "build");
    await e.switchModel(SID, model);
    expect(fake.calls.slice(-2)).toEqual([
      `POST /workspace/wrk_7/opencode2/api/session/${SID}/agent`,
      `POST /workspace/wrk_7/opencode2/api/session/${SID}/model`,
    ]);
    expect(fake.pod(SLUG).sessions.get(SID)).toStrictEqual({
      title: "t",
      agent: "build",
      model,
    });
  });

  test("a_switch_on_a_gone_session_is_an_engine_404", async () => {
    const e = await engine();
    for (const p of [
      e.switchAgent(SID, "build"),
      e.switchModel(SID, { id: "m1", providerID: "ocw-llms" }),
    ])
      expect(await errorOf(p)).toMatchObject({
        status: 404,
        code: "session_unavailable",
      });
  });

  test("a_no_route_turn_ends_failed_with_the_model_named", async () => {
    const e = await engine();
    await e.createSession(SID, "t", {
      model: { id: "m9", providerID: "ocw-llms" },
    });
    fake.pod(SLUG).noRoute.add(SID);
    const mid = newMessageId();
    await e.prompt(SID, "hi", mid);
    expect(await e.active()).toEqual(new Set());
    expect(await e.messages(SID, 2)).toEqual([
      expect.objectContaining({
        type: "idle",
        outcome: "failed",
        error: {
          type: "provider.no-route",
          message: "Model unavailable: ocw-llms/m9",
        },
      }),
      expect.objectContaining({ type: "user", id: mid }),
    ]);
    await e.prompt(SID, "again", newMessageId());
    expect(await e.active()).toEqual(new Set([SID]));
  });

  test("a_404_session_unavailable_is_an_engine_error", async () => {
    const e = await engine();
    const err = await errorOf(e.prompt(SID, "hi", newMessageId()));
    expect(err).toBeInstanceOf(EngineError);
    expect(err).toMatchObject({ status: 404, code: "session_unavailable" });
    expect(logs).toEqual([`remote-sessions: prompt ${SID} 404`]);

    fake.pod(SLUG).answer = () =>
      new Response(
        JSON.stringify({ code: "session_not_found", message: "x" }),
        { status: 404 },
      );
    expect(await errorOf(e.messages(SID, 10))).toMatchObject({
      status: 404,
      code: "session_not_found",
    });
  });

  test("an engine error is named by its _tag", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    expect(
      await errorOf(e.replyPermission(SID, "per_1", "once")),
    ).toMatchObject({ status: 404, code: "PermissionNotFoundError" });
  });

  test("prompt_sends_text_and_our_message_id_once", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const mid = newMessageId();
    await e.prompt(SID, "hello", mid);
    await e.prompt(SID, "hello", mid);
    expect(fake.pod(SLUG).messages.get(SID)).toEqual([
      expect.objectContaining({ type: "user", id: mid, text: "hello" }),
    ]);
    expect(await e.active()).toEqual(new Set([SID]));
  });

  const file = (name: string, mime: string, bytes: number): EngineFile => ({
    name,
    mime,
    data: Buffer.alloc(bytes, name).toString("base64"),
  });

  test("a_prompt_with_files_sends_data_urls", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    let sent: { files?: { uri: string; name: string }[] } | undefined;
    fake.pod(SLUG).inspect = (body) => {
      sent = body as typeof sent;
    };
    await e.prompt(SID, "see file", newMessageId(), [
      file("a.txt", "text/plain", 3),
    ]);
    expect(sent?.files?.[0]?.uri).toMatch(/^data:text\/plain;base64,/);
    expect(sent?.files?.[0]?.name).toBe("a.txt");
  });

  test("a_prompt_echo_over_8_mib_does_not_fail", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    await expect(
      e.prompt(SID, "big", newMessageId(), [
        file("a.txt", "text/plain", 10 * 1024 * 1024),
      ]),
    ).resolves.toBeUndefined();
  });

  test("messages_strip_inline_data_and_keep_file_names", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const mb = 10 * 1024 * 1024;
    await e.prompt(SID, "two", newMessageId(), [
      file("a.txt", "text/plain", mb),
      file("b.bin", "application/octet-stream", mb),
    ]);
    const [user] = await e.messages(SID, 10);
    expect(user).toMatchObject({
      type: "user",
      files: [
        { name: "a.txt", mime: "text/plain" },
        { name: "b.bin", mime: "application/octet-stream" },
      ],
    });
    const long = (v: unknown): boolean =>
      typeof v === "string"
        ? v.length > 1024
        : typeof v === "object" && v !== null && Object.values(v).some(long);
    expect(long(user)).toBe(false);
  });

  test("a_page_with_five_ten_mib_file_turns_still_reads", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    for (let i = 0; i < 5; i++)
      await e.prompt(SID, `turn ${i}`, newMessageId(), [
        file(`f${i}.bin`, "application/octet-stream", 10 * 1024 * 1024),
      ]);
    const page = await e.messages(SID, 10);
    expect(page).toHaveLength(5);
  });

  test("a_part_without_a_name_is_listed_as_file_index", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const mid = newMessageId();
    await e.prompt(SID, "x", mid, [
      file("a.txt", "text/plain", 3),
      file("b.txt", "text/plain", 3),
    ]);
    for (const m of fake.pod(SLUG).messages.get(SID) ?? [])
      if (m.type === "user") {
        const [a, b] = (m as { files?: { name?: string }[] }).files ?? [];
        delete a?.name;
        if (b) b.name = "";
      }
    const [user] = await e.messages(SID, 10);
    expect(user).toMatchObject({
      files: [
        { name: "file-0", mime: "text/plain" },
        { name: "file-1", mime: "text/plain" },
      ],
    });
  });

  test("a_part_without_a_mime_is_listed_as_octet_stream", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const mid = newMessageId();
    await e.prompt(SID, "x", mid, [file("a.txt", "text/plain", 3)]);
    for (const m of fake.pod(SLUG).messages.get(SID) ?? [])
      for (const f of (m as { files?: { mime?: string }[] }).files ?? [])
        delete f.mime;
    const [user] = await e.messages(SID, 10);
    expect(user).toMatchObject({
      files: [{ mime: "application/octet-stream" }],
    });
  });

  test("a_null_entry_in_the_message_list_does_not_throw", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    fake.pod(SLUG).answer = (method, path) =>
      method === "GET" && path.endsWith("/message")
        ? new Response('{"data":[null]}')
        : undefined;
    expect(await e.messages(SID, 10)).toEqual([null]);
  });

  test("file_calls_outlast_the_default_timeout", async () => {
    await (await engine()).createSession(SID, "t");
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      if (/\/(prompt|message\/.*)$/.test(new URL(String(input)).pathname))
        await new Promise((r) => setTimeout(r, 400));
      init?.signal?.throwIfAborted();
      return fake.fetch(input, init);
    }) as typeof fetch;
    const e = await engineFor({ ...deps(), fetch: slow }, U1, SLUG, {
      timeoutMs: 200,
    });
    const mid = newMessageId();
    await e.prompt(SID, "x", mid, [file("a.txt", "text/plain", 3)]);
    expect(await e.messageFile(SID, mid, 0)).toHaveLength(3);
  });

  test("an_unreadable_message_file_answer_is_an_error_not_a_missing_file", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    for (const body of [
      "null",
      "{}",
      '{"data":{"files":"x"}}',
      '{"data":{"files":[{"uri":"x"}]}}',
    ]) {
      logs.length = 0;
      fake.pod(SLUG).answer = (method, path) =>
        method === "GET" && path.includes("/message/")
          ? new Response(body)
          : undefined;
      const err = await errorOf(e.messageFile(SID, newMessageId(), 0));
      expect(err, body).toMatchObject({ status: 502, code: "engine_error" });
      expect(logs, body).toEqual([
        `remote-sessions: message-file ${SID} parse`,
      ]);
    }
  });

  test("a_prompt_refused_by_the_pod_still_reports_gone", async () => {
    const e = await engine();
    const err = await errorOf(
      e.prompt(SID, "x", newMessageId(), [file("a.txt", "text/plain", 3)]),
    );
    expect(err).toMatchObject({ status: 404, code: "session_unavailable" });
  });

  test("message_file_decodes_one_part", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const mid = newMessageId();
    await e.prompt(SID, "x", mid, [
      file("a.txt", "text/plain", 3),
      file("b.bin", "application/octet-stream", 5),
    ]);
    const got = await e.messageFile(SID, mid, 1);
    expect(got?.equals(Buffer.alloc(5, "b.bin"))).toBe(true);
    expect(fake.calls.at(-1)).toBe(
      `GET /workspace/wrk_7/opencode2/api/session/${SID}/message/${mid}`,
    );
    expect(await e.messageFile(SID, mid, 5)).toBeNull();
    expect(await e.messageFile(SID, newMessageId(), 0)).toBeNull();
    expect(await e.messageFile(newSessionId(), mid, 0)).toBeNull();
  });

  test("interrupt_reads_an_unwrapped_answer", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    await e.prompt(SID, "go", newMessageId());
    expect(await e.interrupt(SID)).toBe(true);
    expect(await e.interrupt(SID)).toBe(false);
    expect(await e.active()).toEqual(new Set());
  });

  test("messages_asks_newest_first", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const ids = [newMessageId(), newMessageId(), newMessageId()];
    for (const id of ids) await e.prompt(SID, id, id);
    const page = await e.messages(SID, 2);
    expect(fake.calls.at(-1)).toBe(
      `GET /workspace/wrk_7/opencode2/api/session/${SID}/message?limit=2`,
    );
    expect(page.map((m) => m.id)).toEqual([ids[2], ids[1]]);
  });

  test("permissions_and_forms_unwrap_data", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const per = { id: "per_1", action: "shell", resources: ["ls"] };
    const frm = { id: "frm_1", title: "Pick", fields: [] };
    fake.pod(SLUG).permissions.set(SID, [per]);
    fake.pod(SLUG).forms.set(SID, [frm]);
    expect(await e.permissions(SID)).toEqual([per]);
    expect(await e.forms(SID)).toEqual([frm]);
    await e.replyPermission(SID, "per_1", "reject");
    expect(await e.permissions(SID)).toEqual([]);
  });

  test("running_jobs_reads_descendant_jobs", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const jobs = Array.from({ length: 10 }, (_, i) => ({
      id: `ses_c${i}`,
      kind: "subagent",
      childSessionID: `ses_c${i}`,
    }));
    // Non-helper jobs and helper ids unsafe for a URL or a jsonb row are dropped before the cap.
    const other = Array.from({ length: 8 }, (_, i) => ({
      id: `job_s${i}`,
      kind: "shell",
    }));
    const bad = { id: "job_b", kind: "subagent", childSessionID: "ses_\u0000" };
    fake.pod(SLUG).jobs.set(SID, [...other, bad, ...jobs]);
    const got = await e.runningJobs(SID);
    expect(fake.calls.at(-1)).toBe(
      `GET /workspace/wrk_7/opencode2/api/experimental/job?sessionID=${SID}&descendants=true&status=running`,
    );
    expect(got).toEqual(jobs.slice(0, 8));

    fake.pod(SLUG).answer = () =>
      new Response(JSON.stringify({ data: [{ id: 1 }] }));
    expect(await errorOf(e.runningJobs(SID))).toMatchObject({
      status: 502,
      code: "engine_error",
    });
    expect(logs).toEqual([`remote-sessions: jobs ${SID} parse`]);
  });

  test("running_jobs_keep_their_start_time", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    fake.pod(SLUG).jobs.set(SID, [
      {
        id: "job_1",
        kind: "subagent",
        childSessionID: "ses_c1",
        time: { started: 1700000000000 },
      },
    ]);
    expect(await e.runningJobs(SID)).toEqual([
      {
        id: "job_1",
        kind: "subagent",
        childSessionID: "ses_c1",
        started: 1700000000000,
      },
    ]);
  });

  test("a_job_time_without_started_reads_as_no_start", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    fake.pod(SLUG).jobs.set(SID, [
      {
        id: "job_1",
        kind: "subagent",
        childSessionID: "ses_c1",
        time: {} as { started: number },
      },
    ]);
    expect(await e.runningJobs(SID)).toEqual([
      { id: "job_1", kind: "subagent", childSessionID: "ses_c1" },
    ]);
  });

  test("running_jobs_list_the_newest_first", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    const jobs = Array.from({ length: 10 }, (_, i) => ({
      id: `job_${i}`,
      kind: "subagent",
      childSessionID: `ses_c${i}`,
      time: { started: 1000 * (i + 1) },
    }));
    fake.pod(SLUG).jobs.set(SID, jobs);
    const got = await e.runningJobs(SID);
    expect(got.map((j) => j.started)).toEqual(
      [10, 9, 8, 7, 6, 5, 4, 3].map((n) => n * 1000),
    );
  });

  test("a_missing_jobs_route_is_a_failed_read", async () => {
    const e = await engine();
    fake.pod(SLUG).answer = () => new Response(null, { status: 404 });
    expect(await errorOf(e.runningJobs("a b"))).toMatchObject({
      status: 404,
      code: "engine_error",
    });
    expect(fake.calls.at(-1)).toBe(
      "GET /workspace/wrk_7/opencode2/api/experimental/job?sessionID=a%20b&descendants=true&status=running",
    );
    expect(logs).toEqual(["remote-sessions: jobs a b 404"]);
  });

  test("inbox_counts_undelivered", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    expect(await e.inbox(SID)).toBe(0);
    fake.pod(SLUG).inbox.set(SID, 2);
    expect(await e.inbox(SID)).toBe(2);
    expect(fake.calls.at(-1)).toBe(
      `GET /workspace/wrk_7/opencode2/api/session/${SID}/inbox`,
    );
    fake.pod(SLUG).answer = () => new Response(JSON.stringify({ data: {} }));
    expect(await errorOf(e.inbox(SID))).toMatchObject({
      status: 502,
      code: "engine_error",
    });
    expect(logs).toEqual([`remote-sessions: inbox ${SID} parse`]);
  });

  test("missing_data_field_logs_parse", async () => {
    const e = await engine();
    fake.pod(SLUG).answer = () => new Response(JSON.stringify({}));
    expect(await errorOf(e.messages(SID, 10))).toMatchObject({
      status: 502,
      code: "engine_error",
    });
    expect(logs).toEqual([`remote-sessions: messages ${SID} parse`]);
  });

  test("unparseable_workspaces_list_logs_parse", async () => {
    fake.pod(SLUG).answer = (_m, path) =>
      path === "/workspaces"
        ? new Response(JSON.stringify({ items: [] }))
        : undefined;
    expect(await errorOf(engine())).toMatchObject({
      status: 502,
      code: "engine_error",
    });
    expect(logs).toEqual(["remote-sessions: workspaces - parse"]);
  });

  test("pending_permission_ids_lists_pod_wide", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    fake.pod(SLUG).sessions.set("ses_child", { title: "c" });
    fake
      .pod(SLUG)
      .permissions.set(SID, [{ id: "per_1", action: "shell", resources: [] }]);
    fake
      .pod(SLUG)
      .permissions.set("ses_child", [
        { id: "per_2", action: "shell", resources: [] },
      ]);
    expect(await e.pendingPermissionIds()).toEqual(new Set(["per_1", "per_2"]));
    expect(fake.calls.at(-1)).toBe(
      "GET /workspace/wrk_7/opencode2/api/permission/request",
    );
    fake.pod(SLUG).answer = () =>
      new Response(JSON.stringify({ data: [{ sessionID: "x" }] }));
    expect(await errorOf(e.pendingPermissionIds())).toMatchObject({
      status: 502,
      code: "engine_error",
    });
    fake.pod(SLUG).answer = () => new Response(null, { status: 503 });
    await errorOf(e.pendingPermissionIds());
    expect(logs).toEqual([
      "remote-sessions: permission-requests - parse",
      "remote-sessions: permission-requests - 503",
    ]);
  });

  test("reply_on_wrong_session_is_404", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    fake.pod(SLUG).sessions.set("ses_child", { title: "c" });
    fake
      .pod(SLUG)
      .permissions.set("ses_child", [
        { id: "per_2", action: "shell", resources: [] },
      ]);
    expect(
      await errorOf(e.replyPermission(SID, "per_2", "once")),
    ).toMatchObject({ status: 404, code: "PermissionNotFoundError" });
    await e.replyPermission("ses_child", "per_2", "once");
    expect(await e.pendingPermissionIds()).toEqual(new Set());
  });

  test("a_settled_form_is_settled_not_an_error", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    fake.pod(SLUG).forms.set(SID, [
      { id: "frm_1", title: "a", fields: [] },
      { id: "frm_2", title: "b", fields: [] },
    ]);
    expect(await e.replyForm(SID, "frm_1", { q0: "x" })).toBe("ok");
    expect(await e.replyForm(SID, "frm_1", { q0: "x" })).toBe("settled");
    expect(await e.rejectForm(SID, "frm_1")).toBe("settled");
    expect(await e.rejectForm(SID, "frm_2")).toBe("ok");
    expect(fake.calls.at(-1)).toBe(
      `DELETE /workspace/wrk_7/opencode2/api/session/${SID}/form/frm_2`,
    );
  });

  test("a_slow_pod_times_out", async () => {
    // Answers the workspace lookup, then never answers an engine call.
    const slow = ((input: string, init?: RequestInit) =>
      input.endsWith("/workspaces")
        ? fake.fetch(input, init)
        : new Promise((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason),
            ),
          )) as typeof fetch;
    const e = await engineFor({ ...deps(), fetch: slow }, U1, SLUG, {
      timeoutMs: 20,
    });
    expect(await errorOf(e.active())).toMatchObject({
      status: 504,
      code: "timeout",
    });
    expect(logs).toEqual(["remote-sessions: active - TimeoutError"]);
  });

  test("a_pod_that_cannot_be_reached_is_an_engine_error", async () => {
    const down = (() =>
      Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    const err = await errorOf(engineFor({ ...deps(), fetch: down }, U1, SLUG));
    expect(err).toMatchObject({
      name: "EngineError",
      status: 502,
      code: "pod_unreachable",
    });
  });

  test("no_workspace_row_is_an_engine_error", async () => {
    await db.kysely.deleteFrom("app.workspaces").execute();
    expect(await errorOf(engine())).toMatchObject({
      status: 503,
      code: "workspace_unavailable",
    });
    expect(logs).toEqual(["remote-sessions: workspace - 503"]);
  });

  test("no_workspaces_config_is_workspace_unavailable", async () => {
    const d = { ...deps(), config: { ...config, workspaces: undefined } };
    expect(await errorOf(engineFor(d, U1, SLUG))).toMatchObject({
      status: 503,
      code: "workspace_unavailable",
    });
    expect(fake.calls).toEqual([]);
    expect(logs).toEqual(["remote-sessions: workspace - 503"]);
  });

  test("another_slug_than_the_row_is_workspace_unavailable", async () => {
    expect(await errorOf(engineFor(deps(), U1, "9999999999"))).toMatchObject({
      status: 503,
      code: "workspace_unavailable",
    });
    expect(fake.calls).toEqual([]);
    expect(logs).toEqual(["remote-sessions: workspace - 503"]);
  });

  test("tokens_that_do_not_open_are_logged_by_name", async () => {
    await db.kysely
      .updateTable("app.workspaces")
      .set({ openwork_token_enc: Buffer.from("not sealed") })
      .execute();
    expect(await errorOf(engine())).toMatchObject({
      status: 503,
      code: "workspace_unavailable",
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^remote-sessions: tokens \w+$/);
  });

  test("an_answer_over_8_mib_is_response_too_large", async () => {
    const e = await engine();
    await e.createSession(SID, "t");
    fake.pod(SLUG).answer = (method, path) =>
      method === "GET" && path.endsWith("/message")
        ? new Response(`"${"x".repeat(8 * 1024 * 1024)}"`)
        : undefined;
    expect(await errorOf(e.messages(SID, 10))).toMatchObject({
      status: 502,
      code: "response_too_large",
    });
    expect(logs).toEqual([`remote-sessions: messages ${SID} 502`]);
  });

  test("an_error_answer_that_is_not_json_keeps_its_status", async () => {
    const e = await engine();
    fake.pod(SLUG).answer = () =>
      new Response("<html>Service Unavailable</html>", { status: 503 });
    expect(await errorOf(e.active())).toMatchObject({
      status: 503,
      code: "engine_error",
    });
  });
});
