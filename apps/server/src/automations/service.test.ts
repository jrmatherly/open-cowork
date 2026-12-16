import { randomUUID } from "node:crypto";
import type { V1Job, V1JobCondition } from "@kubernetes/client-node";
import { hashToken, listAudit } from "@open-cowork/core";
import { testAutomationsConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { HttpError, toErrorBody } from "../http/errors.js";
import { revokeWorkloadTokens } from "../mcp/tokens.js";
import { BudgetNotConfigured, SeatLimitError } from "../models/errors.js";
import { lastAuditOf, seedUser, U1, U2 } from "../testing/identity.js";
import { FakeAutomationCluster, forEachServerEngine } from "../testing/kit.js";
import {
  type ReconcileDeps,
  reconcileAutomations,
  rotateDueTokens,
} from "./reconcile.js";
import { objectName } from "./render.js";
import type { AutomationInput } from "./schema.js";
import { type Actor, AutomationService } from "./service.js";

const MODEL = "claude-sonnet-5-5";
const admin: Actor = { userId: U1, ip: "10.0.0.1" };

class FakeKeys {
  ensureKeyCalls = 0;
  plaintext: string | null = "ocw_k_OLD";
  fail: Error | null = null;
  /** Runs inside ensureKey, once. */
  during: (() => Promise<void>) | null = null;
  async ensureKey(_userId: string) {
    this.ensureKeyCalls++;
    if (this.fail) throw this.fail;
    const during = this.during;
    this.during = null;
    await during?.();
    return { llmKeyId: "k1", created: false };
  }
  async getActiveKeyPlaintext(_userId: string) {
    return this.plaintext;
  }
}

const input = (over: Partial<AutomationInput> = {}): AutomationInput => ({
  name: "daily-digest",
  schedule: "0 9 * * *",
  timeZone: "UTC",
  prompt: "Summarise my inbox",
  model: MODEL,
  enabled: true,
  activeDeadlineSeconds: 1800,
  ownerUserId: U1,
  ...over,
});

const secretValue = (
  cluster: FakeAutomationCluster,
  name: string,
  key: string,
) =>
  Buffer.from(
    cluster.secrets.get(name)?.data?.[key] ?? "",
    "base64",
  ).toString();

const condition = (type: string, reason?: string): V1JobCondition => ({
  type,
  status: "True",
  reason,
});

forEachServerEngine("automation service", ({ db, config: base, clock }) => {
  let cluster: FakeAutomationCluster;
  let keys: FakeKeys;
  let svc: AutomationService;
  let offered: string[];

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.automations").execute();
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.usage_events").execute();
    await db.kysely.deleteFrom("app.personal_agents").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2, { groups: [] });
    cluster = new FakeAutomationCluster();
    keys = new FakeKeys();
    offered = [MODEL];
    svc = new AutomationService({
      db,
      config: { ...base, automations: testAutomationsConfig },
      cluster,
      keys,
      offered: async () => offered,
      now: clock.now,
      log: () => {},
    });
  });

  const rowOf = (id: string) =>
    db.kysely
      .selectFrom("app.automations")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  const nameOf = async (id: string) => {
    const r = await rowOf(id);
    return `auto-${r.id.slice(0, 8)}-${r.name}`;
  };

  const auditsOf = async (action: string, id: string) =>
    (await listAudit(db, { limit: 200, action })).filter(
      (r) => r.targetId === id,
    ).length;

  const tokenCount = async () =>
    (await db.kysely.selectFrom("app.mcp_tokens").select("id").execute())
      .length;

  /** The Secret's COWORK_MCP_TOKEN is the token whose id the row stores. */
  const secretHoldsRowToken = async (id: string) => {
    const row = await rowOf(id);
    const t = await db.kysely
      .selectFrom("app.mcp_tokens")
      .select("sha256")
      .where("id", "=", row.mcp_token_id ?? "")
      .executeTakeFirstOrThrow();
    const plain = secretValue(cluster, await nameOf(id), "COWORK_MCP_TOKEN");
    return Buffer.from(t.sha256).equals(hashToken(plain));
  };

  const setStatus = (id: string, status: "suspended_no_key") =>
    db.kysely
      .updateTable("app.automations")
      .set({ status })
      .where("id", "=", id)
      .execute();

  test("create applies Secret then CronJob and audits", async () => {
    const v = await svc.create(input(), admin);
    const name = await nameOf(v.id);
    expect(cluster.ops).toEqual([
      `applySecret ${name}`,
      `applyCronJob ${name}`,
    ]);
    expect(secretValue(cluster, name, "TOKEN")).toBe("ocw_k_OLD");
    expect(await secretHoldsRowToken(v.id)).toBe(true);
    const audit = await lastAuditOf(db, "automation.create");
    expect(audit).toMatchObject({ actorSub: U1, targetId: v.id });
    expect(v).toMatchObject({
      name: "daily-digest",
      model: MODEL,
      status: "ok",
      promptPreview: "Summarise my inbox",
      applied: true,
    });
    expect(v.nextRunAt).not.toBeNull();
  });

  test("create surfaces 403 seat_limit_pending_d7", async () => {
    keys.fail = new SeatLimitError();
    await expect(svc.create(input(), admin)).rejects.toMatchObject({
      status: 403,
      code: "seat_limit_pending_d7",
    });
    expect(cluster.ops).toEqual([]);
  });

  test("create surfaces 503 budget_not_configured", async () => {
    keys.fail = new BudgetNotConfigured();
    await expect(svc.create(input(), admin)).rejects.toMatchObject({
      status: 503,
      code: "budget_not_configured",
    });
  });

  test("create answers 503 upstream_unavailable when the key is gone after ensureKey", async () => {
    keys.plaintext = null;
    await expect(svc.create(input(), admin)).rejects.toMatchObject({
      status: 503,
      code: "upstream_unavailable",
    });
  });

  test("create refuses an owner who is not a member, and creates no key", async () => {
    for (const ownerUserId of [U2, "no-such-user"])
      await expect(
        svc.create(input({ ownerUserId }), admin),
      ).rejects.toMatchObject({ status: 409, code: "owner_not_member" });
    expect(keys.ensureKeyCalls).toBe(0);
    expect(cluster.ops).toEqual([]);
  });

  test("create refuses a name already in use with 409 name_taken", async () => {
    await svc.create(input(), admin);
    await expect(svc.create(input(), admin)).rejects.toMatchObject({
      status: 409,
      code: "name_taken",
    });
  });

  test("a name taken between the check and the insert answers 409 name_taken and audits the failure", async () => {
    keys.during = async () => {
      await svc.create(input(), admin);
    };
    await expect(svc.create(input(), admin)).rejects.toMatchObject({
      status: 409,
      code: "name_taken",
    });
    expect(await lastAuditOf(db, "automation.create")).toMatchObject({
      result: "error",
      after: { error: "name_taken" },
    });
    expect(
      await db.kysely.selectFrom("app.automations").select("id").execute(),
    ).toHaveLength(1);
  });

  test("update keeps a stored model that is no longer offered, and refuses another", async () => {
    const { id } = await svc.create(input(), admin);
    offered = ["other-model"];
    expect((await svc.update(id, { enabled: false }, admin)).enabled).toBe(
      false,
    );
    await expect(
      svc.update(id, { model: "gone-model" }, admin),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  });

  test("update to an offered model resumes an invalid_model automation", async () => {
    const { id } = await svc.create(input(), admin);
    await db.kysely
      .updateTable("app.automations")
      .set({ status: "invalid_model" })
      .where("id", "=", id)
      .execute();
    offered = ["other-model"];
    expect((await svc.update(id, { prompt: "again" }, admin)).status).toBe(
      "invalid_model",
    );
    const v = await svc.update(id, { model: "other-model" }, admin);
    expect(v.status).toBe("ok");
    expect(cluster.cronJobs.get(await nameOf(id))?.spec?.suspend).toBe(false);
  });

  test("update and run-now refuse when the stored owner is no longer a member", async () => {
    const { id } = await svc.create(input(), admin);
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U1)
      .execute();
    keys.ensureKeyCalls = 0;
    await expect(svc.update(id, { prompt: "x" }, admin)).rejects.toMatchObject({
      status: 409,
      code: "owner_not_member",
    });
    await expect(svc.runNow(id, admin)).rejects.toMatchObject({
      status: 409,
      code: "owner_not_member",
    });
    expect(keys.ensureKeyCalls).toBe(0);
  });

  test("update refuses a change of name or ownerUserId", async () => {
    const { id } = await svc.create(input(), admin);
    await seedUser(db, "u3");
    for (const patch of [{ name: "other" }, { ownerUserId: "u3" }])
      await expect(svc.update(id, patch, admin)).rejects.toMatchObject({
        status: 400,
        code: "invalid_request",
      });
    const v = await svc.update(
      id,
      { name: "daily-digest", ownerUserId: U1, prompt: "new" },
      admin,
    );
    expect(v.promptPreview).toBe("new");
  });

  test("views carry the owner's email", async () => {
    const created = await svc.create(input(), admin);
    const email = `${U1}@x.test`;
    expect(created.ownerEmail).toBe(email);
    expect((await svc.get(created.id)).ownerEmail).toBe(email);
    expect((await svc.get(created.id)).prompt).toBe("Summarise my inbox");
    expect((await svc.list()).map((v) => v.ownerEmail)).toEqual([email]);
  });

  test("nextRunAt is null when disabled", async () => {
    const v = await svc.create(input({ enabled: false }), admin);
    expect(v.nextRunAt).toBeNull();
  });

  test("run-now creates a Job from the live CronJob, as kubectl does", async () => {
    const { id } = await svc.create(input(), admin);
    const { jobName } = await svc.runNow(id, admin);
    const job = cluster.jobs.get(jobName);
    const cj = cluster.cronJobs.get(await nameOf(id));
    expect(
      job?.metadata?.annotations?.["cronjob.kubernetes.io/instantiate"],
    ).toBe("manual");
    expect(job?.metadata?.labels).toEqual(
      cj?.spec?.jobTemplate.metadata?.labels,
    );
    expect(cj?.metadata?.uid).toBeDefined();
    expect(job?.metadata?.ownerReferences).toEqual([
      {
        apiVersion: "batch/v1",
        kind: "CronJob",
        name: cj?.metadata?.name,
        uid: cj?.metadata?.uid,
        controller: true,
      },
    ]);
    expect(job?.spec).toEqual(cj?.spec?.jobTemplate.spec);
  });

  test("run-now refuses while a Job is active", async () => {
    const { id } = await svc.create(input(), admin);
    cluster.runScheduled(await nameOf(id));
    await expect(svc.runNow(id, admin)).rejects.toMatchObject({
      status: 409,
      code: "already_running",
    });
  });

  test("run-now refuses a suspended automation", async () => {
    const { id } = await svc.create(input(), admin);
    for (const status of [
      "suspended_no_key",
      "suspended_access",
      "invalid_model",
    ] as const) {
      await db.kysely
        .updateTable("app.automations")
        .set({ status })
        .where("id", "=", id)
        .execute();
      keys.ensureKeyCalls = 0;
      const err = await svc.runNow(id, admin).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpError);
      expect(err).toMatchObject({
        status: 409,
        code: "automation_not_runnable",
      });
      expect(toErrorBody(err)).toEqual([
        409,
        {
          error: "automation_not_runnable",
          message: "This automation is paused until its problem is fixed.",
          status,
        },
      ]);
      expect(keys.ensureKeyCalls).toBe(0);
    }
    expect(cluster.jobs.size).toBe(0);
  });

  test("run_now_refused_over_budget", async () => {
    const agentId = randomUUID();
    await db.kysely
      .insertInto("app.personal_agents")
      .values({
        id: agentId,
        org_id: base.org.id,
        user_id: U1,
        name: "A",
        brief: "B",
        monthly_budget_micros: 1_000_000,
      })
      .execute();
    await db.kysely
      .insertInto("app.usage_events")
      .values({
        ts: new Date(clock.now()),
        user_id: U1,
        model: "m",
        provider: "p",
        in_tok: 1,
        out_tok: 1,
        cache_read_tok: 0,
        cache_write_tok: 0,
        cost_usd: "1",
        agent_id: agentId,
      })
      .execute();
    // Still `ok` until the next reconcile pass: run-now checks the budget itself.
    const { id } = await svc.create(input({ agentId }), admin);
    const err = await svc.runNow(id, admin).catch((e: unknown) => e);
    expect(toErrorBody(err)).toEqual([
      409,
      {
        error: "automation_not_runnable",
        message: "This automation is paused until its problem is fixed.",
        status: "suspended_over_budget",
      },
    ]);
    expect(cluster.jobs.size).toBe(0);
    await db.kysely
      .updateTable("app.personal_agents")
      .set({ monthly_budget_micros: null })
      .where("id", "=", agentId)
      .execute();
    await svc.runNow(id, admin);
    expect(cluster.jobs.size).toBe(1);
  });

  test("run_now_resumes_a_routine_whose_budget_was_raised", async () => {
    const agentId = randomUUID();
    await db.kysely
      .insertInto("app.personal_agents")
      .values({
        id: agentId,
        org_id: base.org.id,
        user_id: U1,
        name: "A",
        brief: "B",
        monthly_budget_micros: 5_000_000,
      })
      .execute();
    const { id } = await svc.create(input({ agentId }), admin);
    // As the reconciler left it while the budget was lower.
    await db.kysely
      .updateTable("app.automations")
      .set({ status: "suspended_over_budget" })
      .where("id", "=", id)
      .execute();
    await svc.apply(await svc.row(id), null);
    expect(cluster.cronJobs.get(await nameOf(id))?.spec?.suspend).toBe(true);
    await svc.runNow(id, admin);
    expect(cluster.jobs.size).toBe(1);
    expect((await svc.row(id)).status).toBe("ok");
    expect(cluster.cronJobs.get(await nameOf(id))?.spec?.suspend).toBe(false);
  });

  test("run-now applies the Secret before the Job", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    cluster.ops = [];
    keys.plaintext = "ocw_k_NEW";
    const { jobName } = await svc.runNow(id, admin);
    expect(cluster.ops).toEqual([
      `applySecret ${name}`,
      `createJob ${jobName}`,
    ]);
    expect(secretValue(cluster, name, "TOKEN")).toBe("ocw_k_NEW");
    expect(await secretHoldsRowToken(id)).toBe(true);
  });

  test("run-now on an unchanged automation writes no Secret and mints no token", async () => {
    const { id } = await svc.create(input(), admin);
    cluster.ops = [];
    const before = await tokenCount();
    const { jobName } = await svc.runNow(id, admin);
    expect(cluster.ops).toEqual([`createJob ${jobName}`]);
    expect(await tokenCount()).toBe(before);
  });

  test("run-now re-mints when the row's token has under 24 h left", async () => {
    const { id } = await svc.create(input(), admin);
    cluster.ops = [];
    clock.advance(49 * 3600_000);
    await svc.runNow(id, admin);
    expect(cluster.ops[0]).toBe(`applySecret ${await nameOf(id)}`);
    expect(await secretHoldsRowToken(id)).toBe(true);
  });

  test("run-now re-mints when the row's token was revoked", async () => {
    const { id } = await svc.create(input(), admin);
    const first = (await rowOf(id)).mcp_token_id;
    await revokeWorkloadTokens(
      db,
      { kind: "automation", subjectRef: id },
      new Date(clock.now()),
    );
    cluster.ops = [];
    const { jobName } = await svc.runNow(id, admin);
    expect(cluster.ops).toEqual([
      `applySecret ${await nameOf(id)}`,
      `createJob ${jobName}`,
    ]);
    expect((await rowOf(id)).mcp_token_id).not.toBe(first);
    expect(await secretHoldsRowToken(id)).toBe(true);
  });

  test("history lists pending runs first, then newest first", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const older = cluster.runScheduled(name);
    older.status = { startTime: new Date("2026-12-12T09:00:00Z") };
    const newer = cluster.runScheduled(name);
    newer.status = { startTime: new Date("2026-12-12T10:00:00Z") };
    const pending = cluster.runScheduled(name);
    expect((await svc.history(id)).map((r) => r.jobName)).toEqual(
      [pending, newer, older].map((j) => j.metadata?.name),
    );
  });

  test("owned returns the caller's row and throws not_found for another owner and for a row with no schedule kind", async () => {
    const { id } = await svc.create(input(), admin);
    expect((await svc.owned(id, U1)).id).toBe(id);
    const hidden = await svc.create(
      input({ name: "half-hourly", schedule: "*/30 9-17 * * 1-5" }),
      admin,
    );
    for (const [aid, user] of [
      [id, U2],
      [hidden.id, U1],
      ["nope", U1],
    ] as const)
      await expect(svc.owned(aid, user)).rejects.toMatchObject({
        status: 404,
        code: "not_found",
      });
    expect((await svc.listOwned(U1)).map((r) => r.id)).toEqual([id]);
  });

  test("archive suspends and restore clears archived_at; each is a no-op when repeated", async () => {
    const { id } = await svc.create(input({ title: "Daily digest" }), admin);
    expect((await rowOf(id)).title).toBe("Daily digest");
    const name = await nameOf(id);
    await svc.archive(id, admin);
    await svc.archive(id, admin);
    let row = await rowOf(id);
    expect(row.archived_at).toBeInstanceOf(Date);
    expect(row.enabled).toBe(false);
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
    expect(cluster.secrets.has(name)).toBe(true);
    expect(await auditsOf("automation.archive", id)).toBe(1);
    await svc.restore(id, admin);
    await svc.restore(id, admin);
    row = await rowOf(id);
    expect(row.archived_at).toBeNull();
    expect(row.enabled).toBe(false);
    expect(await auditsOf("automation.restore", id)).toBe(1);
  });

  test("archive revokes the row's MCP token and activate mints a new one", async () => {
    const { id } = await svc.create(input(), admin);
    const tokenId = (await rowOf(id)).mcp_token_id ?? "";
    await svc.archive(id, admin);
    const t = await db.kysely
      .selectFrom("app.mcp_tokens")
      .select("revoked_at")
      .where("id", "=", tokenId)
      .executeTakeFirstOrThrow();
    expect(t.revoked_at).not.toBeNull();
    await svc.restore(id, admin);
    await svc.update(id, { enabled: true }, admin);
    expect((await rowOf(id)).mcp_token_id).not.toBe(tokenId);
    expect(await secretHoldsRowToken(id)).toBe(true);
  });

  test("an archive whose cluster apply fails still answers, and a later apply with no key suspends the CronJob", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const apply = cluster.applyCronJob.bind(cluster);
    cluster.applyCronJob = async () => {
      throw new Error("apiserver down");
    };
    await expect(svc.archive(id, admin)).resolves.toBeUndefined();
    expect((await rowOf(id)).archived_at).toBeInstanceOf(Date);
    cluster.applyCronJob = apply;
    // As reconcileOne does for a disabled row (reconcile.ts: key is null when !enabled).
    await svc.apply(await svc.row(id), null);
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
  });

  test("an_admin_enable_unarchives", async () => {
    const { id } = await svc.create(input(), admin);
    await svc.archive(id, admin);
    await svc.update(id, { prompt: "Still archived" }, admin);
    expect((await rowOf(id)).archived_at).not.toBeNull();
    await svc.update(id, { enabled: true }, admin);
    const row = await rowOf(id);
    expect(row.archived_at).toBeNull();
    expect(row.enabled).toBe(true);
  });

  test("history and runLog answer 404 for an unknown automation", async () => {
    for (const id of ["00000000-0000-4000-8000-000000000000", "nope"]) {
      await expect(svc.history(id)).rejects.toMatchObject({
        status: 404,
        code: "not_found",
      });
      await expect(svc.runLog(id, "x")).rejects.toMatchObject({
        status: 404,
        code: "not_found",
      });
    }
  });

  test("history lists a controller-created Job", async () => {
    const { id } = await svc.create(input(), admin);
    const job = cluster.runScheduled(await nameOf(id));
    expect(await svc.history(id)).toEqual([
      {
        jobName: job.metadata?.name,
        trigger: "schedule",
        startedAt: null,
        finishedAt: null,
        status: "running",
      },
    ]);
  });

  test("history maps Job conditions to RunView status", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const cases: [V1JobCondition[], string][] = [
      [[condition("Complete")], "succeeded"],
      [[condition("Failed", "BackoffLimitExceeded")], "failed"],
      [[condition("Failed", "DeadlineExceeded")], "deadline_exceeded"],
      [[condition("FailureTarget", "DeadlineExceeded")], "running"],
      [[condition("SuccessCriteriaMet")], "running"],
      [[], "running"],
    ];
    const start = new Date("2026-12-12T09:00:00Z");
    const end = new Date("2026-12-12T09:05:00Z");
    const byName = new Map<string, string>();
    for (const [conditions, status] of cases) {
      const j: V1Job = cluster.runScheduled(name);
      j.status = {
        startTime: start,
        conditions: conditions.map((c) => ({ ...c, lastTransitionTime: end })),
      };
      byName.set(j.metadata?.name ?? "", status);
    }
    const runs = await svc.history(id);
    expect(runs).toHaveLength(cases.length);
    for (const r of runs) {
      expect(r.status).toBe(byName.get(r.jobName));
      expect(r.startedAt).toBe(start.toISOString());
      expect(r.finishedAt).toBe(
        r.status === "running" ? null : end.toISOString(),
      );
    }
  });

  test("history marks a run-now Job manual", async () => {
    const { id } = await svc.create(input(), admin);
    const { jobName } = await svc.runNow(id, admin);
    expect((await svc.history(id))[0]).toMatchObject({
      jobName,
      trigger: "manual",
    });
  });

  test("runLog reads only a Job of this automation", async () => {
    const { id } = await svc.create(input(), admin);
    const job = cluster.runScheduled(await nameOf(id));
    const jobName = job.metadata?.name ?? "";
    cluster.logs.set(jobName, "x".repeat(70_000));
    cluster.logs.set("other-job", "secret");
    expect(await svc.runLog(id, jobName)).toHaveLength(65_536);
    await expect(svc.runLog(id, "other-job")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
  });

  test("remove deletes cluster objects and revokes the token", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const manual = (await svc.runNow(id, admin)).jobName;
    const tokenId = (await rowOf(id)).mcp_token_id ?? "";
    cluster.ops = [];
    await svc.remove(id, admin);
    expect(cluster.ops).toEqual([
      `deleteJob ${manual} Background`,
      `deleteAll ${name}`,
    ]);
    expect(
      cluster.secrets.size + cluster.cronJobs.size + cluster.jobs.size,
    ).toBe(0);
    const t = await db.kysely
      .selectFrom("app.mcp_tokens")
      .select("revoked_at")
      .where("id", "=", tokenId)
      .executeTakeFirstOrThrow();
    expect(t.revoked_at).not.toBeNull();
    await expect(svc.get(id)).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
  });

  test("update, remove and run-now audit automation.update, automation.remove and automation.run", async () => {
    const { id } = await svc.create(input(), admin);
    await svc.update(id, { prompt: "p2" }, admin);
    await svc.runNow(id, admin);
    await svc.remove(id, admin);
    for (const action of [
      "automation.update",
      "automation.run",
      "automation.remove",
    ])
      expect(await lastAuditOf(db, action)).toMatchObject({
        actorSub: U1,
        targetId: id,
        ip: "10.0.0.1",
      });
  });

  test("prompt change mints a new token and rewrites the Secret", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const first = (await rowOf(id)).mcp_token_id;
    cluster.ops = [];
    await svc.update(id, { prompt: "Summarise my calendar" }, admin);
    expect(cluster.ops).toEqual([`applySecret ${name}`]);
    expect(secretValue(cluster, name, "OCW_PROMPT")).toBe(
      "Summarise my calendar",
    );
    expect((await rowOf(id)).mcp_token_id).not.toBe(first);
    expect(await secretHoldsRowToken(id)).toBe(true);
  });

  test("schedule-only change writes the CronJob only", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const before = await tokenCount();
    cluster.ops = [];
    await svc.update(id, { schedule: "30 9 * * *" }, admin);
    expect(cluster.ops).toEqual([`applyCronJob ${name}`]);
    expect(cluster.cronJobs.get(name)?.spec?.schedule).toBe("30 9 * * *");
    expect(await tokenCount()).toBe(before);
  });

  test("update with the same input applies nothing", async () => {
    const { id } = await svc.create(input(), admin);
    cluster.ops = [];
    const before = await tokenCount();
    await svc.update(id, input(), admin);
    expect(cluster.ops).toEqual([]);
    expect(await tokenCount()).toBe(before);
  });

  test("update rejects an invalid schedule with 400 and applies nothing", async () => {
    const { id } = await svc.create(input(), admin);
    cluster.ops = [];
    await expect(
      svc.update(id, { schedule: "* * * * *" }, admin),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    expect(cluster.ops).toEqual([]);
  });

  test("concurrent update and key-changed mint once each and end on the newest token", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const before = await tokenCount();
    cluster.ops = [];
    keys.plaintext = "ocw_k_NEW";
    // A key-changed handler's apply is queued first, then an admin's prompt edit.
    const row = await svc.row(id);
    await Promise.all([
      svc.apply(row, "ocw_k_NEW"),
      svc.update(id, { prompt: "edited" }, admin),
    ]);
    expect(await tokenCount()).toBe(before + 2);
    expect(cluster.ops).toEqual([`applySecret ${name}`, `applySecret ${name}`]);
    expect(secretValue(cluster, name, "TOKEN")).toBe("ocw_k_NEW");
    expect(secretValue(cluster, name, "OCW_PROMPT")).toBe("edited");
    expect(await secretHoldsRowToken(id)).toBe(true);
  });

  test("a status other than ok suspends the CronJob through apply", async () => {
    const { id } = await svc.create(input(), admin);
    await setStatus(id, "suspended_no_key");
    await svc.apply(await svc.row(id), "ocw_k_OLD");
    expect(cluster.cronJobs.get(await nameOf(id))?.spec?.suspend).toBe(true);
    expect((await svc.get(id)).nextRunAt).toBeNull();
  });

  test("apply with no key writes the CronJob only and keeps the Secret's hash", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const secretHalf = (await rowOf(id)).rendered_hash?.split(".")[1];
    const before = await tokenCount();
    await setStatus(id, "suspended_no_key");
    cluster.ops = [];
    await svc.apply(await svc.row(id), null);
    expect(cluster.ops).toEqual([`applyCronJob ${name}`]);
    expect(cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
    expect(await tokenCount()).toBe(before);
    expect((await rowOf(id)).rendered_hash?.split(".")[1]).toBe(secretHalf);
  });

  test("a failed Secret write is retried by the next apply with a fresh token", async () => {
    const { id } = await svc.create(input(), admin);
    const name = await nameOf(id);
    const real = cluster.applySecret.bind(cluster);
    cluster.applySecret = async () => {
      cluster.applySecret = real;
      throw new Error("apiserver down");
    };
    await expect(svc.update(id, { prompt: "edited" }, admin)).rejects.toThrow(
      "apiserver down",
    );
    cluster.ops = [];
    await svc.apply(await svc.row(id), "ocw_k_OLD");
    expect(cluster.ops).toEqual([`applySecret ${name}`]);
    expect(secretValue(cluster, name, "OCW_PROMPT")).toBe("edited");
    expect(await secretHoldsRowToken(id)).toBe(true);
    cluster.ops = [];
    await svc.apply(await svc.row(id), "ocw_k_OLD");
    expect(cluster.ops).toEqual([]);
  });

  test("a failed apply on create still returns the automation", async () => {
    const real = cluster.applySecret.bind(cluster);
    cluster.applySecret = async () => {
      cluster.applySecret = real;
      throw new Error("apiserver down");
    };
    const v = await svc.create(input(), admin);
    expect(v).toMatchObject({ name: "daily-digest", status: "ok" });
    expect(v.applied).toBe(false);
    expect(v.nextRunAt).toBeNull();
    expect((await rowOf(v.id)).rendered_hash).toBeNull();
    await reconcileAutomations({
      db,
      config: { ...base, automations: testAutomationsConfig },
      log: () => {},
      now: clock.now,
      automations: { service: svc, cluster },
      models: { keys, offeredModels: async () => offered },
    });
    const after = await svc.get(v.id);
    expect(after.applied).toBe(true);
    expect(after.nextRunAt).not.toBeNull();
  });

  test("a failed cluster delete on remove writes an error audit row", async () => {
    const { id } = await svc.create(input(), admin);
    const tokenId = (await rowOf(id)).mcp_token_id ?? "";
    cluster.deleteAll = async () => {
      throw new Error("apiserver down");
    };
    await expect(svc.remove(id, admin)).rejects.toThrow("apiserver down");
    expect(await lastAuditOf(db, "automation.remove")).toMatchObject({
      result: "error",
      targetId: id,
      actorSub: U1,
    });
    const t = await db.kysely
      .selectFrom("app.mcp_tokens")
      .select("revoked_at")
      .where("id", "=", tokenId)
      .executeTakeFirstOrThrow();
    expect(t.revoked_at).not.toBeNull();
  });

  test("a remove whose cluster delete fails leaves the row disabled, and reconcile and rotation mint no token", async () => {
    const { id } = await svc.create(input(), admin);
    cluster.deleteAll = async () => {
      throw new Error("apiserver down");
    };
    await expect(svc.remove(id, admin)).rejects.toThrow("apiserver down");
    expect((await rowOf(id)).enabled).toBe(false);
    const deps: ReconcileDeps = {
      db,
      config: { ...base, automations: testAutomationsConfig },
      log: () => {},
      now: clock.now,
      automations: { service: svc, cluster },
      models: { keys, offeredModels: async () => offered },
    };
    const before = await tokenCount();
    await rotateDueTokens(deps);
    await reconcileAutomations(deps);
    expect(await tokenCount()).toBe(before);
    const live = await db.kysely
      .selectFrom("app.mcp_tokens")
      .select("id")
      .where("revoked_at", "is", null)
      .execute();
    expect(live).toEqual([]);
    expect(cluster.cronJobs.get(await nameOf(id))?.spec?.suspend).toBe(true);
  });

  test("objectName matches the stored cronjob_name", async () => {
    const { id } = await svc.create(input(), admin);
    const row = await rowOf(id);
    expect(row.cronjob_name).toBe(objectName(await svc.row(id)));
  });
});
