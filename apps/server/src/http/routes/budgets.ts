import type {
  GatewayUsageBucket,
  GatewayUsageStatus,
} from "@open-cowork/contract";
import { sql } from "@open-cowork/core";
import { Hono } from "hono";
import { z } from "zod";
import { emailsOf } from "../../admin/emails.js";
import type { AppEnv, ServerDeps } from "../../deps.js";
import type { KeyRow } from "../../models/key-billing-client.js";
import { keyPreview } from "../../models/key-material.js";
import { CONCURRENCY_DEFAULT } from "../../models/llm-keys.js";
import {
  WEEKLY_RESET_DEFAULT,
  WEEKLY_RESET_PATTERN,
} from "../../models/plan-schedule.js";
import {
  getDefaultBudget,
  type ModelsDeps,
  planRowsOf,
  setDefaultBudget,
  setUserBudget,
} from "../../models/plans.js";
import { HttpError, readBody } from "../errors.js";
import { type Principal, requireAdmin, requireUser } from "../principal.js";

export type BudgetStatus = {
  weekly: { usedPercent: number; resetsAt: string | null };
  daily: { usedPercent: number; resetsAt: string | null };
  concurrency: { limit: number; inUse: number };
  blocked: boolean;
};

const WEEK_S = 604_800;
const DAY_S = 86_400;
const MAX_USAGE_DAYS = 92;

