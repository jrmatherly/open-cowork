import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { forEachServerEngine } from "../testing/kit.js";
import { startMockIdp } from "../testing/mock-idp.js";
import { createAuth } from "./auth.js";

const BOUND_MS = 300;

forEachServerEngine("pocket-id discovery at boot", ({ db, config }) => {
  // Accepts every connection and never answers: a Pocket ID that hangs.
  const sockets: Socket[] = [];
  const hung = createServer((s) => {
    sockets.push(s);
  });
  let hungIssuer = "";
  beforeAll(async () => {
    await new Promise<void>((r) => hung.listen(0, "127.0.0.1", r));
    hungIssuer = `http://127.0.0.1:${(hung.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((r) => hung.close(r));
  });

  test("a hung Pocket ID delays a request no longer than the discovery bound", async () => {
    const auth = createAuth({
      config: {
        ...config,
        pocketId: { ...config.pocketId, issuer: hungIssuer },
      },
      db,
      baseURL: config.publicUrl,
      onLogin: async () => {},
      log: () => {},
      discoveryTimeoutMs: BOUND_MS,
    });
    const started = Date.now();
    const outcome = await Promise.race([
      auth.api.getSession({ headers: new Headers() }).then(() => "answered"),
      new Promise((r) => setTimeout(() => r("stalled"), BOUND_MS + 2000)),
    ]);
    expect(outcome).toBe("answered");
    expect(Date.now() - started).toBeGreaterThanOrEqual(BOUND_MS - 50);
  });

  test("after a timed-out boot, sign-in retries discovery and reaches Pocket ID", async () => {
    const idp = await startMockIdp({ users: [] });
    const doc = await (
      await fetch(`${idp.issuer}/.well-known/openid-configuration`)
    ).text();
    // Hangs on the first request only, then serves the mock's discovery.
    let seen = 0;
    const flaky = createHttpServer((_req, res) => {
      seen += 1;
      if (seen === 1) return;
      res.setHeader("content-type", "application/json").end(doc);
    });
    await new Promise<void>((r) => flaky.listen(0, "127.0.0.1", r));
    const issuer = `http://127.0.0.1:${(flaky.address() as AddressInfo).port}`;
    try {
      const auth = createAuth({
        config: { ...config, pocketId: { ...config.pocketId, issuer } },
        db,
        baseURL: config.publicUrl,
        onLogin: async () => {},
        log: () => {},
        discoveryTimeoutMs: BOUND_MS,
      });
      await auth.api.getSession({ headers: new Headers() });
      const r = await auth.api.signInSocial({
        body: {
          provider: "pocket-id",
          callbackURL: "/",
          disableRedirect: true,
        },
        headers: new Headers(),
      });
      expect(r.url?.startsWith(`${idp.issuer}/`)).toBe(true);
    } finally {
      flaky.closeAllConnections();
      await new Promise((r) => flaky.close(r));
      await idp.close();
    }
  });
});
