import { describe, expect, it } from "vitest";
import { type ClientSchedule, cronOf, scheduleOf } from "./member-schedule.js";
import { AutomationInput, minIntervalMinutes } from "./schema.js";

const tz = "America/New_York";
const ALL = [0, 1, 2, 3, 4, 5, 6];

const cases: [ClientSchedule, string][] = [
  [{ kind: "daily", timezone: tz, hour: 9, minute: 30 }, "30 9 * * *"],
  [
    { kind: "weekly", timezone: tz, daysOfWeek: [1, 3, 5], hour: 8, minute: 0 },
    "0 8 * * 1,3,5",
  ],
  [
    { kind: "weekly", timezone: tz, daysOfWeek: ALL, hour: 7, minute: 15 },
    "15 7 * * 0,1,2,3,4,5,6",
  ],
  [
    {
      kind: "interval",
      timezone: tz,
      everyHours: 3,
      daysOfWeek: [1, 2, 3, 4, 5],
      startHour: 9,
      endHour: 18,
    },
    "0 9-17/3 * * 1,2,3,4,5",
  ],
  [
    {
      kind: "interval",
      timezone: tz,
      everyHours: 24,
      daysOfWeek: ALL,
      startHour: 0,
      endHour: 24,
    },
    "0 0-23/24 * * *",
  ],
  [
    {
      kind: "interval",
      timezone: tz,
      everyHours: 5,
      daysOfWeek: ALL,
      startHour: 9,
      endHour: 12,
    },
    "0 9-11/5 * * *",
  ],
];

describe("member schedules", () => {
  it("daily_weekly_interval_round_trip", () => {
    for (const [schedule, cron] of cases) {
      expect(cronOf(schedule)).toEqual({ ok: true, cron, timeZone: tz });
      expect(scheduleOf(cron, tz)).toEqual(schedule);
    }
  });

  it("every_cron_cronOf_emits_is_a_valid_automation_schedule", () => {
    for (const [, cron] of cases) {
      expect(AutomationInput.shape.schedule.safeParse(cron).success).toBe(true);
      expect(minIntervalMinutes(cron, "UTC")).toBeGreaterThanOrEqual(60);
    }
  });

  it("weekly_days_are_sorted_and_deduplicated", () => {
    expect(
      cronOf({
        kind: "weekly",
        timezone: tz,
        daysOfWeek: [5, 1, 1],
        hour: 8,
        minute: 0,
      }),
    ).toEqual({ ok: true, cron: "0 8 * * 1,5", timeZone: tz });
  });

  it("once_calendar_event_are_refused_with_a_message", () => {
    for (const kind of ["once", "calendar", "event"]) {
      expect(cronOf({ kind, timezone: tz })).toEqual({
        ok: false,
        message:
          "This server runs daily, weekly and every-few-hours schedules only.",
      });
    }
  });

  it("a_malformed_schedule_is_refused", () => {
    for (const bad of [
      null,
      { kind: "daily", timezone: tz, hour: 24, minute: 0 },
      {
        kind: "interval",
        timezone: tz,
        everyHours: 1,
        daysOfWeek: ALL,
        startHour: 9,
        endHour: 9,
      },
    ])
      expect(cronOf(bad).ok).toBe(false);
    expect(
      cronOf({ kind: "daily", timezone: tz, hour: 24, minute: 0 }),
    ).toMatchObject({
      ok: false,
      message: expect.stringMatching(/schedule\.hour/),
    });
  });

  it("day_ranges_read_back_expanded", () => {
    const weekly = (daysOfWeek: number[]) => ({
      kind: "weekly",
      timezone: "UTC",
      daysOfWeek,
      hour: 9,
      minute: 0,
    });
    expect(scheduleOf("0 9 * * 1-5", "UTC")).toEqual(weekly([1, 2, 3, 4, 5]));
    expect(scheduleOf("0 9 * * 1-3,5", "UTC")).toEqual(weekly([1, 2, 3, 5]));
    expect(scheduleOf("0 9 * * 5,1-2,1", "UTC")).toEqual(weekly([1, 2, 5]));
    expect(scheduleOf("0 9-17/2 * * 1-5", "UTC")).toEqual({
      kind: "interval",
      timezone: "UTC",
      everyHours: 2,
      daysOfWeek: [1, 2, 3, 4, 5],
      startHour: 9,
      endHour: 18,
    });
    expect(scheduleOf("0 9 * * 5-1", "UTC")).toBeNull();
    expect(scheduleOf("0 9 * * 1-7", "UTC")).toBeNull();
  });

  it("descriptors_read_back", () => {
    expect(scheduleOf("@daily", "UTC")).toEqual({
      kind: "daily",
      timezone: "UTC",
      hour: 0,
      minute: 0,
    });
    expect(scheduleOf("@weekly", "UTC")).toEqual({
      kind: "weekly",
      timezone: "UTC",
      daysOfWeek: [0],
      hour: 0,
      minute: 0,
    });
  });

  it("crons_with_no_kind_read_as_null", () => {
    for (const cron of [
      "*/30 9-17 * * 1-5",
      "0 9 1 * *",
      "0 9 * * mon",
      "0 * * * *",
      "not a cron",
    ])
      expect(scheduleOf(cron, "UTC")).toBeNull();
  });
});
