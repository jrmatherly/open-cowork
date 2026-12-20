import { accepts } from "@open-cowork/contract";
import type { Db } from "@open-cowork/core";
import { forEachPostgresPair } from "@open-cowork/core/testing";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import type { Principal } from "../http/principal.js";
import { gatewayUsageOf, rowOf } from "../http/routes/budgets.js";
import { ensureOrg } from "../identity/login.js";
import { CpaAuthFailed, UpstreamUnavailable } from "../models/errors.js";
import type { KeyRow } from "../models/key-billing-client.js";
import { setDefaultBudget } from "../models/plans.js";
import { buildModels } from "../models/wiring.js";
import {
  createDesktopSessionRow,
  lastAuditOf,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import {
  type FakeClock,
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { fakeBilling, fakeCpa } from "../testing/models.js";
import {
  approveReset,
  declineReset,
  listResetRequests,
  requestReset,
  resetStateOf,
} from "./usage-reset.js";

const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};
const HOUR = 3_600_000;
const admin = { userId: U1, isAdmin: true } as Principal;
const asAdmin = { kind: "user" as const, userId: U1, isAdmin: true };

const spend = (limit: number, used: number) => ({
  metric: "amount" as const,
  limit,
  used,
  remaining: limit - used,
  used_percent: (used / limit) * 100,
  blocked: used >= limit,
});

/** The member's key as the plugin lists it: the day spent out (so the row is blocked), the week at 40%. */
function keyRowOf(
  scope: string,
  clock: FakeClock,
  o: { weekUsed?: number } = {},
): KeyRow {
  const at = (ms: number) => new Date(clock.now() + ms).toISOString();
  return {
    scope,
    in_config: true,
    plan_id: "plan-1",
    plan_name: "Default",
    concurrency_limit: 3,
    current_concurrency: 0,
    // The plugin blocks the row when any window is blocked (p: quota.go:109-110).
    blocked: true,
    unlimited: false,
    windows: [
      {
        id: "wd",
        name: "daily",
        period_seconds: 86400,
        started: true,
        blocked: true,
        end_at: at(6 * HOUR),
        dimensions: [spend(20, 20)],
      },
      {
        id: "ww",
        name: "weekly",
        period_seconds: 604800,
        started: true,
        blocked: false,
        end_at: at(72 * HOUR),
        dimensions: [spend(50, o.weekUsed ?? 20)],
      },
    ],
  };
}

type World = Awaited<ReturnType<typeof worldOn>>;

/** Models on shared fakes over each of `dbs`, a default budget, and U2's key exhausted for the day. */
async function worldOn(
  dbs: Db[],
  config: Parameters<typeof makeTestDeps>[0]["config"],
  clock: FakeClock,
) {
  const cpa = fakeCpa();
  const billing = fakeBilling();
  const all = dbs.map((db) => {
    const base = makeTestDeps({ db, config }, { now: clock.now });
    return { ...base, models: buildModels(base, { cpa, billing }) };
  });
  const deps = all[0] as (typeof all)[number];
  await setDefaultBudget(deps, DEF, { kind: "system" });
  await deps.models.keys.ensureKey(U2);
  const scope = async () =>
    (
      await deps.db.kysely
        .selectFrom("app.llm_keys")
        .select("caller_scope")
        .where("user_id", "=", U2)
        .where("status", "=", "active")
        .executeTakeFirstOrThrow()
    ).caller_scope ?? "";
  billing.keyRows = [keyRowOf(await scope(), clock)];
  const status = async (d = deps) => {
    const now = new Date(clock.now());
    const row = await rowOf(d, U2);
    if (row === undefined) throw new Error("no plugin row");
    return gatewayUsageOf({
      orgId: config.org.id,
      memberId: U2,
      now,
      row,
      resets: await resetStateOf(d, U2, now),
    });
  };
  const bucket = async (id: string, d = deps) => {
    const b = (await status(d)).buckets.find((x) => x.id === id);
    if (b === undefined) throw new Error(`no bucket ${id}`);
    return b;
  };
  const ask = async (id = "wd", d = deps) =>
    requestReset(d, {
      userId: U2,
      bucket: await bucket(id, d),
      reason: "Need it",
    });
  const rowById = (id: string) =>
    deps.db.kysely
      .selectFrom("app.member_requests")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  return { all, deps, cpa, billing, scope, status, bucket, ask, rowById };
}

forEachServerEngine("usage reset requests", ({ db, config, clock }) => {
  let w: World;
  beforeAll(async () => {
    await seedUser(db, U1);
    await seedUser(db, U2);
  });
  beforeEach(async () => {
    for (const t of [
      "app.member_requests",
      "app.llm_keys",
      "app.budgets",
    ] as const)
      await db.kysely.deleteFrom(t).execute();
    w = await worldOn([db], config, clock);
  });
  const approve = (id: string, d = w.deps) =>
    approveReset(d, { id, actor: admin });

  test("request_stores_the_bucket_and_answers_the_client_shape", async () => {
    const r = await w.ask();
    expect(accepts.gatewayUsageResetRequest(r)).toBe(true);
    expect(r).toMatchObject({
      memberId: U2,
      memberEmail: `${U2}@x.test`,
      bucketId: "wd",
      timeframe: "day",
      status: "pending",
      usedMicroUsd: 20_000_000,
      baseAllowanceMicroUsd: 20_000_000,
    });
    const a = await lastAuditOf(db, "usage_reset.request");
    expect(a).toMatchObject({
      actorSub: U2,
      targetType: "member_request",
      targetId: r.id,
      result: "ok",
      after: { bucketId: "wd", timeframe: "day" },
    });
    expect(JSON.stringify(a)).not.toContain("Need it");
  });

  test("approve_resets_the_members_key_and_records_grants", async () => {
    const r = await w.ask();
    const [day, week] = (await w.status()).buckets;
    await approve(r.id);
    expect(w.billing.resets).toEqual([[await w.scope()]]);
    const row = await w.rowById(r.id);
    expect(row).toMatchObject({ status: "approved", reviewed_by: U1 });
    expect((row.detail as { grants: unknown }).grants).toEqual([
      { bucketId: "wd", usedMicroUsd: 20_000_000, resetAt: day?.resetAt },
      { bucketId: "ww", usedMicroUsd: 20_000_000, resetAt: week?.resetAt },
    ]);
    const state = await resetStateOf(w.deps, U2, new Date(clock.now()));
    expect(state).toEqual({
      pending: false,
      statuses: { wd: "approved" },
      extensions: { wd: 20_000_000, ww: 20_000_000 },
    });
    expect(await lastAuditOf(db, "usage_reset.approve")).toMatchObject({
      result: "ok",
      after: {
        userId: U2,
        bucketId: "wd",
        grants: expect.arrayContaining([
          expect.objectContaining({ bucketId: "wd", usedMicroUsd: 20_000_000 }),
        ]),
      },
    });
  });

  test("approve_then_status_route_shows_added", async () => {
    const r = await w.ask();
    await approve(r.id);
    const bearer = await createDesktopSessionRow(db, U2);
    const res = await request(
      createApp(w.deps),
      "GET",
      "/v1/gateway/usage-limits/me",
      { bearer },
    );
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const body: any = await res.json();
    expect(accepts.gatewayUsageStatus(body)).toBe(true);
    expect(body.buckets[0]).toMatchObject({
      id: "wd",
      extensionMicroUsd: 20_000_000,
      allowanceMicroUsd: 40_000_000,
      usedMicroUsd: 20_000_000,
      remainingMicroUsd: 20_000_000,
      resetRequestStatus: "approved",
    });
    expect(body.state).toBe("within_limit");
  });

  test("the_day_extension_ends_at_the_days_reset_and_the_weeks_stays", async () => {
    const r = await w.ask();
    await approve(r.id);
    clock.advance(7 * HOUR);
    const state = await resetStateOf(w.deps, U2, new Date(clock.now()));
    expect(state).toEqual({
      pending: false,
      statuses: {},
      extensions: { ww: 20_000_000 },
    });
    const [day, week] = (await w.status()).buckets;
    expect(day).toMatchObject({
      extensionMicroUsd: 0,
      resetRequestStatus: null,
    });
    expect(week).toMatchObject({
      extensionMicroUsd: 20_000_000,
      allowanceMicroUsd: 70_000_000,
    });
    expect(accepts.gatewayUsageStatus(await w.status())).toBe(true);
  });

  test("a_reset_that_did_not_apply_is_unconfirmed", async () => {
    const r = await w.ask();
    w.billing.failReset = new UpstreamUnavailable();
    await expect(approve(r.id)).rejects.toMatchObject({
      status: 503,
      code: "reset_unconfirmed",
      message: expect.stringContaining("Check the member's usage"),
    });
    expect((await w.rowById(r.id)).status).toBe("pending");
    expect(w.billing.resets).toEqual([]);
    const [day] = (await w.status()).buckets;
    expect(day?.usedMicroUsd).toBe(20_000_000);
    expect(await lastAuditOf(db, "usage_reset.approve")).toMatchObject({
      result: "error",
      after: { error: "reset_unconfirmed" },
    });
    expect(
      (await lastAuditOf(db, "usage_reset.approve"))?.after,
    ).not.toHaveProperty("grants");
  });

  test("a_reset_that_applied_but_answered_late_is_approved", async () => {
    const r = await w.ask();
    w.billing.lateReset = new UpstreamUnavailable();
    await approve(r.id);
    const row = await w.rowById(r.id);
    expect(row.status).toBe("approved");
    expect(
      (row.detail as { grants: { usedMicroUsd: number }[] }).grants.map(
        (g) => g.usedMicroUsd,
      ),
    ).toEqual([20_000_000, 20_000_000]);
    expect(w.billing.resets).toHaveLength(1);
    expect(await lastAuditOf(db, "usage_reset.approve")).toMatchObject({
      result: "ok",
      after: {
        confirmedBy: "re-read",
        grants: expect.arrayContaining([
          expect.objectContaining({ bucketId: "wd", usedMicroUsd: 20_000_000 }),
        ]),
      },
    });
    const [day] = (await w.status()).buckets;
    expect(day?.extensionMicroUsd).toBe(20_000_000);
  });

  test("a_failed_re_read_is_also_unconfirmed", async () => {
    const r = await w.ask();
    w.billing.failReset = new UpstreamUnavailable();
    const list = w.billing.listKeys;
    let reads = 0;
    w.billing.listKeys = async () => {
      reads += 1;
      if (reads > 1) throw new UpstreamUnavailable();
      return list();
    };
    await expect(approve(r.id)).rejects.toMatchObject({
      status: 503,
      code: "reset_unconfirmed",
    });
    expect(reads).toBe(2);
    expect((await w.rowById(r.id)).status).toBe("pending");
  });

  test("a_refused_management_key_rolls_back_without_a_re_read", async () => {
    const r = await w.ask();
    w.billing.failReset = new CpaAuthFailed();
    const list = w.billing.listKeys;
    let reads = 0;
    w.billing.listKeys = async () => {
      reads += 1;
      return list();
    };
    await expect(approve(r.id)).rejects.toBeInstanceOf(CpaAuthFailed);
    expect(reads).toBe(1);
    expect((await w.rowById(r.id)).status).toBe("pending");
    expect(
      (await lastAuditOf(db, "usage_reset.approve"))?.after,
    ).not.toHaveProperty("grants");
  });

  test("a_plugin_down_at_the_key_read_is_upstream_unavailable", async () => {
    const r = await w.ask();
    w.billing.fail = new UpstreamUnavailable();
    await expect(approve(r.id)).rejects.toMatchObject({
      status: 503,
      code: "upstream_unavailable",
    });
    w.billing.fail = undefined;
    expect((await w.rowById(r.id)).status).toBe("pending");
    // The audit log is append-only and shared by this file's tests: none of its rows is for this request.
    expect((await lastAuditOf(db, "usage_reset.approve"))?.targetId).not.toBe(
      r.id,
    );
    expect(w.billing.resets).toEqual([]);
  });

  test("approval_after_the_plan_was_unbound_is_409", async () => {
    const r = await w.ask();
    w.billing.keyRows = [
      { ...keyRowOf(await w.scope(), clock), unlimited: true },
    ];
    await expect(approve(r.id)).rejects.toMatchObject({
      status: 409,
      code: "reset_not_available",
    });
    expect(w.billing.resets).toEqual([]);
    expect((await w.rowById(r.id)).status).toBe("pending");
  });

  test("a_second_approve_is_409_and_resets_once", async () => {
    const r = await w.ask();
    const settled = await Promise.allSettled([
      approve(r.id),
      approve(r.id),
      declineReset(w.deps, { id: r.id, actor: admin }),
    ]);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    for (const s of settled.filter((s) => s.status === "rejected"))
      expect((s as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: "request_not_pending",
      });
    expect(w.billing.resets.length).toBeLessThanOrEqual(1);
    const row = await w.rowById(r.id);
    expect(w.billing.resets).toHaveLength(row.status === "approved" ? 1 : 0);
    await expect(approve(r.id)).rejects.toMatchObject({
      status: 409,
      code: "request_not_pending",
    });
  });

  test("decline_marks_denied_and_blocks_the_bucket_until_it_resets", async () => {
    const r = await w.ask();
    await declineReset(w.deps, { id: r.id, actor: admin });
    expect(await w.rowById(r.id)).toMatchObject({
      status: "denied",
      reviewed_by: U1,
    });
    expect(await lastAuditOf(db, "usage_reset.deny")).toMatchObject({
      result: "ok",
      after: { userId: U2, bucketId: "wd" },
    });
    expect(await w.bucket("wd")).toMatchObject({
      canRequestReset: false,
      resetRequestStatus: "denied",
    });
    await expect(w.ask()).rejects.toMatchObject({
      status: 409,
      code: "reset_not_available",
    });
    expect(w.billing.resets).toEqual([]);
    clock.advance(7 * HOUR);
    expect((await w.ask()).status).toBe("pending");
  });

  test("a_pending_request_expires_with_its_window", async () => {
    const r = await w.ask();
    clock.advance(7 * HOUR);
    expect(
      (await resetStateOf(w.deps, U2, new Date(clock.now()))).pending,
    ).toBe(false);
    const listed = await listResetRequests(w.deps, new Date(clock.now()));
    expect(listed.map((x) => [x.id, x.status])).toEqual([[r.id, "expired"]]);
    await expect(approve(r.id)).rejects.toMatchObject({
      status: 409,
      code: "request_not_pending",
    });
    expect((await w.ask()).status).toBe("pending");
  });

  test("asking_again_after_the_window_needs_no_list_first", async () => {
    // The member's POST expires the ended request itself (R6), before its pending check.
    await w.ask();
    clock.advance(7 * HOUR);
    expect((await w.ask()).status).toBe("pending");
  });

  test("one_pending_request_per_member", async () => {
    w.billing.keyRows = [keyRowOf(await w.scope(), clock, { weekUsed: 50 })];
    const week = await w.bucket("ww");
    await w.ask("wd");
    await expect(w.ask("ww")).rejects.toMatchObject({
      status: 409,
      code: "request_pending",
    });
    await expect(
      requestReset(w.deps, { userId: U2, bucket: week, reason: "again" }),
    ).rejects.toMatchObject({ status: 409, code: "request_pending" });
    const rows = await db.kysely
      .selectFrom("app.member_requests")
      .select("subject")
      .execute();
    expect(rows).toEqual([{ subject: "wd" }]);
  });

  test("approval_uses_the_current_key", async () => {
    const r = await w.ask();
    const old = await w.scope();
    await w.deps.models.keys.rotate(U2, asAdmin);
    const fresh = await w.scope();
    expect(fresh).not.toBe(old);
    w.billing.keyRows = [keyRowOf(fresh, clock)];
    await approve(r.id);
    expect(w.billing.resets).toEqual([[fresh]]);
  });

  test("approval_without_a_key_is_409_and_stays_pending", async () => {
    const r = await w.ask();
    w.billing.keyRows = [];
    await expect(approve(r.id)).rejects.toMatchObject({
      status: 409,
      code: "no_model_key",
    });
    await w.deps.models.keys.revoke(U2, asAdmin);
    await expect(approve(r.id)).rejects.toMatchObject({
      status: 409,
      code: "no_model_key",
    });
    expect((await w.rowById(r.id)).status).toBe("pending");
    expect(w.billing.resets).toEqual([]);
  });

  test("an_unknown_id_is_404", async () => {
    await expect(
      approve("00000000-0000-4000-8000-0000000000ff"),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});

forEachPostgresPair(
  "usage reset requests on PostgreSQL",
  ({ a, b, config }) => {
    const clock = fakeClock();
    async function setup() {
      await ensureOrg(a, config.org);
      await seedUser(a, U1);
      await seedUser(a, U2);
      return worldOn([a, b], config, clock);
    }

    test("parallel_approvals_reset_once", async () => {
      const w = await setup();
      const r = await w.ask();
      const settled = await Promise.allSettled(
        [0, 1, 2, 3].map((i) =>
          approveReset(w.all[i % 2] as World["deps"], {
            id: r.id,
            actor: admin,
          }),
        ),
      );
      expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
      for (const s of settled.filter((s) => s.status === "rejected"))
        expect((s as PromiseRejectedResult).reason).toMatchObject({
          status: 409,
          code: "request_not_pending",
        });
      expect(w.billing.resets).toHaveLength(1);
    });

    test("an_approval_racing_a_decline_has_one_winner", async () => {
      const w = await setup();
      const r = await w.ask();
      const settled = await Promise.allSettled([
        approveReset(w.all[0] as World["deps"], { id: r.id, actor: admin }),
        declineReset(w.all[1] as World["deps"], { id: r.id, actor: admin }),
      ]);
      expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
      expect(
        (settled.find((s) => s.status === "rejected") as PromiseRejectedResult)
          .reason,
      ).toMatchObject({ status: 409, code: "request_not_pending" });
      const row = await a.kysely
        .selectFrom("app.member_requests")
        .select("status")
        .where("id", "=", r.id)
        .executeTakeFirstOrThrow();
      expect(w.billing.resets).toHaveLength(row.status === "approved" ? 1 : 0);
    });

    test("parallel_posts_make_one_row", async () => {
      const w = await setup();
      const bucket = await w.bucket("wd");
      const settled = await Promise.allSettled(
        w.all.map((d) =>
          requestReset(d, { userId: U2, bucket, reason: "Need it" }),
        ),
      );
      expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
      expect(
        (settled.find((s) => s.status === "rejected") as PromiseRejectedResult)
          .reason,
      ).toMatchObject({ status: 409, code: "request_pending" });
      const rows = await a.kysely
        .selectFrom("app.member_requests")
        .select("id")
        .execute();
      expect(rows).toHaveLength(1);
    });
  },
);
