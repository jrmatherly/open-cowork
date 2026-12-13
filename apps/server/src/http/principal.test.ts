import { isSessionEnding } from "@open-cowork/contract";
import { Hono } from "hono";
import { afterEach, beforeAll, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { createDesktopSession } from "../desktop/sessions.js";
import { recordLogin } from "../identity/login.js";
import { syncDirectory } from "../identity/sync.js";
import {
  ADMIN,
  fakePocket,
  insertMcpToken,
  liveMcpTokens,
  member,
  PUBLIC,
  pocketUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { toErrorBody } from "./errors.js";
import { requireBrowser, requireUser } from "./principal.js";

/** The JSON body's `key`. */
const field = async (r: Response, key: string) =>
  ((await r.json()) as Record<string, unknown>)[key];

/** A one-route app: POST /x behind `guard`, answering the principal. */
function guarded(guard: ReturnType<typeof requireUser>) {
  return new Hono<AppEnv>()
    .all("/x", guard, (c) => c.json(c.var.principal ?? null))
    .onError((e, c) => {
      const [status, body] = toErrorBody(e);
      return c.json(body, status);
    });
}

forEachServerEngine(
  "principal",
  ({ deps, db, app, idp }) => {
    beforeAll(async () => {
      await recordLogin(deps, member(U1));
    });
    afterEach(() => {
      deps.accessRevoked.length = 0;
    });

    test.each([
      [undefined, "unauthorized"],
      ["Bearer nope", "invalid_token"],
      [`Bearer ocw_s_${"A".repeat(43)}`, "invalid_token"],
    ])("requireDesktop %s -> %s", async (auth, code) => {
      const r = await request(app, "GET", "/v1/me", {
        headers: auth ? { authorization: auth } : {},
        host: PUBLIC,
      });
      expect(r.status).toBe(401);
      const body = (await r.json()) as { error: string };
      expect(body.error).toBe(code);
      expect(isSessionEnding(401, body)).toBe(true);
    });

    test("a live bearer answers the principal", async () => {
      await recordLogin(deps, member(U1));
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "device",
      });
      const r = await request(guarded(requireUser(deps)), "GET", "/x", {
        bearer: token,
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({
        userId: U1,
        email: `${U1}@x.test`,
        groups: ["cowork_users"],
        isAdmin: false,
        orgId: "org_cowork",
        via: "desktop",
      });
    });

    test("a workspace session passes only on its owner's host", async () => {
      await recordLogin(deps, member(U1));
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "workspace",
      });
      const x = (env?: { wsOwner?: string }) =>
        request(guarded(requireUser(deps)), "GET", "/x", {
          bearer: token,
          env,
        });
      const ok = await x({ wsOwner: U1 });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ userId: U1, via: "workspace" });
      for (const env of [undefined, {}, { wsOwner: U2 }]) {
        const r = await x(env);
        expect(r.status, JSON.stringify(env)).toBe(401);
        expect(await field(r, "error")).toBe("invalid_token");
      }
    });

    test("a cookie fails on a ws- host", async () => {
      const r = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (r.cookie === null) throw new Error("U1 did not sign in");
      const x = (env?: { wsOwner: string }) =>
        request(guarded(requireUser(deps)), "GET", "/x", {
          cookie: r.cookie ?? "",
          env,
        });
      expect((await x()).status).toBe(200);
      const off = await x({ wsOwner: U1 });
      expect(off.status).toBe(401);
      expect(await field(off, "error")).toBe("invalid_token");
    });

    test("a desktop session fails with an owner", async () => {
      await recordLogin(deps, member(U1));
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "handoff",
      });
      const r = await request(guarded(requireUser(deps)), "GET", "/x", {
        bearer: token,
        env: { wsOwner: U1 },
      });
      expect(r.status).toBe(401);
      expect(await field(r, "error")).toBe("invalid_token");
    });

    test("a workspace session signs out on its host", async () => {
      await recordLogin(deps, member(U1));
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "workspace",
      });
      const signOut = (env?: { wsOwner: string }) =>
        request(app, "POST", "/api/auth/sign-out", {
          host: PUBLIC,
          bearer: token,
          body: {},
          env,
        });
      expect((await signOut()).status).toBe(401);
      const r = await signOut({ wsOwner: U1 });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ success: true });
      expect(
        await field(
          await request(guarded(requireUser(deps)), "GET", "/x", {
            bearer: token,
            env: { wsOwner: U1 },
          }),
          "error",
        ),
      ).toBe("session_revoked");
    });

    test("non-member principal is session_revoked even with a live row", async () => {
      await recordLogin(deps, member(U1));
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "handoff",
      });
      await db.kysely
        .updateTable("app.users")
        .set({ status: "removed" })
        .where("id", "=", U1)
        .execute();
      const r = await request(app, "GET", "/v1/me", {
        bearer: token,
        host: PUBLIC,
      });
      expect(r.status).toBe(401);
      expect(await field(r, "error")).toBe("session_revoked");
    });

    test("a null session org falls back to config.org.id", async () => {
      await recordLogin(deps, member(U1));
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "handoff",
      });
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set({ org_id: null })
        .execute();
      const r = await request(guarded(requireUser(deps)), "GET", "/x", {
        bearer: token,
      });
      expect(await field(r, "orgId")).toBe("org_cowork");
    });

    test("a public cookie answers a browser principal", async () => {
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const r = await request(guarded(requireUser(deps)), "GET", "/x", {
        cookie: cookie ?? "",
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ userId: U1, via: "browser" });
    });

    test("a live cookie whose user is no longer a member is session_revoked", async () => {
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      await db.kysely
        .deleteFrom("app.user_groups")
        .where("user_id", "=", U1)
        .execute();
      const r = await request(app, "GET", "/v1/me", {
        cookie: cookie ?? "",
        host: PUBLIC,
      });
      expect(r.status).toBe(401);
      expect(await field(r, "error")).toBe("session_revoked");
    });

    test("a cookie write needs our Origin; a bearer write does not", async () => {
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const x = guarded(requireUser(deps));
      const foreign = await request(x, "POST", "/x", {
        cookie: cookie ?? "",
        headers: { origin: "https://evil.test" },
      });
      expect(foreign.status).toBe(403);
      expect(await foreign.json()).toEqual({ error: "bad_origin" });
      const none = await request(x, "POST", "/x", {
        cookie: cookie ?? "",
        headers: { origin: "" },
      });
      expect(none.status).toBe(403);
      const ours = await request(x, "POST", "/x", { cookie: cookie ?? "" });
      expect(ours.status).toBe(200);
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "device",
      });
      const bearer = await request(x, "POST", "/x", {
        bearer: token,
        headers: { origin: "https://evil.test" },
      });
      expect(bearer.status).toBe(200);
    });

    test("admin-origin cookie write to /v1 is 403 bad_origin", async () => {
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const send = (origin: string) =>
        request(app, "POST", "/v1/me/active-organization", {
          host: PUBLIC,
          cookie: cookie ?? "",
          body: { organizationId: "org_cowork" },
          headers: { origin },
        });
      const r = await send(`https://${ADMIN}`);
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: "bad_origin" });
      expect((await send(`https://${PUBLIC}`)).status).toBe(200);
    });

    test("a cross-site cookie-less write is bad_origin before any session lookup", async () => {
      let lookups = 0;
      const counting = {
        ...deps,
        auth: {
          ...deps.auth,
          api: {
            ...deps.auth.api,
            getSession: (...a: Parameters<typeof deps.auth.api.getSession>) => {
              lookups++;
              return deps.auth.api.getSession(...a);
            },
          },
        },
      } as typeof deps;
      const r = await request(guarded(requireUser(counting)), "POST", "/x", {
        headers: { origin: "https://evil.test" },
      });
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: "bad_origin" });
      expect(lookups).toBe(0);
    });

    test("the Bearer scheme matches in any case", async () => {
      await recordLogin(deps, member(U1));
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "device",
      });
      const r = await request(guarded(requireUser(deps)), "GET", "/x", {
        headers: { authorization: `bearer ${token}` },
      });
      expect(r.status).toBe(200);
      expect(await field(r, "userId")).toBe(U1);
    });

    test("requireBrowser reads only its own host's cookie", async () => {
      const admin = await runLogin(app, idp, { host: ADMIN, sub: U1 });
      const pub = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const x = guarded(requireBrowser(deps, "admin"));
      const ok = await request(x, "GET", "/x", {
        cookie: admin.cookie ?? "",
        host: ADMIN,
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ userId: U1, via: "browser" });
      const wrong = await request(x, "GET", "/x", {
        cookie: pub.cookie ?? "",
        host: ADMIN,
      });
      expect(wrong.status).toBe(401);
      expect(await field(wrong, "error")).toBe("unauthorized");
    });

    test("removal ends desktop, browser and mcp sessions", async () => {
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "handoff",
      });
      await insertMcpToken(db, U1);
      deps.pocketId = fakePocket([
        pocketUser(U1, { groups: [] }),
        pocketUser(U2, { groups: ["cowork_users"] }),
      ]);
      expect(await syncDirectory(deps)).toMatchObject({
        ok: true,
        ended: [U1],
      });
      const desktop = await request(app, "GET", "/v1/me", {
        bearer: token,
        host: PUBLIC,
      });
      expect(desktop.status).toBe(401);
      expect(await field(desktop, "error")).toBe("session_revoked");
      const browser = await request(app, "GET", "/v1/me", {
        cookie: cookie ?? "",
        host: PUBLIC,
      });
      expect(browser.status).toBe(401);
      // unauthorized: the Better Auth session is gone.
      expect(isSessionEnding(401, await browser.json())).toBe(true);
      expect(await liveMcpTokens(db, U1)).toBe(0);
    });
  },
  {
    idp: [U1, U2].map((sub) => ({
      sub,
      email: `${sub}@x.test`,
      name: sub,
      groups: ["cowork_users"],
    })),
  },
);
