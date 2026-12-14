import { accepts } from "@open-cowork/contract";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { KeyRow } from "../../models/key-billing-client.js";
import { OCW_DESKTOP_PROVIDER_ID } from "../../models/offered.js";
import { setDefaultBudget } from "../../models/plans.js";
import { buildModels } from "../../models/wiring.js";
import {
  ADMIN,
  createDesktopSessionRow,
  lastAuditOf,
  U1,
  U2,
} from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";
import { runLogin } from "../../testing/mock-idp.js";
import { fakeBilling, fakeCpa } from "../../testing/models.js";
import { gatewayUsageOf } from "./budgets.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();
const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};

const window = (o: {
  period: number;
  name: string;
  percent: number;
  endAt?: string;
}) => ({
  id: `w${o.period}`,
  name: o.name,
  period_seconds: o.period,
  started: o.endAt !== undefined,
  blocked: false,
  ...(o.endAt !== undefined && { end_at: o.endAt }),
  dimensions: [
    {
      metric: "amount" as const,
      limit: 50,
      used: 0,
      remaining: 50,
      used_percent: o.percent,
      blocked: false,
    },
  ],
});

forEachServerEngine(
  "budget routes",
  ({ db, deps, app, idp }) => {
    let admin = "";
    let member = "";
    let bearer = "";
    let cpa = fakeCpa();
    let billing = fakeBilling();
    const models = () => {
      if (deps.models === undefined) throw new Error("no models");
      return deps.models;
    };
    const scope = async (u: string) =>
      (
        await db.kysely
          .selectFrom("app.llm_keys")
          .select("caller_scope")
          .where("user_id", "=", u)
          .where("status", "=", "active")
          .executeTakeFirstOrThrow()
      ).caller_scope ?? "";
    const keyRow = (
      s: string,
      windows: KeyRow["windows"],
      o: Partial<KeyRow> = {},
    ): KeyRow => ({
      scope: s,
      in_config: true,
      plan_id: "plan-default",
      concurrency_limit: 3,
      current_concurrency: 1,
      blocked: false,
      unlimited: false,
      windows,
      ...o,
    });

    beforeAll(async () => {
      admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 })).cookie ?? "";
      member =
        (await runLogin(app, idp, { host: ADMIN, sub: U2 })).cookie ?? "";
    });

    beforeEach(async () => {
      for (const t of [
        "app.usage_daily",
        "app.llm_keys",
        "app.budgets",
      ] as const)
        await db.kysely.deleteFrom(t).execute();
      bearer = await createDesktopSessionRow(db, U2);
      cpa = fakeCpa();
      billing = fakeBilling();
      billing.prices = cpa.models.map((model_id) => ({
        model_id,
        input_per_1m: 1,
        output_per_1m: 2,
        source: "reference",
        in_models: true,
      }));
      deps.models = buildModels(deps, { cpa, billing });
    });

    const withDefault = () =>
      setDefaultBudget({ ...deps, models: models() }, DEF, { kind: "system" });
    const call = (
      method: string,
      path: string,
      body?: unknown,
      cookie = admin,
    ) =>
      request(app, method, path, {
        host: ADMIN,
        cookie,
        body: method === "GET" ? undefined : body === undefined ? {} : body,
      });

    test("me/budget reports % of weekly share from the plugin view", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      billing.keyRows = [
        keyRow(await scope(U2), [
          window({
            period: 604800,
            name: "weekly",
            percent: 42.5,
            endAt: "2026-12-09T13:00:00Z",
          }),
          window({
            period: 86400,
            name: "daily",
            percent: 90,
            endAt: "2026-12-09T13:00:00Z",
          }),
        ]),
      ];
      const res = await request(app, "GET", "/v1/me/budget", { bearer });
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({
        weekly: { usedPercent: 42.5, resetsAt: "2026-12-09T13:00:00Z" },
        daily: { usedPercent: 90, resetsAt: "2026-12-09T13:00:00Z" },
        concurrency: { limit: 3, inUse: 1 },
        blocked: false,
      });
    });

    test("a key the plugin does not list yet reports the user's own concurrency", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      expect(
        (
          await call("PUT", `/api/admin/budgets/${U2}`, {
            weeklyUsd: 10,
            dailyUsd: 5,
            concurrency: 2,
          })
        ).status,
      ).toBe(204);
      billing.keyRows = [];
      const body = await json(
        await request(app, "GET", "/v1/me/budget", { bearer }),
      );
      expect(body.concurrency).toEqual({ limit: 2, inUse: 0 });
    });

    test("a budget for an unknown user is 404", async () => {
      await withDefault();
      const ghost = "00000000-0000-4000-8000-0000000000ff";
      for (const b of [{ weeklyUsd: 10, dailyUsd: 5 }, null]) {
        const res = await call("PUT", `/api/admin/budgets/${ghost}`, b);
        expect(res.status).toBe(404);
        expect(await json(res)).toEqual({ error: "not_found" });
      }
    });

    test("with no default, resetting a keyed user's override is 409 default_budget_missing", async () => {
      expect(
        (
          await call("PUT", `/api/admin/budgets/${U2}`, {
            weeklyUsd: 10,
            dailyUsd: 5,
          })
        ).status,
      ).toBe(204);
      await models().keys.ensureKey(U2);
      const res = await call("PUT", `/api/admin/budgets/${U2}`, null);
      expect(res.status).toBe(409);
      expect(await json(res)).toEqual({ error: "default_budget_missing" });
    });

    test("a window that has not started reports resetsAt null", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      billing.keyRows = [
        keyRow(await scope(U2), [
          window({ period: 604800, name: "weekly", percent: 0 }),
          window({ period: 86400, name: "daily", percent: 0 }),
        ]),
      ];
      const body = await json(
        await request(app, "GET", "/v1/me/budget", { bearer }),
      );
      expect(body.weekly).toEqual({ usedPercent: 0, resetsAt: null });
      expect(body.daily).toEqual({ usedPercent: 0, resetsAt: null });
    });

    test("weekly window is matched by period_seconds, not name", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      billing.keyRows = [
        keyRow(await scope(U2), [
          window({
            period: 86400,
            name: "weekly",
            percent: 10,
            endAt: "2026-12-09T13:00:00Z",
          }),
          window({
            period: 604800,
            name: "renamed",
            percent: 70,
            endAt: "2026-12-09T13:00:00Z",
          }),
        ]),
      ];
      const body = await json(
        await request(app, "GET", "/v1/me/budget", { bearer }),
      );
      expect(body.weekly.usedPercent).toBe(70);
      expect(body.daily.usedPercent).toBe(10);
    });

    test("usage limits come from the plugin row, for the active org", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      billing.keyRows = [
        keyRow(await scope(U2), [
          {
            ...window({ period: 86400, name: "daily", percent: 25 }),
            end_at: "2026-12-14T00:00:00Z",
          },
        ]),
      ];
      const res = await request(app, "GET", "/v1/gateway/usage-limits/me", {
        bearer,
      });
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(accepts.gatewayUsageStatus(body)).toBe(true);
      expect(body.buckets).toHaveLength(1);
      const orgs = await json(
        await request(app, "GET", "/v1/me/orgs", { bearer }),
      );
      expect(body.organizationId).toBe(orgs.activeOrgId);
      expect(body.memberId).toBe(U2);
    });

    test("usage limits before first use come from the member's plan", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      billing.keyRows = [];
      const body = await json(
        await request(app, "GET", "/v1/gateway/usage-limits/me", { bearer }),
      );
      expect(accepts.gatewayUsageStatus(body)).toBe(true);
      expect(
        body.buckets.map(
          (b: { timeframe: string; allowanceMicroUsd: number }) => [
            b.timeframe,
            b.allowanceMicroUsd,
          ],
        ),
      ).toEqual([
        ["day", 20_000_000],
        ["week", 50_000_000],
      ]);
    });

    test("usage limits are 404 no_model_key without a key", async () => {
      const res = await request(app, "GET", "/v1/gateway/usage-limits/me", {
        bearer,
      });
      expect(res.status).toBe(404);
      expect(await json(res)).toEqual({ error: "no_model_key" });
    });

    test("me/budget is 404 no_model_key without a key and 503 without models", async () => {
      const res = await request(app, "GET", "/v1/me/budget", { bearer });
      expect(res.status).toBe(404);
      expect(await json(res)).toEqual({ error: "no_model_key" });
      deps.models = undefined;
      const off = await request(app, "GET", "/v1/me/budget", { bearer });
      expect(off.status).toBe(503);
      expect(await json(off)).toEqual({ error: "models_not_configured" });
      expect((await call("GET", "/api/admin/budgets")).status).toBe(503);
    });

    test("admin routes reject non-admins with 403", async () => {
      for (const [method, path] of [
        ["GET", "/api/admin/budgets"],
        ["PUT", "/api/admin/budgets/default"],
        ["PUT", `/api/admin/budgets/${U2}`],
        ["POST", `/api/admin/model-keys/${U2}/rotate`],
        ["POST", `/api/admin/model-keys/${U2}/revoke`],
        ["GET", "/api/admin/usage?from=2026-12-01&to=2026-12-07"],
      ] as const) {
        const res = await call(
          method,
          path,
          { weeklyUsd: 50, dailyUsd: 20 },
          member,
        );
        expect(res.status, path).toBe(403);
      }
    });

    test("GET /api/admin/budgets returns defaults null before the default is set", async () => {
      const res = await call("GET", "/api/admin/budgets");
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({
        defaults: null,
        users: [],
        overrides: [],
      });
    });

    test("no overrides is an empty list", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      const body = await json(await call("GET", "/api/admin/budgets"));
      expect(body.users).toHaveLength(1);
      expect(body.overrides).toEqual([]);
    });

    test("the budgets list carries each override's amounts, for a user without a key too", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      for (const [u, b] of [
        [U2, { weeklyUsd: 40, dailyUsd: 8, concurrency: 2 }],
        [U1, { weeklyUsd: 15, dailyUsd: 3, concurrency: 3 }],
      ] as const)
        expect((await call("PUT", `/api/admin/budgets/${u}`, b)).status).toBe(
          204,
        );
      const body = await json(await call("GET", "/api/admin/budgets"));
      expect(body.overrides).toEqual(
        [
          { userId: U2, weeklyUsd: 40, dailyUsd: 8, concurrency: 2 },
          { userId: U1, weeklyUsd: 15, dailyUsd: 3, concurrency: 3 },
        ].sort((a, b) => (a.userId < b.userId ? -1 : 1)),
      );
      expect(body.users).toHaveLength(1);
      expect(body.users[0]).toMatchObject({ userId: U2, override: true });
    });

    test("PUT /api/admin/budgets/default creates the plan and the next connect issues a bound key", async () => {
      const connect = `/v1/llm-providers/${OCW_DESKTOP_PROVIDER_ID}/connect`;
      const before = await request(app, "GET", connect, { bearer });
      expect(before.status).toBe(503);
      expect(await json(before)).toEqual({ error: "budget_not_configured" });
      expect(
        (
          await call("PUT", "/api/admin/budgets/default", {
            weeklyUsd: 50,
            dailyUsd: 20,
          })
        ).status,
      ).toBe(204);
      const body = await json(await call("GET", "/api/admin/budgets"));
      expect(body.defaults).toEqual(DEF);
      expect((await request(app, "GET", connect, { bearer })).status).toBe(200);
      const planId = (
        await db.kysely
          .selectFrom("app.budgets")
          .select("kb_plan_id")
          .where("scope", "=", "org")
          .where("period", "=", "week")
          .executeTakeFirstOrThrow()
      ).kb_plan_id;
      expect(billing.bindings[await scope(U2)]?.planId).toBe(planId);
    });

    test("PUT default rejects zero amounts, more than two decimals, daily above weekly, concurrency outside 1..8 and a bad weeklyReset", async () => {
      const bad = [
        { weeklyUsd: 0, dailyUsd: 0 },
        { weeklyUsd: 50, dailyUsd: 8.333 },
        { weeklyUsd: 20, dailyUsd: 50 },
        { weeklyUsd: 50, dailyUsd: 20, concurrency: 0 },
        { weeklyUsd: 50, dailyUsd: 20, concurrency: 9 },
        { weeklyUsd: 50, dailyUsd: 20, weeklyReset: "Wednesday 13:00" },
        { weeklyUsd: "50", dailyUsd: 20 },
      ];
      for (const b of bad) {
        const res = await call("PUT", "/api/admin/budgets/default", b);
        expect(res.status, JSON.stringify(b)).toBe(400);
        expect((await json(res)).error).toBe("invalid_request");
      }
      expect(
        (
          await call("PUT", "/api/admin/budgets/default", {
            weeklyUsd: 50,
            dailyUsd: 8.33,
          })
        ).status,
      ).toBe(204);
      for (const b of bad.slice(0, 5)) {
        expect(
          (await call("PUT", `/api/admin/budgets/${U2}`, b)).status,
          JSON.stringify(b),
        ).toBe(400);
      }
      expect(
        (
          await call("PUT", `/api/admin/budgets/${U2}`, {
            weeklyUsd: 10,
            dailyUsd: 5.25,
          })
        ).status,
      ).toBe(204);
    });

    test("every admin write appends audit_log", async () => {
      expect(
        (
          await call("PUT", "/api/admin/budgets/default", {
            weeklyUsd: 50,
            dailyUsd: 20,
          })
        ).status,
      ).toBe(204);
      expect((await lastAuditOf(db, "budget.default.set"))?.actorSub).toBe(U1);
      await models().keys.ensureKey(U2);
      expect(
        (
          await call("PUT", `/api/admin/budgets/${U2}`, {
            weeklyUsd: 10,
            dailyUsd: 5,
          })
        ).status,
      ).toBe(204);
      expect((await lastAuditOf(db, "budget.user.set"))?.actorSub).toBe(U1);
      expect((await call("PUT", `/api/admin/budgets/${U2}`, null)).status).toBe(
        204,
      );
      expect(
        await db.kysely
          .selectFrom("app.budgets")
          .select("id")
          .where("scope", "=", "user")
          .execute(),
      ).toHaveLength(0);
      expect(
        (await call("POST", `/api/admin/model-keys/${U2}/rotate`)).status,
      ).toBe(204);
      expect((await lastAuditOf(db, "model_key.rotate"))?.actorSub).toBe(U1);
      expect(
        (await call("POST", `/api/admin/model-keys/${U2}/revoke`)).status,
      ).toBe(204);
      expect((await lastAuditOf(db, "model_key.revoke"))?.actorSub).toBe(U1);
    });

    test("the admin list shows the stored prefix only", async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      const key = (await models().keys.getActiveKeyPlaintext(U2)) ?? "";
      const res = await call("GET", "/api/admin/budgets");
      const body = await json(res);
      expect(body.users).toHaveLength(1);
      expect(body.users[0]).toMatchObject({
        userId: U2,
        email: `${U2}@x.test`,
        keyPreview: `${key.slice(0, 10)}…`,
        override: false,
      });
      expect(body.users[0].status.concurrency.limit).toBe(3);
      expect(JSON.stringify(body)).not.toContain(key);
    });

    test("usage rows carry null cost and unpriced counts", async () => {
      await db.kysely
        .insertInto("app.usage_daily")
        .values([
          {
            day: "2026-12-05",
            user_id: U2,
            model: "a",
            requests: 3,
            in_tok: "10",
            out_tok: "20",
            cache_tok: "0",
            cost_usd: "0.5",
            unpriced_requests: 0,
          },
          {
            day: "2026-12-06",
            user_id: U2,
            model: "mystery",
            requests: 2,
            in_tok: "1",
            out_tok: "2",
            cache_tok: "0",
            cost_usd: null,
            unpriced_requests: 2,
          },
          {
            day: "2026-12-06",
            user_id: U1,
            model: "a",
            requests: 1,
            in_tok: "1",
            out_tok: "1",
            cache_tok: "0",
            cost_usd: "0.1",
            unpriced_requests: 0,
          },
          {
            day: "2026-11-01",
            user_id: U2,
            model: "a",
            requests: 1,
            in_tok: "1",
            out_tok: "1",
            cache_tok: "0",
            cost_usd: "0.1",
            unpriced_requests: 0,
          },
        ])
        .execute();
      const res = await call(
        "GET",
        `/api/admin/usage?from=2026-12-01&to=2026-12-07&userId=${U2}`,
      );
      expect(res.status).toBe(200);
      expect((await json(res)).rows).toEqual([
        {
          day: "2026-12-05",
          userId: U2,
          email: `${U2}@x.test`,
          model: "a",
          requests: 3,
          inTok: 10,
          outTok: 20,
          costUsd: 0.5,
          unpricedRequests: 0,
        },
        {
          day: "2026-12-06",
          userId: U2,
          email: `${U2}@x.test`,
          model: "mystery",
          requests: 2,
          inTok: 1,
          outTok: 2,
          costUsd: null,
          unpricedRequests: 2,
        },
      ]);
      const all = (
        await json(
          await call("GET", "/api/admin/usage?from=2026-12-01&to=2026-12-07"),
        )
      ).rows;
      expect(
        all.map((r: { userId: string; email: string }) => [r.userId, r.email]),
      ).toEqual([
        [U2, `${U2}@x.test`],
        [U1, `${U1}@x.test`],
        [U2, `${U2}@x.test`],
      ]);
      expect(
        (await call("GET", "/api/admin/usage?from=2026-09-01&to=2026-12-01"))
          .status,
      ).toBe(200);
      for (const q of [
        "from=2026-09-01&to=2026-12-02",
        "from=2026-02-01&to=2026-02-31",
        "from=2026-12-07&to=2026-12-01",
        "from=2026-01-01&to=2026-12-07",
        "from=12/01&to=2026-12-07",
        "",
      ]) {
        const bad = await call("GET", `/api/admin/usage?${q}`);
        expect(bad.status, q).toBe(400);
        expect((await json(bad)).error).toBe("invalid_request");
      }
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: "admin",
        groups: ["cowork_users", "cowork_admins"],
      },
      {
        sub: U2,
        email: `${U2}@x.test`,
        name: "member",
        groups: ["cowork_users"],
      },
    ],
  },
);

