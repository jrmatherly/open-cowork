import { hashToken, parseToken } from "@open-cowork/core";
import { CpaAuthFailed, UpstreamUnavailable } from "./errors.js";
import { openKey } from "./key-material.js";
import { CONCURRENCY_DEFAULT } from "./llm-keys.js";
import { ensurePlans, type ModelsDeps } from "./plans.js";

export type ReconcileResult = {
  readded: number;
  rebound: number;
  removed: number;
  plansRecreated: number;
};

/** The plan and concurrency each user's key should carry: their override, else the default. */
async function desiredBindings(
  deps: ModelsDeps,
): Promise<Map<string, { planId: string; concurrency: number }>> {
  const rows = await deps.db.kysely
    .selectFrom("app.budgets")
    .select(["scope", "subject", "kb_plan_id", "concurrency"])
    .where("period", "=", "week")
    .where("scope", "in", ["org", "user"])
    .execute();
  const def = rows.find(
    (r) => r.scope === "org" && r.subject === deps.config.org.id,
  );
  const out = new Map<string, { planId: string; concurrency: number }>();
  const users = await deps.db.kysely
    .selectFrom("app.llm_keys")
    .select("user_id")
    .where("status", "=", "active")
    .execute();
  for (const { user_id } of users) {
    const own = rows.find((r) => r.scope === "user" && r.subject === user_id);
    const planId = own?.kb_plan_id ?? def?.kb_plan_id;
    if (planId == null) continue;
    out.set(user_id, {
      planId,
      concurrency: own?.concurrency ?? def?.concurrency ?? CONCURRENCY_DEFAULT,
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
  const { cpa, keyring } = keys.options;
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

    for (const row of rows)
      if (row.status === "active" && row.pushed_at === null)
        await keys.finishPush(row.id);

    const inCpa = new Map<string, string>();
    for (const k of await cpa.listKeys()) {
      const raw = parseToken("key", k);
      if (raw !== null) inCpa.set(hashToken(raw).toString("hex"), k);
    }
    const add: string[] = [];
    const remove: string[] = [];
    for (const row of rows) {
      const present = inCpa.get(Buffer.from(row.sha256).toString("hex"));
      if (row.status === "active" && present === undefined)
        add.push(await openKey(row, row.user_id, keyring));
      if (row.status === "revoked" && present !== undefined)
        remove.push(present);
    }
    if (add.length > 0) await cpa.addKeys(add);
    if (remove.length > 0) await cpa.removeKeys(remove);
    r.readded = add.length;
    r.removed = remove.length;
    if (add.length + remove.length > 0)
      await billing.syncKeys(await cpa.listKeys());

    const bound = new Map(
      (await billing.listKeys())
        .filter((k) => k.deleted_at === undefined)
        .map((k) => [k.scope, k] as const),
    );
    const want = await desiredBindings(deps);
    for (const row of rows) {
      const w = want.get(row.user_id);
      if (
        row.status !== "active" ||
        row.caller_scope === null ||
        w === undefined
      )
        continue;
      const has = bound.get(row.caller_scope);
      let changed = false;
      if (has?.plan_id !== w.planId) {
        await billing.bindPlan(row.caller_scope, w.planId);
        changed = true;
      }
      if (has?.concurrency_limit !== w.concurrency) {
        await billing.setConcurrency(row.caller_scope, w.concurrency);
        changed = true;
      }
      if (changed) r.rebound += 1;
    }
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
