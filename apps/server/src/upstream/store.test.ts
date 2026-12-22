import { type Db, DecryptError, open } from "@open-cowork/core";
import { forEachPostgresPair, testConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { lastAuditOf, seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { fakeAs, providerRow, untilQueuedOrDone } from "../testing/upstream.js";
import type { TokenSet } from "./adapters.js";
import { seedProviders } from "./providers.js";
import {
  disconnect,
  listConnectionsForUser,
  refreshConnection,
  type StoreDeps,
  saveConnection,
  setAutomationOptIn,
  tokenForUse,
} from "./store.js";

const DAY = 86_400_000;
const T0 = new Date("2026-12-08T12:00:00Z");

const tokens = (o: Partial<TokenSet> = {}): TokenSet => ({
  accessToken: "access-1",
  accessExpiresAt: new Date(T0.getTime() + 3_600_000),
  refreshToken: "refresh-1",
  refreshExpiresAt: new Date(T0.getTime() + 25 * DAY),
  scopes: ["read", "write"],
  account: { id: "acct", label: "Acme" },
  ...o,
});

/** A token endpoint that answers each refresh with the next numbered token pair. */
function counter(delayMs = 0) {
  let n = 0;
  const as = fakeAs((app) =>
    app.post("/token", async (c) => {
      n += 1;
      const mine = n;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return c.json({
        access_token: `access-r${mine}`,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: `refresh-r${mine}`,
      });
    }),
  );
  return { ...as, count: () => n };
}

function storeDeps(
  db: Db,
  over: Partial<StoreDeps> = {},
): StoreDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    db,
    keyring: testConfig.keyring,
    providers: async (id) => providerRow(id),
    now: () => T0,
    log: (l: string) => lines.push(l),
    lines,
    ...over,
  };
}

