import { type Db, DecryptError, open } from "@open-cowork/core";
import { forEachPostgresPair, testConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test, vi } from "vitest";
import { lastAuditOf, seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { fakeAs, providerRow, untilQueuedOrDone } from "../testing/upstream.js";
import type { TokenSet } from "./adapters.js";
import { type ProviderId, seedProviders } from "./providers.js";
import {
  disconnect,
  endConnection,
  listConnectionsForUser,
  refreshConnection,
  revokePending,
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

const LOCAL = {
  tokenUrl: "https://as.example.test/token",
  revokeUrl: "https://as.example.test/revoke",
};
const NOT_SENT = "provider revoke not confirmed (not sent or no answer)";

type Answer = readonly [status: number, body: unknown];
const PAIR: Answer = [
  200,
  {
    access_token: "access-r1",
    token_type: "bearer",
    // Well past the real clock, which the revoke compares with.
    expires_in: 3600,
    refresh_token: "refresh-r1",
  },
];

const DEAD_GRANT: Answer = [400, { error: "invalid_grant" }];
/** Opens what is stored and cannot seal, so the transaction that saves a rotated pair fails. */
const CANNOT_SEAL = { ...testConfig.keyring, current: "k9" };

/** A vendor that gives each endpoint's answers in turn, then repeats the last. */
function vendor(revoke: Answer[], token: Answer[] = []) {
  const as = fakeAs((app) => {
    for (const [path, answers] of [
      ["/revoke", revoke],
      ["/token", token],
    ] as const)
      app.post(path, () => {
        const [status, body] = (answers.length > 1
          ? answers.shift()
          : answers[0]) ?? [500, null];
        return Response.json(body, { status });
      });
  });
  return { ...as, paths: () => as.seen.map((s) => s.url.pathname) };
}

/** Stores a connection of `userId` whose provider row has `revokeUrl`. */
async function connect(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
  o: Partial<TokenSet> = {},
  revokeUrl: string | null = LOCAL.revokeUrl,
) {
  await saveConnection(deps, userId, p, tokens(o));
  await deps.db.kysely
    .updateTable("app.upstream_providers")
    .set({ revoke_url: revokeUrl })
    .where("id", "=", p)
    .execute();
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
      "linear",
      () => Promise.resolve(new Response("down", { status: 503 })),
      {},
      "upstream: linear refresh failed (503 server_error)",
    ],
    [
      "network error",
      "linear",
      () => Promise.reject(new TypeError("fetch failed")),
      {},
      "upstream: linear refresh failed (network_error)",
    ],
    [
      "no client",
      "linear",
      () => Promise.reject(new Error("must not be called")),
      { client: null },
      "error: upstream linear refresh refused (no_client); check its client id and secret",
    ],
    [
      "invalid_client",
      "linear",
      answers(401, { error: "invalid_client" }),
      {},
      "error: upstream linear refresh refused (401 invalid_client); check its client id and secret",
    ],
    [
      "unfiltered vendor text",
      "linear",
      answers(400, { error: "Bad Token abc123" }),
      {},
      "upstream: linear refresh failed (400 vendor_error)",
    ],
    [
      "github bad client",
      "github",
      answers(200, {
        error: "incorrect_client_credentials",
        error_description:
          "The client_id and/or client_secret passed are incorrect.",
        error_uri: "https://docs.example.test/errors",
      }),
      {},
      "error: upstream github refresh refused (200 incorrect_client_credentials); check its client id and secret",
    ],
    [
      "slack bad client id",
      "slack",
      answers(200, { ok: false, error: "invalid_client_id" }),
      {},
      "error: upstream slack refresh refused (200 invalid_client_id); check its client id and secret",
    ],
    [
      "slack bad client secret",
      "slack",
      answers(200, { ok: false, error: "bad_client_secret" }),
      {},
      "error: upstream slack refresh refused (200 bad_client_secret); check its client id and secret",
    ],
  ] as const)(
    "transient_refresh_is_logged: %s",
    async (_name, p, answer, over, line) => {
      const deps = storeDeps(db, {
        fetch: answer as typeof fetch,
        providers: async () => providerRow(p, over),
      });
      await saveConnection(
        deps,
        U1,
        p,
        tokens({ accessExpiresAt: new Date(T0.getTime() - 1000) }),
      );
      expect(await tokenForUse(deps, U1, p)).toEqual({
        ok: false,
        reason: "transient",
      });
      expect(deps.lines).toEqual([line]);
      expect((await row(U1, p))?.status).toBe("connected");
    },
  );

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
      await disconnect(deps, U1, "linear", {
        sub: U1,
        via: "self",
      });
      expect(deps.lines.filter((l) => l.includes("not confirmed"))).toEqual(
        logged ? ["upstream: linear provider revoke not confirmed (503)"] : [],
      );
    },
  );

  test("disconnect_logs_only_an_unconfirmed_revoke: dead refresh", async () => {
    const as = vendor([], [[400, { error: "invalid_grant" }]]);
    const deps = storeDeps(db, {
      fetch: as.fetch,
      providers: async (id) => providerRow(id, LOCAL),
    });
    await saveConnection(deps, U1, "zoom", tokens({ accessExpiresAt: T0 }));
    await disconnect(deps, U1, "zoom", { sub: U1, via: "self" });
    expect(as.paths()).toEqual(["/token"]);
    expect(deps.lines.filter((l) => l.startsWith("upstream:"))).toEqual([]);
  });

  test("disconnect_logs_a_revoke_it_never_sent", async () => {
    const as = fakeAs(() => {});
    const deps = storeDeps(db, {
      fetch: as.fetch,
      providers: async () => providerRow("zoom", { client: null }),
    });
    await saveConnection(deps, U1, "zoom", tokens());
    await disconnect(deps, U1, "zoom", { sub: U1, via: "self" });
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
    await disconnect(deps, U1, "linear", {
      sub: U1,
      via: "self",
    });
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
    await disconnect(deps, U1, "dropbox", {
      sub: U1,
      via: "self",
    });
    expect(as.seen.map((s) => s.url.pathname)).toEqual(["/token", "/revoke"]);
    expect(as.seen[1]?.headers.get("authorization")).toBe("Bearer fresh");
  });

  test("admin_revoke_sets_revoked_and_clears_tokens", async () => {
    const deps = storeDeps(db, { fetch: fakeAs(() => {}).fetch });
    await saveConnection(deps, U1, "linear", tokens());
    await disconnect(deps, U1, "linear", {
      sub: U2,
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

  /** A leaver's row, marked at T0, and deps whose clock `at` moves. */
  const leaver = async (
    p: ProviderId,
    fetch: typeof globalThis.fetch,
    o: Partial<TokenSet> = {},
    over: Partial<StoreDeps> = {},
  ) => {
    let now = T0;
    const deps = storeDeps(db, {
      fetch,
      providers: async (id) => providerRow(id, LOCAL),
      now: () => now,
      ...over,
    });
    await connect(storeDeps(db), U1, p, o);
    expect(await endConnection(deps, U1, p)).toBe(true);
    const marked = await row(U1, p);
    if (marked === undefined) throw new Error("not marked");
    deps.lines.length = 0;
    const audited = async (action: string) => {
      const a = await lastAuditOf(db, action);
      return a?.targetId === marked.id ? a : undefined;
    };
    /** The log without the audit lines, which are JSON. */
    const logged = () => deps.lines.filter((l) => !l.startsWith("{"));
    const at = (days: number) => {
      now = new Date(T0.getTime() + days * DAY);
    };
    return { deps, marked, audited, logged, at };
  };
  const GIVEN_UP = (p: ProviderId) =>
    `error: upstream ${p} revoke abandoned after 7 days; remove the grant at the vendor`;

  test("end_connection_marks_then_deletes", async () => {
    const as = vendor([]);
    const later = new Date(T0.getTime() + DAY);
    const deps = storeDeps(db, { fetch: as.fetch, now: () => later });
    const audited = async (action: string, id: string | undefined) => {
      const a = await lastAuditOf(db, action);
      expect(a).toMatchObject({
        actorKind: "system",
        actorSub: null,
        targetType: "upstream_connection",
        targetId: id,
        after: { userId: U1, provider: "linear" },
        result: "ok",
      });
    };

    await connect(storeDeps(db), U1, "linear");
    const before = await row();
    expect(await endConnection(deps, U1, "linear")).toBe(true);
    const marked = await row();
    expect(marked).toEqual({
      ...before,
      status: "revoked",
      updated_at: later,
      version: 2,
    });
    expect(marked?.access_token_enc).not.toBeNull();
    await audited("upstream.revoke_pending", before?.id);
    expect(deps.lines).toHaveLength(1);
    expect(await tokenForUse(deps, U1, "linear")).toEqual({
      ok: false,
      reason: "reconnect_required",
    });

    // Already pending.
    expect(await endConnection(deps, U1, "linear")).toBe(false);
    expect(await row()).toEqual(marked);

    // No tokens: an admin revoked it.
    await connect(storeDeps(db), U1, "linear");
    await disconnect(storeDeps(db, { fetch: vendor([]).fetch }), U1, "linear", {
      sub: U2,
      via: "admin",
    });
    expect(await endConnection(deps, U1, "linear")).toBe(true);
    expect(await row()).toBeUndefined();
    await audited("upstream.disconnected", before?.id);

    // Tokens, but the vendor has no revoke address.
    await connect(storeDeps(db), U1, "linear", {}, null);
    const second = await row();
    expect(await endConnection(deps, U1, "linear")).toBe(true);
    expect(await row()).toBeUndefined();
    await audited("upstream.disconnected", second?.id);

    expect(await endConnection(deps, U1, "linear")).toBe(false);
    expect(as.seen).toEqual([]);
  });

  test("end_connection_needs_no_client_secret", async () => {
    const deps = storeDeps(db, {
      providers: () => Promise.reject(new DecryptError()),
    });
    await connect(storeDeps(db), U1, "linear");
    expect(await endConnection(deps, U1, "linear")).toBe(true);
    expect((await row())?.status).toBe("revoked");
    await connect(storeDeps(db), U1, "linear", {}, null);
    expect(await endConnection(deps, U1, "linear")).toBe(true);
    expect(await row()).toBeUndefined();
  });

  test("revoke_pending_deletes_only_after_the_vendor_confirms", async () => {
    const as = vendor([
      [503, null],
      [200, null],
    ]);
    const l = await leaver("linear", as.fetch);
    l.at(1);
    await revokePending(l.deps);
    expect(await row()).toEqual(l.marked);
    expect(l.logged()).toEqual([
      "upstream: linear provider revoke not confirmed (503)",
    ]);
    await revokePending(l.deps);
    expect(await row()).toBeUndefined();
    expect(as.seen.map((s) => s.form.get("token"))).toEqual([
      "refresh-1",
      "refresh-1",
    ]);
    expect(await l.audited("upstream.disconnected")).toMatchObject({
      actorKind: "system",
      result: "ok",
    });
    expect(l.logged()).toHaveLength(1);
    // Nothing is left to ask about.
    await revokePending(l.deps);
    expect(as.seen).toHaveLength(2);
  });

  test("revoke_pending_saves_a_rotated_token", async () => {
    const as = vendor(
      [
        [503, null],
        [200, null],
      ],
      [PAIR],
    );
    const l = await leaver("dropbox", as.fetch, { accessExpiresAt: T0 });
    await db.kysely
      .updateTable("app.upstream_connections")
      .set({ last_error: "refresh_unanswered" })
      .execute();
    l.at(1);
    await revokePending(l.deps);
    const kept = await row(U1, "dropbox");
    if (kept === undefined) throw new Error("no row");
    expect(kept).toMatchObject({
      status: "revoked",
      last_error: null,
      updated_at: l.marked.updated_at,
    });
    const opened = (which: "access" | "refresh") =>
      open(
        testConfig.keyring,
        {
          ciphertext: Buffer.from(kept[`${which}_token_enc`] ?? []),
          nonce: Buffer.from(kept[`${which}_token_nonce`] ?? []),
          keyId: kept.key_id,
        },
        Buffer.from(`upstream:${U1}:dropbox:${which}`),
      ).then(String);
    expect(await opened("access")).toBe("access-r1");
    expect(await opened("refresh")).toBe("refresh-r1");

    await revokePending(l.deps);
    expect(as.paths()).toEqual(["/token", "/revoke", "/revoke"]);
    expect(as.seen[2]?.headers.get("authorization")).toBe("Bearer access-r1");
    expect(await row(U1, "dropbox")).toBeUndefined();
  });

  test("revoke_pending_treats_a_dead_grant_as_done", async () => {
    const as = vendor([], [[400, { error: "invalid_grant" }]]);
    const l = await leaver("zoom", as.fetch, { accessExpiresAt: T0 });
    await revokePending(l.deps);
    expect(as.paths()).toEqual(["/token"]);
    expect(await row(U1, "zoom")).toBeUndefined();
    expect(await l.audited("upstream.disconnected")).toBeDefined();
    expect(l.logged()).toEqual([]);
  });

  test("revoke_pending_treats_a_token_google_no_longer_knows_as_done", async () => {
    const as = vendor([[400, { error: "invalid_token" }]]);
    const l = await leaver("google", as.fetch);
    await revokePending(l.deps);
    expect(as.paths()).toEqual(["/revoke"]);
    expect(await row(U1, "google")).toBeUndefined();
    expect(await l.audited("upstream.disconnected")).toMatchObject({
      result: "ok",
    });
    expect(l.logged()).toEqual([]);
  });

  test("slack_expired_token_is_not_a_confirmed_revoke", async () => {
    const as = vendor(
      [
        [200, { ok: false, error: "token_expired" }],
        [200, { ok: true }],
      ],
      [PAIR],
    );
    // Live by our clock, which the vendor's is ahead of.
    const l = await leaver("slack", as.fetch, {
      accessExpiresAt: new Date(Date.now() + 3_600_000),
    });
    await revokePending(l.deps);
    expect(await row(U1, "slack")).toEqual(l.marked);
    expect(as.paths()).toEqual(["/revoke"]);

    await db.kysely
      .updateTable("app.upstream_connections")
      .set({ access_expires_at: T0 })
      .execute();
    await revokePending(l.deps);
    expect(as.paths()).toEqual(["/revoke", "/token", "/revoke"]);
    expect(as.seen[2]?.headers.get("authorization")).toBe("Bearer access-r1");
    expect(await row(U1, "slack")).toBeUndefined();
    expect(await l.audited("upstream.disconnected")).toBeDefined();
  });

  test("a_lost_rotation_is_not_a_clean_disconnect", async () => {
    const as = vendor([], [PAIR, [400, { error: "invalid_grant" }]]);
    let calls = 0;
    const losesTheFirst = (async (url: string, init?: RequestInit) => {
      const res = await as.fetch(url, init);
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      return res;
    }) as typeof fetch;
    const l = await leaver("zoom", losesTheFirst, { accessExpiresAt: T0 });
    l.at(1);
    await revokePending(l.deps);
    expect(await row(U1, "zoom")).toEqual({
      ...l.marked,
      last_error: "refresh_unanswered",
    });
    await revokePending(l.deps);
    expect(await row(U1, "zoom")).toBeUndefined();
    expect(await l.audited("upstream.revoke_abandoned")).toMatchObject({
      actorKind: "system",
      result: "error",
    });
    expect(await l.audited("upstream.disconnected")).toBeUndefined();
    expect(l.logged()).toEqual([
      `upstream: zoom ${NOT_SENT}`,
      "error: upstream zoom revoke abandoned, its token was lost; remove the grant at the vendor",
    ]);
  });

  test("a_failed_transaction_is_not_a_clean_disconnect", async () => {
    const as = vendor([[503, null]], [PAIR, DEAD_GRANT]);
    const l = await leaver(
      "zoom",
      as.fetch,
      { accessExpiresAt: T0 },
      { keyring: CANNOT_SEAL },
    );
    l.at(1);
    await revokePending(l.deps);
    expect(as.paths()).toEqual(["/token", "/revoke"]);
    expect(await row(U1, "zoom")).toEqual({
      ...l.marked,
      last_error: "refresh_unanswered",
    });
    await revokePending(l.deps);
    expect(await row(U1, "zoom")).toBeUndefined();
    expect(await l.audited("upstream.revoke_abandoned")).toMatchObject({
      result: "error",
    });
    expect(await l.audited("upstream.disconnected")).toBeUndefined();
    expect(l.logged()).toEqual([
      `error: upstream revoke zoom ${U1} Error`,
      "error: upstream zoom revoke abandoned, its token was lost; remove the grant at the vendor",
    ]);
  });

  test("revoke_pending_gives_up_after_seven_days", async () => {
    const as = vendor([[503, null]]);
    const l = await leaver("linear", as.fetch);
    l.at(6);
    await revokePending(l.deps);
    expect(await row()).toEqual(l.marked);
    l.at(8);
    l.deps.lines.length = 0;
    await revokePending(l.deps);
    expect(as.seen).toHaveLength(2);
    expect(await row()).toBeUndefined();
    expect(await l.audited("upstream.revoke_abandoned")).toMatchObject({
      result: "error",
      after: { userId: U1, provider: "linear" },
    });
    expect(l.logged()).toEqual([GIVEN_UP("linear")]);
  });

  test("revoke_pending_confirmed_late_is_a_clean_disconnect", async () => {
    const l = await leaver("linear", vendor([[200, null]]).fetch);
    l.at(8);
    await revokePending(l.deps);
    expect(await row()).toBeUndefined();
    expect(await l.audited("upstream.disconnected")).toBeDefined();
    expect(l.logged()).toEqual([]);
  });

  test.each([
    [
      "client is null",
      {
        providers: async () => providerRow("zoom", { ...LOCAL, client: null }),
      },
      [],
    ],
    [
      "provider fails to load",
      { providers: () => Promise.reject(new DecryptError()) },
      ["upstream: zoom provider revoke skipped (DecryptError)"],
    ],
  ])(
    "revoke_pending_keeps_a_row_without_a_client: %s",
    async (_name, over, why) => {
      const as = vendor([]);
      const l = await leaver("zoom", as.fetch, { accessExpiresAt: T0 }, over);
      l.at(6);
      await revokePending(l.deps);
      expect(await row(U1, "zoom")).toEqual(l.marked);
      expect(l.logged()).toEqual([...why, `upstream: zoom ${NOT_SENT}`]);
      l.at(8);
      l.deps.lines.length = 0;
      await revokePending(l.deps);
      expect(await row(U1, "zoom")).toBeUndefined();
      expect(await l.audited("upstream.revoke_abandoned")).toBeDefined();
      expect(l.logged()).toEqual([...why, GIVEN_UP("zoom")]);
      expect(as.seen).toEqual([]);
    },
  );

  test("revoke_pending_keeps_tokens_it_cannot_open", async () => {
    const as = vendor([]);
    const l = await leaver("linear", as.fetch);
    await db.kysely
      .updateTable("app.upstream_connections")
      .set({ key_id: "k99" })
      .execute();
    await revokePending(l.deps);
    expect(await row()).toEqual({ ...l.marked, key_id: "k99" });
    expect(l.logged()).toEqual([
      expect.stringMatching(/^upstream: linear provider revoke skipped \(/),
      `upstream: linear ${NOT_SENT}`,
    ]);
    expect(as.seen).toEqual([]);
  });

  test("an_admin_revoke_leaves_a_pending_row_alone", async () => {
    const as = vendor([[200, null]]);
    const l = await leaver("linear", as.fetch);
    l.at(1);
    expect(
      await disconnect(l.deps, U1, "linear", {
        sub: U2,
        via: "admin",
      }),
    ).toBe(false);
    expect(as.seen).toEqual([]);
    expect(await row()).toEqual(l.marked);
    expect(await l.audited("upstream.revoked")).toBeUndefined();
    await revokePending(l.deps);
    expect(as.paths()).toEqual(["/revoke"]);
    expect(await row()).toBeUndefined();
  });

  test("a_reconnect_replaces_a_pending_row", async () => {
    const as = vendor([[200, null]]);
    const l = await leaver("linear", as.fetch);
    await saveConnection(
      l.deps,
      U1,
      "linear",
      tokens({ accessToken: "access-2" }),
    );
    await revokePending(l.deps);
    expect((await row())?.status).toBe("connected");
    expect(await tokenForUse(l.deps, U1, "linear")).toMatchObject({
      ok: true,
      accessToken: "access-2",
    });
    expect(as.seen).toEqual([]);
  });

  test("a_reconnect_during_a_pass_is_left_alone", async () => {
    const as = vendor([[200, null]]);
    const l = await leaver(
      "linear",
      as.fetch,
      {},
      {
        // Loaded after the pass has listed its rows and before the row's transaction.
        providers: async (id) => {
          await saveConnection(
            storeDeps(db),
            U1,
            id,
            tokens({ accessToken: "access-2" }),
          );
          return providerRow(id, LOCAL);
        },
      },
    );
    await revokePending(l.deps);
    expect(as.seen).toEqual([]);
    expect((await row())?.status).toBe("connected");
    expect(await tokenForUse(storeDeps(db), U1, "linear")).toMatchObject({
      ok: true,
      accessToken: "access-2",
    });
  });

  test("a_returning_member_starts_from_the_automation_default", async () => {
    const deps = storeDeps(db);
    await connect(deps, U1, "linear");
    await setAutomationOptIn(db, U1, "linear", true);
    expect(await endConnection(deps, U1, "linear")).toBe(true);
    await saveConnection(deps, U1, "linear", tokens());
    expect(await row()).toMatchObject({
      status: "connected",
      allow_automations: false,
    });
  });

  test("one_bad_row_does_not_stop_the_pass", async () => {
    const l = await leaver(
      "linear",
      vendor([[200, null]]).fetch,
      {},
      {
        providers: async (id) => {
          if (id === "notion") throw new DecryptError();
          return providerRow(id, LOCAL);
        },
      },
    );
    for (const [userId, p] of [
      [U1, "notion"],
      [U2, "linear"],
    ] as const) {
      await connect(storeDeps(db), userId, p);
      await endConnection(l.deps, userId, p);
    }
    await revokePending(l.deps);
    expect(l.logged()).toContain(
      "upstream: notion provider revoke skipped (DecryptError)",
    );
    expect((await row(U1, "notion"))?.status).toBe("revoked");
    expect(await row(U1, "linear")).toBeUndefined();
    expect(await row(U2, "linear")).toBeUndefined();
  });

  test("one_failing_row_does_not_stop_the_pass", async () => {
    const as = fakeAs((app) => {
      app.post("/token", (c) => c.json(PAIR[1] as object));
      // Zoom's rotated token is refused, so the pass has to save it.
      app.post("/revoke", async (c) =>
        c.body(
          null,
          (await c.req.parseBody()).token === "access-r1" ? 503 : 200,
        ),
      );
    });
    // Marking the failed row fails too.
    const kysely = new Proxy(db.kysely, {
      get: (t, key) => {
        if (key === "updateTable")
          return () => {
            throw new TypeError("db down");
          };
        const v: unknown = Reflect.get(t, key);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const l = await leaver(
      "zoom",
      as.fetch,
      { accessExpiresAt: T0 },
      { keyring: CANNOT_SEAL, db: { ...db, kysely } },
    );
    // More than are asked at once, so there is a second batch.
    for (const userId of [U1, U2])
      for (const p of ["linear", "notion", "google"] as const) {
        await connect(storeDeps(db), userId, p);
        await endConnection(l.deps, userId, p);
      }
    await revokePending(l.deps);
    expect(l.logged()).toEqual([`error: upstream revoke zoom ${U1} Error`]);
    const left = await db.kysely
      .selectFrom("app.upstream_connections")
      .select(["user_id", "provider"])
      .execute();
    expect(left).toEqual([{ user_id: U1, provider: "zoom" }]);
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
  /** A pending row of U1, and a vendor that holds every revoke until `gate` resolves. */
  const held = async (p: ProviderId) => {
    await seedProviders(a, testConfig);
    await seedUser(a, U1);
    const gate = Promise.withResolvers<void>();
    const as = fakeAs((app) =>
      app.post("/revoke", async (c) => {
        await gate.promise;
        return c.body(null, 200);
      }),
    );
    const depsOf = (db: Db) =>
      storeDeps(db, {
        fetch: as.fetch,
        providers: async (id) => providerRow(id, LOCAL),
      });
    await connect(depsOf(a), U1, p);
    await endConnection(depsOf(a), U1, p);
    const rows = () =>
      a.kysely.selectFrom("app.upstream_connections").selectAll().execute();
    return { gate, as, depsOf, rows };
  };

  test("end_connection_does_not_wait_for_a_vendor", async () => {
    const h = await held("linear");
    const pass = revokePending(h.depsOf(a));
    try {
      await vi.waitFor(() => expect(h.as.seen).toHaveLength(1));
      const ended = endConnection(h.depsOf(b), U1, "linear");
      const slow = new Promise((r) => setTimeout(r, 3_000, "waited"));
      expect(await Promise.race([ended, slow])).toBe(false);
    } finally {
      h.gate.resolve();
      await pass;
    }
    expect(await h.rows()).toEqual([]);
  }, 30_000);

  test("two_passes_revoke_once", async () => {
    const h = await held("linear");
    let done = false;
    const passes = Promise.all([
      revokePending(h.depsOf(a)),
      revokePending(h.depsOf(b)),
    ]).then(() => {
      done = true;
    });
    // One pass asks the vendor while the other queues on the row's lock.
    await untilQueuedOrDone(
      a,
      "linear",
      U1,
      () => done || h.as.seen.length > 1,
    );
    h.gate.resolve();
    await passes;
    expect(h.as.seen).toHaveLength(1);
    expect(await h.rows()).toEqual([]);
  }, 30_000);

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
