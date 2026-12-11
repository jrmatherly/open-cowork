import { migrate, openDatabase, sql, withTx } from "@open-cowork/core";
import {
  dropDatabase,
  freshDatabase,
  testConfig,
} from "@open-cowork/core/testing";
import { describe, expect, test } from "vitest";
import { endAccess } from "../identity/access.js";
import { buildDeps } from "../main.js";
import { lastAuditOf, seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { withModels } from "../testing/models.js";
import { UpstreamUnavailable } from "./errors.js";
import { SEAT_LOCK } from "./llm-keys.js";
import {
  ensureDefaultPlan,
  getDefaultBudget,
  setDefaultBudget,
  setUserBudget,
} from "./plans.js";
import { reconcileOnce } from "./reconcile.js";

const ADMIN = { kind: "user" as const, userId: U2, isAdmin: true };
const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};

forEachServerEngine("model budgets and plans", ({ db, config }) => {
  async function setup(o: { defaults?: boolean } = {}) {
    for (const t of ["app.llm_keys", "app.budgets", "app.users"] as const)
      await db.kysely.deleteFrom(t).execute();
    for (const u of [U1, U2]) await seedUser(db, u);
    const lines: string[] = [];
    const m = withModels(
      makeTestDeps({ db, config }, { log: (l) => lines.push(l) }),
    );
    if (o.defaults !== false) await setDefaultBudget(m.deps, DEF, ADMIN);
    const scope = async (u: string) =>
      (
        await db.kysely
          .selectFrom("app.llm_keys")
          .select("caller_scope")
          .where("user_id", "=", u)
          .where("status", "=", "active")
          .executeTakeFirstOrThrow()
      ).caller_scope ?? "";
    return { ...m, lines, scope };
  }
  const budgetRows = (scope: "org" | "user", subject: string) =>
    db.kysely
      .selectFrom("app.budgets")
      .selectAll()
      .where("scope", "=", scope)
      .where("subject", "=", subject)
      .orderBy("period", "desc")
      .execute();

  test("with no default budget the boot completes and ensureKey answers 503 budget_not_configured", async () => {
    const { deps, lines } = await setup({ defaults: false });
    expect(await ensureDefaultPlan(deps)).toBeNull();
    expect(await ensureDefaultPlan(deps)).toBeNull();
    expect(
      lines.filter((l) => l.includes("budget_defaults_missing")),
    ).toHaveLength(1);
    await expect(deps.models.keys.ensureKey(U1)).rejects.toMatchObject({
      status: 503,
      code: "budget_not_configured",
    });
  });

  test("setDefaultBudget creates the plan and the next ensureKey issues a bound key", async () => {
    const { deps, billing, scope } = await setup({ defaults: false });
    await setDefaultBudget(deps, DEF, ADMIN);
    const [week, day] = await budgetRows("org", config.org.id);
    expect(week).toMatchObject({
      period: "week",
      weekly_reset: "Wed 13:00",
      concurrency: 3,
    });
    expect(day?.period).toBe("day");
    const planId = week?.kb_plan_id ?? "";
    expect(Object.keys(billing.plans)).toEqual([planId]);
    expect(day?.kb_plan_id).toBe(planId);
    expect(await getDefaultBudget(db, config.org.id)).toEqual(DEF);
    await deps.models.keys.ensureKey(U1);
    expect(billing.bindings[await scope(U1)]).toEqual({
      planId,
      concurrency: 3,
    });
    expect((await lastAuditOf(db, "budget.default.set"))?.actorSub).toBe(U2);
  });

  test("the boot completes while the plugin is absent", async () => {
    const { deps, billing, lines } = await setup();
    billing.fail = new UpstreamUnavailable();
    expect(await ensureDefaultPlan(deps)).toBeNull();
    expect(lines.some((l) => l.includes("cpa_unavailable"))).toBe(true);
    await expect(deps.models.keys.ensureKey(U1)).rejects.toMatchObject({
      status: 503,
      code: "upstream_unavailable",
    });
    billing.fail = undefined;
    await reconcileOnce(deps);
    const row = await db.kysely
      .selectFrom("app.llm_keys")
      .select("pushed_at")
      .executeTakeFirstOrThrow();
    expect(row.pushed_at).not.toBeNull();
  });

  test("setUserBudget creates an override plan and rebinds; null returns to the default", async () => {
    const { deps, billing, scope } = await setup();
    const defaultPlan = (await budgetRows("org", config.org.id))[0]?.kb_plan_id;
    await deps.models.keys.ensureKey(U1);
    await setUserBudget(
      deps,
      U1,
      { weeklyUsd: 10, dailyUsd: 5, concurrency: 2 },
      ADMIN,
    );
    const rows = await budgetRows("user", U1);
    expect(rows.map((r) => r.period)).toEqual(["week", "day"]);
    const own = rows[0]?.kb_plan_id ?? "";
    expect(own).not.toBe(defaultPlan);
    expect(billing.bindings[await scope(U1)]).toEqual({
      planId: own,
      concurrency: 2,
    });
    expect((await lastAuditOf(db, "budget.user.set"))?.targetId).toBe(U1);
    await setUserBudget(deps, U1, null, ADMIN);
    expect(await budgetRows("user", U1)).toHaveLength(0);
    expect(billing.bindings[await scope(U1)]).toEqual({
      planId: defaultPlan,
      concurrency: 3,
    });
  });

  test("with no default, resetting a keyed user's override is refused and the key keeps its plan", async () => {
    const { deps, billing, scope } = await setup({ defaults: false });
    await setUserBudget(
      deps,
      U1,
      { weeklyUsd: 10, dailyUsd: 5, concurrency: 2 },
      ADMIN,
    );
    await deps.models.keys.ensureKey(U1);
    const own = (await budgetRows("user", U1))[0]?.kb_plan_id;
    await expect(setUserBudget(deps, U1, null, ADMIN)).rejects.toMatchObject({
      status: 409,
      code: "default_budget_missing",
    });
    expect(await budgetRows("user", U1)).toHaveLength(2);
    expect(billing.bindings[await scope(U1)]).toEqual({
      planId: own,
      concurrency: 2,
    });
  });

  test("with no default, a key still being pushed also blocks the reset", async () => {
    const { deps } = await setup({ defaults: false });
    await setUserBudget(
      deps,
      U1,
      { weeklyUsd: 10, dailyUsd: 5, concurrency: 2 },
      ADMIN,
    );
    await deps.models.keys.ensureKey(U1);
    // As finishPush leaves it mid-push: it has read the override, pushed_at not yet set.
    await db.kysely
      .updateTable("app.llm_keys")
      .set({ pushed_at: null })
      .where("user_id", "=", U1)
      .execute();
    await expect(setUserBudget(deps, U1, null, ADMIN)).rejects.toMatchObject({
      status: 409,
      code: "default_budget_missing",
    });
    expect(await budgetRows("user", U1)).toHaveLength(2);
  });

  test("with no default, resetting an override of a user without a key succeeds", async () => {
    const { deps } = await setup({ defaults: false });
    await setUserBudget(
      deps,
      U1,
      { weeklyUsd: 10, dailyUsd: 5, concurrency: 2 },
      ADMIN,
    );
    await setUserBudget(deps, U1, null, ADMIN);
    expect(await budgetRows("user", U1)).toHaveLength(0);
  });

  test("setDefaultBudget updates the existing plan in place", async () => {
    const { deps, billing, scope } = await setup();
    const first = (await budgetRows("org", config.org.id))[0]?.kb_plan_id;
    await deps.models.keys.ensureKey(U1);
    await setDefaultBudget(
      deps,
      { ...DEF, weeklyUsd: 75, dailyUsd: 30, concurrency: 4 },
      ADMIN,
    );
    expect((await budgetRows("org", config.org.id))[0]?.kb_plan_id).toBe(first);
    expect(billing.planCalls.at(-1)).toMatchObject({ op: "update", id: first });
    expect(Object.keys(billing.plans)).toHaveLength(1);
    expect(billing.bindings[await scope(U1)]).toEqual({
      planId: first,
      concurrency: 4,
    });
  });

  test("an override takes the org weekly_reset, and a changed default re-anchors it", async () => {
    const { deps, billing } = await setup();
    const defaultPlan = (await budgetRows("org", config.org.id))[0]?.kb_plan_id;
    await setUserBudget(
      deps,
      U1,
      { weeklyUsd: 10, dailyUsd: 5, concurrency: 2 },
      ADMIN,
    );
    const own = (await budgetRows("user", U1))[0];
    expect(billing.planCalls.at(-1)).toEqual({
      op: "create",
      id: own?.kb_plan_id,
      weeklyReset: "Wed 13:00",
    });
    expect(own?.weekly_reset).toBe("Wed 13:00");
    const n = billing.planCalls.length;
    await setDefaultBudget(deps, { ...DEF, weeklyReset: "Mon 09:00" }, ADMIN);
    expect(billing.planCalls.slice(n)).toEqual(
      expect.arrayContaining([
        { op: "update", id: defaultPlan, weeklyReset: "Mon 09:00" },
        { op: "update", id: own?.kb_plan_id, weeklyReset: "Mon 09:00" },
      ]),
    );
    expect((await budgetRows("user", U1))[0]?.weekly_reset).toBe("Mon 09:00");
    const m = billing.planCalls.length;
    await setDefaultBudget(deps, { ...DEF, weeklyReset: "Mon 09:00" }, ADMIN);
    expect(
      billing.planCalls.slice(m).filter((c) => c.id === own?.kb_plan_id),
    ).toHaveLength(0);
  });

  test("an accessRevoked handler revokes the key", async () => {
    const { deps, cpa } = await setup();
    await deps.models.keys.ensureKey(U1);
    const key = await deps.models.keys.getActiveKeyPlaintext(U1);
    await endAccess(deps, U1, "removed");
    const row = await db.kysely
      .selectFrom("app.llm_keys")
      .select("status")
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("revoked");
    expect(cpa.keys).not.toContain(key);
  });

  test("buildDeps sets models and registers the key revoke only with config.cpa", () => {
    const withCpa = {
      ...config,
      cpa: { baseUrl: "http://cpa.test", managementKey: "m", d7Decision: null },
    };
    const built = buildDeps(withCpa, db, () => {}, undefined);
    expect(built.models).toBeDefined();
    expect(built.accessRevoked.map((f) => f.name)).toContain(
      "revokeModelKeyOnAccessEnd",
    );
    expect(buildDeps(config, db, () => {}, undefined).models).toBeUndefined();
  });
});