forEachServerEngine("upstream connection store", ({ db, config }) => {
  const row = (userId = U1, provider = "linear") =>
    db.kysely
      .selectFrom("app.upstream_connections")
      .selectAll()
      .where("user_id", "=", userId)
      .where("provider", "=", provider)
      .executeTakeFirst();

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.upstream_connections").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await db.kysely.deleteFrom("app.upstream_providers").execute();
    await seedProviders(db, config);
    await seedUser(db, U1);
    await seedUser(db, U2);
  });

  test("save_seals_tokens_with_user_provider_aad", async () => {
    await saveConnection(storeDeps(db), U1, "linear", tokens());
    const r = await row();
    if (r === undefined) throw new Error("no row");
    expect(JSON.stringify(r)).not.toContain("access-1");
    expect(
      Buffer.from(r.access_token_enc ?? []).includes(Buffer.from("refresh-1")),
    ).toBe(false);
    expect(Buffer.from(r.access_token_nonce ?? []).length).toBe(12);
    expect(Buffer.from(r.refresh_token_nonce ?? []).length).toBe(12);
    const sealed = {
      ciphertext: Buffer.from(r.access_token_enc ?? []),
      nonce: Buffer.from(r.access_token_nonce ?? []),
      keyId: r.key_id,
    };
    expect(
      (
        await open(
          testConfig.keyring,
          sealed,
          Buffer.from(`upstream:${U1}:linear:access`),
        )
      ).toString(),
    ).toBe("access-1");
    await expect(
      open(
        testConfig.keyring,
        sealed,
        Buffer.from(`upstream:${U2}:linear:access`),
      ),
    ).rejects.toThrow(DecryptError);
    expect(r).toMatchObject({
      status: "connected",
      external_account_label: "Acme",
      granted_scopes: ["read", "write"],
      version: 1,
    });
  });

  test("fresh_token_returned_without_refresh_call", async () => {
    const as = counter();
    const deps = storeDeps(db, { fetch: as.fetch });
    await saveConnection(deps, U1, "linear", tokens());
    expect(await tokenForUse(deps, U1, "linear")).toMatchObject({
      ok: true,
      accessToken: "access-1",
    });
    expect(as.count()).toBe(0);
    expect(await tokenForUse(deps, U2, "linear")).toEqual({
      ok: false,
      reason: "not_connected",
    });
  });

  test("stale_token_refreshes_and_bumps_version", async () => {
    const as = counter();
    const deps = storeDeps(db, { fetch: as.fetch });
    await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessExpiresAt: new Date(T0.getTime() + 60_000) }),
    );
    expect(await tokenForUse(deps, U1, "linear")).toMatchObject({
      ok: true,
      accessToken: "access-r1",
    });
    expect(as.count()).toBe(1);
    const r = await row();
    expect(r?.version).toBe(2);
    expect(r?.last_refreshed_at?.getTime()).toBe(T0.getTime());
    expect(await tokenForUse(deps, U1, "linear")).toMatchObject({
      ok: true,
      accessToken: "access-r1",
    });
    expect(as.count()).toBe(1);
  });

  test("concurrent_refreshes_in_one_process_share_one_transaction", async () => {
    const as = counter(50);
    let transactions = 0;
    const counted = {
      ...db,
      kysely: new Proxy(db.kysely, {
        get(target, k) {
          if (k === "transaction") transactions += 1;
          const v = Reflect.get(target, k);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    };
    const deps = storeDeps(counted, { fetch: as.fetch });
    await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessExpiresAt: new Date(T0.getTime() - 1000) }),
    );
    transactions = 0;
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => tokenForUse(deps, U1, "linear")),
    );
    expect(results.every((r) => r.ok && r.accessToken === "access-r1")).toBe(
      true,
    );
    expect(as.count()).toBe(1);
    // One waiter per user and provider in this process, so a refresh holds one pool connection, not one per caller.
    expect(transactions).toBe(1);
  });

  test("dead_refresh_marks_reconnect_required", async () => {
    const as = fakeAs((app) =>
      app.post("/token", (c) => c.json({ error: "invalid_grant" }, 400)),
    );
    const deps = storeDeps(db, { fetch: as.fetch });
    await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessExpiresAt: new Date(T0.getTime() - 1000) }),
    );
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "reconnect_required",
    });
    const r = await row();
    expect(r).toMatchObject({
      status: "reconnect_required",
      last_error: "invalid_grant",
    });
    expect((await lastAuditOf(db, "upstream.refresh_failed"))?.targetId).toBe(
      U1,
    );
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "reconnect_required",
    });
  });

  test("transient_refresh_failure_keeps_connected_and_returns_transient", async () => {
    const as = fakeAs((app) => app.post("/token", (c) => c.text("down", 503)));
    const deps = storeDeps(db, { fetch: as.fetch });
    await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessExpiresAt: new Date(T0.getTime() - 1000) }),
    );
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "transient",
    });
    expect((await row())?.status).toBe("connected");
  });

  const answers = (status: number, body: unknown) => () =>
    Promise.resolve(Response.json(body, { status }));

  test.each([
    [
      "503",
      () => Promise.resolve(new Response("down", { status: 503 })),
      {},
      "upstream: linear refresh failed (503 server_error)",
    ],
    [
      "network error",
      () => Promise.reject(new TypeError("fetch failed")),
      {},
      "upstream: linear refresh failed (network_error)",
    ],
    [
      "no client",
      () => Promise.reject(new Error("must not be called")),
      { client: null },
      "error: upstream linear refresh refused (no_client); check its client id and secret",
    ],
    [
      "invalid_client",
      answers(401, { error: "invalid_client" }),
      {},
      "error: upstream linear refresh refused (401 invalid_client); check its client id and secret",
    ],
    [
      "unfiltered vendor text",
      answers(400, { error: "Bad Token abc123" }),
      {},
      "upstream: linear refresh failed (400 vendor_error)",
    ],
  ])("transient_refresh_is_logged: %s", async (_name, answer, over, line) => {
    const deps = storeDeps(db, {
      fetch: answer as typeof fetch,
      providers: async () => providerRow("linear", over),
    });
    await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessExpiresAt: new Date(T0.getTime() - 1000) }),
    );
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "transient",
    });
    expect(deps.lines).toEqual([line]);
    expect((await row())?.status).toBe("connected");
  });

  test("a_failed_early_refresh_uses_the_live_token", async () => {
    let now = T0;
    let slowMs = 0;
    const deps = storeDeps(db, {
      fetch: (async () => {
        now = new Date(now.getTime() + slowMs);
        return new Response("down", { status: 503 });
      }) as typeof fetch,
      now: () => now,
    });
    const accessExpiresAt = new Date(T0.getTime() + 60_000);
    await saveConnection(deps, U1, "linear", tokens({ accessExpiresAt }));
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: true,
      accessToken: "access-1",
      expiresAt: accessExpiresAt,
    });
    // The token ends while the vendor is answering.
    now = new Date(accessExpiresAt.getTime() - 5_000);
    slowMs = 5_000;
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "transient",
    });
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "transient",
    });
  });

  test("a_dead_refresh_does_not_fall_back", async () => {
    const deps = storeDeps(db, {
      fetch: answers(400, { error: "invalid_grant" }) as typeof fetch,
    });
    await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessExpiresAt: new Date(T0.getTime() + 60_000) }),
    );
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "reconnect_required",
    });
  });

  test("refresh_keeps_refresh_expires_at_connected_plus_refresh_max_days", async () => {
    const as = counter();
    const notion = providerRow("notion");
    const deps = storeDeps(db, {
      fetch: as.fetch,
      providers: async () => notion,
    });
    await saveConnection(
      deps,
      U1,
      "notion",
      tokens({ refreshExpiresAt: new Date(T0.getTime() + 5 * DAY) }),
    );
    const capped = new Date(T0.getTime() + 180 * DAY).getTime();
    expect((await row(U1, "notion"))?.refresh_expires_at?.getTime()).toBe(
      capped,
    );
    const later = storeDeps(db, {
      fetch: as.fetch,
      providers: async () => notion,
      now: () => new Date(T0.getTime() + 2 * 3_600_000),
    });
    expect(await tokenForUse(later, U1, "notion")).toMatchObject({
      ok: true,
      accessToken: "access-r1",
    });
    expect((await row(U1, "notion"))?.refresh_expires_at?.getTime()).toBe(
      capped,
    );
  });

  test("notion_past_fixed_cap_is_reconnect_required_without_call", async () => {
    const as = counter();
    const notion = providerRow("notion");
    await saveConnection(
      storeDeps(db, { providers: async () => notion }),
      U1,
      "notion",
      tokens(),
    );
    const late = storeDeps(db, {
      fetch: as.fetch,
      providers: async () => notion,
      now: () => new Date(T0.getTime() + 181 * DAY),
    });
    expect(await tokenForUse(late, U1, "notion")).toEqual({
      ok: false,
      reason: "reconnect_required",
    });
    expect(as.count()).toBe(0);
    expect((await row(U1, "notion"))?.status).toBe("reconnect_required");
  });

  test("connected_at_strictly_increases_on_reconnect", async () => {
    const deps = storeDeps(db);
    const a = await saveConnection(deps, U1, "linear", tokens());
    const b = await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessToken: "access-2" }),
    );
    expect(b.connectedAt.getTime()).toBeGreaterThan(a.connectedAt.getTime());
    expect((await row())?.status).toBe("connected");
  });

  test("user_disconnect_deletes_and_revokes", async () => {
    const as = fakeAs((app) => app.post("/revoke", (c) => c.body(null, 200)));
    const linear = providerRow("linear", {
      revokeUrl: "https://as.example.test/revoke",
    });
    const deps = storeDeps(db, {
      fetch: as.fetch,
      providers: async () => linear,
    });
    await saveConnection(deps, U1, "linear", tokens());
    expect(
      await disconnect(deps, U1, "linear", {
        sub: U1,
        kind: "user",
        via: "self",
      }),
    ).toBe(true);
    expect(await row()).toBeUndefined();
    expect(as.seen.map((s) => s.url.pathname)).toEqual(["/revoke"]);
    expect(as.seen[0]?.form.get("token")).toBe("refresh-1");
    expect((await lastAuditOf(db, "upstream.disconnected"))?.actorSub).toBe(U1);
    expect(deps.lines.some((l) => l.includes("upstream.disconnected"))).toBe(
      true,
    );
    expect(
      await disconnect(deps, U1, "linear", {
        sub: U1,
        kind: "user",
        via: "self",
      }),
    ).toBe(false);
  });

  test.each([
    ["refused", "https://as.example.test/revoke", 503, true],
    ["confirmed", "https://as.example.test/revoke", 200, false],
    ["without an endpoint", null, 200, false],
  ] as const)(
    "disconnect_logs_only_an_unconfirmed_revoke: %s",
    async (_name, revokeUrl, status, logged) => {
      const as = fakeAs((app) =>
        app.post("/revoke", (c) => c.body(null, status)),
      );
      const deps = storeDeps(db, {
        fetch: as.fetch,
        providers: async () => providerRow("linear", { revokeUrl }),
      });
      await saveConnection(deps, U1, "linear", tokens());
      await disconnect(deps, U1, "linear", { kind: "system" });
      expect(deps.lines.filter((l) => l.includes("not confirmed"))).toEqual(
        logged ? ["upstream: linear provider revoke not confirmed (503)"] : [],
      );
    },
  );

  test("disconnect_logs_a_revoke_it_never_sent", async () => {
    const as = fakeAs(() => {});
    const deps = storeDeps(db, {
      fetch: as.fetch,
      providers: async () => providerRow("zoom", { client: null }),
    });
    await saveConnection(deps, U1, "zoom", tokens());
    await disconnect(deps, U1, "zoom", { kind: "system" });
    expect(as.seen).toEqual([]);
    expect(deps.lines).toContain(
      "upstream: zoom provider revoke not confirmed (not sent or no answer)",
    );
  });

  test("disconnect_logs_tokens_it_cannot_open", async () => {
    const as = fakeAs(() => {});
    const deps = storeDeps(db, { fetch: as.fetch });
    await saveConnection(deps, U1, "linear", tokens());
    await db.kysely
      .updateTable("app.upstream_connections")
      .set({ key_id: "k99" })
      .execute();
    await disconnect(deps, U1, "linear", { kind: "system" });
    expect(await row()).toBeUndefined();
    expect(as.seen).toEqual([]);
    expect(
      deps.lines.filter((l) => l.includes("linear provider revoke skipped")),
    ).toHaveLength(1);
  });

  test("disconnect_refreshes_an_expired_access_token_first", async () => {
    const as = fakeAs((app) => {
      app.post("/token", (c) =>
        c.json({ access_token: "fresh", token_type: "bearer" }),
      );
      app.post("/revoke", (c) => c.body(null, 200));
    });
    const deps = storeDeps(db, {
      fetch: as.fetch,
      providers: async () =>
        providerRow("dropbox", {
          tokenUrl: "https://as.example.test/token",
          revokeUrl: "https://as.example.test/revoke",
        }),
    });
    await saveConnection(
      deps,
      U1,
      "dropbox",
      tokens({ accessExpiresAt: new Date(0) }),
    );
    await disconnect(deps, U1, "dropbox", { kind: "system" });
    expect(as.seen.map((s) => s.url.pathname)).toEqual(["/token", "/revoke"]);
    expect(as.seen[1]?.headers.get("authorization")).toBe("Bearer fresh");
  });

  test("admin_revoke_sets_revoked_and_clears_tokens", async () => {
    const deps = storeDeps(db, { fetch: fakeAs(() => {}).fetch });
    await saveConnection(deps, U1, "linear", tokens());
    await disconnect(deps, U1, "linear", {
      sub: U2,
      kind: "user",
      via: "admin",
    });
    const r = await row();
    expect(r).toMatchObject({
      status: "revoked",
      access_token_enc: null,
      access_token_nonce: null,
      refresh_token_enc: null,
      refresh_token_nonce: null,
    });
    expect((await lastAuditOf(db, "upstream.revoked"))?.actorSub).toBe(U2);
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "reconnect_required",
    });
  });

  test("automation_opt_in_and_list_view", async () => {
    const deps = storeDeps(db);
    await saveConnection(deps, U1, "linear", tokens(), ["read", "write"]);
    await setAutomationOptIn(db, U1, "linear", true);
    const list = await listConnectionsForUser(db, U1);
    expect(list).toEqual([
      {
        provider: "linear",
        status: "connected",
        connectedAt: expect.any(Date),
        grantedScopes: ["read", "write"],
        requestedScopes: ["read", "write"],
        externalAccountId: "acct",
        externalAccountLabel: "Acme",
        allowAutomations: true,
      },
    ]);
    expect(await listConnectionsForUser(db, U2)).toEqual([]);
  });

  test("new_connection_takes_the_provider_automation_default_and_reconnect_keeps_the_choice", async () => {
    const withDefault = providerRow("linear", {
      allowAutomationsDefault: true,
    });
    const deps = storeDeps(db, { providers: async () => withDefault });
    await saveConnection(deps, U1, "linear", tokens());
    expect((await row())?.allow_automations).toBe(true);
    await setAutomationOptIn(db, U1, "linear", false);
    await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessToken: "access-2" }),
    );
    expect((await row())?.allow_automations).toBe(false);
    await saveConnection(storeDeps(db), U2, "linear", tokens());
    expect((await row(U2))?.allow_automations).toBe(false);
  });

  test("a_reconnect_saved_during_an_expired_use_stays_connected", async () => {
    await saveConnection(
      storeDeps(db),
      U1,
      "linear",
      tokens({
        accessExpiresAt: new Date(T0.getTime() - 1000),
        refreshToken: null,
      }),
    );
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const using = tokenForUse(
      storeDeps(db, {
        providers: async (id) => {
          entered.resolve();
          await gate.promise;
          return providerRow(id);
        },
      }),
      U1,
      "linear",
    );
    await entered.promise;
    await saveConnection(
      storeDeps(db),
      U1,
      "linear",
      tokens({ accessToken: "access-2" }),
    );
    gate.resolve();
    expect(await using).toEqual({ ok: false, reason: "reconnect_required" });
    expect(await tokenForUse(storeDeps(db), U1, "linear")).toMatchObject({
      ok: true,
      accessToken: "access-2",
    });
  });

  test("audit_rows_never_contain_tokens", async () => {
    const as = fakeAs((app) =>
      app.post("/token", (c) => c.json({ error: "invalid_grant" }, 400)),
    );
    const deps = storeDeps(db, { fetch: as.fetch });
    await saveConnection(
      deps,
      U1,
      "linear",
      tokens({ accessExpiresAt: new Date(T0.getTime() - 1000) }),
    );
    await tokenForUse(deps, U1, "linear");
    await disconnect(deps, U1, "linear", {
      sub: U1,
      kind: "user",
      via: "self",
    });
    const audit = await db.kysely
      .selectFrom("app.audit_log")
      .selectAll()
      .execute();
    expect(JSON.stringify(audit)).not.toMatch(/access-1|refresh-1/);
    expect(deps.lines.join("\n")).not.toMatch(/access-1|refresh-1/);
  });
});

