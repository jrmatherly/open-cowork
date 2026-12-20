import { beforeAll, beforeEach, expect, test } from "vitest";
import { gatewayUsageOf, rowOf } from "../http/routes/budgets.js";
import type { KeyRow } from "../models/key-billing-client.js";
import { setDefaultBudget } from "../models/plans.js";
import { buildModels } from "../models/wiring.js";
import { ADMIN, seedUser, U1, U2, U3 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { fakeBilling, fakeCpa } from "../testing/models.js";
import { requestReset, resetStateOf } from "./usage-reset.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();
const HOUR = 3_600_000;

forEachServerEngine(
  "request admin routes",
  ({ db, deps, app, idp, clock, config }) => {
    let admin = "";
    let member = "";
    let billing = fakeBilling();
    const call = (method: string, path: string, cookie = admin) =>
      request(app, method, path, {
        host: ADMIN,
        cookie,
        body: method === "GET" ? undefined : {},
      });

    beforeAll(async () => {
      admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 })).cookie ?? "";
      member =
        (await runLogin(app, idp, { host: ADMIN, sub: U2 })).cookie ?? "";
      await seedUser(db, U3);
    });

    beforeEach(async () => {
      for (const t of [
        "app.member_requests",
        "app.llm_keys",
        "app.budgets",
      ] as const)
        await db.kysely.deleteFrom(t).execute();
      billing = fakeBilling();
      deps.models = buildModels(deps, { cpa: fakeCpa(), billing });
    });

    /** U2 with a key whose day and week are both spent out. */
    async function exhausted() {
      const d = {
        ...deps,
        models: deps.models as NonNullable<typeof deps.models>,
      };
      await setDefaultBudget(
        d,
        {
          weeklyUsd: 50,
          dailyUsd: 20,
          concurrency: 3,
          weeklyReset: "Wed 13:00",
        },
        { kind: "system" },
      );
      await d.models.keys.ensureKey(U2);
      const { caller_scope } = await db.kysely
        .selectFrom("app.llm_keys")
        .select("caller_scope")
        .where("user_id", "=", U2)
        .where("status", "=", "active")
        .executeTakeFirstOrThrow();
      const win = (id: string, period: number, limit: number) => ({
        id,
        name: id,
        period_seconds: period,
        started: true,
        blocked: true,
        end_at: new Date(clock.now() + 6 * HOUR).toISOString(),
        dimensions: [
          {
            metric: "amount" as const,
            limit,
            used: limit,
            remaining: 0,
            used_percent: 100,
            blocked: true,
          },
        ],
      });
      const row: KeyRow = {
        scope: caller_scope ?? "",
        in_config: true,
        plan_id: "plan-1",
        concurrency_limit: 3,
        current_concurrency: 0,
        blocked: true,
        unlimited: false,
        windows: [win("wd", 86400, 20), win("ww", 604800, 50)],
      };
      billing.keyRows = [row];
      const ask = async (id: string) => {
        const now = new Date(clock.now());
        const status = gatewayUsageOf({
          orgId: config.org.id,
          memberId: U2,
          now,
          row: (await rowOf(d, U2)) as KeyRow,
          resets: await resetStateOf(d, U2, now),
        });
        const bucket = status.buckets.find((b) => b.id === id);
        if (bucket === undefined) throw new Error(`no bucket ${id}`);
        return requestReset(d, { userId: U2, bucket, reason: "Need it" });
      };
      return { ask };
    }

    test("admin_list_puts_pending_first_with_emails", async () => {
      const t = clock.now();
      const at = (ms: number) => new Date(t + ms);
      const detail = JSON.stringify({
        timeframe: "day",
        policyName: "Default",
        baseAllowanceMicroUsd: 20_000_000,
        allowanceMicroUsd: 20_000_000,
        usedMicroUsd: 20_000_000,
      });
      const row = (
        id: string,
        user: string,
        status: "pending" | "approved",
        created: number,
      ) => ({
        id,
        kind: "usage_reset" as const,
        user_id: user,
        status,
        subject: "wd",
        reason: `reason ${id.slice(-1)}`,
        detail,
        expires_at: at(6 * HOUR),
        created_at: at(created),
        reviewed_by: status === "approved" ? U1 : null,
        reviewed_at: status === "approved" ? at(created + 1000) : null,
      });
      const ids = [1, 2, 3].map(
        (n) => `00000000-0000-4000-8000-00000000010${n}`,
      );
      await db.kysely
        .insertInto("app.member_requests")
        .values([
          row(ids[0] as string, U2, "approved", -3000),
          row(ids[1] as string, U2, "pending", -1000),
          row(ids[2] as string, U3, "pending", -2000),
        ])
        .execute();
      const res = await call("GET", "/api/admin/requests");
      expect(res.status).toBe(200);
      const { requests } = await json(res);
      expect(
        requests.map((r: { id: string; email: string; status: string }) => [
          r.id,
          r.email,
          r.status,
        ]),
      ).toEqual([
        [ids[2], `${U3}@x.test`, "pending"],
        [ids[1], `${U2}@x.test`, "pending"],
        [ids[0], `${U2}@x.test`, "approved"],
      ]);
      expect(requests[2]).toMatchObject({
        kind: "usage_reset",
        userId: U2,
        reason: "reason 1",
        reviewedBy: `${U1}@x.test`,
        timeframe: "day",
        policyName: "Default",
        usedMicroUsd: 20_000_000,
        baseAllowanceMicroUsd: 20_000_000,
        allowanceMicroUsd: 20_000_000,
        expiresAt: at(6 * HOUR).toISOString(),
        createdAt: at(-3000).toISOString(),
      });
      expect(requests[0].reviewedBy).toBeNull();
    });

    test("approve_and_decline_answer_204", async () => {
      const { ask } = await exhausted();
      const day = await ask("wd");
      const ok = await call("POST", `/api/admin/requests/${day.id}/approve`);
      expect(ok.status).toBe(204);
      expect(billing.resets).toHaveLength(1);
      const again = await call("POST", `/api/admin/requests/${day.id}/approve`);
      expect(again.status).toBe(409);
      expect((await json(again)).error).toBe("request_not_pending");
      // The reset cleared both windows: spend the week out again to ask for it.
      billing.keyRows = (billing.keyRows ?? []).map((r) => ({
        ...r,
        windows: r.windows.map((w) => ({
          ...w,
          dimensions: w.dimensions.map((x) => ({ ...x, used: x.limit })),
        })),
      }));
      const week = await ask("ww");
      const no = await call("POST", `/api/admin/requests/${week.id}/decline`);
      expect(no.status).toBe(204);
      const rows = await db.kysely
        .selectFrom("app.member_requests")
        .select(["subject", "status"])
        .orderBy("subject")
        .execute();
      expect(rows).toEqual([
        { subject: "wd", status: "approved" },
        { subject: "ww", status: "denied" },
      ]);
    });

    test("a_member_is_403_on_the_admin_routes", async () => {
      const { ask } = await exhausted();
      const r = await ask("wd");
      for (const [method, path] of [
        ["GET", "/api/admin/requests"],
        ["POST", `/api/admin/requests/${r.id}/approve`],
        ["POST", `/api/admin/requests/${r.id}/decline`],
      ] as const)
        expect((await call(method, path, member)).status, path).toBe(403);
      expect(billing.resets).toEqual([]);
    });

    test("an_id_that_is_not_a_uuid_is_404", async () => {
      for (const id of ["x", "1", "00000000-0000-4000-8000-00000000010"]) {
        for (const op of ["approve", "decline"]) {
          const res = await call("POST", `/api/admin/requests/${id}/${op}`);
          expect(res.status, id).toBe(404);
          expect(await json(res)).toEqual({ error: "not_found" });
        }
      }
      const unknown = await call(
        "POST",
        "/api/admin/requests/00000000-0000-4000-8000-0000000001ff/approve",
      );
      expect(unknown.status).toBe(404);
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
