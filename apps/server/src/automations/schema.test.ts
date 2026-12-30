import { CronExpressionParser } from "cron-parser";
import { describe, expect, test, vi } from "vitest";
import { minIntervalMinutes, nextRunAt, validateAutomation } from "./schema.js";

const offered = ["claude-sonnet-5-5", "m1"];
const base = (extra: Record<string, unknown> = {}) => ({
  name: "daily-digest",
  schedule: "0 7 * * *",
  timeZone: "UTC",
  prompt: "Summarise my day",
  model: "claude-sonnet-5-5",
  enabled: true,
  activeDeadlineSeconds: 1800,
  ownerUserId: "u1",
  ...extra,
});
const ok = (extra: Record<string, unknown>) =>
  validateAutomation(base(extra), offered).ok;

describe("validateAutomation", () => {
  test("accepts a valid input and defaults the time zone to America/New_York", () => {
    const { timeZone: _, ...noZone } = base();
    expect(validateAutomation(noZone, offered)).toEqual({
      ok: true,
      value: { ...base(), timeZone: "America/New_York" },
    });
  });

  test("rejects schedules more frequent than 15 minutes", () => {
    expect(
      validateAutomation(base({ schedule: "*/5 * * * *" }), offered),
    ).toMatchObject({
      ok: false,
      error: { error: "invalid_request", message: /15 minutes/ },
    });
    expect(ok({ schedule: "*/15 * * * *" })).toBe(true);
    expect(ok({ schedule: "0,10 * * * *" })).toBe(false);
  });

  test("rejects 6-field, 4-field, L, #, W, H and day-of-week 7", () => {
    for (const schedule of [
      "0 0 3 * * *",
      "0 3 * *",
      "0 3 L * *",
      "0 3 * * 7",
      "0 3 * * 1#2",
      "0 3 15W * *",
      "H 3 * * *",
      "0 3 * * 5-7",
      "@every 1h",
      "@reboot",
    ])
      expect(ok({ schedule }), schedule).toBe(false);
  });

  test("refuses out-of-range and unparseable schedules without throwing", () => {
    for (const schedule of [
      "60 * * * *",
      "0 25 * * *",
      "0 0 32 * *",
      "0 0 * 13 *",
      "*/0 * * * *",
      "0 0 1-0 * *",
      "0 0 30 2 *",
      "toString",
      "constructor",
      "__proto__",
      "*/999 * * * *",
      "0 0 * * 0007",
    ])
      expect(
        validateAutomation(base({ schedule }), offered),
        schedule,
      ).toMatchObject({ ok: false, error: { error: "invalid_request" } });
  });

  test("accepts the standard descriptors and named days", () => {
    for (const schedule of [
      "@yearly",
      "@annually",
      "@monthly",
      "@weekly",
      "@daily",
      "@midnight",
      "@hourly",
      "0 9 * * MON-FRI",
      "30 2 1 JAN *",
    ])
      expect(ok({ schedule }), schedule).toBe(true);
  });

  test("accepts @daily and evaluates it in the given zone", () => {
    expect(minIntervalMinutes("@daily", "America/New_York")).toBe(24 * 60);
    expect(minIntervalMinutes("@midnight", "UTC")).toBe(24 * 60);
    expect(minIntervalMinutes("*/15 * * * *", "Asia/Kolkata")).toBe(15);
  });

  test("nextRunAt is the next fire time in the zone, or null for an unsupported schedule", () => {
    const from = new Date("2026-12-12T12:00:00Z");
    expect(
      nextRunAt("0 9 * * *", "America/New_York", from)?.toISOString(),
    ).toBe("2026-12-12T14:00:00.000Z");
    expect(nextRunAt("@hourly", "UTC", from)?.toISOString()).toBe(
      "2026-12-12T13:00:00.000Z",
    );
    expect(nextRunAt("0 0 L * *", "UTC", from)).toBeNull();
  });

  test("rejects a model that is not offered", () => {
    expect(validateAutomation(base({ model: "gpt-x" }), offered)).toMatchObject(
      { ok: false, error: { message: /model/ } },
    );
  });

  test("accepts both provider prefixes and stores the bare id", () => {
    for (const model of ["lpr_ocw_llms/m1", "ocw-llms/m1", "m1"])
      expect(validateAutomation(base({ model }), offered)).toMatchObject({
        ok: true,
        value: { model: "m1" },
      });
    expect(ok({ model: "other/m1" })).toBe(false);
  });

  test("accepts UTC and Etc/UTC; rejects an unknown or Local time zone", () => {
    for (const timeZone of ["UTC", "Etc/UTC", "Europe/London"])
      expect(ok({ timeZone }), timeZone).toBe(true);
    for (const timeZone of [
      "Asia/Kolkata",
      "Etc/GMT+5",
      "America/Argentina/Buenos_Aires",
    ])
      expect(ok({ timeZone }), timeZone).toBe(true);
    for (const timeZone of [
      "Mars/Base",
      "Local",
      "local",
      "",
      "../etc",
      "utc",
      "america/new_york",
      "America/NEW_YORK",
      "+05",
      "+0530",
    ])
      expect(ok({ timeZone }), timeZone).toBe(false);
  });

  test("rejects names that are not DNS-safe", () => {
    for (const name of ["My Job", "my-job-", "-job", "a".repeat(39), ""])
      expect(ok({ name }), name).toBe(false);
    expect(ok({ name: "a" })).toBe(true);
    expect(ok({ name: "a".repeat(38) })).toBe(true);
  });

  test("rejects deadlines outside 60..7200 and a bad prompt", () => {
    expect(ok({ activeDeadlineSeconds: 59 })).toBe(false);
    expect(ok({ activeDeadlineSeconds: 7201 })).toBe(false);
    expect(ok({ activeDeadlineSeconds: 60.5 })).toBe(false);
    expect(ok({ activeDeadlineSeconds: 7200 })).toBe(true);
    expect(ok({ prompt: "" })).toBe(false);
    expect(ok({ prompt: "x".repeat(16001) })).toBe(false);
  });

  test("names the field in a zod message", () => {
    expect(validateAutomation(base({ enabled: "yes" }), offered)).toMatchObject(
      { ok: false, error: { message: /^enabled: / } },
    );
  });

  test("title is optional, trimmed, and 1 to 120 characters", () => {
    expect(ok({})).toBe(true);
    expect(
      validateAutomation(base({ title: "  Morning brief " }), offered),
    ).toMatchObject({ ok: true, value: { title: "Morning brief" } });
    for (const title of ["", "   ", "x".repeat(121)])
      expect(ok({ title }), title).toBe(false);
    expect(ok({ title: "x".repeat(120) })).toBe(true);
  });

  test("rejects a non-object and unknown keys", () => {
    expect(validateAutomation(null, offered).ok).toBe(false);
    expect(ok({ extra: 1 })).toBe(false);
  });
});

// cron-parser finds no next time on the day before this clock change, and takes seconds of CPU to say so.
test("a_search_that_fails_is_not_repeated_for_an_hour", () => {
  const parse = vi.spyOn(CronExpressionParser, "parse");
  const next = (at: string) => () =>
    nextRunAt("0 2 * * *", "Australia/Lord_Howe", new Date(at));
  expect(next("2027-04-02T15:00:00Z")).toThrow();
  const calls = parse.mock.calls.length;
  expect(next("2027-04-02T15:00:15Z")).toThrow();
  expect(parse.mock.calls.length).toBe(calls);
  expect(next("2027-04-04T12:00:00Z")()?.toISOString()).toBe(
    "2027-04-04T15:30:00.000Z",
  );
  parse.mockRestore();
}, 30_000);
