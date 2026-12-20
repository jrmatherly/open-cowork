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
  ({ db, deps, app, idp, clock }) => {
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
        "app.member_requests",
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

    // A day window spent out and a week window with room, both ending a day from the fake clock.
    const exhausted = async () => {
      await withDefault();
      await models().keys.ensureKey(U2);
      const end = new Date(clock.now() + 86_400_000).toISOString();
      const spent = (period: number, used: number) => ({
        ...window({
          period,
          name: String(period),
          percent: used * 2,
          endAt: end,
        }),
        dimensions: [
          {
            metric: "amount" as const,
            limit: 50,
            used,
            remaining: 50 - used,
            used_percent: used * 2,
            blocked: used >= 50,
          },
        ],
      });
      billing.keyRows = [
        // The plugin blocks the row when any window is blocked (p: quota.go:109-110).
        keyRow(await scope(U2), [spent(86400, 50), spent(604800, 20)], {
          blocked: true,
        }),
      ];
    };
    const ask = (body: unknown) =>
      request(app, "POST", "/v1/gateway/usage-limit-reset-requests", {
        bearer,
        body,
      });
    const requestRows = () =>
      db.kysely.selectFrom("app.member_requests").selectAll().execute();

    test("post_answers_201_and_the_client_shape", async () => {
      await exhausted();
      const res = await ask({ bucketId: "w86400", reason: "  A report.  " });
      expect(res.status).toBe(201);
      const body = await json(res);
      expect(accepts.gatewayUsageResetRequest(body)).toBe(true);
      expect(body).toMatchObject({
        memberId: U2,
        bucketId: "w86400",
        timeframe: "day",
        reason: "A report.",
        status: "pending",
        usedMicroUsd: 50_000_000,
      });
      const status = await json(
        await request(app, "GET", "/v1/gateway/usage-limits/me", { bearer }),
      );
      expect(accepts.gatewayUsageStatus(status)).toBe(true);
      expect(status.buckets[0]).toMatchObject({
        canRequestReset: false,
        resetRequestStatus: "pending",
      });
    });

    test("an_exhausted_key_is_blocked_and_offers_a_request", async () => {
      await exhausted();
      const res = await request(app, "GET", "/v1/gateway/usage-limits/me", {
        bearer,
      });
      const body = (await json(res)) as {
        state: string;
        buckets: { id: string; canRequestReset: boolean }[];
      };
      expect(body.state).toBe("blocked");
      expect(body.buckets.map((b) => [b.id, b.canRequestReset])).toContainEqual(
        ["w86400", true],
      );
    });

    test("post_refuses_bad_reasons", async () => {
      await exhausted();
      for (const reason of ["   ", "x".repeat(2001), "a\u0000b", "a\ud800b"]) {
        const res = await ask({ bucketId: "w86400", reason });
        expect(res.status, JSON.stringify(reason)).toBe(400);
        expect((await json(res)).error).toBe("invalid_request");
      }
      expect(await requestRows()).toEqual([]);
    });

    test("post_for_an_unknown_bucket_is_404", async () => {
      await exhausted();
      const res = await ask({ bucketId: "ocw-plan-day", reason: "more" });
      expect(res.status).toBe(404);
      expect((await json(res)).error).toBe("bucket_not_found");
    });

    test("post_for_a_bucket_with_room_is_409", async () => {
      await exhausted();
      const res = await ask({ bucketId: "w604800", reason: "more" });
      expect(res.status).toBe(409);
      expect((await json(res)).error).toBe("reset_not_available");
      expect(await requestRows()).toEqual([]);
    });

    test("post_for_a_key_with_no_plugin_row_is_404", async () => {
      await exhausted();
      billing.keyRows = [];
      const res = await ask({ bucketId: "w86400", reason: "more" });
      expect(res.status).toBe(404);
      expect((await json(res)).error).toBe("bucket_not_found");
      expect(await requestRows()).toEqual([]);
    });

    test("post_without_a_key_is_404_no_model_key", async () => {
      const res = await ask({ bucketId: "w86400", reason: "more" });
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

    describe("member usage", () => {
      const NOW = Date.parse("2026-12-15T12:00:00Z");
      const usageMe = async (q = "") =>
        request(app, "GET", `/v1/gateway/usage/me${q}`, { bearer });
      const day = (
        d: string,
        user_id: string,
        model: string,
        o: {
          requests: number;
          tok: number;
          cost: string | null;
          unpriced?: number;
        },
      ) => ({
        day: d,
        user_id,
        model,
        requests: o.requests,
        in_tok: String(o.tok),
        out_tok: String(o.tok),
        cache_tok: String(o.tok),
        cost_usd: o.cost,
        unpriced_requests: o.unpriced ?? 0,
      });
      const event = (user_id: string, model: string, daysAgo: number) => ({
        ts: new Date(NOW - daysAgo * 86_400_000),
        user_id,
        model,
        provider: "cpa",
        in_tok: "100",
        out_tok: "50",
        cache_read_tok: "10",
        cache_write_tok: "5",
        cost_usd: null,
      });

      beforeEach(async () => {
        clock.advance(NOW - clock.now());
        for (const t of ["app.usage_events", "app.model_prices"] as const)
          await db.kysely.deleteFrom(t).execute();
      });

      test("member usage covers the caller's last 30 UTC days by model", async () => {
        await db.kysely
          .insertInto("app.usage_daily")
          .values([
            day("2026-12-14", U2, "b", { requests: 2, tok: 50, cost: "1.25" }),
            day("2026-12-15", U2, "a", { requests: 1, tok: 5, cost: "0.5" }),
            day("2026-12-15", U2, "b", { requests: 1, tok: 1, cost: "0" }),
            day("2026-11-15", U2, "old", { requests: 1, tok: 1, cost: "1" }),
            day("2026-12-15", U1, "other", { requests: 1, tok: 1, cost: "1" }),
          ])
          .execute();
        const res = await usageMe();
        expect(res.status).toBe(200);
        const body = await json(res);
        expect(accepts.gatewayMemberUsage(body)).toBe(true);
        const u = body.usage;
        expect(u).toMatchObject({
          groupBy: "model",
          timezone: "UTC",
          from: "2026-11-16",
          to: "2026-12-15",
          days: 30,
          totalTokens: 150 + 15 + 3,
          totalCostMicroUsd: 1_750_000,
          requestCount: 4,
          unpricedRequests: 0,
          unreportedRequests: 0,
          filterOptions: [],
          series: [
            { id: "a", label: "a" },
            { id: "b", label: "b" },
          ],
        });
        expect(u.daily).toHaveLength(30);
        expect(u.daily.at(-2)).toEqual({
          date: "2026-12-14",
          totalTokens: 150,
          values: { b: 150 },
          totalCostMicroUsd: 1_250_000,
          costValues: { b: 1_250_000 },
        });
        expect(u.daily[0]).toMatchObject({
          date: "2026-11-16",
          totalTokens: 0,
        });
        expect(JSON.stringify(body)).not.toContain("other");
        expect(JSON.stringify(body)).not.toContain("old");
      });

      test("a day with only unpriced requests has a null cost", async () => {
        await db.kysely
          .insertInto("app.usage_daily")
          .values([
            day("2026-12-15", U2, "m", {
              requests: 2,
              tok: 1,
              cost: "0",
              unpriced: 2,
            }),
            day("2026-12-14", U2, "m", {
              requests: 1,
              tok: 1,
              cost: null,
              unpriced: 0,
            }),
          ])
          .execute();
        const u = (await json(await usageMe())).usage;
        expect(u.daily.at(-1).costValues).toEqual({ m: null });
        expect(u.daily.at(-2).costValues).toEqual({ m: null });
        expect(u.unpricedRequests).toBe(2);
        expect(u.totalCostMicroUsd).toBe(0);
      });

      test("token mix comes from the caller's events", async () => {
        await db.kysely
          .insertInto("app.usage_events")
          .values([
            event(U2, "a", 0),
            event(U2, "a", 3),
            event(U1, "a", 0),
            event(U2, "a", 31),
          ])
          .execute();
        const body = await json(await usageMe());
        expect(body.tokenMix).toEqual([
          {
            seriesId: "a",
            measuredRequests: 2,
            uncachedInputTokens: 200,
            outputTokens: 100,
            cacheReadTokens: 20,
            cacheWriteTokens: 10,
          },
        ]);
        // Events are kept 90 days, so a longer window reads no further back.
        await db.kysely
          .insertInto("app.usage_events")
          .values([event(U2, "a", 89), event(U2, "a", 91)])
          .execute();
        const long = await json(await usageMe("?days=92"));
        expect(accepts.gatewayMemberUsage(long)).toBe(true);
        expect(long.usage.daily).toHaveLength(92);
        expect(long.tokenMix[0].measuredRequests).toBe(4);
      });

      test("models are the ones the caller's key is offered", async () => {
        const m = models();
        const offered = m.offeredModels;
        const seen: (string | undefined)[] = [];
        m.offeredModels = async (k) => {
          seen.push(k);
          return offered(k);
        };
        try {
          const none = await json(await usageMe());
          expect(none.models).toEqual([]);
          expect(seen).toEqual([]);
          await withDefault();
          await m.keys.ensureKey(U2);
          const key = await m.keys.getActiveKeyPlaintext(U2);
          const body = await json(await usageMe());
          expect(seen).toEqual([key]);
          expect(accepts.gatewayMemberUsage(body)).toBe(true);
          expect(body.models.map((x: { id: string }) => x.id)).toEqual(
            await offered(key ?? ""),
          );
          expect(body.models[0]).toMatchObject({
            name: body.models[0].id,
            providerName: "Open CoWork",
            providerId: OCW_DESKTOP_PROVIDER_ID,
            upstreamModelId: body.models[0].id,
            seriesId: body.models[0].id,
          });
        } finally {
          m.offeredModels = offered;
        }
      });

      test("models carry listed prices per 1M tokens", async () => {
        await withDefault();
        await models().keys.ensureKey(U2);
        await db.kysely
          .insertInto("app.model_prices")
          .values([
            {
              model: "claude-sonnet-5-5",
              effective_from: new Date(NOW - 86_400_000),
              input_per_mtok: "3",
              output_per_mtok: "15",
              cache_read_per_mtok: "0.3",
              cache_write_per_mtok: "3.75",
              source: "reference",
            },
          ])
          .execute();
        const body = await json(await usageMe());
        expect(accepts.gatewayMemberUsage(body)).toBe(true);
        const price = (id: string) =>
          body.models.find((x: { id: string }) => x.id === id)?.price;
        expect(price("claude-sonnet-5-5")).toEqual({
          input: 3,
          output: 15,
          cacheRead: 0.3,
          cacheWrite: 3.75,
          contextTiers: [],
        });
        expect(price("claude-haiku-5-5")).toBeNull();
      });

      test("the model list throwing answers models: [] and warns", async () => {
        await withDefault();
        await models().keys.ensureKey(U2);
        const m = models();
        const offered = m.offeredModels;
        m.offeredModels = async () => {
          throw new Error("cpa down");
        };
        const lines: string[] = [];
        const log = deps.log;
        deps.log = (l) => lines.push(l);
        try {
          const res = await usageMe();
          expect(res.status).toBe(200);
          expect((await json(res)).models).toEqual([]);
        } finally {
          deps.log = log;
          m.offeredModels = offered;
        }
        expect(lines).toContain("warn: member usage without the model list");
      });

      test("no usage answers zeros", async () => {
        const lines: string[] = [];
        const log = deps.log;
        deps.log = (l) => lines.push(l);
        let res: Response;
        try {
          res = await usageMe();
        } finally {
          deps.log = log;
        }
        expect(lines).not.toContain(
          "warn: member usage without the model list",
        );
        expect(res.status).toBe(200);
        const body = await json(res);
        expect(accepts.gatewayMemberUsage(body)).toBe(true);
        expect(body.usage.totalTokens).toBe(0);
        expect(body.usage.daily).toHaveLength(30);
        expect(body.tokenMix).toEqual([]);
      });

      test("usage needs a session, models and 1..92 days", async () => {
        const anon = await request(app, "GET", "/v1/gateway/usage/me", {});
        expect(anon.status).toBe(401);
        for (const q of ["?days=0", "?days=93", "?days=1.5", "?days=x"]) {
          const bad = await usageMe(q);
          expect(bad.status, q).toBe(400);
          expect((await json(bad)).error, q).toBe("invalid_request");
        }
        expect((await json(await usageMe("?days=1"))).usage.daily).toHaveLength(
          1,
        );
        const saved = deps.models;
        deps.models = undefined;
        try {
          const off = await usageMe();
          expect(off.status).toBe(503);
          expect(await json(off)).toEqual({ error: "models_not_configured" });
        } finally {
          deps.models = saved;
        }
      });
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

  const DAY_END = "2026-12-14T00:00:00Z";
  const WEEK_END = "2026-12-16T13:00:00Z";
  const fields = (b: {
    allowRequestReset: boolean;
    canRequestReset: boolean;
    resetRequestStatus: string | null;
  }) => [b.allowRequestReset, b.canRequestReset, b.resetRequestStatus];
  const none = { pending: false, statuses: {}, extensions: {} };

  test("an_exhausted_bucket_can_be_asked_for", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 5, DAY_END), win(604800, 20, 19.8, WEEK_END)]),
    });
    expect(status.buckets.map(fields)).toEqual([
      [true, true, null],
      [true, false, null],
    ]);
    expect(accepts.gatewayUsageStatus(status)).toBe(true);
  });

  test("a_pending_request_blocks_every_bucket", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 5, DAY_END), win(604800, 20, 20, WEEK_END)]),
      resets: { ...none, pending: true, statuses: { w86400: "pending" } },
    });
    expect(status.buckets.map(fields)).toEqual([
      [true, false, "pending"],
      [true, false, null],
    ]);
  });

  test("a_denied_bucket_says_so_and_cannot_be_asked_again", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 5, DAY_END), win(604800, 20, 20, WEEK_END)]),
      resets: { ...none, statuses: { w86400: "denied" } },
    });
    expect(status.buckets.map(fields)).toEqual([
      [true, false, "denied"],
      [true, true, null],
    ]);
  });

  test("a_declined_bucket_reset_by_another_approval_says_approved", () => {
    // A week request was declined, then the day's approval reset the week too.
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 5, 0, DAY_END), win(604800, 20, 0, WEEK_END)]),
      resets: {
        ...none,
        statuses: { w86400: "approved", w604800: "denied" },
        extensions: { w86400: 5_000_000, w604800: 20_000_000 },
      },
    });
    expect(status.buckets.map(fields)).toEqual([
      [true, false, "approved"],
      [true, false, "approved"],
    ]);
  });

  test("a_pending_request_wins_over_an_extension", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(604800, 20, 20, WEEK_END)]),
      resets: {
        ...none,
        pending: true,
        statuses: { w604800: "pending" },
        extensions: { w604800: 20_000_000 },
      },
    });
    expect(status.buckets.map(fields)).toEqual([[true, false, "pending"]]);
  });

  test("an_extension_is_added_to_allowance_and_used", () => {
    const status = gatewayUsageOf({
      ...base,
      row: row([win(86400, 30, 2, DAY_END)]),
      resets: { ...none, extensions: { w86400: 30_000_000 } },
    });
    expect(status.state).toBe("within_limit");
    expect(status.buckets[0]).toMatchObject({
      baseAllowanceMicroUsd: 30_000_000,
      extensionMicroUsd: 30_000_000,
      allowanceMicroUsd: 60_000_000,
      usedMicroUsd: 32_000_000,
      remainingMicroUsd: 28_000_000,
      resetRequestStatus: "approved",
    });
    expect(accepts.gatewayUsageStatus(status)).toBe(true);
  });

  test("plan_only_buckets_stay_closed", () => {
    const status = gatewayUsageOf({
      ...base,
      plans: [
        { period: "day", limitUsd: 2 },
        { period: "week", limitUsd: 10 },
      ],
    });
    expect(status.buckets.map(fields)).toEqual([
      [false, false, null],
      [false, false, null],
    ]);
  });
});
