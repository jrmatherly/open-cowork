import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { HttpError } from "../http/errors.js";
import { EngineError } from "../remote-sessions/engine.js";
import { fakeEngine, seedWorkspace } from "../testing/fake-engine.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import {
  DATA_MARKER,
  listFiles,
  readFile,
  readyPod,
  runShell,
  shellQuote,
  writeFile,
} from "./pod.js";

const SLUG1 = "1111111111";
const SLUG2 = "2222222222";
const FAST = { pollMs: 1, graceMs: 0 };

test("shell_quote_survives_hostile_paths", () => {
  for (const p of ["a'b", "$(touch x)", "`id`", "a\nb", "-rf", "it's"]) {
    const out = execFileSync("sh", ["-c", `printf %s ${shellQuote(p)}`]);
    expect(out.toString()).toBe(p);
  }
});

forEachServerEngine("pod client", ({ db, config }) => {
  let fake: ReturnType<typeof fakeEngine>;
  let ws: ReturnType<typeof fakeWorkspaces>;
  let logs: string[];
  const cfg = () => ({ ...config, workspaces: testWorkspacesConfig });
  const deps = () => ({
    ...makeTestDeps({ db, config: cfg() }, { log: (l) => logs.push(l) }),
    fetch: fake.fetch,
    workspaces: ws,
  });
  const errorOf = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e,
    );
  const pod = (userId = U1) =>
    readyPod(deps(), userId, { pollMs: 1, waitMs: 50 });

  beforeEach(async () => {
    fake = fakeEngine();
    ws = fakeWorkspaces();
    logs = [];
    await db.kysely.deleteFrom("app.workspaces").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    await seedWorkspace(db, cfg(), U1, SLUG1);
    await seedWorkspace(db, cfg(), U2, SLUG2);
    fake.pod(SLUG1);
    fake.pod(SLUG2);
    ws.set(U1, "ready");
    ws.set(U2, "ready");
  });

  const shellCalls = () =>
    fake.calls.filter((c) => c.includes("/shell")).map((c) => c.split(" ")[0]);

  test("run_shell_creates_polls_reads_and_deletes", async () => {
    let created: unknown;
    fake.pod(SLUG1).shell = (input) => {
      created = input;
      return { status: "exited", exit: 0, output: "hi\n" };
    };
    const r = await runShell(
      await pod(),
      { command: "echo hi", timeoutSeconds: 30 },
      FAST,
    );
    expect(r).toEqual({
      status: "exited",
      exit: 0,
      output: "hi\n",
      omittedBytes: 0,
    });
    expect(created).toMatchObject({
      command: "echo hi",
      timeout: 30_000,
      metadata: { source: "open-cowork" },
    });
    expect(shellCalls()).toEqual(["POST", "GET", "GET", "DELETE"]);
    expect(fake.calls.at(-1)).toMatch(/^DELETE .*\/shell\/sh_1$/);
  });

  test("a_command_past_its_deadline_is_deleted_and_reported", async () => {
    fake.pod(SLUG1).shell = () => ({ status: "running", output: "partial" });
    const r = await runShell(
      await pod(),
      { command: "sleep 99", timeoutSeconds: 0.01 },
      FAST,
    );
    expect(r.status).toBe("running");
    expect(r.output).toBe("partial");
    expect(fake.calls.at(-1)).toMatch(/^DELETE .*\/shell\/sh_1$/);
    expect(fake.pod(SLUG1).shells.size).toBe(0);
  });

  test("the_pods_own_kill_is_reported_as_killed", async () => {
    fake.pod(SLUG1).shell = () => ({ status: "killed", output: "" });
    const r = await runShell(
      await pod(),
      { command: "x", timeoutSeconds: 30 },
      FAST,
    );
    expect(r.status).toBe("killed");
  });

  test("a_pod_that_ignores_the_limit_is_cut_locally", async () => {
    const answer = (size: number) =>
      new Response(
        JSON.stringify({
          data: { output: "a".repeat(100_000), cursor: 0, size },
        }),
      );
    fake.pod(SLUG1).answer = (m, path) =>
      m === "GET" && path.endsWith("/output") ? answer(10) : undefined;
    const p = await pod();
    const small = await runShell(p, { command: "x", timeoutSeconds: 30 }, FAST);
    expect(Buffer.byteLength(small.output)).toBe(65_536);
    fake.pod(SLUG1).answer = (m, path) =>
      m === "GET" && path.endsWith("/output") ? answer(200_000) : undefined;
    const big = await runShell(p, { command: "x", timeoutSeconds: 30 }, FAST);
    const [head, tail] = big.output.split(/\n… \d+ bytes left out …\n/);
    expect(Buffer.byteLength(head ?? "")).toBe(16_384);
    expect(Buffer.byteLength(tail ?? "")).toBe(49_152);
  });

  test("a_shell_id_that_is_not_the_engines_shape_is_refused_unlogged", async () => {
    fake.pod(SLUG1).answer = (m, path) =>
      m === "POST" && path.endsWith("/shell")
        ? new Response(
            JSON.stringify({ data: { id: "sh_1\nforged", status: "running" } }),
          )
        : undefined;
    const err = await errorOf(
      runShell(await pod(), { command: "x", timeoutSeconds: 30 }, FAST),
    );
    expect(err).toMatchObject({ status: 502, code: "engine_error" });
    expect(logs.join("\n")).not.toContain("forged");
  });

  test("output_over_the_cap_keeps_head_and_tail", async () => {
    const big = new Uint8Array(200_000).fill(0x61);
    big.fill(0x62, 0, 16_384);
    big.fill(0x63, 200_000 - 49_152);
    fake.pod(SLUG1).shell = () => ({ status: "exited", exit: 0, output: big });
    const r = await runShell(
      await pod(),
      { command: "x", timeoutSeconds: 30 },
      FAST,
    );
    expect(r.omittedBytes).toBe(134_464);
    const [head, tail] = r.output.split(/\n… 134464 bytes left out …\n/);
    expect(head).toBe("b".repeat(16_384));
    expect(tail).toBe("c".repeat(49_152));
    const reads = fake.calls.filter((c) => c.includes("/output"));
    expect(
      reads.map((c) => new URL(c.split(" ")[1] ?? "", "http://x").search),
    ).toEqual([
      "?cursor=0&limit=65536",
      `?cursor=${200_000 - 49_152}&limit=49152`,
    ]);
  });

  test("output_that_is_not_utf8_is_text", async () => {
    fake.pod(SLUG1).shell = () => ({
      status: "exited",
      exit: 0,
      output: new Uint8Array([0xff, 0xfe, 0x41]),
    });
    const r = await runShell(
      await pod(),
      { command: "x", timeoutSeconds: 30 },
      FAST,
    );
    expect(typeof r.output).toBe("string");
    expect(r.output.endsWith("A")).toBe(true);
  });

  test("a_pod_that_fails_mid_command_still_deletes", async () => {
    fake.pod(SLUG1).shell = () => ({ status: "running", output: "" });
    fake.pod(SLUG1).answer = (method, path) =>
      method === "GET" && path.endsWith("/shell/sh_1")
        ? new Response("boom", { status: 502 })
        : undefined;
    const err = await errorOf(
      runShell(await pod(), { command: "x", timeoutSeconds: 30 }, FAST),
    );
    expect(err).toBeInstanceOf(EngineError);
    expect(fake.calls.at(-1)).toMatch(/^DELETE .*\/shell\/sh_1$/);
  });

  test("read_file_sends_a_byte_range_and_reports_it", async () => {
    fake
      .pod(SLUG1)
      .files.set("a.txt", new TextEncoder().encode("x".repeat(100)));
    const r = await readFile(await pod(), {
      path: "a.txt",
      offset: 10,
      limit: 20,
    });
    expect(r).toEqual({ text: "x".repeat(20), start: 10, end: 29, size: 100 });
  });

  test("read_file_names_missing_binary_and_past_the_end", async () => {
    const files = fake.pod(SLUG1).files;
    files.set("bin", new Uint8Array([1, 0, 2]));
    files.set("t.txt", new TextEncoder().encode("abc"));
    const p = await pod();
    const missing = await errorOf(
      readFile(p, { path: "nope", offset: 0, limit: 10 }),
    );
    expect(missing).toMatchObject({ status: 404, code: "not_found" });
    expect(await readFile(p, { path: "bin", offset: 0, limit: 10 })).toEqual({
      binary: true,
      size: 3,
    });
    const past = await errorOf(
      readFile(p, { path: "t.txt", offset: 50, limit: 10 }),
    );
    expect(past).toMatchObject({ status: 400, code: "invalid_request" });
    expect((past as Error).message).toBe(
      "The offset is past the end of the file.",
    );
  });

  test("read_file_refuses_dot_segments", async () => {
    const p = await pod();
    const before = fake.calls.length;
    for (const path of [
      "../../../../../workspaces",
      "a/../b",
      "./a",
      "a/..",
      "..",
    ]) {
      const err = await errorOf(readFile(p, { path, offset: 0, limit: 10 }));
      expect(err, path).toBeInstanceOf(HttpError);
      expect(err, path).toMatchObject({ status: 400 });
      const listed = await errorOf(listFiles(p, path));
      expect(listed, path).toMatchObject({ status: 400 });
    }
    expect(fake.calls.length).toBe(before);
    for (const path of ["a..b/c", ".env", "/etc/hosts", "%2e%2e/x"])
      await errorOf(readFile(p, { path, offset: 0, limit: 10 }));
    expect(fake.calls.slice(before).map((c) => c.split(" ")[1])).toEqual([
      `${p.base}/fs/read/a..b/c`,
      `${p.base}/fs/read/.env`,
      `${p.base}/fs/read/etc/hosts`,
      `${p.base}/fs/read/%252e%252e/x`,
    ]);
  });

  test("list_caps_at_500_and_counts_the_rest", async () => {
    for (let i = 0; i < 503; i++)
      fake
        .pod(SLUG1)
        .files.set(`d/f${String(i).padStart(3, "0")}`, new Uint8Array());
    const r = await listFiles(await pod(), "d");
    expect(r.entries).toHaveLength(500);
    expect(r.more).toBe(3);
    expect(r.entries[0]).toEqual({ path: "d/f000", type: "file" });
    expect(fake.calls.at(-1)).toMatch(/\/fs\/list\?path=d$/);
  });

  test("write_file_runs_one_quoted_command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wt-"));
    try {
      const commands: string[] = [];
      fake.pod(SLUG1).shell = (input) => {
        commands.push(input.command);
        try {
          const out = execFileSync("sh", ["-c", input.command], { cwd: dir });
          return { status: "exited", exit: 0, output: out };
        } catch (e) {
          return { status: "exited", exit: 1, output: String(e) };
        }
      };
      await writeFile(
        await pod(),
        { path: "it's here/a.txt", content: "héllo\n" },
        FAST,
      );
      expect(commands).toHaveLength(1);
      expect(readFileSync(join(dir, "it's here/a.txt"), "utf8")).toBe(
        "héllo\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("write_file_reports_a_failed_command", async () => {
    fake.pod(SLUG1).shell = () => ({
      status: "exited",
      exit: 1,
      output: "no space",
    });
    const err = await errorOf(
      writeFile(await pod(), { path: "a", content: "x" }, FAST),
    );
    expect(err).toMatchObject({ status: 400, code: "write_failed" });
    expect((err as Error).message).toBe(
      `The file could not be written.\n\n${DATA_MARKER}\n\nno space`,
    );
  });

  test("a_write_that_times_out_says_so", async () => {
    fake.pod(SLUG1).shell = () => ({ status: "timeout", output: "" });
    const err = await errorOf(
      writeFile(await pod(), { path: "a", content: "x" }, FAST),
    );
    expect(err).toMatchObject({ status: 400, code: "write_failed" });
    expect((err as Error).message).toBe(
      "The file could not be written: the command did not finish in 30 s.",
    );
  });

  test("ready_pod_resumes_and_waits", async () => {
    let n = 0;
    ws.status = async (u: string) => {
      ws.calls.push(`status ${u}`);
      n++;
      return n === 1 ? "suspended" : n === 2 ? "starting" : "ready";
    };
    ws.set(U1, "suspended");
    await pod();
    expect(ws.calls.filter((c) => c.startsWith("resume"))).toEqual([
      `resume ${U1}`,
    ]);
  });

  test("ready_pod_names_each_state", async () => {
    ws.set(U1, "starting");
    expect(await errorOf(pod())).toMatchObject({
      status: 503,
      code: "workspace_starting",
    });
    for (const [state, status, code] of [
      ["full", 503, "workspace_full"],
      ["absent", 503, "workspace_absent"],
      ["revoked", 401, "unauthorized"],
    ] as const) {
      ws.set(U1, state);
      expect(await errorOf(pod()), state).toMatchObject({ status, code });
    }
    ws.calls.length = 0;
    ws.set(U1, "ready");
    await pod();
    expect(ws.calls.some((c) => c.startsWith("resume"))).toBe(false);
  });

  test("a_pod_redirect_is_refused_not_followed", async () => {
    // The platform's fetch follows a 3xx unless told otherwise; this one does the same.
    const followed: string[] = [];
    const following = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const res = await fake.fetch(input, init);
      if (res.status < 300 || res.status >= 400) return res;
      if (init?.redirect === "error") throw new TypeError("fetch failed");
      followed.push(res.headers.get("location") ?? "");
      return new Response('{"data":[]}', { status: 200 });
    }) as typeof fetch;
    fake.pod(SLUG1).answer = (_m, path) =>
      path.includes("/fs/")
        ? new Response(null, {
            status: 302,
            headers: { location: "http://internal.test/x" },
          })
        : undefined;
    const p = await readyPod({ ...deps(), fetch: following }, U1, {
      pollMs: 1,
      waitMs: 50,
    });
    expect(
      await errorOf(readFile(p, { path: "a", offset: 0, limit: 10 })),
    ).toBeInstanceOf(EngineError);
    expect(await errorOf(listFiles(p))).toBeInstanceOf(EngineError);
    expect(followed).toEqual([]);
  });

  test("pod_api_reaches_only_the_callers_pod", async () => {
    fake.pod(SLUG2).files.set("b.txt", new Uint8Array());
    await listFiles(await pod(U2));
    expect(fake.hosts.length).toBeGreaterThan(0);
    expect(new Set(fake.hosts)).toEqual(new Set([`ws-${SLUG2}`]));
  });
});
