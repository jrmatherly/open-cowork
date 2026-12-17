import {
  accepts,
  remoteSessionStatusRequestSchema,
} from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { Hono } from "hono";
import { beforeAll, beforeEach, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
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
import { remoteSessionRoutes } from "./routes.js";
import { RemoteSessions } from "./service.js";
import type { EnginePending, RemoteSessionRow } from "./view.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const SLUG = "0123456789";
const STATUS = "/v1/remote-sessions/status";
const act = (a: string) => `/v1/remote-sessions/${a}`;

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
        { ...deps, config: cfg, fetch: fake.fetch, workspaces: ws },
        { timeoutMs: 200 },
      );
    });

    const call = (path: string, body: unknown, bearer = u1) =>
      request(app, "POST", path, { host: PUBLIC, bearer, body });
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
