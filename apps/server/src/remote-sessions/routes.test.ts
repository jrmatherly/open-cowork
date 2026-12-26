import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { serve } from "@hono/node-server";
import {
  accepts,
  remoteSessionStatusRequestSchema,
} from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { testConfig } from "@open-cowork/core/testing/config";
import { Hono } from "hono";
import { beforeAll, beforeEach, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { toErrorBody } from "../http/errors.js";
import { fakeEngine, seedWorkspace } from "../testing/fake-engine.js";
import { fakeWorkspaces } from "../testing/fake-workspaces.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { newMessageId, newSessionId } from "./engine.js";
import { remoteSessionRoutes, SEND_BODY_MAX } from "./routes.js";
import { RemoteSessions } from "./service.js";
import type { EnginePending, RemoteSessionRow } from "./view.js";

// PGlite took 9 s to store a 9 MiB file on a CI runner.
const SLOW_STORE_MS = 30_000;
// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const SLUG = "0123456789";
const STATUS = "/v1/remote-sessions/status";
const act = (a: string) => `/v1/remote-sessions/${a}`;
const offered = (ids: string[]) =>
  ({ offeredModels: async () => ids }) as unknown as ServerDeps["models"];

forEachServerEngine(
  "remote-session routes",
  ({ db, config, deps, clock, idp, app: full }) => {
    let app: Hono<AppEnv>;
    let u1: string;
    let cookie: string;
    let fake: ReturnType<typeof fakeEngine>;
    let ws: ReturnType<typeof fakeWorkspaces>;
    /** Each sleep's ms; `onSleep` runs inside it. */
    let slept: number[];
    let onSleep: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      app = new Hono<AppEnv>();
      app.route(
        "/",
        remoteSessionRoutes(deps, {
          sleep: async (ms) => {
            slept.push(ms);
            clock.advance(ms);
            await onSleep?.();
          },
        }),
      );
      // Only an unrouted request reaches this handler; a route's own 404 does not.
      app.notFound((c) =>
        c.json({ error: "not_found" }, 404, { "x-unrouted": "1" }),
      );
      app.onError((e, c) => {
        const [status, body] = toErrorBody(e);
        return c.json(body, status);
      });
      // The full app serves sign-in; the cookie is good on any app over the same deps.
      const signedIn = await runLogin(full, idp, { host: PUBLIC, sub: U1 });
      if (signedIn.cookie === null) throw new Error("U1 did not sign in");
      cookie = signedIn.cookie;
      await seedUser(db, U2);
      u1 = await createDesktopSessionRow(db, U1);
    });

    beforeEach(async () => {
      fake = fakeEngine();
      ws = fakeWorkspaces();
      slept = [];
      onSleep = undefined;
      const cfg = { ...config, workspaces: testWorkspacesConfig };
      await db.kysely.deleteFrom("app.remote_sessions").execute();
      await db.kysely.deleteFrom("app.workspaces").execute();
      await seedWorkspace(db, cfg, U1, SLUG);
      fake.pod(SLUG);
      deps.remoteSessions = new RemoteSessions(
        {
          ...deps,
          config: cfg,
          fetch: fake.fetch,
          workspaces: ws,
          models: offered(["m1"]),
        },
        { timeoutMs: 200 },
      );
    });

    // With its length, as the client sends a JSON string.
    const call = (path: string, body: unknown, bearer = u1, to = app) =>
      request(to, "POST", path, {
        host: PUBLIC,
        bearer,
        body,
        headers: {
          "content-length": String(Buffer.byteLength(JSON.stringify(body))),
        },
      });
    const pod = () => fake.pod(SLUG);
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
      pod().sessions.set(id, { title: "Task" });
      return (await db.kysely
        .selectFrom("app.remote_sessions")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow()) as RemoteSessionRow;
    };
    const bump = (id: string) =>
      db.kysely
        .updateTable("app.remote_sessions")
        .set((eb) => ({ version: eb("version", "+", 1), state: "idle" }))
        .where("id", "=", id)
        .execute();
    const status = async (body: unknown) => {
      expect(remoteSessionStatusRequestSchema.safeParse(body).success).toBe(
        true,
      );
      const r = await call(STATUS, body);
      expect(r.status).toBe(200);
      const out = await json(r);
      expect(accepts.remoteSessionStatusResult(out)).toBe(true);
      return out;
    };

    test("status_returns_changed_for_a_new_thread", async () => {
      const r = await open();
      const out = await status({ threads: [{ sessionId: r.id }], waitMs: 0 });
      expect(out.retryAfterMs).toBeNull();
      expect(out.threads).toEqual([
        expect.objectContaining({
          ref: r.id,
          changed: true,
          version: String(r.version),
          target: "cloud",
          state: "running",
          sessionId: r.id,
        }),
      ]);
      expect(out.threads[0]).not.toHaveProperty("pendingDetail");
    });

    test("status_includes_pending_detail_when_asked", async () => {
      const r = await open({
        state: "waiting",
        waiting_for: "permission",
        pending: [
          { kind: "permission", id: "per_1", title: "bash", detail: "ls" },
        ],
      });
      const out = await status({
        threads: [{ sessionId: r.id }],
        includePendingDetail: true,
      });
      expect(out.threads[0].pendingDetail).toMatchObject({
        kind: "permission",
        requestId: "per_1",
      });
    });

    test("status_returns_unchanged_after_waitMs", async () => {
      const r = await open();
      const v = String(r.version);
      const start = clock.now();
      const out = await status({
        threads: [{ sessionId: r.id, version: v }],
        waitMs: 3000,
        includePendingDetail: true,
      });
      expect(out.threads).toEqual([{ ref: r.id, changed: false, version: v }]);
      expect(slept).toEqual([1000, 1000, 1000]);
      expect(clock.now() - start).toBe(3000);
    });

    test("status_counts_a_partial_last_poll", async () => {
      const r = await open();
      await status({
        threads: [{ sessionId: r.id, version: String(r.version) }],
        waitMs: 2500,
      });
      expect(slept).toEqual([1000, 1000, 500]);
    });

    test("status_holds_until_a_change", async () => {
      const r = await open();
      const other = await open();
      onSleep = async () => {
        if (slept.length === 1) await bump(r.id);
      };
      const out = await status({
        threads: [
          { sessionId: r.id, version: String(r.version) },
          { sessionId: other.id, version: String(other.version) },
        ],
        waitMs: 20_000,
      });
      expect(slept).toEqual([1000]);
      expect(out.threads[0]).toMatchObject({
        ref: r.id,
        changed: true,
        state: "idle",
        version: String(r.version + 1),
      });
      expect(out.threads[1]).toEqual({
        ref: other.id,
        changed: false,
        version: String(other.version),
      });
    });

    test("status_stops_polling_when_the_client_hangs_up", async () => {
      const r = await open();
      const hangUp = new AbortController();
      onSleep = async () => hangUp.abort();
      const out = await request(app, "POST", STATUS, {
        host: PUBLIC,
        bearer: u1,
        signal: hangUp.signal,
        body: {
          threads: [{ sessionId: r.id, version: String(r.version) }],
          waitMs: 20_000,
        },
      });
      expect(out.status).toBe(200);
      expect(slept).toEqual([1000]);
    });

    test("status_does_not_wait_when_a_thread_already_changed", async () => {
      const r = await open();
      const other = await open();
      await status({
        threads: [
          { sessionId: r.id, version: String(r.version) },
          { sessionId: other.id },
        ],
        waitMs: 20_000,
      });
      expect(slept).toEqual([]);
    });

    test("status_makes_no_pod_call", async () => {
      const r = await open();
      await status({
        threads: [{ sessionId: r.id, version: String(r.version) }],
        waitMs: 2000,
        includePendingDetail: true,
      });
      expect(fake.calls).toEqual([]);
      expect(ws.calls).toEqual([]);
    });

    test("status_with_a_command_id_is_unknown_session", async () => {
      const out = await status({ threads: [{ commandId: "cmd_1" }] });
      expect(out.threads).toEqual([
        expect.objectContaining({
          ref: "cmd_1",
          changed: true,
          state: "error",
          error: { code: "unknown_session", message: "No such cloud task." },
        }),
      ]);
    });

    test("foreign_session_in_status_is_unknown_session", async () => {
      const mine = await open({ user_id: U2 });
      for (const id of [mine.id, newSessionId(), "not-a-session"]) {
        const out = await status({
          threads: [{ sessionId: id, version: "1" }],
          waitMs: 0,
        });
        expect(out.threads[0]).toMatchObject({
          ref: id,
          changed: true,
          state: "error",
          error: { code: "unknown_session" },
        });
      }
    });

    test("status_versions_are_strings", async () => {
      const r = await open();
      await bump(r.id);
      const out = await status({
        threads: [{ sessionId: r.id, version: String(r.version) }],
      });
      expect(out.threads[0].version).toBe(String(r.version + 1));
      expect(typeof out.threads[0].version).toBe("string");
    });

    test("status_accepts_everything_the_mit_schema_accepts", async () => {
      const r = await open();
      const bodies = [
        { threads: [{ sessionId: ` ${r.id} ` }] },
        { threads: [{ commandId: "x".repeat(160) }] },
        { threads: [{ sessionId: "s".repeat(240), version: "v".repeat(64) }] },
        { threads: [{ sessionId: "\u0000x" }] },
        {
          threads: Array.from({ length: 10 }, () => ({ sessionId: r.id })),
          waitMs: 0,
          includePendingDetail: false,
        },
        { threads: [{ sessionId: r.id, version: " 9 " }], extra: 1 },
      ];
      for (const body of bodies) await status(body);
    });

    test("read_send_stop_answer_reach_the_service", async () => {
      ws.set(U1, "ready");
      const r = await open();

      const read = { sessionId: r.id, limit: 30 };
      const page = await call(act("read"), read);
      expect(page.status).toBe(200);
      expect(accepts.remoteSessionReadResult(await json(page))).toBe(true);
      const paged = await call(act("read"), {
        ...read,
        from: "end",
        cursor: "c1",
      });
      expect(paged.status).toBe(200);

      const m = newMessageId();
      const sent = await call(act("send"), {
        sessionId: r.id,
        prompt: "go on",
        messageId: m,
      });
      expect(await json(sent)).toEqual({ messageId: m, alreadyPresent: false });
      expect(pod().messages.get(r.id)?.at(-1)).toMatchObject({
        id: m,
        text: "go on",
      });

      const stopped = await call(act("stop"), { sessionId: r.id });
      expect(await json(stopped)).toEqual({ stopped: true, reason: null });

      const w = await open({
        state: "waiting",
        waiting_for: "permission",
        pending: [
          { kind: "permission", id: "per_1", title: "bash", detail: "ls" },
        ],
      });
      pod().permissions.set(w.id, [
        { id: "per_1", action: "bash", resources: ["ls"] },
      ] as never);
      const answer = {
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      };
      expect(accepts.remoteSessionAnswer(answer)).toBe(true);
      const answered = await call(act("answer"), {
        sessionId: w.id,
        ...answer,
      });
      expect(answered.status).toBe(200);
      expect(await json(answered)).toEqual({
        requestId: "per_1",
        alreadyAnswered: false,
      });
    });

    test("the_member_can_approve_an_organization_tool", async () => {
      ws.set(U1, "ready");
      const action = "tools_github_push_files";
      const w = await open({
        state: "waiting",
        waiting_for: "permission",
        pending: [
          { kind: "permission", id: "per_1", title: action, detail: "*" },
        ],
      });
      pod().permissions.set(w.id, [
        { id: "per_1", action, resources: ["*"] },
      ] as never);
      const answered = await call(act("answer"), {
        sessionId: w.id,
        kind: "permission",
        requestId: "per_1",
        decision: "once",
      });
      expect(await json(answered)).toEqual({
        requestId: "per_1",
        alreadyAnswered: false,
      });
      expect(pod().permissions.get(w.id)).toEqual([]);
    });

    // The client drops a cloud read without these (cloud-chat-open.ts:44-46).
    test("a_cloud_read_names_its_target_and_session", async () => {
      ws.set(U1, "ready");
      const r = await chat();
      const out = await json(
        await call(act("read"), { sessionId: r.id, cloudChat: true }),
      );
      expect(out).toMatchObject({ target: "cloud", sessionId: r.id });
      const plain = await json(await call(act("read"), { sessionId: r.id }));
      expect(plain).not.toHaveProperty("target");
    });

    test("a_cloud_read_refusal_is_not_wrapped", async () => {
      ws.set(U1, "ready");
      const r = await chat();
      await call(act("send"), {
        sessionId: r.id,
        messageId: newMessageId(),
        prompt: "hi",
        cloudChat: true,
      });
      ws.set(U1, "starting");
      expect(
        await json(
          await call(act("read"), { sessionId: r.id, cloudChat: true }),
        ),
      ).toEqual({
        error: "workspace_starting",
        message: "Your cloud computer is starting. Try again in a moment.",
        retryable: true,
      });
    });

    test("an_action_refusal_is_200_with_its_body", async () => {
      ws.set(U1, "suspended");
      const r = await open();
      const out = await call(act("read"), { sessionId: r.id });
      expect(out.status).toBe(200);
      expect(await json(out)).toEqual({
        error: "workspace_asleep",
        message: "Your cloud computer is asleep. Send a message to wake it.",
        retryable: false,
      });
    });

    test("answer_accepts_everything_the_mit_schema_accepts", async () => {
      ws.set(U1, "ready");
      const r = await open();
      const answers = [
        { kind: "question", requestId: " frm_1 ", answers: [[" Weekly "]] },
        { kind: "question", requestId: "f", answers: [[], ["a", "b"]] },
        {
          kind: "question",
          requestId: "r".repeat(240),
          answers: Array.from({ length: 10 }, () =>
            Array.from({ length: 50 }, () => "x".repeat(2000)),
          ),
        },
        { kind: "permission", requestId: "per_1", decision: "reject" },
        { kind: "dismiss", requestId: "frm_1", extra: true },
      ];
      for (const a of answers) {
        expect(accepts.remoteSessionAnswer(a)).toBe(true);
        const out = await call(act("answer"), { sessionId: r.id, ...a });
        expect(out.status).toBe(200);
      }
    });

    test("foreign_session_in_an_action_is_404", async () => {
      const theirs = await open({ user_id: U2 });
      const bodies: Record<string, unknown> = {
        read: {},
        send: { prompt: "x", messageId: newMessageId() },
        stop: {},
        answer: { kind: "dismiss", requestId: "frm_1" },
      };
      for (const [a, b] of Object.entries(bodies))
        for (const sessionId of [theirs.id, newSessionId()]) {
          const out = await call(act(a), { sessionId, ...(b as object) });
          expect(out.status).toBe(404);
          expect(await json(out)).toEqual({ error: "not_found" });
        }
      expect(fake.calls).toEqual([]);
    });

    test("an_unknown_action_is_404", async () => {
      const r = await open();
      for (const a of ["attach", "bound", "toString", "constructor"]) {
        const out = await call(act(a), { sessionId: r.id });
        expect(out.status).toBe(404);
        expect(await json(out)).toEqual({ error: "not_found" });
      }
    });

    test("an unknown action is unrouted after the session check", async () => {
      const path = act("registered");
      const out = await call(path, {});
      expect(out.status).toBe(404);
      expect(out.headers.get("x-unrouted")).toBe("1");
      const none = await request(app, "POST", path, { host: PUBLIC, body: {} });
      expect(none.status).toBe(401);
    });

    test("a_browser_cookie_is_refused", async () => {
      const r = await open();
      for (const path of [STATUS, act("read")]) {
        const out = await request(app, "POST", path, {
          host: PUBLIC,
          cookie,
          body: { threads: [{ sessionId: r.id }], sessionId: r.id },
        });
        expect(out.status).toBe(401);
      }
    });

    test("remote_sessions_off_is_503", async () => {
      deps.remoteSessions = undefined;
      for (const path of [STATUS, act("read")]) {
        const out = await call(path, {});
        expect(out.status).toBe(503);
        expect(await json(out)).toEqual({
          error: "remote_sessions_not_configured",
        });
      }
      const unknown = await call(act("registered"), {});
      expect(unknown.status).toBe(404);
      expect(unknown.headers.get("x-unrouted")).toBe("1");
    });

    const chat = () =>
      open({ state: "idle", engine_created: false, cloud_chat: true });
    const turnCalls = () =>
      fake.calls.filter((c) => /\/(agent|model|prompt)$/.test(c));

    test("a_cloud_send_answers_the_accepted_receipt", async () => {
      ws.set(U1, "ready");
      const r = await chat();
      pod().sessions.delete(r.id);
      const m = newMessageId();
      const body = {
        sessionId: r.id,
        cloudChat: true,
        messageId: m,
        prompt: "hi",
        agent: "plan",
        model: { providerId: "openwork", modelId: "m1" },
        expectedBindingRevision: null,
      };
      for (let i = 0; i < 2; i++) {
        const out = await call(act("send"), body);
        expect(out.status).toBe(200);
        expect(await json(out)).toEqual({
          state: "accepted",
          sessionId: r.id,
          messageId: m,
        });
      }
      expect(fake.calls.filter((c) => c.endsWith("/prompt"))).toHaveLength(1);
      expect(pod().sessions.get(r.id)).toMatchObject({
        agent: "plan",
        model: { id: "m1", providerID: "ocw-llms" },
      });
    });

    test("a_send_without_cloud_chat_keeps_its_receipt", async () => {
      ws.set(U1, "ready");
      const r = await open();
      const m = newMessageId();
      const out = await call(act("send"), {
        sessionId: r.id,
        messageId: m,
        prompt: "go on",
        agent: "plan",
        model: { providerId: "openwork", modelId: "m1" },
      });
      expect(await json(out)).toEqual({ messageId: m, alreadyPresent: false });
      expect(turnCalls().map((c) => c.split("/").at(-1))).toEqual(["prompt"]);
    });

    test("a_cloud_send_to_a_tool_started_session_switches_nothing", async () => {
      ws.set(U1, "ready");
      const r = await open();
      await call(act("send"), {
        sessionId: r.id,
        messageId: newMessageId(),
        prompt: "go on",
        cloudChat: true,
        agent: "plan",
        model: { providerId: "openwork", modelId: "m1" },
      });
      expect(turnCalls().map((c) => c.split("/").at(-1))).toEqual(["prompt"]);
    });

    test("a_cloud_send_takes_everything_the_client_turn_takes", async () => {
      ws.set(U1, "ready");
      const model = (modelId: string) => ({ providerId: "openwork", modelId });
      const turns = [
        { prompt: "hi" },
        { prompt: " hi ", agent: "plan" },
        { prompt: "hi", agent: "build", model: model("m1") },
        { prompt: "hi", model: model("  m1  ") },
        { prompt: "hi", model: model("vendor/m-1.2:free") },
        { prompt: "x".repeat(100_000), promptContext: "c".repeat(100_000) },
        { prompt: "hi", files: [] },
      ];
      for (const turn of turns) {
        expect(accepts.cloudChatTurn(turn), JSON.stringify(turn)).toBe(true);
        const r = await chat();
        const out = await call(act("send"), {
          sessionId: r.id,
          cloudChat: true,
          messageId: newMessageId(),
          expectedBindingRevision: null,
          ...turn,
        });
        expect(out.status, JSON.stringify(turn).slice(0, 80)).toBe(200);
      }
    });

    const queuedOf = (id: string) =>
      db.kysely
        .selectFrom("app.remote_sessions")
        .select(["state", "queued_text"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const MiB = 1024 * 1024;
    const file = (bytes: number, over: Record<string, unknown> = {}) => ({
      name: "a.bin",
      mime: "application/octet-stream",
      data: Buffer.alloc(bytes, 7).toString("base64"),
      ...over,
    });
    const cloudSend = (sessionId: string, files?: unknown[]) => ({
      sessionId,
      cloudChat: true,
      messageId: newMessageId(),
      prompt: "see attached",
      ...(files !== undefined && { files }),
    });

    test("a_tool_send_with_files_is_refused", async () => {
      ws.set(U1, "ready");
      const files = [{ name: "a.txt", mime: "text/plain", data: "YQ==" }];
      const { cloudChat: _, ...tool } = cloudSend((await chat()).id, files);
      // A cloud send to a tool-started session keeps the refusal too.
      for (const body of [tool, cloudSend((await open()).id, files)]) {
        const out = await call(act("send"), body);
        expect(out.status).toBe(200);
        expect(await json(out)).toMatchObject({
          error: "files_unsupported",
          message: expect.any(String),
        });
        expect(await queuedOf(body.sessionId)).toMatchObject({
          queued_text: null,
        });
      }
      expect(fake.calls).toEqual([]);
    });

    test(
      "a_cloud_send_takes_twenty_mib_of_files",
      async () => {
        ws.set(U1, "ready");
        const r = await chat();
        const files = Array.from({ length: 20 }, () => file(MiB));
        const body = cloudSend(r.id, files);
        expect(accepts.cloudChatTurn({ prompt: body.prompt, files })).toBe(
          true,
        );
        const out = await call(act("send"), body);
        expect(out.status).toBe(200);
        expect(await json(out)).toEqual({
          state: "accepted",
          sessionId: r.id,
          messageId: body.messageId,
        });
        // Delivered inside the send's own hold on the gate, not left for a pass.
        expect(fake.calls.filter((c) => c.endsWith("/prompt"))).toHaveLength(1);
      },
      SLOW_STORE_MS,
    );

    test("bad_files_are_400", async () => {
      const r = await chat();
      const ok = { name: "a.txt", mime: "text/plain", data: "YQ==" };
      const bad: [string, unknown[]][] = [
        ["21 files", Array(21).fill(ok)],
        ["20 MiB + 1 B", [file(10 * MiB), file(10 * MiB + 1)]],
        ["non-canonical padding", [{ ...ok, data: "YR==" }]],
        ["empty name", [{ ...ok, name: "" }]],
        ["a path", [{ ...ok, name: "../a" }]],
        ["a line break", [{ ...ok, name: "a\nb" }]],
        ["mime text", [{ ...ok, mime: "text" }]],
        ["an extra key", [{ ...ok, extra: 1 }]],
      ];
      for (const [what, files] of bad) {
        expect(accepts.cloudChatTurn({ prompt: "hi", files }), what).toBe(
          false,
        );
        const out = await call(act("send"), cloudSend(r.id, files));
        expect(out.status, what).toBe(400);
      }
      expect(await queuedOf(r.id)).toMatchObject({ queued_text: null });
      expect(fake.calls).toEqual([]);
    });

    /** A JSON-ish body that counts the 1 MiB chunks read from it. */
    const counted = (chunks: number) => {
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(ctl) {
          if (pulled === chunks) return ctl.close();
          pulled++;
          ctl.enqueue(new Uint8Array(MiB).fill(0x20));
        },
      });
      return { body, pulled: () => pulled };
    };
    const rawSend = (body: ReadableStream, headers: Record<string, string>) =>
      full.request(
        new Request(
          `${new URL(testConfig.publicUrl).protocol}//${PUBLIC}${act("send")}`,
          {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body,
            duplex: "half",
          } as RequestInit,
        ),
      );

    test("an_unsigned_29_mib_send_is_401_unread", async () => {
      const big = counted(29);
      const out = await rawSend(big.body, {
        origin: `${new URL(testConfig.publicUrl).protocol}//${PUBLIC}`,
        "content-length": String(29 * MiB),
      });
      expect(out.status).toBe(401);
      expect(big.pulled()).toBeLessThanOrEqual(1);
    });

    test("a_chunked_send_is_411", async () => {
      const big = counted(4);
      const out = await rawSend(big.body, {
        authorization: `Bearer ${u1}`,
        "transfer-encoding": "chunked",
      });
      expect(out.status).toBe(411);
      expect(await json(out)).toMatchObject({ error: "length_required" });
      expect(big.pulled()).toBeLessThanOrEqual(1);
    });

    test("a_send_body_slower_than_the_deadline_frees_the_gate", async () => {
      const r = await chat();
      const slow = new Hono<AppEnv>();
      slow.route("/", remoteSessionRoutes(deps, { sendReadMs: 300 }));
      const server = serve({
        fetch: slow.fetch,
        port: 0,
        hostname: "127.0.0.1",
      });
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      try {
        const head = JSON.stringify(cloudSend(r.id, [file(9 * MiB)]));
        const socket = connect(port, "127.0.0.1");
        await once(socket, "connect");
        socket.write(
          `POST ${act("send")} HTTP/1.1\r\nhost: ${PUBLIC}\r\nauthorization: Bearer ${u1}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(head)}\r\n\r\n${head.slice(0, 1024)}`,
        );
        const started = Date.now();
        await once(socket, "close");
        expect(Date.now() - started).toBeLessThan(5_000);
        const release = deps.remoteSessions?.fileGate.tryTake();
        expect(release).toBeTypeOf("function");
        release?.();
        expect((await queuedOf(r.id)).queued_text).toBeNull();
      } finally {
        await new Promise((done) => server.close(done));
      }
    });

    test("a_signed_send_over_the_limit_is_413", async () => {
      const r = await chat();
      const sized = (n: number) => {
        const body = cloudSend(r.id, [file(0)]);
        const pad = n - Buffer.byteLength(JSON.stringify(body));
        return cloudSend(r.id, [file(0, { data: "A".repeat(pad) })]);
      };
      const over = await call(act("send"), sized(SEND_BODY_MAX + 1));
      expect(over.status).toBe(413);
      expect(await json(over)).toMatchObject({ error: "payload_too_large" });
      // At the limit it is read, and refused only for what it holds.
      expect((await call(act("send"), sized(SEND_BODY_MAX))).status).toBe(400);
      expect(fake.calls).toEqual([]);
    });

    test("other_routes_keep_8_mib", async () => {
      const r = await chat();
      const out = await call(
        act("read"),
        { sessionId: r.id, pad: "x".repeat(9 * MiB) },
        u1,
        full,
      );
      expect(out.status).toBe(413);
      expect(await json(out)).toMatchObject({ error: "payload_too_large" });
    });

    test(
      "a_second_file_send_while_one_runs_is_busy",
      async () => {
        ws.set(U1, "ready");
        const first = await chat();
        let reached!: () => void;
        const atPod = new Promise<void>((r) => {
          reached = r;
        });
        let release!: () => void;
        const held = new Promise<void>((r) => {
          release = r;
        });
        deps.remoteSessions = new RemoteSessions(
          {
            ...deps,
            config: { ...config, workspaces: testWorkspacesConfig },
            fetch: (async (...[input, init]: Parameters<typeof fetch>) => {
              const url = input instanceof Request ? input.url : String(input);
              if (url.includes(first.id) && url.endsWith("/prompt")) {
                reached();
                await held;
              }
              return fake.fetch(input, init);
            }) as typeof fetch,
            workspaces: ws,
            models: offered(["m1"]),
          },
          { timeoutMs: 5_000 },
        );
        const running = call(act("send"), cloudSend(first.id, [file(9 * MiB)]));
        await atPod;
        const second = await chat();
        const busy = await call(
          act("send"),
          cloudSend(second.id, [file(9 * MiB)]),
        );
        expect(busy.status).toBe(200);
        expect(await json(busy)).toEqual({
          error: "server_busy",
          message: "Another upload is in progress. Try again in a moment.",
          retryable: true,
        });
        expect(await queuedOf(second.id)).toEqual({
          state: "idle",
          queued_text: null,
        });
        for (const files of [undefined, [file(100 * 1024)]]) {
          const out = await call(
            act("send"),
            cloudSend((await chat()).id, files),
          );
          expect(await json(out)).toMatchObject({ state: "accepted" });
        }
        release();
        expect(await json(await running)).toMatchObject({ state: "accepted" });
        expect(fake.calls.filter((c) => c.endsWith("/prompt"))).toHaveLength(3);
      },
      SLOW_STORE_MS,
    );

    test("a_file_from_a_folder_reaches_the_pod_by_its_name", async () => {
      ws.set(U1, "ready");
      const r = await chat();
      const out = await call(act("send"), {
        sessionId: r.id,
        cloudChat: true,
        messageId: newMessageId(),
        prompt: "hi",
        files: [
          {
            name: "a.txt",
            path: "notes/a.txt",
            mime: "text/plain",
            data: "YQ==",
          },
        ],
      });
      expect(await json(out)).toMatchObject({ state: "accepted" });
      const read = await json(
        await call(act("read"), { sessionId: r.id, cloudChat: true }),
      );
      expect(read.messages[0].files).toEqual([
        { name: "a.txt", mime: "text/plain" },
      ]);
    });

    test("a_model_from_another_provider_is_400", async () => {
      const r = await chat();
      for (const model of [
        { providerId: "openai", modelId: "m1" },
        { providerId: "openwork", modelId: "" },
        { providerId: "openwork", modelId: "m\u0000" },
        { providerId: "openwork", modelId: "m".repeat(241) },
        { providerId: "openwork", modelId: "m1", extra: 1 },
      ]) {
        const out = await call(act("send"), {
          sessionId: r.id,
          cloudChat: true,
          messageId: newMessageId(),
          prompt: "hi",
          model,
        });
        expect(out.status, JSON.stringify(model)).toBe(400);
      }
      for (const extra of [{ agent: "review" }, { cloudChat: false }]) {
        const out = await call(act("send"), {
          sessionId: r.id,
          messageId: newMessageId(),
          prompt: "hi",
          ...extra,
        });
        expect(out.status, JSON.stringify(extra)).toBe(400);
      }
      expect(fake.calls).toEqual([]);
    });

    test("prompt_context_reaches_no_pod", async () => {
      ws.set(U1, "ready");
      const sent: string[] = [];
      const cfg = { ...config, workspaces: testWorkspacesConfig };
      deps.remoteSessions = new RemoteSessions(
        {
          ...deps,
          config: cfg,
          fetch: (async (...[input, init]: Parameters<typeof fetch>) => {
            sent.push(String(init?.body ?? ""));
            return fake.fetch(input, init);
          }) as typeof fetch,
          workspaces: ws,
          models: offered(["m1"]),
        },
        { timeoutMs: 200 },
      );
      const marker = "PROMPT_CONTEXT_MARKER_7f3a";
      const r = await chat();
      pod().sessions.delete(r.id);
      for (let i = 0; i < 2; i++) {
        const out = await call(act("send"), {
          sessionId: r.id,
          cloudChat: true,
          messageId: newMessageId(),
          prompt: "hi",
          agent: "build",
          model: { providerId: "openwork", modelId: "m1" },
          promptContext: marker,
        });
        expect(await json(out)).toMatchObject({ state: "accepted" });
        await bump(r.id);
      }
      expect(fake.calls.filter((c) => c.endsWith("/prompt"))).toHaveLength(2);
      expect(sent.some((b) => b.includes("hi"))).toBe(true);
      expect(sent.filter((b) => b.includes(marker))).toEqual([]);
    });

    test("a_cloud_send_refusal_keeps_its_error_body", async () => {
      ws.set(U1, "ready");
      const r = await chat();
      const out = await call(act("send"), {
        sessionId: r.id,
        cloudChat: true,
        messageId: newMessageId(),
        prompt: "hi",
        model: { providerId: "openwork", modelId: "m9" },
      });
      expect(out.status).toBe(200);
      expect(await json(out)).toEqual({
        error: "model_unavailable",
        message: "That model isn't available any more. Reload and try again.",
      });
      expect(fake.calls).toEqual([]);
    });

    test("a_cloud_stop_of_another_turn_is_different_turn", async () => {
      ws.set(U1, "ready");
      const m = newMessageId();
      const r = await open({ cloud_chat: true, last_message_id: m });
      const out = await call(act("stop"), {
        sessionId: r.id,
        cloudChat: true,
        messageId: newMessageId(),
      });
      expect(await json(out)).toEqual({
        stopped: false,
        reason: "different_turn",
      });
      expect(fake.calls.filter((c) => c.endsWith("/interrupt"))).toEqual([]);
      const named = await call(act("stop"), {
        sessionId: r.id,
        cloudChat: true,
        messageId: m,
      });
      expect(await json(named)).toEqual({ stopped: true, reason: null });
    });

    test("a_stop_without_cloud_chat_ignores_the_message_id", async () => {
      ws.set(U1, "ready");
      const r = await open({ last_message_id: newMessageId() });
      const out = await call(act("stop"), {
        sessionId: r.id,
        messageId: newMessageId(),
      });
      expect(await json(out)).toEqual({ stopped: true, reason: null });
    });

    test("hostile_bodies_are_400", async () => {
      const r = await open();
      const s = r.id;
      const bad: [string, unknown][] = [
        [STATUS, {}],
        [STATUS, { threads: [] }],
        [STATUS, { threads: [{}] }],
        [STATUS, { threads: [{ sessionId: s, commandId: "c" }] }],
        [STATUS, { threads: Array(11).fill({ sessionId: s }) }],
        [STATUS, { threads: [{ sessionId: s }], waitMs: 20_001 }],
        [STATUS, { threads: [{ sessionId: s }], waitMs: 1.5 }],
        [STATUS, { threads: [{ sessionId: s, version: 3 }] }],
        [STATUS, { threads: [{ sessionId: s, version: "v".repeat(65) }] }],
        [STATUS, "not an object"],
        [act("read"), { sessionId: 1 }],
        [act("read"), { sessionId: "ses_" }],
        [act("read"), { sessionId: `ses_${"a".repeat(237)}` }],
        [act("read"), { sessionId: s, limit: 101 }],
        [act("read"), { sessionId: s, limit: "30" }],
        [act("read"), { sessionId: s, from: "middle" }],
        [act("send"), { sessionId: s, prompt: "", messageId: newMessageId() }],
        [
          act("send"),
          {
            sessionId: s,
            prompt: "x".repeat(100_001),
            messageId: newMessageId(),
          },
        ],
        [act("send"), { sessionId: s, prompt: "x", messageId: "msg-1" }],
        [act("send"), { sessionId: s, prompt: "x", messageId: "1" }],
        [
          act("send"),
          { sessionId: s, prompt: "x", messageId: `msg_${"a".repeat(157)}` },
        ],
        [act("send"), { sessionId: s, prompt: 1, messageId: newMessageId() }],
        // PostgreSQL refuses a NUL in text.
        [
          act("send"),
          { sessionId: s, prompt: "a\u0000b", messageId: newMessageId() },
        ],
        [
          act("answer"),
          { sessionId: s, kind: "dismiss", requestId: "frm_\u0000" },
        ],
        [
          act("answer"),
          {
            sessionId: s,
            kind: "question",
            requestId: "f",
            answers: [["a\u0000b"]],
          },
        ],
        [act("stop"), { sessionId: s, messageId: "a\u0000b" }],
        [act("stop"), { sessionId: s, messageId: " " }],
        [act("stop"), { sessionId: s, messageId: 5 }],
        [act("stop"), { sessionId: s, messageId: "m".repeat(161) }],
        [
          act("answer"),
          {
            sessionId: s,
            kind: "permission",
            requestId: "p",
            decision: "always",
          },
        ],
        [
          act("answer"),
          { sessionId: s, kind: "question", requestId: "f", answers: [] },
        ],
        [
          act("answer"),
          { sessionId: s, kind: "question", requestId: "f", answers: [[""]] },
        ],
        [act("answer"), { sessionId: s, kind: "other", requestId: "f" }],
        [act("answer"), { sessionId: s, kind: "dismiss", requestId: "  " }],
      ];
      for (const [path, body] of bad) {
        const out = await call(path, body);
        expect([path, body, out.status]).toEqual([path, body, 400]);
        expect((await json(out)).error).toBe("invalid_request");
      }
      expect(fake.calls).toEqual([]);
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
