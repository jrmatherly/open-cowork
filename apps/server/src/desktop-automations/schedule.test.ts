import { type Db, withTx } from "@open-cowork/core";
import { forEachPostgresPair } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { nextRunAt } from "../automations/schema.js";
import type { ServerDeps } from "../deps.js";
import { runnerHub } from "../desktop-runners/hub.js";
import {
  seedDesktopAutomation,
  withDesktopAutomations,
} from "../testing/desktop-automations.js";
import { AUTOMATION_CAPABILITIES, inventory } from "../testing/fake-runner.js";
import { seedDesktopSession, seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { enqueueRun } from "./runs.js";
import { desktopAutomationPass, endRunsOnAccessEnd } from "./schedule.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const runsOf = (db: Db, id: string) =>
  db.kysely
    .selectFrom("app.desktop_automation_runs")
    .selectAll()
    .where("automation_id", "=", id)
    .orderBy("scheduled_for")
    .execute();

forEachServerEngine("desktop automation clock", ({ db, deps: kit }) => {
  let now: number;
  let deps: ServerDeps;
  const logs: string[] = [];

  beforeEach(async () => {
    now = Date.parse("2027-01-04T12:00:00Z");
    logs.length = 0;
    deps = withDesktopAutomations({
      ...kit,
      now: () => now,
      log: (l) => logs.push(l),
    });
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
  });

  /** An automation whose next time comes from its schedule, as a create sets it. */
  const seed = (
    cron: string,
    over: Parameters<typeof seedDesktopAutomation>[2] = {},
  ) =>
    seedDesktopAutomation(db, U1, {
      cron,
      next_due_at: nextRunAt(cron, over.tz ?? "UTC", new Date(now)),
      ...over,
    });
  const at = (text: string) => {
    now = Date.parse(text);
  };
  const dueOf = async (id: string) =>
    (
      await db.kysely
        .selectFrom("app.automations")
        .select("next_due_at")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).next_due_at?.toISOString();
  const setRun = (id: string, set: object) =>
    db.kysely
      .updateTable("app.desktop_automation_runs")
      .set(set)
      .where("automation_id", "=", id)
      .execute();

  test("a_due_row_gets_one_run_and_its_next_time", async () => {
    const { id } = await seed("0 * * * *");
    await desktopAutomationPass(deps);
    expect(await runsOf(db, id)).toEqual([]);
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    await desktopAutomationPass(deps);
    expect(await runsOf(db, id)).toMatchObject([
      {
        status: "queued",
        trigger: "scheduled",
        scheduled_for: new Date("2027-01-04T13:00:00Z"),
        expires_at: new Date("2027-01-04T14:00:00Z"),
      },
    ]);
    expect(await dueOf(id)).toBe("2027-01-04T14:00:00.000Z");
  });

  test("a_run_that_comes_due_wakes_its_computer", async () => {
    await seed("0 * * * *");
    const runner = await connect("desktop-runner-1");
    const other = await connect("desktop-runner-2");
    const woken: string[] = [];
    const stop = [runner, other].map((id) =>
      runnerHub.subscribe(
        id,
        () => woken.push(id),
        () => {},
      ),
    );
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    for (const end of stop) end();
    expect(woken).toEqual([runner]);
  });

  test("after_downtime_only_the_latest_occurrence_is_queued", async () => {
    const { id } = await seed("0 * * * *");
    at("2027-01-04T15:20:00Z");
    await desktopAutomationPass(deps);
    expect(await runsOf(db, id)).toMatchObject([
      {
        status: "queued",
        scheduled_for: new Date("2027-01-04T15:00:00Z"),
        expires_at: new Date("2027-01-04T16:00:00Z"),
      },
    ]);
  });

  test("a_missed_run_waits_for_the_next_occurrence_and_at_most_a_day", async () => {
    for (const [cron, first, wait] of [
      ["0 * * * *", "2027-01-04T13:00:00Z", HOUR],
      ["0 13 * * *", "2027-01-04T13:00:00Z", DAY],
      ["0 13 * * 1", "2027-01-04T13:00:00Z", DAY],
    ] as const) {
      at("2027-01-04T12:00:00Z");
      const { id } = await seed(cron);
      at(first);
      await desktopAutomationPass(deps);
      const [run] = await runsOf(db, id);
      expect(run?.expires_at.getTime(), cron).toBe(now + wait);
    }
    // The server was down over a weekly time by 30 hours.
    at("2027-01-04T12:00:00Z");
    const { id } = await seed("0 13 * * 1");
    at("2027-01-05T19:00:00Z");
    await desktopAutomationPass(deps);
    expect(await runsOf(db, id)).toMatchObject([
      {
        status: "skipped",
        error_code: "runner_unavailable",
        started_at: null,
        scheduled_for: new Date("2027-01-04T13:00:00Z"),
      },
    ]);
  });

  test("an_offline_computer_misses_every_occurrence_once", async () => {
    const { id } = await seed("0 * * * *");
    for (let i = 1; i <= 4; i++) {
      now += HOUR;
      await desktopAutomationPass(deps);
    }
    expect((await runsOf(db, id)).map((r) => r.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
      "queued",
    ]);
  });

  test("only_a_runnable_row_is_scheduled", async () => {
    const stuck = [
      await seed("0 * * * *", { status: "invalid_model" }),
      await seed("0 * * * *", { status: "suspended_access" }),
    ];
    const off = await seed("0 * * * *", { enabled: false });
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    for (const { id } of [...stuck, off])
      expect(await runsOf(db, id)).toEqual([]);
    for (const { id } of stuck)
      expect(await dueOf(id)).toBe("2027-01-04T14:00:00.000Z");
  });

  test("clock_changes_run_once", async () => {
    for (const [cron, start] of [
      ["30 2 * * *", "2027-03-13T06:00:00Z"],
      ["30 1 * * *", "2027-11-06T04:00:00Z"],
    ] as const) {
      at(start);
      const tz = "America/New_York";
      const { id } = await seed(cron, { tz });
      const expected: string[] = [];
      let next = new Date(now);
      for (let i = 0; i < 3; i++) {
        next = nextRunAt(cron, tz, next) as Date;
        expected.push(next.toISOString());
      }
      const end = next.getTime() + 7 * HOUR;
      for (; now < end; now += 6 * HOUR) await desktopAutomationPass(deps);
      const times = (await runsOf(db, id)).map((r) =>
        r.scheduled_for?.toISOString(),
      );
      expect(times, cron).toEqual(expected);
      expect(new Set(times.map((t) => t?.slice(0, 10))).size, cron).toBe(3);
    }
  });

  test("an_occurrence_during_a_running_run_is_dropped", async () => {
    const { id } = await seed("0 * * * *");
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    const runner = await connect("desktop-runner-1");
    await setRun(id, {
      status: "running",
      runner_id: runner,
      deadline_at: new Date(now + 65 * MINUTE),
    });
    at("2027-01-04T14:00:00Z");
    await desktopAutomationPass(deps);
    expect((await runsOf(db, id)).map((r) => r.status)).toEqual(["running"]);
    expect(await dueOf(id)).toBe("2027-01-04T15:00:00.000Z");
  });

  const connect = async (runner_ref: string, workspaces?: object[]) => {
    const session_id = await seedDesktopSession(db, U1);
    const { id } = await db.kysely
      .insertInto("app.desktop_runners")
      .values({
        user_id: U1,
        runner_ref,
        session_id,
        capabilities: AUTOMATION_CAPABILITIES,
        platform: "darwin",
        app_version: "0.18.82",
        last_seen_at: new Date(now),
        inventory:
          workspaces === undefined
            ? null
            : JSON.stringify(inventory({ workspaces })),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return id;
  };

  /** An automation of `userId` that is not due, with a manual run that waits. */
  const seedWaiting = async (userId: string) => {
    const a = await seedDesktopAutomation(db, userId);
    await withTx(db, (t) =>
      enqueueRun(t, a, { trigger: "manual" }, new Date(now)),
    );
    return a.id;
  };

  test("an_occurrence_takes_over_a_waiting_manual_run", async () => {
    const { id } = await seed("0 13 * * *");
    at("2027-01-04T12:55:00Z");
    const other = await seedWaiting(U1);
    await db.kysely
      .insertInto("app.desktop_automation_runs")
      .values({
        id: `drun_${"a".repeat(32)}`,
        automation_id: id,
        trigger: "manual",
        status: "queued",
        revision_id: "rev_1",
        model: "m1",
        created_at: new Date(now),
        expires_at: new Date(now + 10 * MINUTE),
      })
      .execute();
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    expect(await runsOf(db, id)).toMatchObject([
      {
        id: `drun_${"a".repeat(32)}`,
        status: "queued",
        trigger: "scheduled",
        scheduled_for: new Date(now),
        expires_at: new Date(now + DAY),
      },
    ]);
    expect(await runsOf(db, other)).toMatchObject([{ trigger: "manual" }]);
  });

  test("an_occurrence_offered_twice_leaves_a_waiting_manual_run_alone", async () => {
    const a = await seed("0 13 * * *");
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    await setRun(a.id, { status: "succeeded", finished_at: new Date(now) });
    const again = {
      trigger: "scheduled",
      scheduledFor: new Date(now),
      next: null,
    } as const;
    await withTx(db, async (t) => {
      const manual = await enqueueRun(
        t,
        a,
        { trigger: "manual" },
        new Date(now),
      );
      expect(manual?.status).toBe("queued");
      expect(await enqueueRun(t, a, again, new Date(now))).toBeNull();
    });
  });

  test("a_skipped_run_says_why", async () => {
    const plain = await seed("0 * * * *");
    const gone = await seed("0 * * * *", {
      workspace_id: "ws_gone",
      runner_ref: "desktop-runner-2",
    });
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    at("2027-01-04T13:59:00Z");
    await connect("desktop-runner-2", [
      {
        workspaceId: "ws_1",
        name: "Notes",
        active: true,
        engine: "v2",
        defaultModel: null,
        models: [],
      },
    ]);
    at("2027-01-04T14:00:00Z");
    await desktopAutomationPass(deps);
    const why = async (id: string) =>
      (await runsOf(db, id))[0]?.error_message ?? "";
    expect(await why(plain.id)).toContain("didn't start it in time");
    expect(await why(gone.id)).toBe(
      "The workspace this automation was made in is no longer on this computer. Create the automation again in another workspace.",
    );
  });

  test("a_run_past_its_deadline_fails_or_is_cancelled", async () => {
    const runner = await connect("desktop-runner-1");
    for (const [cancel_requested_at, status] of [
      [null, "failed"],
      [new Date(now), "cancelled"],
    ] as const) {
      const { id } = await seed("0 9 * * *", { next_due_at: null });
      await db.kysely
        .insertInto("app.desktop_automation_runs")
        .values({
          id: `drun_${(status === "failed" ? "b" : "c").repeat(32)}`,
          automation_id: id,
          runner_id: runner,
          trigger: "manual",
          status: "running",
          revision_id: "rev_1",
          model: "m1",
          created_at: new Date(now),
          expires_at: new Date(now),
          last_beat_at: new Date(now),
          deadline_at: new Date(now),
          cancel_requested_at,
        })
        .execute();
      await desktopAutomationPass(deps);
      expect((await runsOf(db, id))[0]?.status).toBe(status);
    }
  });

  test("a_cancelled_run_ends_when_its_computer_goes_silent", async () => {
    const { id } = await seed("0 * * * *");
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    await setRun(id, {
      status: "running",
      runner_id: await connect("desktop-runner-1"),
      last_beat_at: new Date(now),
      cancel_requested_at: new Date(now),
      deadline_at: new Date(now + 65 * MINUTE),
    });
    const status = async () => (await runsOf(db, id))[0]?.status;
    now += MINUTE - 1;
    await desktopAutomationPass(deps);
    expect(await status()).toBe("running");
    now += 1;
    await desktopAutomationPass(deps);
    expect(await status()).toBe("cancelled");
  });

  test("only_50_finished_runs_are_kept", async () => {
    const other = await seedWaiting(U1);
    await setRun(other, { status: "succeeded", finished_at: new Date(now) });
    const { id } = await seed("0 9 * * *", { next_due_at: null });
    await db.kysely
      .insertInto("app.desktop_automation_runs")
      .values(
        Array.from({ length: 53 }, (_, i) => ({
          id: `drun_${String(i).padStart(32, "0")}`,
          automation_id: id,
          trigger: "manual" as const,
          status: "succeeded" as const,
          revision_id: "rev_1",
          model: "m1",
          created_at: new Date(now + i),
          expires_at: new Date(now),
          finished_at: new Date(now + i),
        })),
      )
      .execute();
    await desktopAutomationPass(deps);
    const left = (await runsOf(db, id)).map((r) => Number(r.id.slice(5)));
    expect(left.sort((x, y) => x - y)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 3),
    );
    expect(await runsOf(db, other)).toHaveLength(1);
  });

  test("with_the_switch_off_nothing_is_scheduled_and_open_runs_still_settle", async () => {
    const { id } = await seed("0 * * * *");
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    at("2027-01-04T14:00:00Z");
    await desktopAutomationPass(
      withDesktopAutomations(deps, { desktopAutomations: false }),
    );
    expect((await runsOf(db, id)).map((r) => r.status)).toEqual(["skipped"]);
  });

  test("one_bad_row_does_not_stop_the_pass", async () => {
    const bad = await seedDesktopAutomation(db, U1, {
      tz: "Not/AZone",
      next_due_at: new Date(now),
    });
    const good = await seed("0 * * * *");
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    expect(await runsOf(db, good.id)).toHaveLength(1);
    expect(logs.join("\n")).toContain(bad.id);
  });

  test("a_time_that_comes_during_a_pass_is_not_lost", async () => {
    const { id } = await seed("0 * * * *");
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    // The clock moves on between any two reads.
    now = Date.parse("2027-01-04T14:00:00Z") - 1;
    await desktopAutomationPass({ ...deps, now: () => now++ });
    at("2027-01-04T14:00:15Z");
    await desktopAutomationPass(deps);
    expect((await runsOf(db, id)).map((r) => r.status)).toEqual([
      "skipped",
      "queued",
    ]);
  });

  test("a_run_is_queued_on_time_where_the_schedule_reader_fails", async () => {
    const due = new Date("2027-04-02T15:00:00Z");
    const tz = "Australia/Lord_Howe";
    const { id } = await seedDesktopAutomation(db, U1, {
      cron: "0 2 * * *",
      tz,
      next_due_at: due,
    });
    at("2027-04-02T15:00:05Z");
    await desktopAutomationPass(deps);
    expect(await runsOf(db, id)).toMatchObject([
      { status: "queued", scheduled_for: due },
    ]);
    expect(await dueOf(id)).toBe("2027-04-03T15:30:00.000Z");
    // The library searches for seconds before it gives up.
  }, 30_000);

  test("access_end_cancels_what_waits", async () => {
    const { id } = await seed("0 * * * *");
    at("2027-01-04T13:00:00Z");
    await desktopAutomationPass(deps);
    await seedUser(db, U2);
    const other = await seedWaiting(U2);
    await endRunsOnAccessEnd(deps)(U1);
    expect((await runsOf(db, id)).map((r) => r.status)).toEqual(["cancelled"]);
    expect((await runsOf(db, other)).map((r) => r.status)).toEqual(["queued"]);
  });
});

forEachPostgresPair("desktop clock on PostgreSQL", ({ a, b, config }) => {
  test("two_passes_at_once_add_one_run", async () => {
    await seedUser(a, U1);
    const now = Date.parse("2027-01-04T13:00:00Z");
    const rows = await Promise.all(
      Array.from({ length: 10 }, () =>
        seedDesktopAutomation(a, U1, {
          cron: "0 * * * *",
          next_due_at: new Date(now),
        }),
      ),
    );
    await Promise.all(
      [a, b].map((db) =>
        desktopAutomationPass(
          withDesktopAutomations(
            makeTestDeps({ db, config }, { now: () => now }),
          ),
        ),
      ),
    );
    for (const { id } of rows) expect(await runsOf(a, id)).toHaveLength(1);
  });
});
