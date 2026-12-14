import type { Hono } from "hono";
import { beforeAll, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { createApp } from "../http/app.js";
import { requireAdmin } from "../http/principal.js";
import { ADMIN, PUBLIC, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";

forEachServerEngine(
  "admin router",
  ({ app, deps, idp }) => {
    // The real app plus one admin write behind P2's gate; P6's own routes land in later tasks.
    let probe: Hono<AppEnv>;
    let admin: string;
    let memberCookie: string;
    beforeAll(async () => {
      probe = createApp(deps);
      probe.post("/api/admin/probe", requireAdmin(deps), (c) =>
        c.json({ ok: true }),
      );
      admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      memberCookie = (await runLogin(app, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
    });
    const write = (init: Parameters<typeof request>[3] = {}) =>
      request(probe, "POST", "/api/admin/probe", { host: ADMIN, ...init });

    test("P6 routes are 404 on the public host", async () => {
      const r = await request(app, "GET", "/api/admin/users", {
        host: PUBLIC,
      });
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "not_found" });
    });

    test("no session is 401 unauthorized", async () => {
      const r = await write();
      expect(r.status).toBe(401);
      expect(await r.json()).toMatchObject({ error: "unauthorized" });
    });

    test("member outside cowork_admins is 403 forbidden", async () => {
      const r = await write({ cookie: memberCookie });
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: "forbidden" });
    });

    test("every users route is 401 without a session and 403 for a member", async () => {
      for (const [method, path] of [
        ["GET", "/api/admin/users"],
        ["GET", "/api/admin/groups"],
        ["POST", "/api/admin/sync"],
        ["POST", "/api/admin/users"],
        ["PUT", `/api/admin/users/${U2}/groups`],
      ] as const) {
        const none = await request(app, method, path, { host: ADMIN });
        expect([path, none.status]).toEqual([path, 401]);
        const member = await request(app, method, path, {
          host: ADMIN,
          cookie: memberCookie,
        });
        expect([path, member.status]).toEqual([path, 403]);
        expect(await member.json()).toEqual({ error: "forbidden" });
      }
    });

    test("cross-origin write is 403 bad_origin", async () => {
      for (const origin of ["https://evil.example", "null"]) {
        // text/plain too: the origin check answers before the 415 rule.
        const r = await write({
          cookie: admin,
          body: { a: 1 },
          headers: { origin, "content-type": "text/plain" },
        });
        expect(r.status).toBe(403);
        expect(await r.json()).toMatchObject({ error: "bad_origin" });
      }
    });

    test("public-origin write to admin is 403 bad_origin", async () => {
      const r = await write({
        cookie: admin,
        headers: { origin: `https://${PUBLIC}` },
      });
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ error: "bad_origin" });
    });

    test("text/plain admin write is 415", async () => {
      for (const type of [
        "text/plain",
        "application/x-www-form-urlencoded",
        "application/jsonp",
        "",
      ]) {
        const r = await write({
          cookie: admin,
          body: { a: 1 },
          headers: { "content-type": type },
        });
        expect([type, r.status]).toEqual([type, 415]);
        expect(await r.json()).toMatchObject({
          error: "unsupported_media_type",
        });
      }
    });

    test("bodiless admin write with json content-type passes the gate", async () => {
      const bodiless = await write({ cookie: admin });
      expect(bodiless.status).toBe(200);
      expect(await bodiless.json()).toEqual({ ok: true });
      const charset = await write({
        cookie: admin,
        body: {},
        headers: { "content-type": "Application/JSON; charset=utf-8" },
      });
      expect(charset.status).toBe(200);
    });

    test("a cookie sign-out ends the admin session", async () => {
      // Its own login, so the shared `admin` cookie stays valid for the other tests.
      const cookie = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      const me = () =>
        request(app, "GET", "/api/admin/me", { host: ADMIN, cookie });
      expect((await me()).status).toBe(200);
      // Named, though the helper sends it too: the portal's browser sends this Origin.
      const out = await request(app, "POST", "/api/auth/sign-out", {
        host: ADMIN,
        cookie,
        body: {},
        headers: { origin: `https://${ADMIN}` },
      });
      expect(out.status).toBe(200);
      expect((await me()).status).toBe(401);
    });

    test("admin host / redirects to /admin/", async () => {
      const r = await request(app, "GET", "/", { host: ADMIN });
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe("/admin/");
      const pub = await request(app, "GET", "/", { host: PUBLIC });
      expect(pub.status).toBe(302);
      expect(pub.headers.get("location")).toBe("/home");
      const handoff = await request(
        app,
        "GET",
        "/?desktopAuth=1&desktopScheme=openwork",
        { host: PUBLIC },
      );
      expect(handoff.status).toBe(302);
      expect(handoff.headers.get("location")).toBe(
        "/auth/desktop-handoff?scheme=openwork",
      );
      const adminHandoff = await request(
        app,
        "GET",
        "/?desktopAuth=1&desktopScheme=openwork",
        { host: ADMIN },
      );
      expect(adminHandoff.status).toBe(302);
      expect(adminHandoff.headers.get("location")).toBe("/admin/");
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: U1,
        groups: ["cowork_users", "cowork_admins"],
      },
      { sub: U2, email: `${U2}@x.test`, name: U2, groups: ["cowork_users"] },
    ],
  },
);
