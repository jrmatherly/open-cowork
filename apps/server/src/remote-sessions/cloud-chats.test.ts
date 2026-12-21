import { once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { type AddressInfo, connect, Socket } from "node:net";
import { serve } from "@hono/node-server";
import {
  accepts,
  cloudChatFileInfoSchema,
  type RemoteSessionReadResult,
  remoteSessionReadResultSchema,
} from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { Hono } from "hono";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { toErrorBody } from "../http/errors.js";
import { publishModel } from "../testing/agents.js";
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
import { cloudChatRoutes } from "./cloud-chats.js";
import type { EngineMessage } from "./engine.js";
import { RemoteSessions } from "./service.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const SLUG = "0123456789";
const CHATS = "/v1/cloud/chats";
const COMPOSER = "/v1/cloud/chats/composer";
const hex = (n: number) => n.toString(16).padStart(32, "0");
const chatId = (n: number) => `ses_${hex(n)}`;
const offered = (ids: string[]) =>
  ({ offeredModels: async () => ids }) as unknown as ServerDeps["models"];
const fileUrl = (sid: string, mid: string, index: string | number) =>
  `${CHATS}/${sid}/messages/${mid}/files/${index}`;
const A_BYTES = Buffer.from("hello file");
const B_BYTES = Buffer.from([0, 1, 2, 255]);

/** c: remote-session-thread.ts transcriptFiles: an invalid entry becomes null, so positions hold. */
const clientFiles = (value: unknown[]) =>
  value.map((f) => cloudChatFileInfoSchema.safeParse(f).data ?? null);

forEachServerEngine(
  "cloud chat routes",
  ({ db, config, deps, idp, app: full }) => {
    let app: Hono<AppEnv>;
    let d: ServerDeps;
    let u1: string;
    let u2: string;
    let cookie: string;

    beforeAll(async () => {
      d = { ...deps, models: offered(["m1"]) };
      app = new Hono<AppEnv>();
      app.route("/", cloudChatRoutes(d));
      app.onError((e, c) => {
        const [status, body] = toErrorBody(e);
        return c.json(body, status);
      });
      const signedIn = await runLogin(full, idp, { host: PUBLIC, sub: U1 });
      if (signedIn.cookie === null) throw new Error("U1 did not sign in");
      cookie = signedIn.cookie;
      await seedUser(db, U2);
      u1 = await createDesktopSessionRow(db, U1);
      u2 = await createDesktopSessionRow(db, U2);
    });

    let fake: ReturnType<typeof fakeEngine>;
    let ws: ReturnType<typeof fakeWorkspaces>;
    let pod: ReturnType<ReturnType<typeof fakeEngine>["pod"]>;

    beforeEach(async () => {
      fake = fakeEngine();
      ws = fakeWorkspaces();
      const cfg = { ...config, workspaces: testWorkspacesConfig };
      await db.kysely.deleteFrom("app.remote_sessions").execute();
      await db.kysely.deleteFrom("app.workspaces").execute();
      await db.kysely.deleteFrom("app.org_config_versions").execute();
      await seedWorkspace(db, cfg, U1, SLUG);
      pod = fake.pod(SLUG);
      d.remoteSessions = new RemoteSessions(
        { ...d, config: cfg, fetch: fake.fetch, workspaces: ws },
        { timeoutMs: 200 },
      );
    });

    const get = (path: string, bearer = u1) =>
      request(app, "GET", path, { host: PUBLIC, bearer });
    const post = (body: unknown, bearer = u1) =>
      request(app, "POST", CHATS, { host: PUBLIC, bearer, body });

    /** A cloud chat whose pod holds one user message with two files, the second unnamed; the pod is ready. */
    async function chatWithFiles(n: number, engineCreated = true) {
      const sid = chatId(n);
      expect(
        await d.remoteSessions?.createChat(U1, { sessionId: sid, title: "t" }),
      ).toEqual({
        sessionId: sid,
        title: "t",
      });
      await db.kysely
        .updateTable("app.remote_sessions")
        .set({ engine_created: engineCreated })
        .where("id", "=", sid)
        .execute();
      pod.sessions.set(sid, { title: "t" });
      pod.messages.set(sid, [
        {
          type: "user",
          id: "msg_1",
          time: { created: 1 },
          text: "see files",
          files: [
            {
              data: A_BYTES.toString("base64"),
              mime: "text/plain",
              source: { type: "inline" },
              name: "a.txt",
            },
            {
              data: B_BYTES.toString("base64"),
              mime: "application/octet-stream",
              source: { type: "inline" },
            },
          ],
        } as unknown as EngineMessage,
      ]);
      ws.set(U1, "ready");
      fake.calls.length = 0;
      ws.calls.length = 0;
      return sid;
    }
    /** The member's own read of a cloud chat, as the transcript shows it. */
    async function readOf(sid: string) {
      // biome-ignore lint/style/noNonNullAssertion: set in beforeEach.
      const svc = d.remoteSessions!;
      const row = await svc.owned(U1, sid);
      if (row === null) throw new Error("no row");
      return (await svc.read(row, 20)) as RemoteSessionReadResult;
    }
    const stateOf = async (sid: string) =>
      await db.kysely
        .selectFrom("app.remote_sessions")
        .select(["state", "error_code"])
        .where("id", "=", sid)
        .executeTakeFirstOrThrow();
    const expect404 = async (r: Response, what: string) => {
      expect(r.status, what).toBe(404);
      expect((await json(r)).error, what).toBe("not_found");
    };

    test("a_cloud_read_lists_files_on_the_user_message", async () => {
      const sid = await chatWithFiles(40);
      const out = await readOf(sid);
      expect(remoteSessionReadResultSchema.safeParse(out).success).toBe(true);
      const [user] = out.messages;
      expect(user?.role).toBe("user");
      expect(
        clientFiles((user as unknown as { files: unknown[] }).files),
      ).toEqual([
        { name: "a.txt", mime: "text/plain" },
        { name: "file-1", mime: "application/octet-stream" },
      ]);
    });

    test("download_serves_the_bytes", async () => {
      const sid = await chatWithFiles(41);
      const held: boolean[] = [];
      pod.answer = (_m, path) => {
        if (path.includes("/message/"))
          held.push(d.remoteSessions?.fileGate.tryTake() === null);
        return undefined;
      };
      for (const [i, bytes] of [A_BYTES, B_BYTES].entries()) {
        const r = await get(fileUrl(sid, "msg_1", i));
        expect(r.status).toBe(200);
        expect(Buffer.from(await r.arrayBuffer())).toEqual(bytes);
        expect(Object.fromEntries(r.headers)).toMatchObject({
          "content-type": "application/octet-stream",
          "content-disposition": "attachment",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
      }
      expect(held).toEqual([true, true]);
      // The gate is free again.
      expect(d.remoteSessions?.fileGate.tryTake()).not.toBeNull();
    });

    test("download_of_another_members_file_is_404", async () => {
      const sid = await chatWithFiles(42);
      await expect404(await get(fileUrl(sid, "msg_1", 0), u2), "B");
      expect(fake.calls).toEqual([]);
      expect(ws.calls).toEqual([]);
    });

    test("download_of_a_session_that_is_not_a_cloud_chat_is_404", async () => {
      const sid = await chatWithFiles(43);
      await db.kysely
        .updateTable("app.remote_sessions")
        .set({ cloud_chat: false })
        .where("id", "=", sid)
        .execute();
      await expect404(await get(fileUrl(sid, "msg_1", 0)), "tool session");
      expect(fake.calls).toEqual([]);
    });

    test("download_while_asleep_is_409", async () => {
      const sid = await chatWithFiles(44);
      for (const s of ["suspended", "absent", "starting"] as const) {
        ws.set(U1, s);
        const r = await get(fileUrl(sid, "msg_1", 0));
        expect(r.status, s).toBe(409);
        expect((await json(r)).error, s).toBe("workspace_asleep");
      }
      expect(fake.calls).toEqual([]);
      expect(ws.calls.filter((c) => !c.startsWith("status "))).toEqual([]);
    });

    test("download_index_out_of_range_is_404", async () => {
      const sid = await chatWithFiles(45);
      await expect404(await get(fileUrl(sid, "msg_1", 2)), "index 2");
      await expect404(await get(fileUrl(sid, "msg_9", 0)), "no message");
      expect(await stateOf(sid)).toEqual({ state: "idle", error_code: null });
    });

    test("download_of_a_gone_session_is_404_and_ends_nothing", async () => {
      const sid = await chatWithFiles(46);
      pod.sessions.delete(sid);
      await expect404(await get(fileUrl(sid, "msg_1", 0)), "gone");
      expect(fake.calls.some((c) => c.includes("/message/msg_1"))).toBe(true);
      expect(await stateOf(sid)).toEqual({ state: "idle", error_code: null });
    });

    test("download_index_not_a_number_is_404", async () => {
      const sid = await chatWithFiles(47);
      for (const index of ["-1", "1.5", "x", "01", "100", "%20"])
        await expect404(await get(fileUrl(sid, "msg_1", index)), index);
      for (const [s, m] of [
        ["x", "msg_1"],
        [sid, "x"],
        [sid, "msg_a.b"],
      ])
        await expect404(await get(fileUrl(s ?? "", m ?? "", 0)), `${s} ${m}`);
      expect(fake.calls).toEqual([]);
    });

    test("download_before_the_engine_session_exists_is_404", async () => {
      const sid = await chatWithFiles(48, false);
      await expect404(await get(fileUrl(sid, "msg_1", 0)), "no engine");
      expect(fake.calls).toEqual([]);
      expect(await stateOf(sid)).toEqual({ state: "idle", error_code: null });
    });

    test("download_while_the_gate_is_busy_is_503", async () => {
      const sid = await chatWithFiles(49);
      const release = d.remoteSessions?.fileGate.tryTake();
      expect(release).toBeTypeOf("function");
      const r = await get(fileUrl(sid, "msg_1", 0));
      expect(r.status).toBe(503);
      expect((await json(r)).error).toBe("server_busy");
      expect(fake.calls).toEqual([]);
      ws.set(U1, "suspended");
      const asleep = await get(fileUrl(sid, "msg_1", 0));
      expect(asleep.status).toBe(409);
      expect((await json(asleep)).error).toBe("workspace_asleep");
      ws.set(U1, "ready");
      release?.();
      expect((await get(fileUrl(sid, "msg_1", 0))).status).toBe(200);
    });

    test("a_stalled_large_download_holds_the_gate_until_its_deadline", async () => {
      const sid = await chatWithFiles(51);
      const big = Buffer.alloc(20 * 1024 * 1024);
      pod.answer = (_m, path) =>
        path.includes("/message/")
          ? Response.json({
              data: { files: [{ data: big.toString("base64") }] },
            })
          : undefined;
      const slow = new Hono<AppEnv>();
      const log = vi.fn();
      slow.route(
        "/",
        cloudChatRoutes({ ...d, log }, { fileTransferMs: 2_000 }),
      );
      const server = serve({
        fetch: slow.fetch,
        port: 0,
        hostname: "127.0.0.1",
      });
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const tryTake = () => d.remoteSessions?.fileGate.tryTake() ?? null;
      const ask = async () => {
        const socket = connect(port, "127.0.0.1");
        await once(socket, "connect");
        socket.write(
          `GET ${fileUrl(sid, "msg_1", 0)} HTTP/1.1\r\nhost: ${PUBLIC}\r\nauthorization: Bearer ${u1}\r\nconnection: close\r\n\r\n`,
        );
        return socket;
      };
      try {
        const reader = await ask();
        let n = 0;
        reader.on("data", (b) => {
          n += b.length;
        });
        await once(reader, "close");
        expect(n).toBeGreaterThan(big.length);
        await vi.waitFor(() => {
          const release = tryTake();
          expect(release).not.toBeNull();
          release?.();
        });

        const stalled = await ask();
        await once(stalled, "readable");
        expect(tryTake()).toBeNull();
        await vi.waitFor(() => expect(tryTake()).not.toBeNull(), 6_000);
        expect(log).toHaveBeenCalledWith("remote-sessions: download deadline");
        stalled.destroy();
      } finally {
        await new Promise((done) => server.close(done));
      }
    }, 15_000);

    test("a_large_download_whose_reader_already_left_frees_the_gate", async () => {
      const sid = await chatWithFiles(52);
      const data = Buffer.alloc(9 * 1024 * 1024).toString("base64");
      pod.answer = (_m, path) =>
        path.includes("/message/")
          ? Response.json({ data: { files: [{ data }] } })
          : undefined;
      const outgoing = new ServerResponse(new IncomingMessage(new Socket()));
      outgoing.destroy();
      await once(outgoing, "close");
      const r = await app.request(
        `http://${PUBLIC}${fileUrl(sid, "msg_1", 0)}`,
        { headers: { host: PUBLIC, authorization: `Bearer ${u1}` } },
        { outgoing },
      );
      expect(r.status).toBe(200);
      expect(d.remoteSessions?.fileGate.tryTake()).not.toBeNull();
    });

    test("a_pod_failure_on_download_is_502_and_frees_the_gate", async () => {
      const sid = await chatWithFiles(50);
      pod.answer = (_m, path) =>
        path.includes("/message/")
          ? new Response("boom", { status: 500 })
          : undefined;
      const r = await get(fileUrl(sid, "msg_1", 0));
      expect(r.status).toBe(502);
      expect((await json(r)).error).toBe("request_failed");
      expect(d.remoteSessions?.fileGate.tryTake()).not.toBeNull();
      expect(await stateOf(sid)).toEqual({ state: "idle", error_code: null });
    });

    test("create_echoes_the_chat_and_list_shows_it", async () => {
      const made = await post({ sessionId: chatId(1), title: " Plan " });
      expect(made.status).toBe(200);
      const chat = await json(made);
      expect(chat).toEqual({ sessionId: chatId(1), title: "Plan" });
      expect(accepts.cloudChat(chat)).toBe(true);
      const listed = await get(CHATS);
      expect(listed.status).toBe(200);
      const list = await json(listed);
      expect(list).toEqual({ chats: [chat], nextCursor: null });
      expect(accepts.cloudChatList(list)).toBe(true);
    });

    test("create_takes_everything_the_client_schema_takes", async () => {
      const bodies = [
        { sessionId: chatId(2), title: "t" },
        { sessionId: chatId(3), title: `  ${"x".repeat(120)}  ` },
        { sessionId: chatId(4), title: "Résumé ✓" },
        { sessionId: chatId(5), title: "   " },
        { sessionId: chatId(6), title: "x".repeat(121) },
        { sessionId: chatId(7).toUpperCase(), title: "t" },
        { sessionId: chatId(8), title: "t", extra: 1 },
        { sessionId: `${chatId(9)}0`, title: "t" },
        { sessionId: chatId(10) },
      ];
      for (const body of bodies) {
        const r = await post(body);
        expect(r.status, JSON.stringify(body)).toBe(
          accepts.cloudChatCreateRequest(body) ? 200 : 400,
        );
      }
    });

    test("hostile_create_bodies_are_400", async () => {
      const bodies = [
        { sessionId: chatId(11), title: "a\u0000b" },
        { sessionId: chatId(12), title: "a\ud800b" },
        { sessionId: `ses_${"A".repeat(32)}`, title: "t" },
        { sessionId: chatId(13), title: "t", extra: true },
        { sessionId: chatId(14), title: "x".repeat(121) },
      ];
      for (const body of bodies) {
        const r = await post(body);
        expect(r.status, JSON.stringify(body)).toBe(400);
        expect((await json(r)).error).toBe("invalid_request");
      }
      expect(
        await db.kysely
          .selectFrom("app.remote_sessions")
          .select("id")
          .execute(),
      ).toEqual([]);
    });

    test("another_members_id_is_409", async () => {
      expect((await post({ sessionId: chatId(20), title: "A's" })).status).toBe(
        200,
      );
      const r = await post({ sessionId: chatId(20), title: "B's" }, u2);
      expect(r.status).toBe(409);
      expect(await json(r)).toEqual({
        error: "session_exists",
        message: "That chat id is already in use. Try again.",
      });
      expect(await json(await get(CHATS))).toEqual({
        chats: [{ sessionId: chatId(20), title: "A's" }],
        nextCursor: null,
      });
      for (const path of [CHATS, `${CHATS}?cursor=${chatId(20)}`])
        expect(await json(await get(path, u2))).toEqual({
          chats: [],
          nextCursor: null,
        });
    });

    test("the_21st_create_in_a_minute_is_429", async () => {
      for (let i = 0; i < 20; i++)
        expect((await post({ sessionId: chatId(i), title: "t" })).status).toBe(
          200,
        );
      const r = await post({ sessionId: chatId(20), title: "t" });
      expect(r.status).toBe(429);
      expect(await json(r)).toEqual({
        error: "rate_limited",
        message: "Too many new chats. Wait a minute and try again.",
      });
    });

    test("list_with_a_malformed_cursor_is_400", async () => {
      for (const cursor of ["x", "ses_a-b", "ses_", encodeURIComponent(" ")]) {
        const r = await get(`${CHATS}?cursor=${cursor}`);
        expect(r.status, cursor).toBe(400);
        expect((await json(r)).error).toBe("invalid_request");
      }
    });

    const runsUrl = (sid: string) => `${CHATS}/${sid}/runs`;
    /** A cloud chat with one accepted send while the pod sleeps; the fakes' calls are cleared. */
    async function chatWithRun(n: number, model?: string) {
      const sid = chatId(n);
      // biome-ignore lint/style/noNonNullAssertion: set in beforeEach.
      const svc = d.remoteSessions!;
      await svc.createChat(U1, { sessionId: sid, title: "t" });
      const row = await svc.owned(U1, sid);
      if (row === null) throw new Error("no row");
      expect(
        await svc.send(row, "hi", "msg_a1", model ? { model } : undefined),
      ).toEqual({ messageId: "msg_a1", alreadyPresent: false });
      fake.calls.length = 0;
      ws.calls.length = 0;
      return sid;
    }
    const insertRun = (
      sid: string,
      i: number,
      over: { model_id?: string | null; status?: string | null } = {},
    ) =>
      db.kysely
        .insertInto("app.cloud_chat_runs")
        .values({
          id: `run_${hex(i)}`,
          session_id: sid,
          message_id: `msg_r${i}`,
          user_id: U1,
          model_id: "m1",
          status: "completed",
          created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
          ...over,
        } as never)
        .execute();

    test("runs_answer_while_the_pod_sleeps", async () => {
      await publishModel(d, "ocw-llms/m1");
      const sid = await chatWithRun(60);
      const r = await get(runsUrl(sid));
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.cloudChatRuns(body)).toBe(true);
      const me = await json(
        await request(full, "GET", "/v1/me", { host: PUBLIC, bearer: u1 }),
      );
      expect(body.conversation).toEqual({
        id: `conv_${hex(60)}`,
        organizationId: me.session.activeOrganizationId,
        createdBy: me.user.id,
        projectId: null,
        runtimeHome: "workerd",
        nativeSessionId: sid,
        visibility: "private",
      });
      expect(body.runs).toEqual([
        {
          id: expect.stringMatching(/^run_[a-f0-9]{32}$/),
          conversationId: `conv_${hex(60)}`,
          sessionId: sid,
          messageId: "msg_a1",
          requestedBy: me.user.id,
          computerId: null,
          computerLabel: null,
          bindingRevision: null,
          folder: null,
          modelId: "m1",
          status: "queued",
          createdAt: expect.any(String),
        },
      ]);
      expect(fake.calls).toEqual([]);
      expect(ws.calls.filter((c) => !c.startsWith("status "))).toEqual([]);
    });

    test("runs_of_another_members_chat_are_404", async () => {
      const sid = await chatWithRun(61);
      await expect404(await get(runsUrl(sid), u2), "B");
      await expect404(await get(runsUrl("ses_a-b")), "bad id");
      await db.kysely
        .updateTable("app.remote_sessions")
        .set({ cloud_chat: false })
        .where("id", "=", sid)
        .execute();
      await expect404(await get(runsUrl(sid)), "tool session");
      expect(fake.calls).toEqual([]);
    });

    test("runs_cap_at_100_newest_first", async () => {
      const sid = await chatWithRun(62);
      for (let i = 1; i <= 105; i++) await insertRun(sid, i);
      const body = await json(await get(runsUrl(sid)));
      expect(accepts.cloudChatRuns(body)).toBe(true);
      expect(body.runs).toHaveLength(100);
      // The send's own run is the newest (created now, after 2026-01-01).
      expect(body.runs[0].messageId).toBe("msg_a1");
      expect(body.runs[1].messageId).toBe("msg_r105");
      expect(body.runs[99].messageId).toBe("msg_r7");
    });

    test("a_run_with_no_model_omits_model_id", async () => {
      const sid = await chatWithRun(63);
      const body = await json(await get(runsUrl(sid)));
      expect(accepts.cloudChatRuns(body)).toBe(true);
      expect("modelId" in body.runs[0]).toBe(false);
    });

    test("a_run_whose_model_the_client_would_reject_omits_model_id", async () => {
      const sid = await chatWithRun(64);
      await insertRun(sid, 1, { model_id: "gpt-5(high)" });
      const body = await json(await get(runsUrl(sid)));
      expect(accepts.cloudChatRuns(body)).toBe(true);
      const run = body.runs.find(
        (x: { messageId: string }) => x.messageId === "msg_r1",
      );
      expect("modelId" in run).toBe(false);
    });

    test("the_newest_run_status_comes_from_the_row", async () => {
      const sid = await chatWithRun(65);
      await insertRun(sid, 1, { status: "cancelled" });
      const statuses = async () =>
        Object.fromEntries(
          (await json(await get(runsUrl(sid)))).runs.map(
            (x: { messageId: string; status: string }) => [
              x.messageId,
              x.status,
            ],
          ),
        );
      expect(await statuses()).toEqual({
        msg_a1: "queued",
        msg_r1: "cancelled",
      });
      await db.kysely
        .updateTable("app.remote_sessions")
        .set({
          state: "idle",
          queued_text: null,
          queued_message_id: null,
          queued_at: null,
        })
        .where("id", "=", sid)
        .execute();
      expect(await statuses()).toEqual({
        msg_a1: "completed",
        msg_r1: "cancelled",
      });
    });

    const liveUrl = (sid: string, cursor = "0") =>
      `${CHATS}/${sid}/live?cursor=${cursor}`;
    const asst = (
      id: string,
      texts: string[],
      completed?: number,
    ): EngineMessage =>
      ({
        type: "assistant",
        id,
        time: { created: 2, ...(completed !== undefined && { completed }) },
        content: texts.map((text) => ({ type: "text", text })),
      }) as EngineMessage;
    /** A cloud chat on a ready pod holding a user message and `msgs` after it. */
    async function liveChat(n: number, msgs: EngineMessage[]) {
      const sid = await chatWithFiles(n);
      pod.messages.get(sid)?.push(...msgs);
      return sid;
    }

    test("live_returns_the_reply_in_progress", async () => {
      const sid = await liveChat(70, [asst("msg_b1", ["Hel"])]);
      const r = await get(liveUrl(sid));
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.cloudChatLiveReply(body)).toBe(true);
      expect(body).toEqual({
        cursor: "msg_b1-3",
        reply: { messageId: "msg_b1", text: "Hel" },
      });
      pod.messages.set(sid, [asst("msg_b1", ["Hello"], 3)]);
      expect((await readOf(sid)).messages.at(-1)?.id).toBe(
        body.reply.messageId,
      );
    });

    test("live_cursor_holds_while_nothing_changes", async () => {
      const sid = await liveChat(71, [asst("msg_b1", ["Hel"])]);
      const a = await json(await get(liveUrl(sid)));
      const b = await json(await get(liveUrl(sid, a.cursor)));
      expect(b).toEqual(a);
      pod.messages.get(sid)?.splice(-1, 1, asst("msg_b1", ["Hello"]));
      expect((await json(await get(liveUrl(sid, a.cursor)))).cursor).not.toBe(
        a.cursor,
      );
    });

    test("live_text_is_cut_at_32768", async () => {
      const sid = await liveChat(72, [asst("msg_b1", ["x".repeat(40_000)])]);
      const body = await json(await get(liveUrl(sid)));
      expect(accepts.cloudChatLiveReply(body)).toBe(true);
      expect(body.reply.text).toHaveLength(32_768);
      // A surrogate pair is never split at the cut.
      pod.messages.set(sid, [asst("msg_b2", [`${"x".repeat(32_767)}😀`])]);
      const cut = await json(await get(liveUrl(sid)));
      expect(accepts.cloudChatLiveReply(cut)).toBe(true);
      expect(cut.reply.text).toBe("x".repeat(32_767));
    });

    test("live_while_asleep_is_404_and_wakes_nothing", async () => {
      const sid = await liveChat(73, [asst("msg_b1", ["Hel"])]);
      for (const s of ["suspended", "absent", "starting"] as const) {
        ws.set(U1, s);
        await expect404(await get(liveUrl(sid)), s);
      }
      expect(fake.calls).toEqual([]);
      expect(ws.calls.filter((c) => !c.startsWith("status "))).toEqual([]);
    });

    test("live_of_another_members_chat_is_404", async () => {
      const sid = await liveChat(74, [asst("msg_b1", ["Hel"])]);
      await expect404(await get(liveUrl(sid), u2), "B");
      await expect404(await get(liveUrl("ses_a-b")), "bad id");
      expect(fake.calls).toEqual([]);
    });

    test("live_before_the_engine_session_exists_is_404", async () => {
      const sid = await chatWithFiles(75, false);
      await expect404(await get(liveUrl(sid)), "no engine");
      expect(fake.calls).toEqual([]);
      expect(await stateOf(sid)).toEqual({ state: "idle", error_code: null });
    });

    test("live_reads_one_assistant_message", async () => {
      const sid = await liveChat(76, [asst("msg_b1", ["Hel"])]);
      await get(liveUrl(sid));
      const reads = fake.calls.filter((c) => c.includes("/message"));
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain("type=assistant");
      expect(reads[0]).toContain("limit=1");
    });

    test("live_of_a_finished_message_is_null", async () => {
      const sid = await liveChat(77, [asst("msg_b1", ["Hello"], 3)]);
      expect(await json(await get(liveUrl(sid)))).toEqual({
        cursor: "0",
        reply: null,
      });
      // The pod holds only the user message.
      const empty = await chatWithFiles(78);
      expect(await json(await get(liveUrl(empty)))).toEqual({
        cursor: "0",
        reply: null,
      });
    });

    test("live_across_a_tool_step", async () => {
      const sid = await liveChat(79, [asst("msg_b1", [])]);
      expect((await json(await get(liveUrl(sid)))).reply).toBeNull();
      pod.messages.get(sid)?.push(asst("msg_b2", ["Done"]));
      expect((await json(await get(liveUrl(sid)))).reply).toEqual({
        messageId: "msg_b2",
        text: "Done",
      });
    });

    test("live_text_matches_the_read", async () => {
      const sid = await liveChat(80, [asst("msg_b1", ["One", "Two"])]);
      const live = await json(await get(liveUrl(sid)));
      expect(live.reply.text).toBe("One\n\nTwo");
      expect((await readOf(sid)).messages.at(-1)?.text).toBe(live.reply.text);
    });

    test("a_pod_failure_on_live_is_404_and_ends_nothing", async () => {
      const sid = await liveChat(81, [asst("msg_b1", ["Hel"])]);
      pod.answer = () => new Response("boom", { status: 500 });
      await expect404(await get(liveUrl(sid)), "500");
      pod.answer = undefined;
      pod.sessions.delete(sid);
      pod.messages.delete(sid);
      await expect404(await get(liveUrl(sid)), "gone");
      expect(await stateOf(sid)).toEqual({ state: "idle", error_code: null });
      // A pod that never answers: the call's own timeout ends it.
      d.remoteSessions = new RemoteSessions(
        {
          ...d,
          config: { ...config, workspaces: testWorkspacesConfig },
          workspaces: ws,
          fetch: (_url, init) =>
            new Promise<Response>((_, reject) =>
              init?.signal?.addEventListener("abort", () =>
                reject(init.signal?.reason),
              ),
            ),
        },
        { timeoutMs: 200 },
      );
      await expect404(await get(liveUrl(sid)), "timeout");
      expect(await stateOf(sid)).toEqual({ state: "idle", error_code: null });
    });

    test("a_bad_live_cursor_is_400", async () => {
      const sid = await liveChat(82, [asst("msg_b1", ["Hel"])]);
      for (const cursor of ["x".repeat(81), "a%2Fb", "", "a.b"]) {
        const r = await get(liveUrl(sid, cursor));
        expect(r.status, cursor).toBe(400);
        expect((await json(r)).error).toBe("invalid_request");
      }
      expect(fake.calls).toEqual([]);
    });

    test("composer_lists_the_offered_models", async () => {
      await publishModel(d, "ocw-llms/m1");
      const r = await get(COMPOSER);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(body).toEqual({
        modelId: "m1",
        agents: ["build", "plan"],
        models: [{ id: "m1", name: "m1", protocol: "openai" }],
      });
      expect(accepts.cloudChatComposer(body)).toBe(true);
    });

    test("composer_drops_ids_the_client_would_reject_and_dedupes", async () => {
      await publishModel(d, "ocw-llms/m1");
      for (const [ids, want] of [
        [["m1", "bad id(1)", "gpt-5(high)", "constructor"], ["m1"]],
        [
          ["m1", "m1", "m2"],
          ["m1", "m2"],
        ],
      ] as const) {
        d.models = offered([...ids]);
        const body = await json(await get(COMPOSER));
        expect(accepts.cloudChatComposer(body), ids.join()).toBe(true);
        expect(body.models.map((m: { id: string }) => m.id)).toEqual(want);
      }
      d.models = offered(["m1"]);
    });

    test("composer_sends_no_models_when_the_client_would_reject_the_default", async () => {
      await publishModel(d, "ocw-llms/gpt-5(high)");
      d.models = offered(["gpt-5(high)", "m1"]);
      expect(await json(await get(COMPOSER))).not.toHaveProperty("models");
      d.models = offered(["m1"]);
    });

    test("composer_without_a_default_model_is_409", async () => {
      const r = await get(COMPOSER);
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("default_model_unset");
    });

    test("a_workspace_session_is_refused_feature_disabled", async () => {
      const bearer = await createDesktopSessionRow(db, U1, "workspace");
      const calls = [
        ["GET", CHATS, undefined],
        ["POST", CHATS, { sessionId: chatId(30), title: "t" }],
        ["GET", COMPOSER, undefined],
        ["GET", fileUrl(chatId(30), "msg_1", 0), undefined],
        ["GET", runsUrl(chatId(30)), undefined],
        ["GET", liveUrl(chatId(30)), undefined],
      ] as const;
      for (const [method, path, body] of calls) {
        const r = await request(app, method, path, {
          host: PUBLIC,
          bearer,
          body,
          env: { wsOwner: U1 },
        });
        expect(r.status, `${method} ${path}`).toBe(404);
        expect(await json(r)).toEqual({
          error: "feature_disabled",
          message:
            "Cloud chats are only available in the OpenWork desktop app.",
        });
      }
      expect(
        await db.kysely
          .selectFrom("app.remote_sessions")
          .select("id")
          .execute(),
      ).toEqual([]);
    });

    test("a_browser_cookie_is_refused", async () => {
      for (const [method, path] of [
        ["GET", CHATS],
        ["POST", CHATS],
        ["GET", COMPOSER],
        ["GET", fileUrl(chatId(31), "msg_1", 0)],
        ["GET", runsUrl(chatId(31))],
        ["GET", liveUrl(chatId(31))],
      ] as const) {
        const r = await request(app, method, path, {
          host: PUBLIC,
          cookie,
          body:
            method === "POST"
              ? { sessionId: chatId(31), title: "t" }
              : undefined,
        });
        expect(r.status, `${method} ${path}`).toBe(401);
      }
    });

    test("remote_sessions_off_is_503", async () => {
      d.remoteSessions = undefined;
      for (const [method, path] of [
        ["GET", CHATS],
        ["POST", CHATS],
        ["GET", COMPOSER],
        ["GET", fileUrl(chatId(31), "msg_1", 0)],
        ["GET", runsUrl(chatId(31))],
        ["GET", liveUrl(chatId(31))],
      ] as const) {
        const r = await request(app, method, path, {
          host: PUBLIC,
          bearer: u1,
          body:
            method === "POST"
              ? { sessionId: chatId(32), title: "t" }
              : undefined,
        });
        expect(r.status, `${method} ${path}`).toBe(503);
        expect((await json(r)).error).toBe("remote_sessions_not_configured");
      }
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
