import { listAudit } from "@open-cowork/core";
import { forEachPostgresPair, testConfig } from "@open-cowork/core/testing";
import { afterEach, expect, test, vi } from "vitest";
import { stopTurnsOnAccessEnd } from "../agents/turns.js";
import { buildDeps } from "../main.js";
import { migrateAll } from "../migrate-all.js";
import { setDefaultBudget } from "../models/plans.js";
import { testAgents } from "../testing/agents.js";
import {
  createDesktopSessionRow,
  fakePocket,
  groupsOf,
  ISS,
  insertMcpToken,
  lastAudit,
  lastAuditOf,
  liveDesktopSessions,
  liveMcpTokens,
  member,
  pocketUser,
  rowOf,
  seedUser,
  U1,
  U2,
  U3,
  U4,
  U5,
} from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { withModels } from "../testing/models.js";
import { fakeAs } from "../testing/upstream.js";
import { seedProviders } from "../upstream/providers.js";
import { saveConnection, storeDepsOf } from "../upstream/store.js";
import { accessOf } from "./access.js";
import { ensureOrg, recordLogin } from "./login.js";
import { createPocketIdAdmin, PocketIdError } from "./pocket-id.js";
import { startDirectorySync, syncDirectory, syncNow } from "./sync.js";

const bound = (t: object, key: string | symbol): unknown => {
  const v: unknown = Reflect.get(t, key);
  return typeof v === "function" ? v.bind(t) : v;
};

