import { hashToken, parseToken } from "@open-cowork/core";
import { CpaAuthFailed, UpstreamUnavailable } from "./errors.js";
import type { KeyRow } from "./key-billing-client.js";
import { callerScope, openKey } from "./key-material.js";
import { CONCURRENCY_DEFAULT, keyLabel } from "./llm-keys.js";
import { ensurePlans, type ModelsDeps } from "./plans.js";

export type ReconcileResult = {
  readded: number;
  rebound: number;
  removed: number;
  plansRecreated: number;
};

type Desired = { planId: string; concurrency: number; label: string };

/** The plan, concurrency and label each user's key should carry: their override, else the default. */
async function desiredBindings(
  deps: ModelsDeps,
): Promise<Map<string, Desired>> {
  const rows = await deps.db.kysely
    .selectFrom("app.budgets")
    .select(["scope", "subject", "kb_plan_id", "concurrency"])
    .where("period", "=", "week")
    .where("scope", "in", ["org", "user"])
    .execute();
  const def = rows.find(
    (r) => r.scope === "org" && r.subject === deps.config.org.id,
  );
  const out = new Map<string, Desired>();
  const users = await deps.db.kysely
    .selectFrom("app.llm_keys")
    .innerJoin("app.users", "app.users.id", "app.llm_keys.user_id")
    .select(["app.llm_keys.user_id", "app.users.email"])
    .where("app.llm_keys.status", "=", "active")
    .execute();
  for (const { user_id, email } of users) {
    const own = rows.find((r) => r.scope === "user" && r.subject === user_id);
    const planId = own?.kb_plan_id ?? def?.kb_plan_id;
    if (planId == null) continue;
    out.set(user_id, {
      planId,
      concurrency: own?.concurrency ?? def?.concurrency ?? CONCURRENCY_DEFAULT,
      label: keyLabel({ id: user_id, email }),
    });
  }
  return out;
}

/**
 * One pass putting CPA and the plugin back in line with `llm_keys` after a
 * re-seed or a failed step. Touches only keys it owns (their hash is in
 * `llm_keys`). A plugin or CPA failure ends the pass with one log line.
 */
