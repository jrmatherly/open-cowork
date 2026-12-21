import { randomUUID } from "node:crypto";
import type { Db } from "@open-cowork/core";
import {
  forEachPostgresPair,
  insert,
  testConfig,
} from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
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
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { fakeAs, providerRow, untilQueuedOrDone } from "../testing/upstream.js";
import { createStartTicket } from "./connections-route.js";
import {
  keepAliveOnce,
  revokeUpstreamOnAccessEnd,
  runKeepAlive,
} from "./keepalive.js";
import type { ProviderId } from "./providers.js";
import { seedProviders } from "./providers.js";
import { refreshConnection, saveConnection, storeDepsOf } from "./store.js";

const DAY = 86_400_000;

function tokenEndpoint(answer: "ok" | "dead" = "ok", delayMs = 0) {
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
    app.post("/revoke", (c) => c.body(null, 200));
  });
  return { ...as, count: () => n };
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

  const connect = async (
    userId: string,
    p: ProviderId,
    refreshExpiresAt: Date,
    extra: Record<string, unknown> = {},
  ) => {
    await saveConnection(
      {
        db,
        keyring: config.keyring,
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
  };
  const conn = (userId: string, p: ProviderId) =>
    db.kysely
      .selectFrom("app.upstream_connections")
      .selectAll()
      .where("user_id", "=", userId)
      .where("provider", "=", p)
      .executeTakeFirst();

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

  test("keepalive_purges_inactive_users", async () => {
    const as = tokenEndpoint();
    await connect(U1, "linear", new Date(now.getTime() + 20 * DAY));
    await connect(U2, "linear", new Date(now.getTime() + 20 * DAY));
    await db.kysely
      .updateTable("app.users")
      .set({ status: "disabled" })
      .where("id", "=", U1)
      .execute();
    const r = await runKeepAlive(deps(as.fetch), now);
    expect(r.purged).toBe(1);
    expect(await conn(U1, "linear")).toBeUndefined();
    expect(await conn(U2, "linear")).toBeDefined();
    expect(as.seen.some((s) => s.url.pathname === "/revoke")).toBe(true);
    expect(await lastAuditOf(db, "upstream.disconnected")).toMatchObject({
      actorKind: "system",
      actorSub: null,
      after: { userId: U1, provider: "linear" },
    });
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
    expect(
      buildDeps(withMcp, db, () => {}, undefined).accessRevoked.map(
        (f) => f.name,
      ),
    ).toContain("revokeUpstreamOnAccessEnd");
    expect(
      buildDeps(config, db, () => {}, undefined).accessRevoked.map(
        (f) => f.name,
      ),
    ).not.toContain("revokeUpstreamOnAccessEnd");
  });

  test("access_end_revokes_and_deletes_upstream_rows", async () => {
    const as = tokenEndpoint();
    const d = deps(as.fetch);
    d.accessRevoked.push(revokeUpstreamOnAccessEnd(d));
    expect(d.accessRevoked.at(-1)?.name).toBe("revokeUpstreamOnAccessEnd");
    await connect(U1, "linear", new Date(now.getTime() + 20 * DAY));
    await endAccess(d, U1, "removed");
    expect(await conn(U1, "linear")).toBeUndefined();
    expect(as.seen.some((s) => s.url.pathname === "/revoke")).toBe(true);
  });

  test("access_end_revokes_every_provider_at_once", async () => {
    let arrived = 0;
    const both = Promise.withResolvers<void>();
    const as = fakeAs((app) =>
      app.post("/revoke", async (c) => {
        arrived += 1;
        if (arrived === 2) both.resolve();
        // Neither vendor answers until the other one was asked too.
        await both.promise;
        return c.body(null, 200);
      }),
    );
    await connect(U1, "linear", new Date(now.getTime() + 20 * DAY));
    await connect(U1, "notion", new Date(now.getTime() + 20 * DAY));
    await revokeUpstreamOnAccessEnd(deps(as.fetch))(U1);
    expect(arrived).toBe(2);
    expect(await conn(U1, "linear")).toBeUndefined();
    expect(await conn(U1, "notion")).toBeUndefined();
  });

  test("access_end_names_the_provider_that_failed", async () => {
    const as = fakeAs((app) => app.post("/revoke", (c) => c.body(null, 200)));
    await connect(U1, "linear", new Date(now.getTime() + 20 * DAY));
    await connect(U1, "notion", new Date(now.getTime() + 20 * DAY));
    const lines: string[] = [];
    let failed = false;
    const d = {
      ...deps(as.fetch),
      log: (l: string) => {
        if (!failed && l.includes("upstream.disconnected")) {
          failed = true;
          throw new TypeError("boom");
        }
        lines.push(l);
      },
    };
    await revokeUpstreamOnAccessEnd(d)(U1);
    expect(lines.filter((l) => l.startsWith("error:"))).toEqual([
      expect.stringMatching(
        /^error: upstream access-end (linear|notion) TypeError$/,
      ),
    ]);
    expect(as.seen.filter((s) => s.url.pathname === "/revoke")).toHaveLength(1);
  });
});

forEachPostgresPair("upstream keep-alive on PostgreSQL", ({ a, b }) => {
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
    const purging = revokeUpstreamOnAccessEnd(depsOf(b))(U1);
    await untilQueuedOrDone(a, "linear", U1, () =>
      as.seen.some((s) => s.url.pathname === "/revoke"),
    );
    gate.resolve();
    await Promise.all([refreshing, purging]);

    expect(
      await a.kysely
        .selectFrom("app.upstream_connections")
        .selectAll()
        .where("user_id", "=", U1)
        .executeTakeFirst(),
    ).toBeUndefined();
    expect(
      as.seen
        .filter((s) => s.url.pathname === "/revoke")
        .map((s) => s.form.get("token")),
    ).toContain("r1");
  }, 30_000);
});
