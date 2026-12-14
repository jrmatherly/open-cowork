import { accepts } from "@open-cowork/contract";
import { expect, test } from "vitest";
import {
  ADMIN,
  approveAs,
  deviceRow,
  lastAuditOf,
  PUBLIC,
  poll,
  startBody,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import {
  DEVICE_CLIENT_ID,
  decideDevice,
  normaliseUserCode,
  pollDevice,
  startDevice,
} from "./device.js";

test("user code normalisation", () => {
  expect(normaliseUserCode("bcdf-2345")).toBe("BCDF2345");
  expect(normaliseUserCode(" BCDF 2345 ")).toBe("BCDF2345");
  expect(normaliseUserCode("BCDF234")).toBeNull();
});

forEachServerEngine(
  "device flow",
  ({ deps, db, app, idp, clock }) => {
    test("start returns a body the client accepts", async () => {
      const s = await startBody(app);
      expect(accepts.deviceCode(s)).toBe(true);
      expect(s).toMatchObject({
        verification_uri: `${deps.config.publicUrl}/device`,
        verification_uri_complete: `${deps.config.publicUrl}/device?user_code=${s.user_code}`,
        expires_in: 600,
        interval: 5,
      });
      expect(s.device_code).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(s.user_code).toMatch(/^[A-Z0-9]{8}$/);
    });

    test("unknown client_id is invalid_client; admin host is 404", async () => {
      const r = await request(app, "POST", "/api/auth/device/code", {
        body: { client_id: "openwork-cli" },
        host: PUBLIC,
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "invalid_client" });
      for (const path of ["/api/auth/device/code", "/api/auth/device/token"]) {
        const a = await request(app, "POST", path, {
          body: { client_id: DEVICE_CLIENT_ID },
          host: ADMIN,
        });
        expect(a.status).toBe(404);
      }
      expect(
        (await request(app, "GET", "/device", { host: ADMIN })).status,
      ).toBe(404);
    });

    test("happy path: pending -> approve -> token the client accepts, then invalid_grant", async () => {
      const s = await startBody(app);
      expect((await poll(app, s)).body.error).toBe("authorization_pending");
      const approved = await approveAs(app, idp, U1, s.user_code);
      expect(approved.status).toBe(200);
      expect(await approved.text()).toContain("You can return to OpenWork.");
      expect(await lastAuditOf(db, "desktop.device.approved")).toMatchObject({
        actorSub: U1,
        actorKind: "user",
        result: "ok",
      });
      clock.advance(5_000);
      const ok = await poll(app, s);
      expect(ok.status).toBe(200);
      expect(accepts.deviceToken(ok.body)).toBe(true);
      expect(ok.body).toMatchObject({
        token_type: "Bearer",
        expires_in: 2592000,
      });
      expect(ok.body.access_token).toMatch(/^ocw_s_/);
      expect((await deviceRow(db, s.device_code)).status).toBe("consumed");
      const me = await request(app, "GET", "/v1/me", {
        bearer: ok.body.access_token,
        host: PUBLIC,
      });
      expect(me.status).toBe(200);
      clock.advance(5_000);
      expect((await poll(app, s)).body.error).toBe("invalid_grant");
    });

    test("device polling errors", async () => {
      await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const s = await startBody(app);
      expect((await poll(app, s)).body.error).toBe("authorization_pending");
      clock.advance(4_500); // interval − 0.5 s
      expect((await poll(app, s)).body.error).toBe("authorization_pending");
      clock.advance(3_000);
      const slow = await poll(app, s);
      expect(slow).toMatchObject({ status: 400, body: { error: "slow_down" } });
      expect((await deviceRow(db, s.device_code)).interval_seconds).toBe(10);
      expect(
        await decideDevice(deps, {
          userCode: s.user_code,
          userId: U1,
          decision: "deny",
        }),
      ).toBe("ok");
      clock.advance(10_000);
      expect(await poll(app, s)).toMatchObject({
        status: 400,
        body: { error: "access_denied" },
      });
      const late = await startBody(app);
      clock.advance(601_000);
      expect(await poll(app, late)).toMatchObject({
        status: 400,
        body: { error: "expired_token" },
      });
      expect(
        await decideDevice(deps, {
          userCode: late.user_code,
          userId: U1,
          decision: "approve",
        }),
      ).toBe("expired");
      expect(
        await poll(app, { ...late, device_code: "A".repeat(43) }),
      ).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
      expect(
        await poll(app, late, { client_id: "openwork-cli" }),
      ).toMatchObject({ status: 400, body: { error: "invalid_client" } });
      expect(await poll(app, late, { grant_type: "password" })).toMatchObject({
        status: 400,
        body: { error: "unsupported_grant_type" },
      });
    });

    test("verification page requires a member session, warns, and throttles guesses", async () => {
      const s = await startBody(app);
      const anon = await request(
        app,
        "GET",
        `/device?user_code=${s.user_code}`,
        {
          host: PUBLIC,
        },
      );
      expect(anon.status).toBe(302);
      expect(anon.headers.get("location")).toMatch(/^\/auth\/sign-in\?next=/);
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (cookie === null) throw new Error("U1 did not sign in");
      const page = await request(
        app,
        "GET",
        `/device?user_code=${s.user_code}`,
        {
          host: PUBLIC,
          cookie,
        },
      );
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      const html = await page.text();
      expect(html).toContain(
        `${s.user_code.slice(0, 4)}-${s.user_code.slice(4)}`,
      );
      expect(html).toContain(
        "Approve only if you just started sign-in on your own device",
      );
      expect(html).toContain("CoWork");
      expect(html).toContain("a@x.test");
      expect(html).not.toMatch(/<script|<style|style=/);
      const entry = await request(app, "GET", "/device", {
        host: PUBLIC,
        cookie,
      });
      expect(entry.status).toBe(200);
      expect(await entry.text()).toContain('name="user_code"');
      for (let i = 0; i < 5; i++) {
        await request(app, "GET", "/device?user_code=ZZZZ0000", {
          host: PUBLIC,
          cookie,
        });
      }
      for (let i = 0; i < 5; i++) {
        await request(app, "POST", "/device", {
          host: PUBLIC,
          cookie,
          form: { user_code: "ZZZZ0000", decision: "approve" },
        });
      }
      const throttled = await request(
        app,
        "GET",
        "/device?user_code=ZZZZ0001",
        { host: PUBLIC, cookie },
      );
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("content-type")).toMatch(/text\/html/);
      await db.kysely
        .updateTable("app.users")
        .set({ status: "removed" })
        .where("id", "=", U1)
        .execute();
      const removed = await request(
        app,
        "GET",
        `/device?user_code=${s.user_code}`,
        { host: PUBLIC, cookie },
      );
      expect(removed.status).toBe(403);
      await db.kysely
        .updateTable("app.users")
        .set({ status: "active" })
        .where("id", "=", U1)
        .execute();
    });

    test("device pages send a same-origin referrer policy; others keep no-referrer", async () => {
      const anon = await request(app, "GET", "/device?user_code=BCDF2345", {
        host: PUBLIC,
      });
      expect(anon.headers.get("referrer-policy")).toBe("same-origin");
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (cookie === null) throw new Error("U1 did not sign in");
      const page = await request(app, "GET", "/device", {
        host: PUBLIC,
        cookie,
      });
      expect(page.status).toBe(200);
      expect(page.headers.get("referrer-policy")).toBe("same-origin");
      const posted = await request(app, "POST", "/device", {
        host: PUBLIC,
        cookie,
        form: { user_code: "BCDF2345", decision: "nope" },
      });
      expect(posted.headers.get("referrer-policy")).toBe("same-origin");
      const other = await request(app, "GET", "/auth/error", { host: PUBLIC });
      expect(other.headers.get("referrer-policy")).toBe("no-referrer");
    });

    test("POST /device with Origin: null is still refused", async () => {
      const r = await request(app, "POST", "/device", {
        host: PUBLIC,
        form: { user_code: "BCDF2345", decision: "approve" },
        headers: { origin: "null" },
      });
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ error: "bad_origin" });
    });

    test("device start is rate limited per client address", async () => {
      const send = (ip: string) =>
        request(app, "POST", "/api/auth/device/code", {
          body: { client_id: DEVICE_CLIENT_ID },
          host: PUBLIC,
          headers: { "x-forwarded-for": ip },
        });
      for (let i = 0; i < 10; i++) {
        expect((await send("7.7.7.7")).status).toBe(200);
      }
      const r = await send("7.7.7.7");
      expect(r.status).toBe(429);
      expect(await r.json()).toEqual({ error: "rate_limited" });
      expect(r.headers.get("retry-after")).toMatch(/^\d+$/);
      expect((await send("8.8.8.8")).status).toBe(200);
      clock.advance(60_000);
      expect((await send("7.7.7.7")).status).toBe(200);
    });

    test("device start keys IPv6 clients by their /64", async () => {
      const send = (ip: string) =>
        request(app, "POST", "/api/auth/device/code", {
          body: { client_id: DEVICE_CLIENT_ID },
          host: PUBLIC,
          headers: { "x-forwarded-for": ip },
        });
      for (let i = 0; i < 10; i++) {
        expect((await send(`2001:db8:1:2::${i + 1}`)).status).toBe(200);
      }
      expect((await send("2001:db8:1:2:ffff::1")).status).toBe(429);
      expect((await send("2001:db8:1:3::1")).status).toBe(200);
      clock.advance(60_000);
    });

    test("a user_code collision retries once with a fresh code", async () => {
      const fixed = (...codes: string[]) => {
        let i = 0;
        return () => codes[Math.min(i++, codes.length - 1)] as string;
      };
      await startDevice(deps, DEVICE_CLIENT_ID, fixed("QQQQ2222"));
      const s = await startDevice(
        deps,
        DEVICE_CLIENT_ID,
        fixed("QQQQ2222", "QQQQ3333"),
      );
      expect(s.user_code).toBe("QQQQ3333");
      await expect(
        startDevice(deps, DEVICE_CLIENT_ID, fixed("QQQQ2222")),
      ).rejects.toThrow();
    });

    test("approve and deny audits carry the client address", async () => {
      // Past the guess window an earlier test filled.
      clock.advance(10 * 60_000 + 1);
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (cookie === null) throw new Error("U1 did not sign in");
      for (const decision of ["approve", "deny"] as const) {
        const s = await startBody(app);
        const r = await request(app, "POST", "/device", {
          host: PUBLIC,
          cookie,
          form: { user_code: s.user_code, decision },
          headers: { "x-forwarded-for": "6.6.6.6" },
        });
        expect(r.status).toBe(200);
        const action =
          decision === "approve"
            ? "desktop.device.approved"
            : "desktop.device.denied";
        expect(await lastAuditOf(db, action)).toMatchObject({
          actorSub: U1,
          ip: "6.6.6.6",
        });
      }
    });

    test("a failed device sign-in audit leaves no session and the code unspent", async () => {
      const sessions = async () =>
        (
          await db.kysely
            .selectFrom("app.sessions_desktop")
            .select("id")
            .where("user_id", "=", U1)
            .execute()
        ).length;
      clock.advance(10 * 60_000 + 1);
      const s = await startBody(app);
      expect((await approveAs(app, idp, U1, s.user_code)).status).toBe(200);
      const before = await sessions();
      const input = {
        grantType: "urn:ietf:params:oauth:grant-type:device_code",
        deviceCode: s.device_code,
        clientId: DEVICE_CLIENT_ID,
      };
      await expect(pollDevice(deps, input, "ua", "not-an-ip")).rejects.toThrow(
        /inet/,
      );
      expect(await sessions()).toBe(before);
      clock.advance(5_000);
      expect((await pollDevice(deps, input, "ua", "5.5.5.5")).status).toBe(200);
      expect(await sessions()).toBe(before + 1);
    });

    test("a device sign-in audit row carries the client address", async () => {
      clock.advance(10 * 60_000 + 1);
      const s = await startBody(app);
      expect((await approveAs(app, idp, U1, s.user_code)).status).toBe(200);
      const r = await poll(app, s, {}, { "x-forwarded-for": "6.6.6.6" });
      expect(r.status).toBe(200);
      expect(await lastAuditOf(db, "desktop.session.created")).toMatchObject({
        actorSub: U1,
        after: { via: "device" },
        ip: "6.6.6.6",
      });
    });

    test("signed_out_device_post_answers_a_sign_in_page_not_a_redirect", async () => {
      const s = await startBody(app);
      const approvedBefore = await lastAuditOf(db, "desktop.device.approved");
      const r = await request(app, "POST", "/device", {
        host: PUBLIC,
        form: { user_code: s.user_code, decision: "approve" },
      });
      expect(r.status).toBe(401);
      expect(r.headers.get("location")).toBeNull();
      expect(r.headers.get("content-type")).toMatch(/^text\/html/);
      const next = encodeURIComponent(
        `/device?user_code=${encodeURIComponent(s.user_code)}`,
      );
      expect(await r.text()).toContain(`href="/auth/sign-in?next=${next}"`);
      expect((await poll(app, s)).body.error).toBe("authorization_pending");
      expect(await lastAuditOf(db, "desktop.device.approved")).toEqual(
        approvedBefore,
      );

      const evil = await request(app, "POST", "/device", {
        host: PUBLIC,
        form: { user_code: "<script>x</script>", decision: "approve" },
      });
      expect(evil.status).toBe(401);
      expect(await evil.text()).not.toContain("<script>");
    });

    test("POST /device without same-origin Origin is refused", async () => {
      const r = await request(app, "POST", "/device", {
        host: PUBLIC,
        form: { user_code: "BCDF2345", decision: "approve" },
        headers: { origin: "https://evil.test" },
      });
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ error: "bad_origin" });
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
