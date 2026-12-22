import { testCpaConfig } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { withModels } from "../testing/models.js";
import { CpaAuthFailed, UpstreamUnavailable } from "./errors.js";
import { callerScope } from "./key-material.js";
import { setDefaultBudget, setUserBudget } from "./plans.js";
import { reconcileOnce } from "./reconcile.js";

const SYSTEM = { kind: "system" as const };
const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};

forEachServerEngine("model key reconciler", ({ db, config }) => {
  async function setupWithUsers(
    users: string[],
    userKeyRoute?: string,
    serviceKeyRoute?: string,
  ) {
    for (const t of ["app.llm_keys", "app.budgets", "app.users"] as const)
      await db.kysely.deleteFrom(t).execute();
    for (const u of [U1, U2]) await seedUser(db, u);
    const m = withModels(
      makeTestDeps({
        db,
        config:
          userKeyRoute === undefined && serviceKeyRoute === undefined
            ? config
            : {
                ...config,
                cpa: {
                  ...testCpaConfig,
                  userKeyRoute: userKeyRoute ?? null,
                  serviceKeyRoute: serviceKeyRoute ?? null,
                },
              },
      }),
    );
    await setDefaultBudget(m.deps, DEF, SYSTEM);
    const keys: Record<string, string> = {};
    for (const u of users) {
      await m.models.keys.ensureKey(u);
      keys[u] = (await m.models.keys.getActiveKeyPlaintext(u)) ?? "";
    }
    const scopeOf = async (u: string) =>
      (
        await db.kysely
          .selectFrom("app.llm_keys")
          .select("caller_scope")
          .where("user_id", "=", u)
          .where("status", "=", "active")
          .executeTakeFirstOrThrow()
      ).caller_scope ?? "";
    return { ...m, key: (u: string) => keys[u] ?? "", scopeOf };
  }
  const weekPlan = async (scope: "org" | "user", subject: string) =>
    (
      await db.kysely
        .selectFrom("app.budgets")
        .select("kb_plan_id")
        .where("scope", "=", scope)
        .where("subject", "=", subject)
        .where("period", "=", "week")
        .executeTakeFirstOrThrow()
    ).kb_plan_id;

  test("re-adds missing keys after a re-seed and keeps bindings", async () => {
    const { deps, cpa, billing, key } = await setupWithUsers([U1, U2]);
    const bound = structuredClone(billing.bindings);
    cpa.keys = ["svc-main"]; // a re-seed: CPA loses user keys, the plugin keeps bindings
    const r = await reconcileOnce(deps);
    expect(r).toEqual({
      readded: 2,
      rebound: 0,
      removed: 0,
      plansRecreated: 0,
    });
    expect(cpa.keys).toEqual(
      expect.arrayContaining(["svc-main", key(U1), key(U2)]),
    );
    expect(billing.bindings).toEqual(bound);
  });

  test("recreates the default and override plans when the plugin no longer knows kb_plan_id", async () => {
    const { deps, billing, scopeOf } = await setupWithUsers([]);
    await setUserBudget(
      deps,
      U1,
      { weeklyUsd: 10, dailyUsd: 5, concurrency: 2 },
      SYSTEM,
    );
    for (const u of [U1, U2]) await deps.models.keys.ensureKey(u);
    const oldDefault = await weekPlan("org", config.org.id);
    const oldOwn = await weekPlan("user", U1);
    billing.plans = {};
    const r = await reconcileOnce(deps);
    expect(r.plansRecreated).toBe(2);
    const newDefault = await weekPlan("org", config.org.id);
    const newOwn = await weekPlan("user", U1);
    expect(newDefault).not.toBe(oldDefault);
    expect(newOwn).not.toBe(oldOwn);
    expect(Object.keys(billing.plans).sort()).toEqual(
      [newDefault, newOwn].sort(),
    );
    expect(billing.bindings[await scopeOf(U1)]).toEqual({
      planId: newOwn,
      concurrency: 2,
    });
    expect(billing.bindings[await scopeOf(U2)]).toEqual({
      planId: newDefault,
      concurrency: 3,
    });
    expect(r.rebound).toBe(2);
  });

  test("removes a revoked key that reappeared in CPA", async () => {
    const { deps, cpa, key } = await setupWithUsers([U1]);
    const k = key(U1);
    await deps.models.keys.revoke(U1, SYSTEM);
    cpa.keys.push(k);
    expect((await reconcileOnce(deps)).removed).toBe(1);
    expect(cpa.keys).not.toContain(k);
  });

  test("removes a key that revoke could not open", async () => {
    const { deps, cpa, key } = await setupWithUsers([U1]);
    await db.kysely
      .updateTable("app.llm_keys")
      .set({ key_id: "k99" })
      .execute();
    await deps.models.keys.revoke(U1, SYSTEM);
    expect(cpa.keys).toContain(key(U1));
    expect((await reconcileOnce(deps)).removed).toBe(1);
    expect(cpa.keys).toEqual(["svc-main"]);
  });

  test("never removes keys it does not own", async () => {
    const { deps, cpa } = await setupWithUsers([U1]);
    const foreign = `ocw_k_${"b".repeat(43)}`;
    cpa.keys.push(foreign);
    expect(await reconcileOnce(deps)).toEqual({
      readded: 0,
      rebound: 0,
      removed: 0,
      plansRecreated: 0,
    });
    expect(cpa.keys).toEqual(expect.arrayContaining(["svc-main", foreign]));
  });

  test("ignores plugin key rows with deleted_at", async () => {
    const { deps, billing, scopeOf } = await setupWithUsers([U1]);
    const scope = await scopeOf(U1);
    const planId = billing.bindings[scope]?.planId;
    billing.keyRows = [
      {
        scope,
        in_config: false,
        deleted_at: "2026-12-08T00:00:00Z",
        plan_id: planId,
        concurrency_limit: 3,
        current_concurrency: 0,
        blocked: false,
        unlimited: false,
        windows: [],
      },
    ];
    delete billing.bindings[scope];
    expect((await reconcileOnce(deps)).rebound).toBe(1);
    expect(billing.bindings[scope]).toEqual({ planId, concurrency: 3 });
  });

  test("finishes a row left with pushed_at null", async () => {
    const { deps, cpa } = await setupWithUsers([]);
    cpa.fail = new Error("down");
    await expect(deps.models.keys.ensureKey(U1)).rejects.toThrow();
    cpa.fail = undefined;
    await reconcileOnce(deps);
    const row = await db.kysely
      .selectFrom("app.llm_keys")
      .select("pushed_at")
      .executeTakeFirstOrThrow();
    expect(row.pushed_at).not.toBeNull();
  });

  test("a row whose plan bind still fails is not re-added to CPA unbound", async () => {
    const { deps, cpa, billing } = await setupWithUsers([]);
    billing.bindPlan = async () => {
      throw new UpstreamUnavailable();
    };
    await expect(deps.models.keys.ensureKey(U1)).rejects.toThrow();
    const k = (await deps.models.keys.getActiveKeyPlaintext(U1)) ?? "";
    await reconcileOnce(deps);
    expect(cpa.keys).not.toContain(k);
  });

  test("a re-added key the plugin cannot bind goes back out of CPA", async () => {
    const { deps, cpa, billing, key } = await setupWithUsers([U1]);
    cpa.keys = ["svc-main"];
    billing.bindings = {};
    billing.bindPlan = async () => {
      throw new UpstreamUnavailable();
    };
    const r = await reconcileOnce(deps);
    expect(cpa.keys).not.toContain(key(U1));
    expect(r.readded).toBe(0);
  });

  test("one row that cannot be opened does not stop the others being re-added", async () => {
    const { deps, cpa, key } = await setupWithUsers([U1, U2]);
    await db.kysely
      .updateTable("app.llm_keys")
      .set({ ciphertext: Buffer.from("not a sealed key") })
      .where("user_id", "=", U1)
      .execute();
    const lines: string[] = [];
    cpa.keys = ["svc-main"];
    const r = await reconcileOnce({ ...deps, log: (l) => lines.push(l) });
    expect(r.readded).toBe(1);
    expect(cpa.keys).toContain(key(U2));
    expect(lines.some((l) => l.startsWith("error: reconcile row"))).toBe(true);
  });

  test("the reconciler labels an unlabelled live key", async () => {
    const { deps, billing, scopeOf } = await setupWithUsers([U1]);
    const scope = await scopeOf(U1);
    billing.labels = {};
    const labelled: string[] = [];
    const setLabel = billing.setLabel;
    billing.setLabel = async (s, l) => {
      labelled.push(s);
      await setLabel(s, l);
    };
    expect((await reconcileOnce(deps)).rebound).toBe(0);
    expect(billing.labels[scope]).toBe(`${U1}@x.test`);
    expect(labelled).toEqual([scope]);
    await reconcileOnce(deps);
    expect(labelled).toEqual([scope]);
  });

  test("a failed label is a warning, not a row error", async () => {
    const { deps, billing } = await setupWithUsers([U1]);
    billing.labels = {};
    billing.setLabel = async () => {
      throw new UpstreamUnavailable();
    };
    const lines: string[] = [];
    await reconcileOnce({ ...deps, log: (l) => lines.push(l) });
    expect(lines).toEqual(["warn: key label failed"]);
  });

  test("a key landed after a failed rotate emits key-changed rotated", async () => {
    const { deps, cpa, models } = await setupWithUsers([U1]);
    const add = cpa.addKeys.bind(cpa);
    cpa.addKeys = async () => {
      throw new UpstreamUnavailable();
    };
    await expect(
      models.keys.rotate(U1, { kind: "user", userId: U2, isAdmin: true }),
    ).rejects.toMatchObject({ status: 503 });
    cpa.addKeys = add;
    const changed: unknown[] = [];
    models.events.on("key-changed", (p) => changed.push(p));
    await reconcileOnce(deps);
    expect(cpa.keys).toContain(await models.keys.getActiveKeyPlaintext(U1));
    expect(changed).toEqual([{ userId: U1, reason: "rotated" }]);
    await reconcileOnce(deps);
    expect(changed).toHaveLength(1);
  });

  test("a plugin that lost its state gets a sync before the keys are bound again", async () => {
    const { deps, billing } = await setupWithUsers([U1, U2]);
    const syncs = billing.synced.length;
    billing.bindings = {};
    const r = await reconcileOnce(deps);
    expect(billing.synced.length).toBe(syncs + 1);
    expect(r.rebound).toBe(2);
  });

  test("with no user key route the reconciler makes no routes call", async () => {
    const { deps, cpa, billing } = await setupWithUsers([U1, U2]);
    cpa.keys = ["svc-main"];
    billing.bindings = {};
    await reconcileOnce(deps);
    expect(billing.routed).toEqual([]);
  });

  test("the reconciler routes a live key that lacks the user key route and leaves a routed one alone", async () => {
    const { deps, billing, scopeOf } = await setupWithUsers([U1, U2], "r-api");
    billing.routed = [];
    delete billing.routes[await scopeOf(U2)];
    await reconcileOnce(deps);
    expect(billing.routed).toEqual([
      { scope: await scopeOf(U2), routeId: "r-api" },
    ]);
    await reconcileOnce(deps);
    expect(billing.routed).toHaveLength(1);
  });

  test("a re-added key the plugin cannot route goes back out of CPA", async () => {
    const { deps, cpa, billing, key } = await setupWithUsers([U1], "r-api");
    cpa.keys = ["svc-main"];
    billing.routes = {};
    billing.bindRoute = async () => {
      throw new UpstreamUnavailable();
    };
    const r = await reconcileOnce(deps);
    expect(cpa.keys).not.toContain(key(U1));
    expect(r.readded).toBe(0);
  });

  test("a live key whose route bind fails goes out of CPA", async () => {
    const { deps, cpa, billing, key, scopeOf } = await setupWithUsers(
      [U1, U2],
      "r-api",
    );
    delete billing.routes[await scopeOf(U2)];
    billing.bindRoute = async () => {
      throw new UpstreamUnavailable();
    };
    const lines: string[] = [];
    await reconcileOnce({ ...deps, log: (l) => lines.push(l) });
    expect(cpa.keys).toContain(key(U1));
    expect(cpa.keys).not.toContain(key(U2));
    expect(lines.some((l) => /unrouted, removed$/.test(l))).toBe(true);
  });

  test("a key pulled for a failed route bind comes back routed on a later pass", async () => {
    const { deps, cpa, billing, key, scopeOf } = await setupWithUsers(
      [U1],
      "r-api",
    );
    delete billing.routes[await scopeOf(U1)];
    const bindRoute = billing.bindRoute;
    billing.bindRoute = async () => {
      throw new UpstreamUnavailable();
    };
    await reconcileOnce(deps);
    expect(cpa.keys).not.toContain(key(U1));
    billing.bindRoute = bindRoute;
    await reconcileOnce(deps);
    expect(cpa.keys).toContain(key(U1));
    expect(billing.routes[await scopeOf(U1)]).toEqual(["r-api"]);
  });

  test("a failed plan bind still routes the key first", async () => {
    const { deps, billing, scopeOf } = await setupWithUsers([U1], "r-api");
    const scope = await scopeOf(U1);
    delete billing.routes[scope];
    delete billing.bindings[scope];
    billing.bindPlan = async () => {
      throw new UpstreamUnavailable();
    };
    await reconcileOnce(deps);
    expect(billing.routes[scope]).toEqual(["r-api"]);
  });

  test("with no service key route a service key gets no routes call", async () => {
    const { deps, cpa, billing } = await setupWithUsers([U1]);
    cpa.keys.push("svc-claude-code");
    await reconcileOnce(deps);
    expect(billing.routed).toEqual([]);
  });

  test("a service key the plugin has not seen is synced and bound to the service route", async () => {
    const { deps, cpa, billing, scopeOf } = await setupWithUsers(
      [U1],
      undefined,
      "r-deny",
    );
    cpa.keys.push("svc-claude-code");
    await reconcileOnce(deps);
    expect(billing.synced.at(-1)).toContain("svc-claude-code");
    expect(billing.routed).toEqual(
      ["svc-main", "svc-claude-code"].map((k) => ({
        scope: callerScope(k),
        routeId: "r-deny",
      })),
    );
    expect(billing.routes[await scopeOf(U1)]).toBeUndefined();
    await reconcileOnce(deps);
    expect(billing.routed).toHaveLength(2);
  });

  test("a failed service bind is logged and the pass goes on", async () => {
    const { deps, cpa, billing } = await setupWithUsers(
      [U1],
      "r-api",
      "r-deny",
    );
    cpa.keys.push("svc-claude-code");
    const bindRoute = billing.bindRoute;
    billing.bindRoute = async (scope, routeId) => {
      if (routeId === "r-deny") throw new UpstreamUnavailable();
      return bindRoute(scope, routeId);
    };
    const lines: string[] = [];
    await reconcileOnce({ ...deps, log: (l) => lines.push(l) });
    const svc = callerScope("svc-claude-code").slice(0, 12);
    expect(lines).toContain(`warn: service key ${svc} unrouted`);
    expect(cpa.keys).toContain("svc-claude-code");
  });

  test("the service route is added beside a service key's own routes and rules", async () => {
    const { deps, billing } = await setupWithUsers([U1], undefined, "r-deny");
    const scope = callerScope("svc-main");
    billing.routes[scope] = ["cheap"];
    billing.rules[scope] = { denied_models: ["opus"] };
    await reconcileOnce(deps);
    expect(billing.routes[scope]).toEqual(["cheap", "r-deny"]);
    expect(billing.rules[scope]).toEqual({ denied_models: ["opus"] });
  });

  test("a known service key that lacks the route is bound without a sync", async () => {
    const { deps, billing } = await setupWithUsers([U1], undefined, "r-deny");
    billing.routes[callerScope("svc-main")] = [];
    const syncs = billing.synced.length;
    await reconcileOnce(deps);
    expect(billing.synced.length).toBe(syncs);
    expect(billing.routes[callerScope("svc-main")]).toEqual(["r-deny"]);
  });

  test("service keys are routed even when the rest of the pass fails", async () => {
    const { deps, cpa, billing } = await setupWithUsers(
      [U1],
      undefined,
      "r-deny",
    );
    cpa.keys.push("svc-claude-code");
    const listPlans = billing.listPlans;
    billing.listPlans = async () => {
      throw new UpstreamUnavailable();
    };
    await reconcileOnce(deps);
    billing.listPlans = listPlans;
    expect(billing.routes[callerScope("svc-claude-code")]).toEqual(["r-deny"]);
  });

  test("a refused management key on a service bind is logged as an auth failure", async () => {
    const { deps, billing } = await setupWithUsers([U1], undefined, "r-deny");
    billing.bindRoute = async () => {
      throw new CpaAuthFailed();
    };
    const lines: string[] = [];
    await reconcileOnce({ ...deps, log: (l) => lines.push(l) });
    expect(lines).toContain("warn: reconcile: service keys cpa_auth_failed");
  });

  test("a revoked model key still in CPA never gets the service route", async () => {
    const { deps, cpa, billing, key } = await setupWithUsers(
      [U1],
      undefined,
      "r-deny",
    );
    const k = key(U1);
    await deps.db.kysely
      .updateTable("app.llm_keys")
      .set({ status: "revoked" })
      .execute();
    cpa.removeKeys = async () => {};
    await reconcileOnce(deps);
    expect(cpa.keys).toContain(k);
    expect(billing.routed.map((r) => r.scope)).not.toContain(callerScope(k));
  });
});