// `budgets.limit_usd` is numeric(12,2): a third decimal would be rounded silently.
const amount = z
  .number()
  .positive()
  .max(9_999_999_999.99)
  .refine(
    (v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-9,
    "at most two decimals",
  );
const concurrency = z.number().int().min(1).max(8);
const dailyWithinWeekly = (b: { weeklyUsd: number; dailyUsd: number }) =>
  b.dailyUsd <= b.weeklyUsd;

const DefaultBody = z
  .object({
    weeklyUsd: amount,
    dailyUsd: amount,
    concurrency: concurrency.default(CONCURRENCY_DEFAULT),
    weeklyReset: z
      .string()
      .regex(WEEKLY_RESET_PATTERN)
      .default(WEEKLY_RESET_DEFAULT),
  })
  .refine(dailyWithinWeekly, {
    path: ["dailyUsd"],
    message: "daily above weekly",
  });

const UserBody = z
  .object({
    weeklyUsd: amount,
    dailyUsd: amount,
    concurrency: concurrency.default(CONCURRENCY_DEFAULT),
  })
  .refine(dailyWithinWeekly, {
    path: ["dailyUsd"],
    message: "daily above weekly",
  })
  .nullable();

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function windowStatus(
  row: KeyRow,
  periodSeconds: number,
): BudgetStatus["weekly"] {
  const w = row.windows.find((x) => x.period_seconds === periodSeconds);
  const spend = w?.dimensions.find((d) => d.metric === "amount");
  return { usedPercent: spend?.used_percent ?? 0, resetsAt: w?.end_at ?? null };
}

/** The plugin's view of one key; a key it does not list yet has spent nothing. */
function statusOf(row: KeyRow | undefined, limit: number): BudgetStatus {
  if (row === undefined) {
    return {
      weekly: { usedPercent: 0, resetsAt: null },
      daily: { usedPercent: 0, resetsAt: null },
      concurrency: { limit, inUse: 0 },
      blocked: false,
    };
  }
  return {
    weekly: windowStatus(row, WEEK_S),
    daily: windowStatus(row, DAY_S),
    concurrency: {
      limit: row.concurrency_limit,
      inUse: row.current_concurrency,
    },
    blocked: row.blocked,
  };
}

function modelsOf(deps: ServerDeps): ModelsDeps {
  const { models } = deps;
  if (models === undefined) throw new HttpError(503, "models_not_configured");
  return { ...deps, models };
}

async function pluginRows(d: ModelsDeps): Promise<Map<string, KeyRow>> {
  const rows = await d.models.billing.listKeys();
  return new Map(
    rows.filter((r) => r.deleted_at === undefined).map((r) => [r.scope, r]),
  );
}

const actorOf = (p: Principal) => ({
  kind: "user" as const,
  userId: p.userId,
  isAdmin: p.isAdmin,
});

type Period = "day" | "week";
const PERIOD_S: Record<Period, number> = { day: DAY_S, week: WEEK_S };
const PERIOD_OF: Record<number, Period | undefined> = {
  [DAY_S]: "day",
  [WEEK_S]: "week",
};
const micro = (usd: number) => Math.round(usd * 1e6);

type UsageInput = { orgId: string; memberId: string; now: Date } & (
  | { row: KeyRow }
  | { plans: { period: Period; limitUsd: number }[] }
);

// The client's z.iso.datetime() refuses offsets such as +00:00, so always send Z. A window not
// started, or already ended, resets one period from now: the client refetches at resetAt, at
// least every second, so a past resetAt would poll every second.
function resetAtOf(endAt: string | undefined, period: Period, now: Date) {
  const end = endAt === undefined ? Number.NaN : Date.parse(endAt);
  return new Date(
    Number.isNaN(end) || end <= now.getTime()
      ? now.getTime() + PERIOD_S[period] * 1000
      : end,
  ).toISOString();
}

/** The desktop's Usage page status: our plan windows as its day and week buckets, in integer micro-USD. */
export function gatewayUsageOf(input: UsageInput): GatewayUsageStatus {
  const { orgId, memberId, now } = input;
  const bucket = (o: {
    id: string;
    period: Period;
    policyId: string;
    policyName: string;
    limitUsd: number;
    usedUsd: number;
    endAt?: string;
  }): GatewayUsageBucket => {
    const allowance = micro(o.limitUsd);
    const used = micro(o.usedUsd);
    return {
      id: o.id,
      timeframe: o.period,
      policyId: o.policyId,
      policyName: o.policyName,
      baseAllowanceMicroUsd: allowance,
      extensionMicroUsd: 0,
      allowanceMicroUsd: allowance,
      usedMicroUsd: used,
      remainingMicroUsd: Math.max(0, allowance - used),
      resetAt: resetAtOf(o.endAt, o.period, now),
      hardLimit: true,
      allowRequestReset: false,
      canRequestReset: false,
      resetRequestStatus: null,
    };
  };
  const status = (
    state: GatewayUsageStatus["state"],
    buckets: GatewayUsageBucket[],
  ): GatewayUsageStatus => ({
    serverTime: now.toISOString(),
    organizationId: orgId,
    memberId,
    state,
    coverage: { complete: true, unpricedRequests: 0 },
    buckets,
  });

  if ("plans" in input) {
    if (input.plans.length === 0) return status("unlimited", []);
    return status(
      "within_limit",
      input.plans.map((p) =>
        bucket({
          id: `ocw-plan-${p.period}`,
          period: p.period,
          policyId: `ocw-plan-${p.period}`,
          policyName: "Your plan",
          limitUsd: p.limitUsd,
          usedUsd: 0,
        }),
      ),
    );
  }
  const { row } = input;
  if (row.unlimited) return status("unlimited", []);
  const buckets = row.windows.flatMap((w) => {
    const period = PERIOD_OF[w.period_seconds];
    const spend = w.dimensions.find((d) => d.metric === "amount");
    if (period === undefined || spend === undefined) return [];
    return [
      bucket({
        id: w.id,
        period,
        policyId: row.plan_id ?? "ocw-plan",
        policyName: row.plan_name ?? "Your plan",
        limitUsd: spend.limit,
        usedUsd: spend.used,
        endAt: w.end_at,
      }),
    ];
  });
  const over = buckets.some((b) => b.usedMicroUsd >= b.allowanceMicroUsd);
  return status(
    row.blocked ? "blocked" : over ? "over_limit" : "within_limit",
    buckets,
  );
}

/** The plugin's row for the caller's live key (undefined until its first use), or 404 no_model_key. */
async function rowOf(
  d: ModelsDeps,
  userId: string,
): Promise<KeyRow | undefined> {
  const key = await d.db.kysely
    .selectFrom("app.llm_keys")
    .select("caller_scope")
    .where("user_id", "=", userId)
    .where("status", "<>", "revoked")
    .executeTakeFirst();
  if (key?.caller_scope == null) throw new HttpError(404, "no_model_key");
  return (await pluginRows(d)).get(key.caller_scope);
}

/** `GET /v1/me/budget` and the desktop's `GET /v1/gateway/usage-limits/me`: the caller's own windows. */
export function meBudgetRoute(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get("/v1/me/budget", requireUser(deps), async (c) => {
    const d = modelsOf(deps);
    const p = c.var.principal as Principal;
    const row = await rowOf(d, p.userId);
    if (row !== undefined) return c.json(statusOf(row, CONCURRENCY_DEFAULT));
    // Not listed by the plugin yet: the limit is what the user's plan will set.
    const plan = await planRowsOf(d, p.userId);
    return c.json(
      statusOf(undefined, plan?.week.concurrency ?? CONCURRENCY_DEFAULT),
    );
  });
  app.get("/v1/gateway/usage-limits/me", requireUser(deps), async (c) => {
    const d = modelsOf(deps);
    const p = c.var.principal as Principal;
    const row = await rowOf(d, p.userId);
    const who = {
      orgId: p.orgId,
      memberId: p.userId,
      now: new Date(deps.now()),
    };
    if (row !== undefined) return c.json(gatewayUsageOf({ ...who, row }));
    // Before the key's first use the plugin doesn't list it; show its plan with nothing spent, as /v1/me/budget does.
    const plan = await planRowsOf(d, p.userId);
    const plans =
      plan === null
        ? []
        : [
            ...(plan.day === undefined
              ? []
              : [{ period: "day" as const, limitUsd: plan.day.limit }]),
            { period: "week" as const, limitUsd: plan.week.limit },
          ];
    return c.json(gatewayUsageOf({ ...who, plans }));
  });
  return app;
}

/** The portal's budget, key and usage administration. */
export function budgetAdminRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);

  app.get("/api/admin/budgets", admin, async (c) => {
    const d = modelsOf(deps);
    const defaults = await getDefaultBudget(d.db, d.config.org.id);
    const keys = await d.db.kysely
      .selectFrom("app.llm_keys as k")
      .innerJoin("app.users as u", "u.id", "k.user_id")
      .select(["k.user_id", "k.prefix", "k.caller_scope", "u.email"])
      .where("k.status", "<>", "revoked")
      .orderBy("u.email")
      .execute();
    const userRows = await d.db.kysely
      .selectFrom("app.budgets")
      .select(["subject", "period", "limit_usd", "concurrency"])
      .where("scope", "=", "user")
      .orderBy("subject")
      .execute();
    // As getDefaultBudget: the day row may be missing, and the week row carries concurrency.
    const overrides = userRows
      .filter((w) => w.period === "week")
      .map((w) => {
        const day = userRows.find(
          (r) => r.subject === w.subject && r.period === "day",
        );
        return {
          userId: w.subject,
          weeklyUsd: Number(w.limit_usd),
          dailyUsd: Number(day?.limit_usd ?? w.limit_usd),
          concurrency: w.concurrency ?? CONCURRENCY_DEFAULT,
        };
      });
    const overridden = new Set(overrides.map((o) => o.userId));
    const rows =
      keys.length === 0 ? new Map<string, KeyRow>() : await pluginRows(d);
    return c.json({
      defaults,
      users: keys.map((k) => ({
        userId: k.user_id,
        email: k.email,
        keyPreview: keyPreview(k),
        override: overridden.has(k.user_id),
        status: statusOf(
          k.caller_scope === null ? undefined : rows.get(k.caller_scope),
          defaults?.concurrency ?? CONCURRENCY_DEFAULT,
        ),
      })),
      overrides,
    });
  });

  app.put("/api/admin/budgets/default", admin, async (c) => {
    const d = modelsOf(deps);
    const b = await readBody(c, DefaultBody);
    await setDefaultBudget(d, b, actorOf(c.var.principal as Principal));
    return c.body(null, 204);
  });

  app.put("/api/admin/budgets/:userId", admin, async (c) => {
    const d = modelsOf(deps);
    const b = await readBody(c, UserBody);
    const known = await d.db.kysely
      .selectFrom("app.users")
      .select("id")
      .where("id", "=", c.req.param("userId"))
      .executeTakeFirst();
    if (known === undefined) throw new HttpError(404, "not_found");
    await setUserBudget(
      d,
      c.req.param("userId"),
      b,
      actorOf(c.var.principal as Principal),
    );
    return c.body(null, 204);
  });

  app.post("/api/admin/model-keys/:userId/rotate", admin, async (c) => {
    const d = modelsOf(deps);
    await d.models.keys.rotate(
      c.req.param("userId"),
      actorOf(c.var.principal as Principal),
    );
    return c.body(null, 204);
  });

  app.post("/api/admin/model-keys/:userId/revoke", admin, async (c) => {
    const d = modelsOf(deps);
    await d.models.keys.revoke(
      c.req.param("userId"),
      actorOf(c.var.principal as Principal),
    );
    return c.body(null, 204);
  });

  app.get("/api/admin/usage", admin, async (c) => {
    const d = modelsOf(deps);
    const from = c.req.query("from") ?? "";
    const to = c.req.query("to") ?? "";
    const userId = c.req.query("userId");
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to}T00:00:00Z`);
    if (
      !DATE.test(from) ||
      !DATE.test(to) ||
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      end < start ||
      // Date.parse accepts 2026-02-31; PostgreSQL does not.
      new Date(start).toISOString().slice(0, 10) !== from ||
      new Date(end).toISOString().slice(0, 10) !== to ||
      // At most 92 days, both ends included.
      (end - start) / 86_400_000 >= MAX_USAGE_DAYS
    ) {
      throw new HttpError(
        400,
        "invalid_request",
        "from and to are YYYY-MM-DD, at most 92 days apart",
      );
    }
    let q = d.db.kysely
      .selectFrom("app.usage_daily")
      // As text: a date column arrives as a Date at local midnight, which can shift the day.
      .select([
        sql<string>`to_char(day, 'YYYY-MM-DD')`.as("day_text"),
        "user_id",
        "model",
        "requests",
        "in_tok",
        "out_tok",
        "cost_usd",
        "unpriced_requests",
      ])
      .where(sql<boolean>`day between ${from}::date and ${to}::date`);
    if (userId !== undefined) q = q.where("user_id", "=", userId);
    const rows = await q
      .orderBy("day")
      .orderBy("user_id")
      .orderBy("model")
      .execute();
    const email = await emailsOf(
      d.db,
      rows.map((r) => r.user_id),
    );
    return c.json({
      rows: rows.map((r) => ({
        day: r.day_text,
        userId: r.user_id,
        email: email(r.user_id),
        model: r.model,
        requests: r.requests,
        inTok: Number(r.in_tok),
        outTok: Number(r.out_tok),
        costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
        unpricedRequests: r.unpriced_requests,
      })),
    });
  });

  return app;
}
