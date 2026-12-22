import { randomUUID } from "node:crypto";
import { type Db, sql } from "@open-cowork/core";
import {
  forEachPostgresPair,
  insert,
  testConfig,
} from "@open-cowork/core/testing";
import { beforeEach, expect, test, vi } from "vitest";
import { endAccess } from "../identity/access.js";
import { buildDeps } from "../main.js";
import { mintCliToken } from "../mcp/tokens.js";
import {
  lastAuditOf,
  seedModelKey,
  seedUser,
  U1,
  U2,
  U3,
  U4,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { fakeAs, providerRow, untilQueuedOrDone } from "../testing/upstream.js";
import { createStartTicket } from "./connections-route.js";
import {
  KEEPALIVE_LOCK,
  keepAliveOnce,
  revokeUpstreamOnAccessEnd,
  runKeepAlive,
  startKeepAlive,
} from "./keepalive.js";
import type { ProviderId } from "./providers.js";
import { seedProviders } from "./providers.js";
import {
  refreshConnection,
  revokePending,
  saveConnection,
  storeDepsOf,
} from "./store.js";

const DAY = 86_400_000;

function tokenEndpoint(
  answer: "ok" | "dead" = "ok",
  delayMs = 0,
  revokeStatus: 200 | 503 = 200,
) {
  let n = 0;
  const as = fakeAs((app) => {
    app.post("/token", async (c) => {
      n += 1;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return answer === "dead"
        ? c.json({ error: "invalid_grant" }, 400)
        : c.json({
            access_token: `a${n}`,
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: `r${n}`,
          });
    });
    app.post("/revoke", (c) => c.body(null, revokeStatus));
  });
  return { ...as, count: () => n, revokes: () => revokesOf(as) };
}

/** The tokens the vendor was asked to revoke. */
const revokesOf = (as: ReturnType<typeof fakeAs>) =>
  as.seen
    .filter((s) => s.url.pathname === "/revoke")
    .map((s) => s.form.get("token"));

/** A connection of a month ago, with an access token live for an hour. */
async function connectAt(
  db: Db,
  now: Date,
  userId: string,
  p: ProviderId,
  refreshExpiresAt: Date,
  extra: Record<string, unknown> = {},
) {
  await saveConnection(
    {
      db,
      keyring: testConfig.keyring,
      providers: async () => providerRow(p),
      now: () => new Date(now.getTime() - 30 * DAY),
      log: () => {},
    },
    userId,
    p,
    {
      accessToken: "a0",
      accessExpiresAt: new Date(now.getTime() + 3_600_000),
      refreshToken: "r0",
      refreshExpiresAt,
      scopes: [],
      account: { id: null, label: null },
    },
  );
  await db.kysely
    .updateTable("app.upstream_connections")
    .set({ refresh_expires_at: refreshExpiresAt, ...extra })
    .where("user_id", "=", userId)
    .where("provider", "=", p)
    .execute();
}

/** A log that throws on the first line holding `text`. */
function throwsOnce(text: string) {
  const lines: string[] = [];
  let thrown = false;
  const log = (l: string) => {
    if (!thrown && l.includes(text)) {
      thrown = true;
      throw new TypeError("boom");
    }
    lines.push(l);
  };
  return { lines, log };
}

/** Hides the first table a pass purges, so the pass fails; answers how to bring it back, safe to call twice. */
async function breakThePass(db: Db) {
  await sql`alter table app.mcp_tokens rename to mcp_tokens_hidden`.execute(
    db.kysely,
  );
  return () =>
    sql`alter table if exists app.mcp_tokens_hidden rename to mcp_tokens`.execute(
      db.kysely,
    );
}

/** Linear and Notion as DCR rows with a client, so loadProvider can refresh them. */
async function registerClients(db: Db) {
  const { seal } = await import("@open-cowork/core");
  for (const id of ["linear", "notion"] as ProviderId[]) {
    const s = await seal(
      testConfig.keyring,
      Buffer.from("secret"),
      Buffer.from(`upstream-dcr:${id}`),
    );
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({
        enabled: true,
        dcr_client_id: `${id}-client`,
        dcr_client_secret_enc: s.ciphertext,
        dcr_client_secret_nonce: s.nonce,
        dcr_client_secret_key_id: s.keyId,
        authorize_url: "https://as.example.test/authorize",
        token_url: "https://as.example.test/token",
        revoke_url: "https://as.example.test/revoke",
        issuer: "https://as.example.test",
      })
      .where("id", "=", id)
      .execute();
  }
}

forEachServerEngine("upstream keep-alive", ({ db, config }) => {
  const now = new Date();
  const deps = (
    fetch: typeof globalThis.fetch,
    over: Partial<typeof config> = {},
  ) =>
    makeTestDeps(
      { db, config: { ...config, ...over } },
      { fetch, now: () => now.getTime() },
    );

  const connect = (
    userId: string,
    p: ProviderId,
    refreshExpiresAt: Date,
    extra: Record<string, unknown> = {},
  ) => connectAt(db, now, userId, p, refreshExpiresAt, extra);
  const conn = (userId: string, p: ProviderId) =>
    db.kysely
      .selectFrom("app.upstream_connections")
      .selectAll()
      .where("user_id", "=", userId)
      .where("provider", "=", p)
      .executeTakeFirst();
  const disable = (userId: string) =>
    db.kysely
      .updateTable("app.users")
      .set({ status: "disabled" })
      .where("id", "=", userId)
      .execute();
  const later = new Date(now.getTime() + 20 * DAY);

  beforeEach(async () => {
    for (const t of ["app.upstream_connections", "app.mcp_tokens"] as const)
      await db.kysely.deleteFrom(t).execute();
    await db.kysely.deleteFrom("app.users").execute();
    await db.kysely.deleteFrom("app.upstream_providers").execute();
    await seedProviders(db, config);
    await registerClients(db);
    await seedUser(db, U1);
    await seedModelKey(db, U1);
    await seedUser(db, U2);
    await seedModelKey(db, U2);
  });

  test("keepalive_refreshes_only_rows_within_7_days", async () => {
    const as = tokenEndpoint();
    // Refreshed 19 and 2 days ago on Linear's 25-day window: 6 and 23 days left.
    await connect(U1, "linear", new Date(now.getTime() + 6 * DAY));
    await connect(U2, "linear", new Date(now.getTime() + 23 * DAY));
    const r = await runKeepAlive(deps(as.fetch), now);
    expect(r).toMatchObject({ refreshed: 1, dead: 0 });
    expect(as.count()).toBe(1);
    expect((await conn(U1, "linear"))?.refresh_expires_at?.getTime()).toBe(
      now.getTime() + 25 * DAY,
    );
  });

  test("keepalive_skips_fixed_cap_providers", async () => {
    const as = tokenEndpoint();
    await connect(U1, "notion", new Date(now.getTime() + 3 * DAY));
    expect((await runKeepAlive(deps(as.fetch), now)).refreshed).toBe(0);
    expect(as.count()).toBe(0);
  });

  test("keepalive_marks_dead_and_audits_automation_rows", async () => {
    const as = tokenEndpoint("dead");
    await connect(U1, "linear", new Date(now.getTime() + 2 * DAY), {
      allow_automations: true,
    });
    await connect(U2, "linear", new Date(now.getTime() + 2 * DAY));
    const r = await runKeepAlive(deps(as.fetch), now);
    expect(r.dead).toBe(2);
    expect((await conn(U1, "linear"))?.status).toBe("reconnect_required");
    const audit = await lastAuditOf(db, "upstream.reconnect_required");
    expect(audit?.targetId).toBe(U1);
    const all = await db.kysely
      .selectFrom("app.audit_log")
      .select("target_id")
      .where("action", "=", "upstream.reconnect_required")
      .where("target_id", "=", U2)
      .execute();
    expect(all).toHaveLength(0);
  });

  test("keepalive_marks_a_missed_leaver_then_revokes", async () => {
    const as = tokenEndpoint();
    await connect(U1, "linear", later);
    await connect(U2, "linear", later);
    await disable(U1);
    const r = await keepAliveOnce(deps(as.fetch), now);
    expect(r?.purged).toBe(1);
    expect(await conn(U1, "linear")).toBeUndefined();
    expect((await conn(U2, "linear"))?.status).toBe("connected");
    expect(as.revokes()).toEqual(["r0"]);
    for (const action of ["upstream.revoke_pending", "upstream.disconnected"])
      expect(await lastAuditOf(db, action)).toMatchObject({
        actorKind: "system",
        actorSub: null,
        after: { userId: U1, provider: "linear" },
      });
  });

  test("keepalive_ends_a_member_who_left_the_group", async () => {
    const as = tokenEndpoint();
    await seedUser(db, U3, { groups: [] });
    await connect(U3, "linear", later);
    expect((await keepAliveOnce(deps(as.fetch), now))?.purged).toBe(1);
    expect(as.revokes()).toEqual(["r0"]);
    expect(await conn(U3, "linear")).toBeUndefined();
  });

  test("keepalive_retries_a_pending_revoke", async () => {
    const as = tokenEndpoint();
    const d = deps(as.fetch);
    await connect(U1, "linear", later);
    await disable(U1);
    await revokeUpstreamOnAccessEnd(d)(U1);
    expect((await conn(U1, "linear"))?.status).toBe("revoked");
    await runKeepAlive(d, now);
    expect(as.seen).toEqual([]);
    await keepAliveOnce(d, now);
    expect(as.revokes()).toEqual(["r0"]);
    expect(await conn(U1, "linear")).toBeUndefined();
  });

  test("keepalive_retries_a_member_who_came_back", async () => {
    const as = tokenEndpoint();
    const d = deps(as.fetch);
    await connect(U1, "linear", later);
    await revokeUpstreamOnAccessEnd(d)(U1);
    expect(as.seen).toEqual([]);
    expect(await keepAliveOnce(d, now)).toMatchObject({ purged: 0 });
    expect(as.revokes()).toEqual(["r0"]);
    expect(await conn(U1, "linear")).toBeUndefined();
  });

  test("keepalive_counts_a_leaver_once", async () => {
    const d = deps(tokenEndpoint("ok", 0, 503).fetch);
    await connect(U1, "linear", later);
    await disable(U1);
    expect((await keepAliveOnce(d, now))?.purged).toBe(1);
    expect((await keepAliveOnce(d, now))?.purged).toBe(0);
    expect((await conn(U1, "linear"))?.status).toBe("revoked");
  });

  test("keepalive_survives_one_bad_leaver", async () => {
    const as = tokenEndpoint();
    await seedUser(db, U3);
    await connect(U1, "linear", later);
    await connect(U2, "linear", later);
    await connect(U3, "linear", new Date(now.getTime() + 2 * DAY));
    await disable(U1);
    await disable(U2);
    const { lines, log } = throwsOnce("upstream.revoke_pending");
    const r = await runKeepAlive({ ...deps(as.fetch), log }, now);
    expect(r).toMatchObject({ purged: 1, refreshed: 1 });
    expect(lines.filter((l) => l.startsWith("error:"))).toEqual([
      // The rows come in no fixed order.
      expect.stringMatching(
        new RegExp(
          `^error: upstream access-end linear (${U1}|${U2}) TypeError$`,
        ),
      ),
    ]);
    expect((await conn(U1, "linear"))?.status).toBe("revoked");
    expect((await conn(U2, "linear"))?.status).toBe("revoked");
  });

  test("keepalive_survives_one_connection_it_cannot_open", async () => {
    const as = tokenEndpoint();
    const lines: string[] = [];
    const d = { ...deps(as.fetch), log: (l: string) => lines.push(l) };
    const soon = new Date(now.getTime() + 2 * DAY);
    await seedUser(db, U3, { status: "disabled" });
    await connect(U1, "linear", soon, { key_id: "k99" });
    await connect(U2, "linear", soon);
    await connect(U3, "linear", later);
    await revokeUpstreamOnAccessEnd(d)(U3);
    expect(await keepAliveOnce(d, now)).toMatchObject({
      refreshed: 1,
      dead: 0,
    });
    expect((await conn(U1, "linear"))?.status).toBe("connected");
    expect((await conn(U2, "linear"))?.last_refreshed_at).toEqual(now);
    expect(as.revokes()).toEqual(["r0"]);
    expect(await conn(U3, "linear")).toBeUndefined();
    expect(lines.filter((l) => l.startsWith("error:"))).toEqual([
      `error: upstream keep-alive linear ${U1} DecryptError`,
    ]);
  });

  test("keepalive_keeps_its_result_when_the_revokes_fail", async () => {
    const lines: string[] = [];
    // The pass runs on the held connection; only `revokePending` selects on the pool.
    const kysely = new Proxy(db.kysely, {
      get: (t, key) => {
        if (key === "selectFrom")
          return () => {
            throw new TypeError("db down");
          };
        const v: unknown = Reflect.get(t, key);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const d = {
      ...deps(tokenEndpoint().fetch),
      db: { ...db, kysely },
      log: (l: string) => lines.push(l),
    };
    expect(await keepAliveOnce(d, now)).toMatchObject({ purged: 0 });
    expect(lines).toEqual(["error: upstream revoke-pending TypeError"]);
  });

  test("keepalive_asks_the_vendors_even_after_a_failed_pass", async () => {
    const as = tokenEndpoint();
    const d = deps(as.fetch);
    await connect(U1, "linear", later);
    await revokeUpstreamOnAccessEnd(d)(U1);
    const mend = await breakThePass(db);
    try {
      await expect(keepAliveOnce(d, now)).rejects.toThrow(/mcp_tokens/);
    } finally {
      await mend();
    }
    expect(as.revokes()).toEqual(["r0"]);
    expect(await conn(U1, "linear")).toBeUndefined();
  });

  test("keepalive_purges_dead_tokens_without_upstream", async () => {
    const old = await mintCliToken(db, U1, new Date(now.getTime() - 20 * DAY));
    await db.kysely
      .updateTable("app.mcp_tokens")
      .set({ expires_at: new Date(now.getTime() - 8 * DAY) })
      .where("id", "=", old.tokenId)
      .execute();
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: false })
      .execute();
    const r = await runKeepAlive(
      deps(tokenEndpoint().fetch, { upstream: undefined }),
      now,
    );
    expect(r.tokensPurged).toBe(1);
  });

  test("keepalive_purges_old_retired_artifacts", async () => {
    for (const days of [31, 29]) {
      await insert(db, "app.artifacts", {
        id: randomUUID(),
        owner_id: U1,
        title: `retired ${days}`,
        html: "<p>x</p>",
        revision_id: randomUUID(),
        source: "manual",
        retired_at: new Date(now.getTime() - days * DAY),
      });
    }
    const r = await runKeepAlive(deps(tokenEndpoint().fetch), now);
    expect(r.artifactsPurged).toBe(1);
  });

  test("keepalive_retires_non_member_artifacts", async () => {
    await seedUser(db, U3, { groups: [] });
    for (const owner of [U1, U3]) {
      await insert(db, "app.artifacts", {
        id: randomUUID(),
        owner_id: owner,
        title: "live",
        html: "<p>x</p>",
        revision_id: randomUUID(),
        source: "manual",
      });
    }
    const r = await runKeepAlive(deps(tokenEndpoint().fetch), now);
    expect(r.artifactOwnersRetired).toBe(1);
    const live = await db.kysely
      .selectFrom("app.artifacts")
      .select("owner_id")
      .where("retired_at", "is", null)
      .execute();
    expect(live.map((x) => x.owner_id)).toEqual([U1]);
  });

  test("keepalive_purges_connect_states_a_day_past_expiry", async () => {
    await createStartTicket(
      db,
      U1,
      "linear",
      "https://cowork.example.test/cb",
      new Date(now.getTime() - 2 * DAY),
    );
    await createStartTicket(
      db,
      U1,
      "linear",
      "https://cowork.example.test/cb",
      new Date(now.getTime() - 60_000),
    );
    const r = await runKeepAlive(deps(tokenEndpoint().fetch), now);
    expect(r.statesPurged).toBe(1);
    expect(
      await db.kysely
        .selectFrom("app.upstream_connect_states")
        .selectAll()
        .execute(),
    ).toHaveLength(1);
  });

  test("build_deps_registers_the_access_end_handler", () => {
    const withMcp = {
      ...config,
      mcp: {
        introspection: { clientId: "vmcp-tools", clientSecret: "s" },
        namespace: "mcp",
        policyName: "mcp-policy",
        vmcpName: "tools",
        internalPort: 8081,
      },
    };
    const on = buildDeps(withMcp, db, () => {}, undefined);
    expect(on.accessRevoked.map((f) => f.name)).toContain(
      "revokeUpstreamOnAccessEnd",
    );
    expect(on.revokeVendors).toBeDefined();
    const off = buildDeps(config, db, () => {}, undefined);
    expect(off.accessRevoked.map((f) => f.name)).not.toContain(
      "revokeUpstreamOnAccessEnd",
    );
    expect(off.revokeVendors).toBeUndefined();
  });

  test("access_end_keeps_a_grant_the_vendor_refused", async () => {
    const as = tokenEndpoint("ok", 0, 503);
    const d = deps(as.fetch);
    d.accessRevoked.push(revokeUpstreamOnAccessEnd(d));
    expect(d.accessRevoked.at(-1)?.name).toBe("revokeUpstreamOnAccessEnd");
    await connect(U1, "linear", later);
    await endAccess(d, U1, "removed");
    const marked = await conn(U1, "linear");
    expect(marked?.status).toBe("revoked");
    expect(marked?.access_token_enc).not.toBeNull();
    expect(as.seen).toEqual([]);
    await revokePending(storeDepsOf(d));
    expect(as.revokes()).toEqual(["r0"]);
    expect(await conn(U1, "linear")).toEqual(marked);
  });

  test("access_end_keeps_a_grant_that_needs_reconnecting", async () => {
    const as = tokenEndpoint();
    const d = deps(as.fetch);
    const ways = [
      [U1, () => revokeUpstreamOnAccessEnd(d)(U1)],
      [U2, () => disable(U2).then(() => runKeepAlive(d, now))],
    ] as const;
    for (const [userId, end] of ways) {
      as.seen.length = 0;
      await connect(userId, "linear", later, {
        status: "reconnect_required",
        last_error: "access_expired",
      });
      await end();
      const pending = await conn(userId, "linear");
      expect(pending?.status).toBe("revoked");
      expect(pending?.access_token_enc).not.toBeNull();
      expect(as.seen).toEqual([]);
      await revokePending(storeDepsOf(d));
      expect(as.revokes()).toEqual(["r0"]);
      expect(await conn(userId, "linear")).toBeUndefined();
    }
  });

  test.each([
    ["a good first night", false],
    ["a first night that fails", true],
  ])("start_keepalive_asks_again_the_next_night: %s", async (_name, fails) => {
    const answers = [503, 200] as const;
    const as = fakeAs((app) =>
      app.post("/revoke", (c) => c.body(null, answers[as.seen.length - 1])),
    );
    const lines: string[] = [];
    let clock = Math.floor(now.getTime() / DAY) * DAY;
    const d = {
      ...makeTestDeps({ db, config }, { fetch: as.fetch, now: () => clock }),
      log: (l: string) => lines.push(l),
    };
    await connect(U1, "linear", later);
    await revokeUpstreamOnAccessEnd(d)(U1);
    /** Moves both clocks on and waits for that night's closing line. */
    const night = async (ms: number, line: RegExp) => {
      lines.length = 0;
      clock += ms;
      vi.advanceTimersByTime(ms);
      await vi.waitFor(() =>
        expect(lines).toContainEqual(expect.stringMatching(line)),
      );
    };
    const mend = fails ? await breakThePass(db) : async () => {};
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
      // The pool's own idle timers started before this.
      shouldClearNativeTimers: true,
    });
    const stop = startKeepAlive(d, { hourUtc: 3 });
    try {
      await night(
        3 * 3_600_000,
        fails ? /^error: upstream keep-alive \w+$/ : /^upstream keep-alive: /,
      );
      expect(as.seen).toHaveLength(1);
      expect((await conn(U1, "linear"))?.status).toBe("revoked");
      await mend();
      await night(DAY, /^upstream keep-alive: /);
      expect(as.seen).toHaveLength(2);
      expect(await conn(U1, "linear")).toBeUndefined();
    } finally {
      stop();
      vi.useRealTimers();
      await mend();
    }
  });

  test("access_end_names_the_provider_that_failed", async () => {
    const as = tokenEndpoint();
    await connect(U1, "linear", later);
    await connect(U1, "notion", later);
    const { lines, log } = throwsOnce("upstream.revoke_pending");
    await revokeUpstreamOnAccessEnd({ ...deps(as.fetch), log })(U1);
    expect(lines.filter((l) => l.startsWith("error:"))).toEqual([
      expect.stringMatching(
        new RegExp(
          `^error: upstream access-end (linear|notion) ${U1} TypeError$`,
        ),
      ),
    ]);
    expect((await conn(U1, "linear"))?.status).toBe("revoked");
    expect((await conn(U1, "notion"))?.status).toBe("revoked");
    expect(as.seen).toEqual([]);
  });
});

