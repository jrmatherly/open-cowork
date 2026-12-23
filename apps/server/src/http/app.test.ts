import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, DecryptError, openDatabase, sql } from "@open-cowork/core";
import { forEachPostgresPair, testConfig } from "@open-cowork/core/testing";
import { APIError } from "better-auth/api";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { migrateAll } from "../migrate-all.js";
import { ADMIN, PUBLIC } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { createApp } from "./app.js";
import { HttpError, readBody } from "./errors.js";
import { PAGES_CSS } from "./pages-css.js";
import { SVG_LOGO_CSP } from "./routes/public.js";

forEachServerEngine("app", (ctx) => {
  test("a sign-in that cannot reach Pocket ID redirects to /auth/error", async () => {
    const config = {
      ...ctx.config,
      pocketId: { ...ctx.config.pocketId, issuer: "http://127.0.0.1:9" },
    };
    const lines: string[] = [];
    const deps = makeTestDeps(
      { db: ctx.db, config },
      { log: (l) => lines.push(l) },
      { onLogin: async () => {} },
    );
    const r = await request(
      createApp(deps),
      "GET",
      "/auth/sign-in?next=/device",
    );
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/auth/error");
    expect(lines.some((l) => l.startsWith("error: /auth/sign-in "))).toBe(true);
  });

  test("unknown route is 404 not_found", async () => {
    const r = await request(
      createApp(makeTestDeps(ctx)),
      "GET",
      "/v1/no-such-route",
    );
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  });

  /** A POST of `chunks` 16 KiB pieces with no Content-Length, unless `headers` states one. */
  const unsized = (
    path: string,
    chunks: number,
    headers: Record<string, string> = {},
  ) =>
    new Request(new URL(path, testConfig.publicUrl), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: new ReadableStream<Uint8Array>({
        start(ctl) {
          for (let i = 0; i < chunks; i++)
            ctl.enqueue(new Uint8Array(16 * 1024).fill(0x20 + i));
          ctl.close();
        },
      }),
      duplex: "half",
    } as RequestInit);

  test("an_anonymous_body_over_64_kib_without_a_length_is_411", async () => {
    const app = createApp(makeTestDeps(ctx));
    const cases: Record<string, string>[] = [
      {},
      { "transfer-encoding": "chunked" },
      // The encoding decides: a length beside it says nothing about the body.
      { "transfer-encoding": "chunked", "content-length": "1" },
    ];
    // 5 pieces, and more than a refusal reads.
    for (const headers of cases)
      for (const chunks of [5, 600]) {
        const r = await app.request(
          unsized("/v1/personal-agents", chunks, headers),
        );
        expect(r.status).toBe(411);
        expect(await r.json()).toMatchObject({ error: "length_required" });
      }
  });

  test("a_sign_in_path_takes_no_body_over_64_kib", async () => {
    const app = createApp(makeTestDeps(ctx));
    for (const path of [
      "/api/auth/device/code",
      "/api/auth/device/token",
      "/api/auth/sign-in/social",
      "/v1/auth/desktop-handoff/exchange",
      "/device",
    ]) {
      const post = (bytes: number) =>
        request(app, "POST", path, { body: "x".repeat(bytes - 2) });
      const big = await post(64 * 1024 + 1);
      expect([path, big.status]).toEqual([path, 413]);
      expect(await big.json()).toMatchObject({ error: "payload_too_large" });
      expect([path, (await post(64 * 1024)).status]).not.toEqual([path, 413]);
    }
  });

  test("a_small_body_without_a_length_reaches_its_route_whole", async () => {
    const app = createApp(makeTestDeps(ctx));
    app.post("/v1/probe", async (c) => {
      const b = new Uint8Array(await c.req.arrayBuffer());
      return c.json({ bytes: b.length, pieces: [...new Set(b)] });
    });
    const r = await app.request(unsized("/v1/probe", 4));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      bytes: 64 * 1024,
      pieces: [0x20, 0x21, 0x22, 0x23],
    });
  });

  test("a NUL that reaches Postgres is 400 invalid_request, not 500", async () => {
    const app = createApp(makeTestDeps(ctx));
    app.get("/probe/:id", async (c) => {
      await sql`select ${c.req.param("id")}::text`.execute(ctx.db.kysely);
      return c.json({ ok: true });
    });
    const r = await request(app, "GET", "/probe/a%00b");
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: "invalid_request" });
  });

  test("HttpError body shape", async () => {
    const app = createApp(makeTestDeps(ctx));
    app.get("/boom", () => {
      throw new HttpError(409, "conflict", "x");
    });
    app.get("/bare", () => {
      throw new HttpError(410, "gone");
    });
    const r = await request(app, "GET", "/boom");
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "conflict", message: "x" });
    const bare = await request(app, "GET", "/bare");
    expect(bare.status).toBe(410);
    expect(await bare.json()).toEqual({ error: "gone" });
  });

  test("500 hides the message", async () => {
    const lines: string[] = [];
    const app = createApp(makeTestDeps(ctx, { log: (l) => lines.push(l) }));
    app.get("/boom", () => {
      throw new TypeError("db text");
    });
    const r = await request(app, "GET", "/boom");
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({ error: "internal_error" });
    expect(text).not.toContain("db text");
    expect(lines).toContain("error: GET /boom TypeError");
    expect(lines.join("\n")).not.toContain("db text");
  });

  test("a 500's log line names our error classes", async () => {
    const lines: string[] = [];
    const app = createApp(makeTestDeps(ctx, { log: (l) => lines.push(l) }));
    app.get("/decrypt", () => {
      throw new DecryptError();
    });
    app.get("/http", () => {
      throw new HttpError(500, "internal_error");
    });
    expect((await request(app, "GET", "/decrypt")).status).toBe(500);
    expect((await request(app, "GET", "/http")).status).toBe(500);
    expect(lines).toContain("error: GET /decrypt DecryptError");
    expect(lines).toContain("error: GET /http HttpError");
  });

  test("invalid body is 400 invalid_request naming fields only", async () => {
    const app = createApp(makeTestDeps(ctx));
    const schema = z.object({ name: z.string(), size: z.number() });
    app.post("/v1/echo", async (c) => c.json(await readBody(c, schema)));
    app.post("/v1/parse", async (c) =>
      c.json(schema.parse(await c.req.json())),
    );
    for (const path of ["/v1/echo", "/v1/parse"]) {
      const r = await request(app, "POST", path, {
        bearer: "t",
        body: { name: 7, size: "secret-value" },
      });
      expect(r.status).toBe(400);
      const body = await r.json();
      expect(body).toEqual({
        error: "invalid_request",
        message: "The input is not valid: name, size",
      });
    }
    const notJson = await request(app, "POST", "/v1/echo", {
      bearer: "t",
      headers: { "content-type": "application/json" },
    });
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({
      error: "invalid_request",
      message: "The body is not JSON",
    });
  });

  test("Better Auth APIError keeps its status as a lower_snake code", async () => {
    const app = createApp(makeTestDeps(ctx));
    app.get("/denied", () => {
      throw new APIError("FORBIDDEN", {
        code: "USER_IS_BANNED",
        message: "internal detail",
      });
    });
    const r = await request(app, "GET", "/denied");
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "user_is_banned" });
  });

  test("/healthz ok, /readyz 200 once migrated", async () => {
    const app = createApp(makeTestDeps(ctx));
    const health = await request(app, "GET", "/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    const ready = await request(app, "GET", "/readyz");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ ok: true });
  });

  test("security headers on every response", async () => {
    const app = createApp(makeTestDeps(ctx));
    app.get("/boom", () => {
      throw new Error("x");
    });
    for (const path of ["/healthz", "/nope", "/boom", "/api/auth/ok"]) {
      const r = await request(app, "GET", path);
      expect(r.headers.get("content-security-policy")).toContain(
        "default-src 'self'",
      );
      expect(r.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  test("only the logo route keeps the SVG logo CSP", async () => {
    const app = createApp(makeTestDeps(ctx));
    app.get("/probe", (c) =>
      c.body("<svg/>", 200, { "content-security-policy": SVG_LOGO_CSP }),
    );
    const r = await request(app, "GET", "/probe");
    expect(r.headers.get("content-security-policy")).toContain(
      "default-src 'self'",
    );
  });

  test("pages_css_is_served_on_every_host: public and admin, without workspaces", async () => {
    const app = createApp(makeTestDeps(ctx));
    for (const host of [PUBLIC, ADMIN]) {
      const r = await request(app, "GET", "/_cowork/pages.css", { host });
      expect(r.status, host).toBe(200);
      expect(r.headers.get("content-type")).toBe("text/css; charset=utf-8");
      expect(r.headers.get("cache-control")).toBe("no-cache");
      expect(await r.text()).toBe(PAGES_CSS);
    }
  });

  test("Better Auth answers under /api/auth", async () => {
    const r = await request(ctx.app, "GET", "/api/auth/ok");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  test("a cross-site write is 403 bad_origin; same-site, admin-host and bearer /v1 pass the check", async () => {
    const app = createApp(makeTestDeps(ctx));
    app.post("/x", (c) => c.json({ ok: true }));
    app.post("/v1/x", (c) => c.json({ ok: true }));
    app.post("/api/admin/x", (c) => c.json({ ok: true }));
    const evil = await request(app, "POST", "/x", {
      headers: { origin: "https://evil.test" },
    });
    expect(evil.status).toBe(403);
    expect(await evil.json()).toEqual({
      error: "bad_origin",
      message: "The request came from another site",
    });
    const none = await request(app, "POST", "/x", { bearer: "t" });
    expect(none.status).toBe(403);
    expect((await request(app, "POST", "/x")).status).toBe(200);
    const admin = await request(app, "POST", "/api/admin/x", {
      host: new URL(testConfig.adminUrl).host,
    });
    expect(admin.status).toBe(200);
    expect((await request(app, "POST", "/v1/x", { bearer: "t" })).status).toBe(
      200,
    );
  });

  test("the request log has method, path, status and time only", async () => {
    const lines: string[] = [];
    const app = createApp(makeTestDeps(ctx, { log: (l) => lines.push(l) }));
    await request(app, "GET", "/healthz?token=secret");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^GET \/healthz 200 \d+ms$/);
  });

  test("an unrouted 404 is logged with its path and marked", async () => {
    const lines: string[] = [];
    const app = createApp(makeTestDeps(ctx, { log: (l) => lines.push(l) }));
    await request(app, "GET", "/v1/nope?token=abc");
    expect(lines).toEqual([
      expect.stringMatching(/^GET \/v1\/nope 404 \d+ms unrouted$/),
    ]);
    expect(lines.join()).not.toContain("abc");
  });

  test("a route's own 404 is logged unmarked", async () => {
    const lines: string[] = [];
    const app = createApp(makeTestDeps(ctx, { log: (l) => lines.push(l) }));
    await request(app, "GET", "/v1/brand/logo", { host: PUBLIC });
    expect(lines).toEqual([
      expect.stringMatching(/^GET \/v1\/brand\/logo 404 \d+ms$/),
    ]);
  });

  test("an encoded line break in a path can't forge a log line", async () => {
    const lines: string[] = [];
    const app = createApp(makeTestDeps(ctx, { log: (l) => lines.push(l) }));
    app.get("/boom/*", () => {
      throw new Error("x");
    });
    await request(app, "GET", "/v1/a%0aGET%20/forged%20200%201ms");
    await request(app, "GET", "/boom/a%0d%0aforged");
    expect(lines).toHaveLength(3);
    expect(lines.join("")).not.toMatch(/[\r\n]/);
    expect(lines[0]).toContain("/v1/a%0aGET%20/forged");
  });

  test("/admin/ without a web build is 404 JSON", async () => {
    const app = createApp(makeTestDeps(ctx), {
      webRoot: join(tmpdir(), `missing-${randomUUID()}`),
    });
    for (const path of ["/admin/", "/admin/users"]) {
      const r = await request(app, "GET", path, {
        host: new URL(testConfig.adminUrl).host,
      });
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "not_found" });
    }
  });

  test("/admin/ serves the web build, its pages and assets", async () => {
    const webRoot = mkdtempSync(join(tmpdir(), "web-"));
    mkdirSync(join(webRoot, "assets"));
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><p>portal</p>");
    writeFileSync(join(webRoot, "assets", "app-1.js"), "console.log(1)");
    const app = createApp(makeTestDeps(ctx), { webRoot });
    const host = new URL(testConfig.adminUrl).host;
    const index = await request(app, "GET", "/admin/", { host });
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("portal");
    const deep = await request(app, "GET", "/admin/users/42", { host });
    expect(deep.status).toBe(200);
    expect(await deep.text()).toContain("portal");
    expect(deep.headers.get("cache-control")).toBe("no-cache");
    const asset = await request(app, "GET", "/admin/assets/app-1.js", { host });
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    const gone = await request(app, "GET", "/admin/assets/gone.js", { host });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "not_found" });
    expect((await request(app, "GET", "/elsewhere", { host })).status).toBe(
      404,
    );
    expect((await request(app, "GET", "/admin/")).status).toBe(404);
  });

  test("ctx.deps runs on the fake clock", () => {
    const t = ctx.deps.now();
    ctx.clock.advance(1000);
    expect(ctx.deps.now()).toBe(t + 1000);
  });
});

// F21: a fresh, unmigrated database, outside forEachServerEngine.
describe("/readyz before and after migrateAll", () => {
  const readyz = async (db: Db, config = testConfig) =>
    request(createApp(makeTestDeps({ db, config })), "GET", "/readyz");

  test("pglite", async () => {
    const db = await openDatabase({ pglite: `memory://${randomUUID()}` });
    try {
      const before = await readyz(db);
      expect(before.status).toBe(503);
      expect(await before.json()).toEqual({ error: "not_ready" });
      await migrateAll(db, testConfig);
      expect((await readyz(db)).status).toBe(200);
    } finally {
      await db.close();
    }
    // A full in-memory migrate: ~0.5 s alone, past 5 s when the whole suite runs in parallel.
  }, 15_000);

  forEachPostgresPair(
    "postgres",
    ({ a: db, config }) => {
      test("503, then 200", async () => {
        const before = await readyz(db, config);
        expect(before.status).toBe(503);
        expect(await before.json()).toEqual({ error: "not_ready" });
        await migrateAll(db, config);
        expect((await readyz(db, config)).status).toBe(200);
      }, 15_000);
    },
    { migrate: false },
  );
});
