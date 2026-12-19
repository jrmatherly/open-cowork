import { accepts } from "@open-cowork/contract";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { Hono } from "hono";
import { beforeAll, beforeEach, expect, test } from "vitest";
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

    beforeEach(async () => {
      const fake = fakeEngine();
      const cfg = { ...config, workspaces: testWorkspacesConfig };
      await db.kysely.deleteFrom("app.remote_sessions").execute();
      await db.kysely.deleteFrom("app.workspaces").execute();
      await db.kysely.deleteFrom("app.org_config_versions").execute();
      await seedWorkspace(db, cfg, U1, SLUG);
      fake.pod(SLUG);
      d.remoteSessions = new RemoteSessions(
        { ...d, config: cfg, fetch: fake.fetch, workspaces: fakeWorkspaces() },
        { timeoutMs: 200 },
      );
    });

    const get = (path: string, bearer = u1) =>
      request(app, "GET", path, { host: PUBLIC, bearer });
    const post = (body: unknown, bearer = u1) =>
      request(app, "POST", CHATS, { host: PUBLIC, bearer, body });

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

    test("composer_names_the_default_model_and_has_no_models_key", async () => {
      await publishModel(d, "ocw-llms/m1");
      const r = await get(COMPOSER);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(body).toEqual({ modelId: "m1", agents: ["build", "plan"] });
      expect("models" in body).toBe(false);
      expect(accepts.cloudChatComposer(body)).toBe(true);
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