forEachServerEngine("sync", ({ deps, db, config }) => {
  afterEach(() => {
    deps.accessRevoked.length = 0;
  });

  test("failed or implausible sync changes nothing", async () => {
    await recordLogin(deps, member(U1));
    deps.pocketId = {
      ...fakePocket([]),
      listUsers: async () => {
        throw new PocketIdError("timeout");
      },
    };
    expect(await syncDirectory(deps)).toEqual({
      ok: false,
      reason: "fetch_failed",
    });
    expect(await lastAudit(db)).toMatchObject({
      action: "identity.sync",
      actorSub: null,
      actorKind: "system",
      after: { error: "timeout" },
      result: "error",
    });
    deps.pocketId = fakePocket([pocketUser(U1, { groups: ["eng"] })]);
    expect(await syncDirectory(deps)).toEqual({
      ok: false,
      reason: "implausible",
    });
    expect((await accessOf(db, config, U1))?.isMember).toBe(true);
    expect(await lastAudit(db)).toMatchObject({
      action: "identity.sync",
      after: { error: "implausible" },
      result: "error",
    });
  });

  test("disabled in Pocket ID ends access with reason disabled", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    deps.pocketId = fakePocket([
      pocketUser(U1, { disabled: true, groups: ["cowork_users"] }),
      pocketUser(U2, { groups: ["cowork_users", "cowork_admins"] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true, ended: [U1] });
    expect((await rowOf(db, "users", U1))?.status).toBe("disabled");
    expect((await rowOf(db, "users", U2))?.is_admin).toBe(true);
    expect(await lastAuditOf(db, "identity.access_ended")).toMatchObject({
      targetId: U1,
      after: { reason: "disabled" },
    });
    expect(await lastAuditOf(db, "identity.sync")).toMatchObject({
      actorSub: null,
      actorKind: "system",
      after: { ended: 1, skippedNoEmail: 0, keptAbsent: 0 },
      result: "ok",
    });
  });

  test("member without email is skipped, not fatal", async () => {
    await recordLogin(deps, member(U1));
    deps.pocketId = fakePocket([
      pocketUser(U1, { email: null, groups: ["cowork_users"] }),
      pocketUser(U4, { email: null, groups: ["cowork_users"] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true });
    expect(await rowOf(db, "users", U4)).toBeUndefined();
    expect((await rowOf(db, "users", U1))?.email).toBe(`${U1}@x.test`);
    expect(await lastAuditOf(db, "identity.sync")).toMatchObject({
      after: { skippedNoEmail: 1 },
    });
  });

  test("absent from Pocket ID is removed and ends access", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    deps.pocketId = fakePocket([pocketUser(U1, { groups: ["cowork_users"] })]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true, ended: [U2] });
    expect((await rowOf(db, "users", U2))?.status).toBe("removed");
    expect(await lastAuditOf(db, "identity.access_ended")).toMatchObject({
      targetId: U2,
      after: { reason: "removed" },
    });
  });

  test("a user missing from the listing but found by getUser keeps their status", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    await createDesktopSessionRow(db, U1);
    const listed = [pocketUser(U2, { groups: ["cowork_users"] })];
    deps.pocketId = {
      ...fakePocket(listed),
      getUser: async () =>
        pocketUser(U1, { groups: ["cowork_users", "cowork_eng"] }),
    };
    expect(await syncDirectory(deps)).toMatchObject({ ok: true, ended: [] });
    expect(listed.map((u) => u.id)).toEqual([U2]);
    expect((await lastAuditOf(db, "identity.sync"))?.after).toMatchObject({
      keptAbsent: 1,
    });
    expect((await rowOf(db, "users", U1))?.status).toBe("active");
    expect(await liveDesktopSessions(db, U1)).toBe(1);
    // Synced from getUser, so a group only U1 holds is not dropped.
    expect(await groupsOf(db, U1)).toEqual(["cowork_eng", "cowork_users"]);
  });

  test("a getUser timeout keeps the user", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    const lines: string[] = [];
    const d = {
      ...deps,
      log: (l: string) => lines.push(l),
      pocketId: {
        ...fakePocket([pocketUser(U2, { groups: ["cowork_users"] })]),
        getUser: async () => {
          throw new PocketIdError("timeout");
        },
      },
    };
    expect(await syncDirectory(d)).toMatchObject({ ok: true, ended: [] });
    expect((await rowOf(db, "users", U1))?.status).toBe("active");
    expect(lines).toContain(
      "warn: identity.sync kept 1 absent users: 0 still in Pocket ID, 1 lookups failed",
    );
    expect((await lastAuditOf(db, "identity.sync"))?.after).toMatchObject({
      keptAbsent: 1,
    });
  });

  test("a getUser timeout keeps groups only that user holds", async () => {
    const admins = config.pocketId.adminsGroup;
    await recordLogin(deps, member(U1, ["cowork_users", "cowork_eng", admins]));
    await recordLogin(deps, member(U2, ["cowork_users", "cowork_old"]));
    deps.pocketId = {
      ...fakePocket([pocketUser(U2, { groups: ["cowork_users"] })]),
      getUser: async () => {
        throw new PocketIdError("timeout");
      },
    };
    expect(await syncDirectory(deps)).toMatchObject({ ok: true, ended: [] });
    expect((await rowOf(db, "users", U1))?.status).toBe("active");
    const groupNames = await db.kysely
      .selectFrom("app.groups")
      .select("name")
      .execute();
    // A group no unconfirmed user holds is still pruned.
    expect(groupNames.map((g) => g.name)).not.toContain("cowork_old");
    expect(await groupsOf(db, U1)).toEqual(
      ["cowork_users", "cowork_eng", admins].sort(),
    );
    expect((await accessOf(db, config, U1))?.isAdmin).toBe(true);
  });

  test("group renamed in Pocket ID syncs cleanly", async () => {
    await recordLogin(deps, member(U1));
    const g = (name: string) => ({ id: "g-eng", name, friendlyName: name });
    deps.pocketId = fakePocket([
      pocketUser(U1, { groups: ["cowork_users"], extra: [g("eng")] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true });
    deps.pocketId = fakePocket([
      pocketUser(U1, { groups: ["cowork_users"], extra: [g("engineering")] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true });
    expect(await groupsOf(db, U1)).toEqual(["cowork_users", "engineering"]);
  });

  test("a listing stuck on one page fails and changes nothing", async () => {
    await recordLogin(deps, member(U1));
    const groups = await groupsOf(db, U1);
    const stuck = {
      data: [],
      pagination: {
        totalPages: 2,
        totalItems: 4,
        currentPage: 1,
        itemsPerPage: 2,
      },
    };
    deps.pocketId = createPocketIdAdmin({
      issuer: ISS,
      apiKey: "k",
      fetch: async () => Response.json(stuck),
    });
    expect(await syncDirectory(deps)).toEqual({
      ok: false,
      reason: "fetch_failed",
    });
    expect(await lastAudit(db)).toMatchObject({
      action: "identity.sync",
      after: { error: "inconsistent" },
      result: "error",
    });
    expect((await accessOf(db, config, U1))?.isMember).toBe(true);
    expect(await groupsOf(db, U1)).toEqual(groups);
  });

  test("a failed fetch records Pocket's code or the error name", async () => {
    deps.pocketId = {
      ...fakePocket([]),
      listUsers: async () => {
        throw new PocketIdError(401, "not_signed_in");
      },
    };
    await syncDirectory(deps);
    expect(await lastAuditOf(db, "identity.sync")).toMatchObject({
      after: { error: 401, code: "not_signed_in" },
    });
    deps.pocketId = {
      ...fakePocket([]),
      listUsers: async () => {
        throw new TypeError("fetch failed: secret detail");
      },
    };
    await syncDirectory(deps);
    const row = await lastAuditOf(db, "identity.sync");
    expect(row?.after).toEqual({ error: "unknown", name: "TypeError" });
  });

  test("a failing endAccess does not stop the next user", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    await recordLogin(deps, member(U3));
    await createDesktopSessionRow(db, U1);
    await createDesktopSessionRow(db, U2);
    const lines: string[] = [];
    let failedOnce = false;
    const log = (line: string) => {
      if (!failedOnce && line.includes('"identity.access_ended"')) {
        failedOnce = true;
        throw new Error("log down");
      }
      lines.push(line);
    };
    deps.pocketId = fakePocket([pocketUser(U3, { groups: ["cowork_users"] })]);
    expect(await syncDirectory({ ...deps, log })).toMatchObject({
      ok: true,
      ended: [U1, U2],
    });
    expect(await liveDesktopSessions(db, U2)).toBe(0);
    expect(lines).toContain(`error: identity.access_ended ${U1} Error`);
    expect(lines.join("\n")).not.toContain("log down");
  });

  test("a later run revokes what an earlier run missed", async () => {
    // Non-members whose credentials an earlier run failed to revoke.
    await seedUser(db, U5, { status: "disabled" });
    await createDesktopSessionRow(db, U5);
    await seedUser(db, U4, { groups: [] });
    await insertMcpToken(db, U4);
    deps.pocketId = fakePocket([
      pocketUser(U3, { groups: ["cowork_users"] }),
      pocketUser(U4, { groups: ["eng"] }),
      pocketUser(U5, { disabled: true, groups: ["cowork_users"] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true });
    expect(await liveDesktopSessions(db, U5)).toBe(0);
    expect(await liveMcpTokens(db, U4)).toBe(0);
    const ended = await listAudit(db, {
      limit: 10,
      action: "identity.access_ended",
    });
    const reasonOf = (id: string) =>
      ended.find((r) => r.targetId === id)?.after;
    expect(reasonOf(U5)).toEqual({ reason: "disabled" });
    expect(reasonOf(U4)).toEqual({ reason: "not_member" });
  });

  /** U1 with a live model key, about to leave a directory that keeps U2. */
  async function leaverWithKey() {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    const m = withModels(deps);
    await setDefaultBudget(
      m.deps,
      { weeklyUsd: 50, dailyUsd: 20, concurrency: 3, weeklyReset: "Wed 13:00" },
      { kind: "system" },
    );
    await m.models.keys.ensureKey(U1);
    const key = (await m.models.keys.getActiveKeyPlaintext(U1)) ?? "";
    expect(m.cpa.keys).toContain(key);
    deps.pocketId = fakePocket([pocketUser(U2, { groups: ["cowork_users"] })]);
    return { ...m, key, deps: { ...m.deps, pocketId: deps.pocketId } };
  }
  const keyStatuses = async () =>
    (
      await db.kysely
        .selectFrom("app.llm_keys")
        .select("status")
        .where("user_id", "=", U1)
        .execute()
    ).map((r) => r.status);

  test("sync ends a non-member who still holds a live model key", async () => {
    const m = await leaverWithKey();
    // What `revokeModelKeyOnAccessEnd` calls.
    vi.spyOn(m.models.keys, "revoke").mockRejectedValueOnce(new Error("down"));
    const first = await syncDirectory(m.deps);
    expect(first.ok && first.ended).toContain(U1);
    expect(await keyStatuses()).toEqual(["active"]);
    expect(await syncDirectory(m.deps)).toMatchObject({ ended: [U1] });
    expect(await keyStatuses()).toEqual(["revoked"]);
    expect(m.cpa.keys).not.toContain(m.key);
    expect(await syncDirectory(m.deps)).toMatchObject({ ended: [] });
  });

  test("without models a live key row does not end a leaver again", async () => {
    await db.kysely.deleteFrom("app.llm_keys").execute();
    const m = await leaverWithKey();
    deps.accessRevoked.length = 0;
    const off = { ...m.deps, models: undefined };
    const first = await syncDirectory(off);
    expect(first.ok && first.ended).toContain(U1);
    expect(await keyStatuses()).toEqual(["active"]);
    expect(await syncDirectory(off)).toMatchObject({ ended: [] });
  });

  test("sync ends a non-member whose share outlived a failed handler", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    const { deps: on } = testAgents({ db, config, now: deps.now });
    const agent = await db.kysely
      .insertInto("app.personal_agents")
      .values({
        org_id: config.org.id,
        user_id: U2,
        name: "Helper",
        brief: "Help.",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db.kysely
      .insertInto("app.agent_shares")
      .values({ agent_id: agent.id, user_id: U1, role: "collaborator" })
      .execute();
    const pocketId = fakePocket([pocketUser(U2, { groups: ["cowork_users"] })]);
    const live = () =>
      db.kysely
        .selectFrom("app.agent_shares")
        .select("id")
        .where("removed_at", "is", null)
        .execute();
    // The first run ends the access but its agents handler fails.
    const down = async () => {
      throw new Error("db down");
    };
    const first = await syncDirectory({
      ...on,
      pocketId,
      accessRevoked: [down],
    });
    expect(first.ok && first.ended).toContain(U1);
    expect(await live()).toHaveLength(1);
    // Without agents nothing could end the share.
    const off = { ...on, pocketId, agents: undefined };
    expect(await syncDirectory(off)).toMatchObject({ ended: [] });
    const { turns } = on.agents as NonNullable<typeof on.agents>;
    const next = {
      ...on,
      pocketId,
      accessRevoked: [stopTurnsOnAccessEnd(db, turns, deps.now, () => {})],
    };
    expect(await syncDirectory(next)).toMatchObject({ ended: [U1] });
    expect(await live()).toEqual([]);
    expect(await syncDirectory(next)).toMatchObject({ ended: [] });
  });

  test("a failing convergence query still ends the run's own users", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    await createDesktopSessionRow(db, U1);
    const lines: string[] = [];
    const k = deps.db.kysely;
    // Only the convergence query reads "app.users as u".
    const kysely = new Proxy(k, {
      get: (t, key) =>
        key === "selectFrom"
          ? (from: string) => {
              if (from === "app.users as u") throw new TypeError("db down");
              return t.selectFrom(from as "app.users");
            }
          : bound(t, key),
    });
    deps.pocketId = fakePocket([pocketUser(U2, { groups: ["cowork_users"] })]);
    const r = await syncDirectory({
      ...deps,
      db: { ...deps.db, kysely },
      log: (l) => lines.push(l),
    });
    expect(r.ok && r.ended).toContain(U1);
    expect(await liveDesktopSessions(db, U1)).toBe(0);
    expect(lines).toContain("error: identity.sync converge TypeError");
    expect(lines.join("\n")).not.toContain("db down");
  });

  test("overlapping runs are skipped", async () => {
    const before = (await lastAuditOf(db, "identity.sync"))?.seq ?? 0;
    let release!: () => void;
    let calls = 0;
    deps.pocketId = {
      ...fakePocket([]),
      listUsers: () => {
        calls++;
        return new Promise((r) => {
          release = () => r([]);
        });
      },
    };
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const stop = startDirectorySync({
        ...deps,
        config: {
          ...config,
          pocketId: { ...config.pocketId, syncSeconds: 0.01 },
        },
      });
      vi.advanceTimersByTime(9_999);
      expect(calls).toBe(0);
      vi.advanceTimersByTime(1);
      expect(calls).toBe(1);
      vi.advanceTimersByTime(1_000);
      expect(calls).toBe(1);
      release();
      stop();
    } finally {
      vi.useRealTimers();
    }
    // The released run ends as implausible (active members, none in Pocket ID).
    await vi.waitFor(async () => {
      expect((await lastAuditOf(db, "identity.sync"))?.seq).toBeGreaterThan(
        before,
      );
    });
  });
  test("syncNow while the loop runs answers running", async () => {
    let release!: () => void;
    const gate = new Promise<[]>((r) => {
      release = () => r([]);
    });
    deps.pocketId = { ...deps.pocketId, listUsers: () => gate };
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    let stop = () => {};
    try {
      stop = startDirectorySync(deps);
      vi.advanceTimersByTime(10_000);
    } finally {
      vi.useRealTimers();
    }
    expect(await syncNow(deps)).toEqual({ ok: false, reason: "running" });
    release();
    stop();
    // The loop clears the flag once its run and sweep finish.
    await vi.waitFor(async () => {
      expect(await syncNow(deps)).not.toEqual({
        ok: false,
        reason: "running",
      });
    });
  });
});

forEachPostgresPair("sync on PostgreSQL", ({ a }) => {
  test("sync ends every leaver before it asks a vendor", async () => {
    const config = {
      ...testConfig,
      mcp: {
        introspection: { clientId: "vmcp-tools", clientSecret: "s" },
        namespace: "mcp",
        policyName: "mcp-policy",
        vmcpName: "tools",
        internalPort: 8081,
      },
      upstream: { google: { clientId: "google", clientSecret: "s" } },
    };
    await migrateAll(a, config);
    await ensureOrg(a, config.org);
    await seedProviders(a, config);
    for (const u of [U1, U2, U3]) await seedUser(a, u);

    const ended: string[] = [];
    let endedWhenAsked: string[] | undefined;
    const gate = Promise.withResolvers<void>();
    const as = fakeAs((app) =>
      app.post("/revoke", async (c) => {
        endedWhenAsked ??= [...ended];
        await gate.promise;
        return c.body(null, 200);
      }),
    );
    const d = buildDeps(config, a, () => {}, undefined);
    d.fetch = as.fetch;
    d.pocketId = fakePocket([pocketUser(U3, { groups: ["cowork_users"] })]);
    // After the wired handlers, so it records a leaver once they have all run.
    d.accessRevoked.push(async (id) => {
      ended.push(id);
    });
    for (const u of [U1, U2])
      await saveConnection(storeDepsOf(d), u, "google", {
        accessToken: "a0",
        accessExpiresAt: null,
        refreshToken: "r0",
        refreshExpiresAt: null,
        scopes: [],
        account: { id: null, label: null },
      });
    const statuses = async () =>
      (
        await a.kysely
          .selectFrom("app.upstream_connections")
          .select("status")
          .execute()
      ).map((r) => r.status);

    try {
      const slow = new Promise((r) => setTimeout(r, 5_000, "waited"));
      expect(await Promise.race([syncDirectory(d), slow])).toMatchObject({
        ok: true,
        ended: [U1, U2],
      });
      expect(ended).toEqual([U1, U2]);
      await vi.waitFor(() => expect(as.seen).toHaveLength(2));
      expect(endedWhenAsked).toEqual([U1, U2]);
      expect(await syncNow(d)).toMatchObject({ ok: true });
      expect(await statuses()).toEqual(["revoked", "revoked"]);
    } finally {
      gate.resolve();
    }
    // The pass ends before the test closes its pool.
    await vi.waitFor(async () => expect(await statuses()).toEqual([]));
  }, 30_000);
});