describe("gatewayUsageOf", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");
  const base = { orgId: "org_1", memberId: "u_1", now };
  const win = (
    period: number,
    limit: number,
    used: number,
    endAt?: string,
  ): KeyRow["windows"][number] => ({
    id: `w${period}`,
    name: String(period),
    period_seconds: period,
    started: endAt !== undefined,
    blocked: false,
    ...(endAt !== undefined && { end_at: endAt }),
    dimensions: [
      {
        metric: "amount",
        limit,
        used,
        remaining: limit - used,
        used_percent: (used / limit) * 100,
        blocked: false,
      },
    ],
  });
  const row = (
    windows: KeyRow["windows"],
    o: Partial<KeyRow> = {},
  ): KeyRow => ({
    scope: "s",
    in_config: true,
    concurrency_limit: 3,
    current_concurrency: 0,
    blocked: false,
    unlimited: false,
    windows,
    ...o,
  });

  test("day and week windows map to integer micro-USD buckets", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([
        win(86400, 5, 1.25, "2026-12-14T00:00:00Z"),
        win(604800, 20, 1.25, "2026-12-16T13:00:00Z"),
        win(3600, 1, 0, "2026-12-13T13:00:00Z"),
      ]),
    });
    expect(accepts.gatewayUsageStatus(status)).toBe(true);
    expect(status.state).toBe("within_limit");
    expect(status.serverTime).toBe("2026-12-13T12:00:00.000Z");
    expect(status.buckets.map((b) => b.timeframe)).toEqual(["day", "week"]);
    expect(status.buckets[0]).toMatchObject({
      allowanceMicroUsd: 5_000_000,
      baseAllowanceMicroUsd: 5_000_000,
      usedMicroUsd: 1_250_000,
      remainingMicroUsd: 3_750_000,
      resetAt: "2026-12-14T00:00:00.000Z",
    });
  });

  test("a window that hasn't started resets one period from now", () => {
    const [b] = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 0)]),
    }).buckets;
    expect(b?.resetAt).toBe("2026-12-14T12:00:00.000Z");
  });

  test("an offset end_at is sent as Z", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 0, "2026-12-14T00:00:00+00:00")]),
    });
    expect(status.buckets[0]?.resetAt).toBe("2026-12-14T00:00:00.000Z");
    expect(accepts.gatewayUsageStatus(status)).toBe(true);
  });

  test("an unparseable end_at resets one period from now, not a 500", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 0, "soon")]),
    });
    expect(status.buckets[0]?.resetAt).toBe("2026-12-14T12:00:00.000Z");
  });

  test("an ended window resets one period from now, so the desktop doesn't poll every second", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 0, "2026-12-13T00:00:00Z")]),
    });
    expect(status.buckets[0]?.resetAt).toBe("2026-12-14T12:00:00.000Z");
  });

  test("overspend is over_limit with nothing remaining", () => {
    const status = gatewayUsageOf({ ...base, row: row([win(86400, 5, 6)]) });
    expect(status.state).toBe("over_limit");
    expect(status.buckets[0]?.remainingMicroUsd).toBe(0);
    expect(accepts.gatewayUsageStatus(status)).toBe(true);
  });

  test("an unlimited key has no buckets", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 0)], { unlimited: true }),
    });
    expect(status).toMatchObject({ state: "unlimited", buckets: [] });
    expect(accepts.gatewayUsageStatus(status)).toBe(true);
  });

  test("a blocked key is blocked", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 1)], { blocked: true }),
    });
    expect(status.state).toBe("blocked");
    expect(accepts.gatewayUsageStatus(status)).toBe(true);
  });

  test("plan amounts before first use show nothing used", () => {
    const status = gatewayUsageOf({
      ...base,
      plans: [
        { period: "day", limitUsd: 2 },
        { period: "week", limitUsd: 10 },
      ],
    });
    expect(accepts.gatewayUsageStatus(status)).toBe(true);
    expect(status.state).toBe("within_limit");
    expect(status.buckets).toMatchObject([
      {
        id: "ocw-plan-day",
        policyId: "ocw-plan-day",
        allowanceMicroUsd: 2_000_000,
        usedMicroUsd: 0,
        resetAt: "2026-12-14T12:00:00.000Z",
      },
      { id: "ocw-plan-week", allowanceMicroUsd: 10_000_000, usedMicroUsd: 0 },
    ]);
  });

  test("no plan at all is unlimited", () => {
    expect(gatewayUsageOf({ ...base, plans: [] })).toMatchObject({
      state: "unlimited",
      buckets: [],
    });
  });
});