const superUrl = process.env.TEST_PG_URL;
describe.skipIf(!superUrl)("model budgets on PostgreSQL", () => {
  test("with no default, a reset waits for a first key still being inserted, then refuses", async () => {
    const url = await freshDatabase(superUrl ?? "");
    const a = await openDatabase({ url });
    const b = await openDatabase({ url });
    try {
      await migrate(a);
      await seedUser(a, U1);
      const deps = withModels(makeTestDeps({ db: b, config: testConfig })).deps;
      await setUserBudget(
        deps,
        U1,
        { weeklyUsd: 10, dailyUsd: 5, concurrency: 2 },
        ADMIN,
      );
      // ensureKey's insert transaction, held open after the insert: seat lock, key row, not yet committed.
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let inserted = () => {};
      const ready = new Promise<void>((r) => {
        inserted = r;
      });
      const insert = withTx(a, async (trx) => {
        await sql`select pg_advisory_xact_lock(${SEAT_LOCK})`.execute(trx);
        await trx
          .insertInto("app.llm_keys")
          .values({
            user_id: U1,
            prefix: "ocw_k_test",
            sha256: Buffer.alloc(32, 1),
            ciphertext: Buffer.alloc(16),
            nonce: Buffer.alloc(12),
            key_id: "k1",
          })
          .execute();
        inserted();
        await held;
      });
      await ready;
      const reset = setUserBudget(deps, U1, null, ADMIN).then(
        () => "reset",
        (e: { code?: string }) => e.code,
      );
      const early = await Promise.race([
        reset,
        new Promise((r) => setTimeout(() => r("waiting"), 300)),
      ]);
      release();
      await insert;
      expect(early).toBe("waiting");
      expect(await reset).toBe("default_budget_missing");
      expect(
        await a.kysely
          .selectFrom("app.budgets")
          .select("period")
          .where("scope", "=", "user")
          .execute(),
      ).toHaveLength(2);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
      await dropDatabase(superUrl ?? "", url);
    }
  }, 30_000);
});
