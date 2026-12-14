import { appendAudit, type Db, sql, type Tx, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import {
  CpaAuthFailed,
  DefaultBudgetMissing,
  UpstreamUnavailable,
} from "./errors.js";
import {
  type Actor,
  auditActor,
  CONCURRENCY_DEFAULT,
  SEAT_LOCK,
} from "./llm-keys.js";
import { WEEKLY_RESET_DEFAULT } from "./plan-schedule.js";

export type ModelsDeps = Pick<ServerDeps, "db" | "config" | "log" | "now"> & {
  models: NonNullable<ServerDeps["models"]>;
};

export type DefaultBudget = {
  weeklyUsd: number;
  dailyUsd: number;
  concurrency: number;
  weeklyReset: string;
};
export type UserBudget = Omit<DefaultBudget, "weeklyReset">;

type Scope = { scope: "org" | "user"; subject: string };

type BudgetRows = {
  week: {
    limit: number;
    concurrency: number | null;
    planId: string | null;
    reset: string | null;
  };
  day: { limit: number } | undefined;
};

async function rowsOf(db: Db | Tx, s: Scope): Promise<BudgetRows | null> {
  const q = "kysely" in db ? db.kysely : db;
  const rows = await q
    .selectFrom("app.budgets")
    .select([
      "period",
      "limit_usd",
      "concurrency",
      "kb_plan_id",
      "weekly_reset",
    ])
    .where("scope", "=", s.scope)
    .where("subject", "=", s.subject)
    .execute();
  const week = rows.find((r) => r.period === "week");
  if (week === undefined) return null;
  const day = rows.find((r) => r.period === "day");
  return {
    week: {
      limit: Number(week.limit_usd),
      concurrency: week.concurrency,
      planId: week.kb_plan_id,
      reset: week.weekly_reset,
    },
    day: day === undefined ? undefined : { limit: Number(day.limit_usd) },
  };
}

const org = (deps: Pick<ModelsDeps, "config">): Scope => ({
  scope: "org",
  subject: deps.config.org.id,
});

/** The rows that set a user's plan: their own budget if they have one, else the org's. */
export async function planRowsOf(
  deps: Pick<ModelsDeps, "db" | "config">,
  userId: string,
): Promise<BudgetRows | null> {
  return (
    (await rowsOf(deps.db, { scope: "user", subject: userId })) ??
    (await rowsOf(deps.db, org(deps)))
  );
}

/** One scope's amounts: a missing day row means the weekly limit, a missing concurrency the default. */
export const amountsOf = (
  week: { limit: number; concurrency: number | null },
  dayLimit: number | undefined,
) => ({
  weeklyUsd: week.limit,
  dailyUsd: dayLimit ?? week.limit,
  concurrency: week.concurrency ?? CONCURRENCY_DEFAULT,
});

export async function getDefaultBudget(
  db: Db,
  orgId: string,
): Promise<DefaultBudget | null> {
  const r = await rowsOf(db, { scope: "org", subject: orgId });
  if (r === null) return null;
  return {
    ...amountsOf(r.week, r.day?.limit),
    weeklyReset: r.week.reset ?? WEEKLY_RESET_DEFAULT,
  };
}

/** Writes both rows of one scope; the week row carries concurrency and the reset. */
async function upsertRows(
  trx: Tx,
  s: Scope,
  b: { weeklyUsd: number; dailyUsd: number; concurrency: number },
  planId: string,
  weeklyReset: string,
): Promise<void> {
  for (const period of ["week", "day"] as const) {
    const week = period === "week";
    const set = {
      limit_usd: String(week ? b.weeklyUsd : b.dailyUsd),
      concurrency: week ? b.concurrency : null,
      kb_plan_id: planId,
      weekly_reset: week ? weeklyReset : null,
      updated_at: new Date(),
    };
    await trx
      .insertInto("app.budgets")
      .values({ ...s, period, ...set })
      .onConflict((oc) =>
        oc.columns(["scope", "subject", "period"]).doUpdateSet(set),
      )
      .execute();
  }
}

async function knownPlanIds(deps: ModelsDeps): Promise<Set<string>> {
  return new Set((await deps.models.billing.listPlans()).map((p) => p.id));
}

/** Pushed active keys: user id → caller scope. */
async function pushedScopes(
  db: Db,
  userIds?: string[],
): Promise<Map<string, string>> {
  let q = db.kysely
    .selectFrom("app.llm_keys")
    .select(["user_id", "caller_scope"])
    .where("status", "=", "active")
    .where("pushed_at", "is not", null);
  if (userIds !== undefined) {
    if (userIds.length === 0) return new Map();
    q = q.where("user_id", "in", userIds);
  }
  const rows = await q.execute();
  return new Map(
    rows.flatMap((r) =>
      r.caller_scope === null ? [] : [[r.user_id, r.caller_scope] as const],
    ),
  );
}

async function overrideUserIds(db: Db): Promise<string[]> {
  const rows = await db.kysely
    .selectFrom("app.budgets")
    .select("subject")
    .where("scope", "=", "user")
    .where("period", "=", "week")
    .execute();
  return rows.map((r) => r.subject);
}

const missingLogged = new WeakSet<object>();

/**
 * The default plan's id, re-created in the plugin when it no longer knows it.
 * Never throws for the plugin: the boot completes and the next pass retries.
 */
export async function ensureDefaultPlan(
  deps: ModelsDeps,
): Promise<string | null> {
  try {
    return (await ensurePlans(deps, { overrides: false })).defaultPlanId;
  } catch (e) {
    if (e instanceof CpaAuthFailed) deps.log("warn: cpa_auth_failed");
    else if (e instanceof UpstreamUnavailable)
      deps.log("warn: cpa_unavailable");
    else throw e;
    return null;
  }
}

/**
 * Re-creates the default plan, and with `overrides` each user's override plan,
 * when its `kb_plan_id` is unset or unknown to the plugin. Plugin errors throw.
 */
export async function ensurePlans(
  deps: ModelsDeps,
  o: { overrides: boolean },
): Promise<{ defaultPlanId: string | null; recreated: number }> {
  const { db, models } = deps;
  const def = await rowsOf(db, org(deps));
  if (def === null) {
    if (!missingLogged.has(models)) {
      missingLogged.add(models);
      deps.log(
        "warn: budget_defaults_missing; no model keys until an admin sets the default budget",
      );
    }
    return { defaultPlanId: null, recreated: 0 };
  }
  missingLogged.delete(models);
  const known = await knownPlanIds(deps);
  let recreated = 0;
  const ensure = async (
    s: Scope,
    r: BudgetRows,
    name: string,
    reset: string,
  ) => {
    if (r.week.planId !== null && known.has(r.week.planId))
      return r.week.planId;
    const id = await models.billing.createPlan({
      name,
      weeklyUsd: r.week.limit,
      dailyUsd: r.day?.limit ?? r.week.limit,
      weeklyReset: reset,
    });
    await db.kysely
      .updateTable("app.budgets")
      .set({ kb_plan_id: id })
      .where("scope", "=", s.scope)
      .where("subject", "=", s.subject)
      .execute();
    recreated += 1;
    return id;
  };
  const defReset = def.week.reset ?? WEEKLY_RESET_DEFAULT;
  const defaultPlanId = await ensure(org(deps), def, "default", defReset);
  if (o.overrides) {
    for (const userId of await overrideUserIds(db)) {
      const s: Scope = { scope: "user", subject: userId };
      const r = await rowsOf(db, s);
      if (r !== null)
        await ensure(s, r, `user-${userId}`, r.week.reset ?? defReset);
    }
  }
  return { defaultPlanId, recreated };
}

export async function setDefaultBudget(
  deps: ModelsDeps,
  b: DefaultBudget,
  actor: Actor,
): Promise<void> {
  const { db, models } = deps;
  const { billing } = models;
  const before = await rowsOf(db, org(deps));
  const known = await knownPlanIds(deps);
  const amounts = {
    weeklyUsd: b.weeklyUsd,
    dailyUsd: b.dailyUsd,
    weeklyReset: b.weeklyReset,
  };
  let planId = before?.week.planId ?? null;
  const replaced = planId === null || !known.has(planId);
  if (planId !== null && !replaced) await billing.updatePlan(planId, amounts);
  else planId = await billing.createPlan({ name: "default", ...amounts });

  // An override follows the org's reset time: new anchors reset its windows too.
  const overrides: { userId: string; rows: BudgetRows }[] = [];
  for (const userId of await overrideUserIds(db)) {
    const rows = await rowsOf(db, { scope: "user", subject: userId });
    if (
      rows === null ||
      rows.week.reset === b.weeklyReset ||
      rows.week.planId === null
    )
      continue;
    await billing.updatePlan(rows.week.planId, {
      weeklyUsd: rows.week.limit,
      dailyUsd: rows.day?.limit ?? rows.week.limit,
      weeklyReset: b.weeklyReset,
    });
    overrides.push({ userId, rows });
  }

  const id = planId;
  const line = await withTx(db, async (trx) => {
    await upsertRows(trx, org(deps), b, id, b.weeklyReset);
    for (const o of overrides) {
      await trx
        .updateTable("app.budgets")
        .set({ weekly_reset: b.weeklyReset })
        .where("scope", "=", "user")
        .where("subject", "=", o.userId)
        .where("period", "=", "week")
        .execute();
    }
    return appendAudit(trx, {
      ...auditActor(actor),
      action: "budget.default.set",
      targetType: "org",
      targetId: deps.config.org.id,
      ...(before !== null && {
        before: {
          weeklyUsd: before.week.limit,
          dailyUsd: before.day?.limit ?? null,
          concurrency: before.week.concurrency,
          weeklyReset: before.week.reset,
        },
      }),
      after: b,
      result: "ok",
    });
  });
  deps.log(line);

  // Keys on the default plan take the new concurrency; a new plan id needs a rebind too.
  const withOverride = new Set(await overrideUserIds(db));
  for (const [userId, scope] of await pushedScopes(db)) {
    if (withOverride.has(userId)) continue;
    if (replaced) await billing.bindPlan(scope, id);
    await billing.setConcurrency(scope, b.concurrency);
  }
}

/** A per-user plan on the org's reset time; `null` returns the user to the default. */
export async function setUserBudget(
  deps: ModelsDeps,
  userId: string,
  b: UserBudget | null,
  actor: Actor,
): Promise<void> {
  const { db, models } = deps;
  const { billing } = models;
  const s: Scope = { scope: "user", subject: userId };
  const before = await rowsOf(db, s);
  const def = await rowsOf(db, org(deps));
  const scope = (await pushedScopes(db, [userId])).get(userId);

  if (b === null) {
    const noDefault = def?.week.planId == null;
    const line = await withTx(db, async (trx) => {
      // ensureKey reads the plan and inserts under this lock: wait for a first key still being created.
      if (noDefault)
        await sql`select pg_advisory_xact_lock(${SEAT_LOCK})`.execute(trx);
      await trx
        .deleteFrom("app.budgets")
        .where("scope", "=", "user")
        .where("subject", "=", userId)
        .execute();
      // With no default to rebind to, a key would stay on the deleted override's plan.
      // Checked after the delete and counting unpushed keys: a push in flight has already read the override.
      if (noDefault) {
        const key = await trx
          .selectFrom("app.llm_keys")
          .select("id")
          .where("user_id", "=", userId)
          .where("status", "=", "active")
          .executeTakeFirst();
        if (key !== undefined) throw new DefaultBudgetMissing();
      }
      return appendAudit(trx, {
        ...auditActor(actor),
        action: "budget.user.set",
        targetType: "user",
        targetId: userId,
        ...(before !== null && {
          before: {
            weeklyUsd: before.week.limit,
            dailyUsd: before.day?.limit ?? null,
          },
        }),
        after: null,
        result: "ok",
      });
    });
    deps.log(line);
    if (scope !== undefined && def?.week.planId != null) {
      await billing.bindPlan(scope, def.week.planId);
      await billing.setConcurrency(
        scope,
        def.week.concurrency ?? CONCURRENCY_DEFAULT,
      );
    }
    return;
  }

  const weeklyReset = def?.week.reset ?? WEEKLY_RESET_DEFAULT;
  const amounts = { weeklyUsd: b.weeklyUsd, dailyUsd: b.dailyUsd, weeklyReset };
  let planId = before?.week.planId ?? null;
  if (planId !== null && (await knownPlanIds(deps)).has(planId))
    await billing.updatePlan(planId, amounts);
  else
    planId = await billing.createPlan({ name: `user-${userId}`, ...amounts });
  const id = planId;
  const line = await withTx(db, async (trx) => {
    await upsertRows(trx, s, b, id, weeklyReset);
    return appendAudit(trx, {
      ...auditActor(actor),
      action: "budget.user.set",
      targetType: "user",
      targetId: userId,
      ...(before !== null && {
        before: {
          weeklyUsd: before.week.limit,
          dailyUsd: before.day?.limit ?? null,
        },
      }),
      after: b,
      result: "ok",
    });
  });
  deps.log(line);
  if (scope !== undefined) {
    await billing.bindPlan(scope, id);
    await billing.setConcurrency(scope, b.concurrency);
  }
}