forEachPostgresPair("upstream store on PostgreSQL", ({ a, b }) => {
  test("parallel_exchanges_refresh_once", async () => {
    await seedProviders(a, testConfig);
    await seedUser(a, U1);
    const as = counter(150);
    const depsA = storeDeps(a, { fetch: as.fetch });
    const depsB = storeDeps(b, { fetch: as.fetch });
    await saveConnection(
      depsA,
      U1,
      "linear",
      tokens({ accessExpiresAt: new Date(T0.getTime() - 1000) }),
    );
    const [x, y] = await Promise.all([
      tokenForUse(depsA, U1, "linear"),
      tokenForUse(depsB, U1, "linear"),
    ]);
    expect(as.count()).toBe(1);
    expect(x).toMatchObject({ ok: true, accessToken: "access-r1" });
    expect(y).toMatchObject({ ok: true, accessToken: "access-r1" });
  }, 30_000);

  test("admin_revoke_during_refresh_revokes_the_refreshed_tokens", async () => {
    await seedProviders(a, testConfig);
    await seedUser(a, U1);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const as = fakeAs((app) => {
      app.post("/token", async (c) => {
        entered.resolve();
        await gate.promise;
        return c.json({
          access_token: "access-r1",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "refresh-r1",
        });
      });
      app.post("/revoke", (c) => c.body(null, 200));
    });
    const linear = providerRow("linear", {
      revokeUrl: "https://as.example.test/revoke",
    });
    const over = { fetch: as.fetch, providers: async () => linear };
    const depsA = storeDeps(a, over);
    const depsB = storeDeps(b, over);
    await saveConnection(depsA, U1, "linear", tokens());

    const refreshing = refreshConnection(depsA, U1, "linear");
    await entered.promise;
    const revoking = disconnect(depsB, U1, "linear", {
      sub: U2,
      kind: "user",
      via: "admin",
    });
    await untilQueuedOrDone(a, "linear", U1, () =>
      as.seen.some((s) => s.url.pathname === "/revoke"),
    );
    gate.resolve();
    await Promise.all([refreshing, revoking]);

    const r = await a.kysely
      .selectFrom("app.upstream_connections")
      .selectAll()
      .where("user_id", "=", U1)
      .executeTakeFirst();
    expect(r).toMatchObject({
      status: "revoked",
      access_token_enc: null,
      access_token_nonce: null,
      refresh_token_enc: null,
      refresh_token_nonce: null,
    });
    const revoked = as.seen
      .filter((s) => s.url.pathname === "/revoke")
      .map((s) => s.form.get("token"));
    expect(revoked).toContain("refresh-r1");
  }, 30_000);

  test("reconnect_during_a_dead_refresh_keeps_the_new_connection", async () => {
    await seedProviders(a, testConfig);
    await seedUser(a, U1);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const as = fakeAs((app) =>
      app.post("/token", async (c) => {
        entered.resolve();
        await gate.promise;
        return c.json({ error: "invalid_grant" }, 400);
      }),
    );
    const depsA = storeDeps(a, { fetch: as.fetch });
    const depsB = storeDeps(b, { fetch: as.fetch });
    await saveConnection(depsA, U1, "linear", tokens());

    const refreshing = refreshConnection(depsA, U1, "linear");
    await entered.promise;
    let saved = false;
    const reconnecting = saveConnection(
      depsB,
      U1,
      "linear",
      tokens({ accessToken: "access-2", refreshToken: "refresh-2" }),
    ).then(() => {
      saved = true;
    });
    await untilQueuedOrDone(a, "linear", U1, () => saved);
    gate.resolve();
    await Promise.all([refreshing, reconnecting]);

    expect(await tokenForUse(depsA, U1, "linear")).toMatchObject({
      ok: true,
      accessToken: "access-2",
    });
  }, 30_000);
});
