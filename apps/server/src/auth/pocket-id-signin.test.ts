import { testConfig } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { createApp } from "../http/app.js";
import {
  ADMIN,
  authSessions,
  PUBLIC,
  sessionOf,
  U1,
  U2,
  U3,
  U4,
  U5,
  U6,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { createAuth } from "./auth.js";

forEachServerEngine(
  "pocket-id sign-in",
  ({ deps, app, db, idp }) => {
    test("member signs in on the public host with PKCE and the four scopes", async () => {
      const { cookie, authorizeRequest } = await runLogin(app, idp, {
        host: PUBLIC,
        sub: U1,
      });
      expect(authorizeRequest.code_challenge_method).toBe("S256");
      expect(authorizeRequest.scope?.split(" ").sort()).toEqual([
        "email",
        "groups",
        "openid",
        "profile",
      ]);
      expect(authorizeRequest.redirect_uri).toBe(
        `${testConfig.publicUrl}/api/auth/callback/pocket-id`,
      );
      expect(await sessionOf(deps.auth, cookie ?? "")).not.toBeNull();
    });

    test("non-member gets no session and lands on /auth/error?error=not_member", async () => {
      const before = await authSessions(db);
      const r = await runLogin(app, idp, { host: PUBLIC, sub: U2 });
      expect(r.location).toMatch(/^\/auth\/error\?error=not_member/);
      expect(r.cookie).toBeNull();
      expect(await authSessions(db)).toBe(before);
    });

    test("groups only in userinfo is bad_claims", async () => {
      expect(
        (await runLogin(app, idp, { host: PUBLIC, sub: U4 })).location,
      ).toMatch(/^\/auth\/error\?error=bad_claims/);
    });

    test("a user without email is email_not_found", async () => {
      const r = await runLogin(app, idp, { host: PUBLIC, sub: U3 });
      expect(r.location).toMatch(/^\/auth\/error\?error=email_not_found/);
      expect(r.cookie).toBeNull();
    });

    test("a database error while recording the login lands on the error page", async () => {
      const lines: string[] = [];
      const log = (l: string) => lines.push(l);
      const failing = createApp({
        ...deps,
        log,
        auth: createAuth({
          config: deps.config,
          db,
          baseURL: deps.config.publicUrl,
          log,
          onLogin: async () => {
            throw new Error("db down: secret detail");
          },
        }),
      });
      const before = await authSessions(db);
      const r = await runLogin(failing, idp, { host: PUBLIC, sub: U6 });
      expect(r.location).toMatch(/^\/auth\/error\?error=email_not_found/);
      expect(r.cookie).toBeNull();
      expect(await authSessions(db)).toBe(before);
      expect(lines).toContain("error: auth.record_login Error");
      expect(lines.join("\n")).not.toContain("secret detail");
    });

    test("a second sub with an existing email is account_not_linked", async () => {
      await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const r = await runLogin(app, idp, { host: PUBLIC, sub: U5 });
      expect(r.location).toMatch(/^\/auth\/error\?error=account_not_linked/);
      expect(r.cookie).toBeNull();
    });

    test("each host is served by its own instance and cookie name", async () => {
      const admin = await runLogin(app, idp, { host: ADMIN, sub: U1 });
      expect(admin.authorizeRequest.redirect_uri).toBe(
        `${testConfig.adminUrl}/api/auth/callback/pocket-id`,
      );
      const session = admin.setCookie.find((c) =>
        /ocw-admin\.session_token=/.test(c),
      );
      expect(session).toBeDefined();
      expect(session).not.toMatch(/;\s*domain=/i);
      const get = (host: string) =>
        request(app, "GET", "/api/auth/get-session", {
          host,
          cookie: admin.cookie ?? "",
        });
      expect(await (await get(ADMIN)).json()).toMatchObject({
        user: { email: "a@x.test" },
      });
      // auth reads ocw.session_token only.
      expect(await (await get(PUBLIC)).json()).toBeNull();
    });

    test("sign-in sets __Host- cookies with no Domain on both hosts, and sign-out clears them", async () => {
      for (const [host, prefix] of [
        [PUBLIC, "ocw"],
        [ADMIN, "ocw-admin"],
      ] as const) {
        const r = await runLogin(app, idp, { host, sub: U1 });
        // The callback refuses a missing or unreadable state cookie, so a session proves its round trip.
        expect(r.cookie, host).not.toBeNull();
        const signedIn = { host, cookie: r.cookie ?? "" };
        expect(
          await (
            await request(app, "GET", "/api/auth/get-session", signedIn)
          ).json(),
        ).toMatchObject({ user: { email: "a@x.test" } });
        const out = await request(app, "POST", "/api/auth/sign-out", {
          ...signedIn,
          body: {},
        });
        expect(out.status).toBe(200);
        for (const name of ["session_token", "session_data"]) {
          expect(
            out.headers
              .getSetCookie()
              .find((c) => c.startsWith(`__Host-${prefix}.${name}=`)),
            name,
          ).toMatch(/;\s*Max-Age=0(;|$)/i);
        }
        const set = [
          ...r.startSetCookie,
          ...r.setCookie,
          ...out.headers.getSetCookie(),
        ];
        const names = new Set(set.map((c) => c.slice(0, c.indexOf("="))));
        expect(names).toContain(`__Host-${prefix}.state`);
        expect(names).toContain(`__Host-${prefix}.session_token`);
        expect(names).toContain(`__Host-${prefix}.session_data`);
        for (const c of set) {
          expect(c, host).toMatch(new RegExp(`^__Host-${prefix}\\.`));
          expect(c, host).toMatch(/;\s*Secure(;|$)/i);
          expect(c, host).toMatch(/;\s*Path=\/(;|$)/i);
          expect(c, host).not.toMatch(/;\s*Domain=/i);
        }
      }
    });

    test("a localhost instance keeps plain cookie names", async () => {
      const local = createAuth({
        config: deps.config,
        db,
        baseURL: "http://localhost:8787",
      });
      const ctx = await local.$context;
      expect(ctx.authCookies.sessionToken.name).toBe("ocw.session_token");
      expect(ctx.authCookies.sessionToken.attributes.secure).toBe(false);
      expect(ctx.createAuthCookie("state").name).toBe("ocw.state");
    });

    test("unused auth endpoints answer 404; get-session and sign-out still work", async () => {
      // A route a Better Auth upgrade or plugin adds must be kept here or turned off.
      const keep = new Set([
        "/sign-in/social",
        "/callback/:id",
        "/get-session",
        "/sign-out",
        "/ok",
        // GET only redirects with the token; no password provider can redeem it.
        "/reset-password/:token",
      ]);
      // setPassword is server-only and has an empty path, so nothing routes to it.
      const unlisted = [deps.auth, deps.adminAuth].flatMap((auth) =>
        Object.values(auth.api)
          .map((e) => e.path)
          .filter(
            (p) =>
              p && !keep.has(p) && !auth.options.disabledPaths?.includes(p),
          ),
      );
      expect(unlisted).toEqual([]);
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const signedIn = { host: PUBLIC, cookie: cookie ?? "" };
      // Each with its own method: a wrong-method request 404s already.
      const get = [
        "/list-sessions",
        "/list-accounts",
        "/account-info",
        "/verify-email",
        "/error",
        "/delete-user/callback",
      ];
      const post = [
        "/sign-up/email",
        "/sign-in/email",
        "/reset-password",
        "/verify-password",
        "/send-verification-email",
        "/change-email",
        "/change-password",
        "/update-session",
        "/update-user",
        "/delete-user",
        "/request-password-reset",
        "/revoke-session",
        "/revoke-sessions",
        "/revoke-other-sessions",
        "/link-social",
        "/unlink-account",
        "/refresh-token",
        "/get-access-token",
      ];
      const answered: string[] = [];
      for (const [method, paths] of [
        ["GET", get],
        ["POST", post],
      ] as const) {
        for (const p of paths) {
          const r = await request(app, method, `/api/auth${p}`, {
            ...signedIn,
            ...(method === "POST" && { body: {} }),
          });
          const body = await r.text();
          if (r.status !== 404 || body !== '{"error":"not_found"}') {
            answered.push(`${method} ${p} ${r.status} ${body}`);
          }
        }
      }
      expect(answered).toEqual([]);

      const adminToken = await request(
        app,
        "POST",
        "/api/auth/get-access-token",
        { host: ADMIN, body: {} },
      );
      expect(adminToken.status).toBe(404);

      const session = await request(
        app,
        "GET",
        "/api/auth/get-session",
        signedIn,
      );
      expect(await session.json()).toMatchObject({
        user: { email: "a@x.test" },
      });
      const before = await authSessions(db);
      const out = await request(app, "POST", "/api/auth/sign-out", {
        ...signedIn,
        body: {},
      });
      expect(out.status).toBe(200);
      expect(await authSessions(db)).toBe(before - 1);
    });

    test("auth 404s are the app's JSON 404 on both hosts; Better Auth's JSON answers pass through", async () => {
      for (const host of [PUBLIC, ADMIN]) {
        for (const [method, path] of [
          ["POST", "/api/auth/sign-up/email"],
          ["GET", "/api/auth/nope"],
        ] as const) {
          const r = await request(app, method, path, {
            host,
            ...(method === "POST" && { body: {} }),
          });
          expect(r.status, `${host} ${method} ${path}`).toBe(404);
          expect(await r.json()).toEqual({ error: "not_found" });
        }
        const session = await request(app, "GET", "/api/auth/get-session", {
          host,
        });
        expect(session.status).toBe(200);
        expect(await session.json()).toBeNull();
        const bad = await request(app, "POST", "/api/auth/sign-in/social", {
          host,
          body: {},
        });
        expect(bad.status).toBe(400);
        expect(bad.headers.get("content-type")).toMatch(/json/);
        expect(await bad.json()).not.toEqual({ error: "not_found" });
      }
    });

    test("a returning member who lost cowork_users is not_member and gets no session", async () => {
      await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const u1 = idp.users.find((u) => u.sub === U1);
      if (u1 === undefined) throw new Error("U1 missing from the mock");
      const groups = u1.groups;
      u1.groups = [];
      try {
        const before = await authSessions(db);
        const r = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
        expect(r.location).toMatch(/^\/auth\/error\?error=not_member/);
        expect(r.cookie).toBeNull();
        expect(await authSessions(db)).toBe(before);
      } finally {
        u1.groups = groups;
      }
    });
  },
  {
    idp: [
      { sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] },
      { sub: U2, email: "b@x.test", name: "B", groups: [] },
      { sub: U3, email: null, name: "C", groups: ["cowork_users"] },
      {
        sub: U4,
        email: "d@x.test",
        name: "D",
        groups: ["cowork_users"],
        groupsOnlyInUserinfo: true,
      },
      { sub: U5, email: "a@x.test", name: "A2", groups: ["cowork_users"] },
      { sub: U6, email: "f@x.test", name: "F", groups: ["cowork_users"] },
    ],
  },
);