export async function reconcileOnce(
  deps: ModelsDeps,
): Promise<ReconcileResult> {
  const r: ReconcileResult = {
    readded: 0,
    rebound: 0,
    removed: 0,
    plansRecreated: 0,
  };
  const { db, models } = deps;
  const { keys, billing } = models;
  const { cpa, keyring, userKeyRoute: route } = keys.options;
  const serviceRoute = keys.options.serviceKeyRoute;
  const unrouted = (k: KeyRow | undefined) =>
    route !== null && !k?.route_bindings?.route_ids?.includes(route);
  /**
   * Binds every CPA key that is not a model key (the owner's own and service keys) to the service route.
   * The plugin learns keys only through a sync, and leaves an unbound key free to use any credential.
   */
  const routeServiceKeys = async (to: string) => {
    const all = await cpa.listKeys();
    const service = all
      .filter((k) => parseToken("key", k) === null)
      .map(callerScope);
    if (service.length === 0) return;
    const read = async () =>
      new Map(
        (await billing.listKeys())
          .filter((k) => k.deleted_at === undefined)
          .map((k) => [k.scope, k] as const),
      );
    let known = await read();
    if (service.some((s) => !known.has(s))) {
      // Re-read: a key pushed since `all` was read must not be synced out.
      await billing.syncKeys(await cpa.listKeys());
      known = await read();
    }
    for (const scope of service) {
      const has = known.get(scope)?.route_bindings;
      if (has?.route_ids?.includes(to)) continue;
      // The owner may have bound other routes or rules to these keys by hand; they stay.
      await billing.bindRoute(scope, to, has).catch((e: unknown) => {
        if (e instanceof CpaAuthFailed) throw e;
        deps.log(`warn: service key ${scope.slice(0, 12)} unrouted`);
      });
    }
  };
  // First and on its own: nothing else in the pass may keep a service key unrestricted.
  if (serviceRoute !== null)
    await routeServiceKeys(serviceRoute).catch((e: unknown) => {
      if (e instanceof CpaAuthFailed)
        deps.log("warn: reconcile: service keys cpa_auth_failed");
      else if (e instanceof UpstreamUnavailable)
        deps.log("warn: reconcile: service keys cpa_unavailable");
      else throw e;
    });
  try {
    r.plansRecreated = (await ensurePlans(deps, { overrides: true })).recreated;
    const rows = await db.kysely
      .selectFrom("app.llm_keys")
      .select([
        "id",
        "user_id",
        "sha256",
        "status",
        "ciphertext",
        "nonce",
        "key_id",
        "caller_scope",
        "pushed_at",
      ])
      .where("status", "in", ["active", "revoked"])
      .execute();

    // One bad row is logged and skipped; only an auth refusal ends the pass.
    const perRow = async (id: string, step: () => Promise<void>) => {
      try {
        await step();
      } catch (e) {
        if (e instanceof CpaAuthFailed) throw e;
        deps.log(
          `error: reconcile row ${id} ${e instanceof Error ? e.name : "unknown"}`,
        );
      }
    };

    for (const row of rows)
      if (row.status === "active" && row.pushed_at === null)
        await perRow(row.id, () => keys.finishPush(row.id, "rotated"));

    const inCpa = new Map<string, string>();
    for (const k of await cpa.listKeys()) {
      const raw = parseToken("key", k);
      if (raw !== null) inCpa.set(hashToken(raw).toString("hex"), k);
    }
    // Unpushed rows belong to finishPush above; the steps below cover pushed rows only.
    const pushed = rows.filter(
      (row) => row.status === "active" && row.pushed_at !== null,
    );
    // Re-added keys by caller scope, checked for a plan once binding is done.
    const readded = new Map<string, string>();
    const remove: string[] = [];
    for (const row of pushed) {
      if (inCpa.has(Buffer.from(row.sha256).toString("hex"))) continue;
      await perRow(row.id, async () => {
        const k = await openKey(row, row.user_id, keyring);
        readded.set(row.caller_scope ?? callerScope(k), k);
      });
    }
    for (const row of rows) {
      const present = inCpa.get(Buffer.from(row.sha256).toString("hex"));
      if (row.status === "revoked" && present !== undefined)
        remove.push(present);
    }
    const add = [...readded.values()];
    if (add.length > 0) await cpa.addKeys(add);
    const readBound = async () =>
      new Map(
        (await billing.listKeys())
          .filter((k) => k.deleted_at === undefined)
          .map((k) => [k.scope, k] as const),
      );
    let bindFailure: unknown = null;
    try {
      if (remove.length > 0) await cpa.removeKeys(remove);
      r.removed = remove.length;
      let bound = await readBound();
      // A plugin that lost its state still has every key in CPA; binding needs the keys synced first.
      const unknownScope = pushed.some(
        (row) => row.caller_scope !== null && !bound.has(row.caller_scope),
      );
      if (add.length + remove.length > 0 || unknownScope) {
        await billing.syncKeys(await cpa.listKeys());
        bound = await readBound();
      }
      const want = await desiredBindings(deps);
      for (const row of pushed) {
        const w = want.get(row.user_id);
        if (row.caller_scope === null || w === undefined) continue;
        const scope = row.caller_scope;
        const has = bound.get(scope);
        const bind =
          has?.plan_id !== w.planId || has?.concurrency_limit !== w.concurrency;
        const reroute = unrouted(has) ? route : null;
        if (!bind && reroute === null && has?.label === w.label) continue;
        await perRow(row.id, async () => {
          // First, so a failed plan bind cannot leave the key live and unrouted.
          if (reroute !== null)
            await billing.bindRoute(scope, reroute).catch(async (e) => {
              // An unrouted key runs on the owner's seats: out of CPA until a later pass re-adds it.
              const live = inCpa.get(Buffer.from(row.sha256).toString("hex"));
              if (live !== undefined) {
                await cpa
                  .removeKeys([live])
                  .then(() => deps.log(`warn: key ${row.id} unrouted, removed`))
                  .catch(() => deps.log("warn: cpa_unrouted_key_left"));
              }
              throw e;
            });
          if (has?.plan_id !== w.planId)
            await billing.bindPlan(scope, w.planId);
          if (has?.concurrency_limit !== w.concurrency)
            await billing.setConcurrency(scope, w.concurrency);
          if (bind) r.rebound += 1;
          if (has?.label !== w.label)
            await billing.setLabel(scope, w.label).catch((e: unknown) => {
              if (e instanceof CpaAuthFailed) throw e;
              deps.log("warn: key label failed");
            });
        });
      }
    } catch (e) {
      bindFailure = e;
    }
    // The plugin leaves an unbound key unlimited, and an unrouted one on the owner's seats: a re-added key with no plan or route goes back out until a later pass.
    if (readded.size > 0) {
      const after = await readBound().catch(() => new Map<string, KeyRow>());
      const unbound = [...readded]
        .filter(
          ([scope]) =>
            after.get(scope)?.plan_id == null || unrouted(after.get(scope)),
        )
        .map(([, k]) => k);
      if (unbound.length > 0) await cpa.removeKeys(unbound);
      r.readded = add.length - unbound.length;
    }
    if (bindFailure !== null) throw bindFailure;
  } catch (e) {
    if (e instanceof CpaAuthFailed)
      deps.log("warn: reconcile: cpa_auth_failed");
    else if (e instanceof UpstreamUnavailable)
      deps.log("warn: reconcile: cpa_unavailable");
    else throw e;
  }
  return r;
}

/** Runs a pass now and then every `intervalMs`; passes never overlap. Returns the stop function. */
export function startReconciler(
  deps: ModelsDeps,
  intervalMs = 300_000,
): () => void {
  let running = false;
  const pass = async () => {
    if (running) return;
    running = true;
    try {
      await reconcileOnce(deps);
    } catch (e) {
      deps.log(`error: reconcile ${e instanceof Error ? e.name : "unknown"}`);
    } finally {
      running = false;
    }
  };
  void pass();
  const timer = setInterval(() => void pass(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