forEachPostgresPair("upstream keep-alive on PostgreSQL", ({ a, b }) => {
  const connections = () =>
    a.kysely.selectFrom("app.upstream_connections").selectAll().execute();

  test("keepalive_runs_once_across_two_callers", async () => {
    await seedProviders(a, testConfig);
    await registerClients(a);
    await seedUser(a, U1);
    const as = tokenEndpoint("ok", 200);
    const now = new Date();
    await saveConnection(
      {
        db: a,
        keyring: testConfig.keyring,
        providers: async () => providerRow("linear"),
        log: () => {},
      },
      U1,
      "linear",
      {
        accessToken: "a0",
        accessExpiresAt: null,
        refreshToken: "r0",
        refreshExpiresAt: new Date(now.getTime() + DAY),
        scopes: [],
        account: { id: null, label: null },
      },
    );
    const depsOf = (db: Db) =>
      makeTestDeps({ db, config: testConfig }, { fetch: as.fetch });
    const [x, y] = await Promise.all([
      keepAliveOnce(depsOf(a), now),
      keepAliveOnce(depsOf(b), now),
    ]);
    expect([x, y].filter((r) => r === null)).toHaveLength(1);
    expect(as.count()).toBe(1);
  }, 30_000);

  test("keepalive_asks_no_vendor_while_another_replica_holds_the_lock", async () => {
    await seedProviders(a, testConfig);
    await registerClients(a);
    await seedUser(a, U1);
    const as = tokenEndpoint();
    const now = new Date();
    const d = makeTestDeps({ db: a, config: testConfig }, { fetch: as.fetch });
    await connectAt(a, now, U1, "linear", new Date(now.getTime() + 20 * DAY));
    await revokeUpstreamOnAccessEnd(d)(U1);
    await b.kysely.connection().execute(async (other) => {
      await sql`select pg_advisory_lock(${KEEPALIVE_LOCK})`.execute(other);
      expect(await keepAliveOnce(d, now)).toBeNull();
    });
    expect(as.seen).toEqual([]);
    expect(await connections()).toHaveLength(1);
  }, 30_000);

  test("keepalive_asks_five_vendors_at_once", async () => {
    await seedProviders(a, testConfig);
    await registerClients(a);
    const gate = Promise.withResolvers<void>();
    const as = fakeAs((app) =>
      app.post("/revoke", async (c) => {
        await gate.promise;
        return c.body(null, 200);
      }),
    );
    const now = new Date();
    const later = new Date(now.getTime() + 20 * DAY);
    const d = makeTestDeps({ db: a, config: testConfig }, { fetch: as.fetch });
    for (const u of [U1, U2, U3, U4]) {
      await seedUser(a, u, { status: "disabled" });
      await connectAt(a, now, u, "linear", later);
      if (u !== U4) await connectAt(a, now, u, "notion", later);
      await revokeUpstreamOnAccessEnd(d)(u);
    }
    expect(await connections()).toHaveLength(7);
    const pass = keepAliveOnce(d, now);
    try {
      await vi.waitFor(() => expect(as.seen).toHaveLength(5));
      // Time for a sixth to arrive, were there no limit.
      await new Promise((r) => setTimeout(r, 200));
      expect(as.seen).toHaveLength(5);
    } finally {
      gate.resolve();
      await pass;
    }
    expect(as.seen).toHaveLength(7);
    expect(await connections()).toEqual([]);
  }, 30_000);

  test("access_end_during_refresh_revokes_the_refreshed_tokens", async () => {
    await seedProviders(a, testConfig);
    await registerClients(a);
    await seedUser(a, U1);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const as = fakeAs((app) => {
      app.post("/token", async (c) => {
        entered.resolve();
        await gate.promise;
        return c.json({
          access_token: "a1",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "r1",
        });
      });
      app.post("/revoke", (c) => c.body(null, 200));
    });
    const depsOf = (db: Db) =>
      makeTestDeps({ db, config: testConfig }, { fetch: as.fetch });
    const store = storeDepsOf(depsOf(a));
    const now = new Date();
    await saveConnection(store, U1, "linear", {
      accessToken: "a0",
      accessExpiresAt: new Date(now.getTime() + 3_600_000),
      refreshToken: "r0",
      refreshExpiresAt: new Date(now.getTime() + DAY),
      scopes: [],
      account: { id: null, label: null },
    });

    const refreshing = refreshConnection(store, U1, "linear");
    await entered.promise;
    let ended = false;
    const ending = revokeUpstreamOnAccessEnd(depsOf(b))(U1).then(() => {
      ended = true;
    });
    await untilQueuedOrDone(a, "linear", U1, () => ended);
    gate.resolve();
    await Promise.all([refreshing, ending]);
    await revokePending(storeDepsOf(depsOf(b)));

    expect(await connections()).toEqual([]);
    expect(revokesOf(as)).toEqual(["r1"]);
  }, 30_000);
});
