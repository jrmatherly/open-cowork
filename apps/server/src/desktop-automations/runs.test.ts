import { randomUUID } from "node:crypto";
import { type Db, hashToken, withTx } from "@open-cowork/core";
import { forEachPostgresPair } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import type { RunnerCaller } from "../desktop-runners/tokens.js";
import {
  seedDesktopAutomation,
  withDesktopAutomations,
} from "../testing/desktop-automations.js";
import { AUTOMATION_CAPABILITIES } from "../testing/fake-runner.js";
import { seedDesktopSession, seedUser, U1 } from "../testing/identity.js";
import { makeTestDeps } from "../testing/kit.js";
import {
  cancelDesktopRun,
  claimRun,
  enqueueRun,
  MANUAL_WAIT_MS,
  settleHeldBy,
  settleRuns,
} from "./runs.js";

const ROUNDS = 10;

forEachPostgresPair("desktop runs on PostgreSQL", ({ a, b, config }) => {
  const depsOf = (db: Db, now = Date.now) =>
    withDesktopAutomations(makeTestDeps({ db, config }, { now }));
  const seed = async (): Promise<RunnerCaller> => {
    await seedUser(a, U1);
    const sessionId = await seedDesktopSession(a, U1);
    const { id: runnerId } = await a.kysely
      .insertInto("app.desktop_runners")
      .values({
        user_id: U1,
        runner_ref: "desktop-runner-1",
        session_id: sessionId,
        capabilities: AUTOMATION_CAPABILITIES,
        platform: "darwin",
        app_version: "0.18.82",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return {
      runnerId,
      runnerRef: "desktop-runner-1",
      sessionId,
      userId: U1,
      capabilities: AUTOMATION_CAPABILITIES,
      tokenSha256: hashToken(randomUUID()),
      heldOnly: false,
    };
  };
  const queue = async (now: Date) => {
    const automation = await seedDesktopAutomation(a, U1);
    const run = await withTx(a, (t) =>
      enqueueRun(t, automation, { trigger: "manual" }, now),
    );
    if (run === null) throw new Error("not queued");
    return run.id;
  };
  const statusOf = async (id: string) =>
    (
      await a.kysely
        .selectFrom("app.desktop_automation_runs")
        .select("status")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).status;

  test("two_claims_have_one_winner", async () => {
    const r = await seed();
    for (let i = 0; i < ROUNDS; i++) {
      const id = await queue(new Date());
      const got = await Promise.allSettled(
        [a, b].map((db) => claimRun(depsOf(db), r, id)),
      );
      expect(got.map((g) => g.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(got.find((g) => g.status === "rejected")).toMatchObject({
        reason: { status: 409, code: "run_claimed" },
      });
    }
  });

  test("a_claim_and_an_expiry_have_one_winner", async () => {
    const r = await seed();
    for (let i = 0; i < ROUNDS; i++) {
      const at = Date.now();
      const id = await queue(new Date(at));
      const late = () => at + MANUAL_WAIT_MS;
      const [claim] = await Promise.allSettled([
        claimRun(depsOf(a), r, id),
        settleRuns(depsOf(b, late)),
      ]);
      expect(await statusOf(id)).toBe(
        claim.status === "fulfilled" ? "running" : "skipped",
      );
    }
  });

  test("a_claim_and_a_cancel_have_one_winner", async () => {
    const r = await seed();
    for (let i = 0; i < ROUNDS; i++) {
      const id = await queue(new Date());
      const [claim, cancel] = await Promise.allSettled([
        claimRun(depsOf(a), r, id),
        cancelDesktopRun(depsOf(b), { userId: U1 }, id),
      ]);
      expect(cancel.status).toBe("fulfilled");
      const row = await a.kysely
        .selectFrom("app.desktop_automation_runs")
        .select(["status", "cancel_requested_at"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      if (claim.status === "fulfilled")
        expect(row).toMatchObject({
          status: "running",
          cancel_requested_at: expect.any(Date),
        });
      else expect(row.status).toBe("cancelled");
    }
  });

  test("a_work_request_that_came_before_the_claim_does_not_end_it", async () => {
    const r = await seed();
    const arrived = new Date();
    const id = await queue(arrived);
    await claimRun(
      depsOf(a, () => arrived.getTime() + 5),
      r,
      id,
    );
    await settleHeldBy(depsOf(b), r, arrived);
    expect(await statusOf(id)).toBe("running");
  });
});
