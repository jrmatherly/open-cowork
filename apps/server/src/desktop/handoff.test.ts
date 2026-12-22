import { accepts, parseDenAuthDeepLink } from "@open-cowork/contract";
import { sql } from "@open-cowork/core";
import { testConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import {
  ADMIN,
  exchange,
  lastAudit,
  lastAuditOf,
  PUBLIC,
  sessionRow,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import {
  type ExchangeBody,
  exchangeGrant,
  GRANT_TTL_MS,
  mintGrant,
  safeNext,
} from "./handoff.js";

const NEUTRAL =
  "Sign-in did not finish. Try again; if it keeps failing, tell an administrator.";
const GROUP = "Ask an administrator to add you to cowork_users.";

forEachServerEngine(
  "desktop handoff",
  ({ deps, db, app, idp, clock }) => {
    let cookie: string;
    let grant: string;
    beforeEach(async () => {
      const r = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (r.cookie === null) throw new Error("U1 did not sign in");
      cookie = r.cookie;
      grant = await mintGrant(deps, {
        userId: U1,
        orgId: "org_cowork",
        scheme: "openwork",
      });
    });

    test("desktop sign-in entry redirects to handoff; bad scheme is refused", async () => {
      const ok = await request(
        app,
        "GET",
        "/?mode=sign-in&desktopAuth=1&desktopScheme=openwork",
        { host: PUBLIC },
      );
      expect(ok.status).toBe(302);
      expect(ok.headers.get("location")).toBe(
        "/auth/desktop-handoff?scheme=openwork",
      );
      const bad = await request(
        app,
        "GET",
        "/?mode=sign-in&desktopAuth=1&desktopScheme=evil",
        { host: PUBLIC },
      );
      expect(bad.status).toBe(400);
      expect(bad.headers.get("content-type")).toMatch(/text\/html/);
      const bare = await request(app, "GET", "/", { host: PUBLIC });
      expect(bare.status).toBe(302);
      expect(bare.headers.get("location")).toBe("/home");
    });

    test('"/", "/dashboard" and "/dashboard/x" redirect to /home', async () => {
      for (const path of [
        "/",
        "/dashboard",
        "/dashboard/ai-gateway?tab=ai-providers",
        "/dashboard/library?show=models",
      ]) {
        const r = await request(app, "GET", path, { host: PUBLIC });
        expect(r.status).toBe(302);
        expect(r.headers.get("location")).toBe("/home");
      }
    });

    test("home sends a signed-out browser to sign-in", async () => {
      const r = await request(app, "GET", "/home", { host: PUBLIC });
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe("/auth/sign-in?next=%2Fhome");
      const done = await runLogin(app, idp, {
        host: PUBLIC,
        sub: U1,
        start: r.headers.get("location") ?? "",
      });
      expect(done.location).toBe("/home");
    });

    const homeOf = async () => {
      const r = await request(app, "GET", "/home", { host: PUBLIC, cookie });
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      return r.text();
    };

    test("home lists connections, CLI and the workspace for a member", async () => {
      const { email } = await db.kysely
        .selectFrom("app.users")
        .select("email")
        .where("id", "=", U1)
        .executeTakeFirstOrThrow();
      deps.workspaces = {} as NonNullable<typeof deps.workspaces>;
      try {
        const page = await homeOf();
        expect(page).toContain("<h1>Open CoWork</h1>");
        expect(page).toContain(`Signed in as ${email}.`);
        expect(page).toContain('<a href="/connections">Connected accounts</a>');
        expect(page).toContain('<a href="/cli">Use the OpenCode CLI</a>');
        expect(page).toContain(
          '<a href="/workspace">Open your browser workspace</a>',
        );
        expect(page).not.toContain("cloud chats");
        deps.remoteSessions = {} as NonNullable<typeof deps.remoteSessions>;
        expect(await homeOf()).toContain("Your cloud chats are there too.");
      } finally {
        deps.workspaces = undefined;
        deps.remoteSessions = undefined;
      }
    });

    test("home hides the workspace link without workspaces", async () => {
      const page = await homeOf();
      expect(page).toContain('<a href="/connections">');
      expect(page).not.toContain('href="/workspace"');
    });

    test("home is 403 for a non-member", async () => {
      const u2 = await runLogin(app, idp, { host: PUBLIC, sub: U2 });
      await db.kysely
        .updateTable("app.users")
        .set({ status: "removed" })
        .where("id", "=", U2)
        .execute();
      const r = await request(app, "GET", "/home", {
        host: PUBLIC,
        cookie: u2.cookie ?? "",
      });
      expect(r.status).toBe(403);
      expect(r.headers.get("content-type")).toMatch(/text\/html/);
    });

    test("home is 404 on the admin host", async () => {
      const r = await request(app, "GET", "/home", { host: ADMIN });
      expect(r.status).toBe(404);
    });

    test("the empty connections page links home", async () => {
      const r = await request(app, "GET", "/connections", {
        host: PUBLIC,
        cookie,
      });
      expect(await r.text()).toContain(
        'Your organization has not granted you any service to connect. <a href="/home">Back to your home page</a>.',
      );
    });

    test("sign-in page forwards the state cookie and completes through the mock", async () => {
      const r = await request(app, "GET", "/auth/sign-in?next=/v1/me", {
        host: PUBLIC,
      });
      expect(r.status).toBe(302);
      expect(r.headers.getSetCookie().some((c) => /\.state=/.test(c))).toBe(
        true,
      );
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(
        new URL(r.headers.get("location") ?? "").searchParams.get(
          "redirect_uri",
        ),
      ).toBe(`${testConfig.publicUrl}/api/auth/callback/pocket-id`);
      const a = await request(app, "GET", "/auth/sign-in?next=/admin/", {
        host: ADMIN,
      });
      expect(
        new URL(a.headers.get("location") ?? "").searchParams.get(
          "redirect_uri",
        ),
      ).toBe(`${testConfig.adminUrl}/api/auth/callback/pocket-id`);
      const done = await runLogin(app, idp, {
        host: PUBLIC,
        sub: U1,
        start: "/auth/sign-in?next=/v1/me",
      });
      expect(done.location).toBe("/v1/me");
      expect(done.cookie).not.toBeNull();
    });

    test("sign-in without next lands on the host's home", async () => {
      for (const [host, home] of [
        [PUBLIC, "/home"],
        [ADMIN, "/admin/"],
      ] as const) {
        const done = await runLogin(app, idp, {
          host,
          sub: U1,
          start: "/auth/sign-in",
        });
        expect(done.location).toBe("/");
        expect(done.cookie).not.toBeNull();
        const r = await request(app, "GET", done.location, { host });
        expect(r.headers.get("location")).toBe(home);
      }
    });

    test("the error page is HTML on both hosts, and a mismatched state lands on it", async () => {
      for (const host of [PUBLIC, ADMIN]) {
        const r = await request(app, "GET", "/auth/error?error=x", { host });
        expect(r.status).toBe(200);
        expect(r.headers.get("content-type")).toMatch(/text\/html/);
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(await r.text()).toContain(NEUTRAL);
      }
      const cb = await request(
        app,
        "GET",
        "/api/auth/callback/pocket-id?code=x&state=bogus",
        { host: PUBLIC },
      );
      expect(cb.status).toBe(302);
      expect(cb.headers.get("location")).toMatch(/^\/auth\/error\?error=/);
    });

    test("the error page names membership only for membership failures", async () => {
      const page = async (q: string) =>
        (await request(app, "GET", `/auth/error${q}`, { host: PUBLIC })).text();
      for (const q of ["", "?error=x", "?error=state_mismatch"]) {
        const body = await page(q);
        expect(body).toContain(NEUTRAL);
        expect(body).not.toContain(GROUP);
      }
      for (const code of ["not_member", "bad_claims"]) {
        const body = await page(`?error=${code}`);
        expect(body).toContain(GROUP);
        expect(body).not.toContain(NEUTRAL);
      }
      const evil = await page(
        `?error=${encodeURIComponent("<script>x</script>")}&error_description=${encodeURIComponent("<b>evil</b>")}`,
      );
      expect(evil).toContain(NEUTRAL);
      expect(evil).not.toMatch(/script|evil/);
    });

    test("handoff page: no session redirects, non-member is 403 HTML", async () => {
      const anon = await request(
        app,
        "GET",
        "/auth/desktop-handoff?scheme=openwork",
        { host: PUBLIC },
      );
      expect(anon.status).toBe(302);
      expect(anon.headers.get("location")).toBe(
        `/auth/sign-in?next=${encodeURIComponent("/auth/desktop-handoff?scheme=openwork")}`,
      );
      const u2 = await runLogin(app, idp, { host: PUBLIC, sub: U2 });
      await db.kysely
        .updateTable("app.users")
        .set({ status: "removed" })
        .where("id", "=", U2)
        .execute();
      const r = await request(
        app,
        "GET",
        "/auth/desktop-handoff?scheme=openwork",
        { host: PUBLIC, cookie: u2.cookie ?? "" },
      );
      expect(r.status).toBe(403);
      expect(r.headers.get("content-type")).toMatch(/text\/html/);
    });

    test("handoff page carries a deep link the client parses", async () => {
      const r = await request(
        app,
        "GET",
        "/auth/desktop-handoff?scheme=openwork",
        { cookie, host: PUBLIC },
      );
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      const html = await r.text();
      expect(html).not.toMatch(/<script|<style/);
      const link = (/url=([^"]+)"/.exec(html)?.[1] ?? "").replaceAll(
        "&amp;",
        "&",
      );
      expect(parseDenAuthDeepLink(link)).toEqual({
        grant: expect.stringMatching(/^ocw_g_/),
        denBaseUrl: testConfig.publicUrl,
      });
      expect(await lastAudit(db)).toMatchObject({
        action: "desktop.grant.issued",
        actorSub: U1,
        result: "ok",
      });
    });

    test("exchange returns a body the client accepts", async () => {
      const body = (await (
        await request(app, "POST", "/v1/auth/desktop-handoff/exchange", {
          body: { grant },
          host: PUBLIC,
        })
      ).json()) as ExchangeBody;
      expect(accepts.exchange(body)).toBe(true);
      expect(body.token).toMatch(/^ocw_s_/);
      expect(body.connectEnabled).toBe(true);
      expect(body.organization).toEqual({
        id: "org_cowork",
        slug: "cowork",
        name: "CoWork",
      });
      expect(await lastAudit(db)).toMatchObject({
        action: "desktop.session.created",
        actorSub: U1,
        after: { via: "handoff" },
        result: "ok",
      });
      const me = await request(app, "GET", "/v1/me", {
        bearer: body.token,
        host: PUBLIC,
      });
      expect(me.status).toBe(200);
    });

    test("a failed exchange audit leaves no session and the grant unspent", async () => {
      const sessions = async () =>
        (
          await db.kysely
            .selectFrom("app.sessions_desktop")
            .select("id")
            .where("user_id", "=", U1)
            .execute()
        ).length;
      const before = await sessions();
      await expect(
        exchangeGrant(deps, grant, "ua", undefined, "not-an-ip"),
      ).rejects.toThrow(/inet/);
      expect(await sessions()).toBe(before);
      expect(
        await exchangeGrant(deps, grant, "ua", undefined, "5.5.5.5"),
      ).not.toBeNull();
      expect(await sessions()).toBe(before + 1);
    });

    test("the exchange audit row carries the client address and commits with the session", async () => {
      const lines: string[] = [];
      const body = await exchangeGrant(
        { ...deps, log: (l) => lines.push(l) },
        grant,
        "ua",
        undefined,
        "5.5.5.5",
      );
      expect(body).not.toBeNull();
      expect(await lastAuditOf(db, "desktop.session.created")).toMatchObject({
        actorSub: U1,
        after: { via: "handoff" },
        ip: "5.5.5.5",
      });
      expect(lines).toHaveLength(1);

      const g = await mintGrant(deps, {
        userId: U1,
        orgId: "org_cowork",
        scheme: "openwork",
      });
      const r = await exchange(app, g, { "x-forwarded-for": "6.6.6.6" });
      expect(r.status).toBe(200);
      expect(await lastAuditOf(db, "desktop.session.created")).toMatchObject({
        ip: "6.6.6.6",
      });
    });

    test("concurrent exchange yields one token", async () => {
      const [a, b] = await Promise.all([
        exchange(app, grant),
        exchange(app, grant),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 400]);
    });

    test("malformed grant is invalid_request; expired grant after 120 s is invalid_grant", async () => {
      expect(await (await exchange(app, "nope")).json()).toEqual({
        error: "invalid_request",
      });
      const g = await mintGrant(deps, {
        userId: U1,
        orgId: "org_cowork",
        scheme: "openwork",
      });
      clock.advance(GRANT_TTL_MS + 1);
      const r = await exchange(app, g);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({
        error: "invalid_grant",
        message: "This sign-in link has expired. Sign in again.",
      });
    });

    test("an exchange with no client address logs the shared bucket once", async () => {
      const lines: string[] = [];
      const fresh = createApp({ ...deps, log: (l) => lines.push(l) });
      for (let i = 0; i < 2; i++) {
        await request(fresh, "POST", "/v1/auth/desktop-handoff/exchange", {
          body: { grant: "nope" },
          host: PUBLIC,
        });
      }
      expect(lines.filter((l) => l.includes("client_ip_unknown"))).toHaveLength(
        1,
      );
    });

    test("exchange rate limit keys on the rightmost untrusted hop", async () => {
      const send = (xff: string) =>
        request(app, "POST", "/v1/auth/desktop-handoff/exchange", {
          body: { grant: "nope" },
          host: PUBLIC,
          headers: { "x-forwarded-for": xff },
        });
      for (let i = 0; i < 20; i++) {
        expect((await send("1.2.3.4")).status).toBe(400);
      }
      // A spoofed leftmost entry; the rightmost untrusted hop is the same client.
      const r = await send("9.9.9.9, 1.2.3.4");
      expect(r.status).toBe(429);
      expect(await r.json()).toEqual({ error: "rate_limited" });
      expect(r.headers.get("retry-after")).toMatch(/^\d+$/);
      expect((await send("5.6.7.8")).status).toBe(400);
    });

    test("HEAD on a page that mints or writes is 405 and writes nothing", async () => {
      const count = async () => {
        const r = await sql<{ n: number }>`select
          (select count(*) from app.handoff_grants)
          + (select count(*) from app.audit_log)
          + (select count(*) from auth.verification) as n`.execute(db.kysely);
        return Number(r.rows[0]?.n);
      };
      const before = await count();
      for (const path of [
        "/auth/desktop-handoff?scheme=openwork",
        "/auth/sign-in?next=/v1/me",
        "/device?user_code=BCDF-2345",
      ]) {
        const r = await request(app, "HEAD", path, { host: PUBLIC, cookie });
        expect(r.status, path).toBe(405);
        expect(r.headers.get("allow"), path).toBe("GET");
        expect(r.headers.getSetCookie(), path).toEqual([]);
      }
      expect(await count()).toBe(before);
      // GET still mints.
      const ok = await request(
        app,
        "GET",
        "/auth/desktop-handoff?scheme=openwork",
        { host: PUBLIC, cookie },
      );
      expect(ok.status).toBe(200);
    });

    const webGrant = () =>
      mintGrant(deps, { userId: U1, orgId: "org_cowork", scheme: "web" });

    test("a web grant opens a workspace session only for its owner", async () => {
      const body = await exchangeGrant(deps, await webGrant(), "ua", U1);
      expect(body?.user.id).toBe(U1);
      expect((await sessionRow(db, body?.token ?? "")).via).toBe("workspace");
    });

    test("the exchange route spends a web grant on its owner's host and audits a workspace session", async () => {
      const r = await request(
        app,
        "POST",
        "/v1/auth/desktop-handoff/exchange",
        {
          host: PUBLIC,
          body: { grant: await webGrant() },
          env: { wsOwner: U1 },
        },
      );
      expect(r.status).toBe(200);
      expect(await lastAudit(db)).toMatchObject({
        action: "desktop.session.created",
        actorSub: U1,
        after: { via: "workspace" },
      });
      const off = await request(
        app,
        "POST",
        "/v1/auth/desktop-handoff/exchange",
        {
          host: PUBLIC,
          body: { grant: await webGrant() },
        },
      );
      expect(off.status).toBe(400);
    });

    test("a web grant fails without a wsOwner", async () => {
      expect(await exchangeGrant(deps, await webGrant(), "ua")).toBeNull();
    });

    test("a desktop grant fails with a wsOwner", async () => {
      expect(await exchangeGrant(deps, grant, "ua", U1)).toBeNull();
    });

    test("a mismatched grant is spent", async () => {
      const g = await webGrant();
      expect(await exchangeGrant(deps, g, "ua", U2)).toBeNull();
      expect(await exchangeGrant(deps, g, "ua", U1)).toBeNull();
      expect(await exchangeGrant(deps, grant, "ua", U1)).toBeNull();
      expect(await exchangeGrant(deps, grant, "ua")).toBeNull();
    });
  },
  {
    idp: [
      { sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] },
      { sub: U2, email: "b@x.test", name: "B", groups: ["cowork_users"] },
    ],
  },
);

test("safeNext blocks open redirects", () => {
  for (const bad of [
    "https://evil.test",
    "//evil.test",
    "/\\evil.test",
    "\\/evil.test",
    "/\t/evil.test",
    "/\n/evil.test",
    "javascript:alert(1)",
    undefined,
  ]) {
    expect(safeNext(bad)).toBe("/");
  }
  expect(safeNext("/device?user_code=BCDF2345")).toBe(
    "/device?user_code=BCDF2345",
  );
});
