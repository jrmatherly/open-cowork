import { expect, test } from "vitest";
import { scheduleWords } from "./schedule-words";

test.each([
  ["@hourly", "Every hour"],
  ["@daily", "Every day at 00:00"],
  ["@midnight", "Every day at 00:00"],
  ["@weekly", "Every Sunday at 00:00"],
  ["@monthly", "On day 1 of every month at 00:00"],
  ["@yearly", "Every January 1 at 00:00"],
  ["@annually", "Every January 1 at 00:00"],
  ["30 9 * * *", "Every day at 09:30"],
  ["0 18 * * 1-5", "Weekdays at 18:00"],
  ["15 7 * * 1,3", "Mon, Wed at 07:15"],
  ["0 6 * * 0,6", "Sun, Sat at 06:00"],
  ["*/5 * * * *", "*/5 * * * *"],
  ["0 9 1 * *", "0 9 1 * *"],
  ["60 9 * * *", "60 9 * * *"],
  ["0 24 * * *", "0 24 * * *"],
  ["0 9 * * 8", "0 9 * * 8"],
  ["0 9 * * 1-3", "0 9 * * 1-3"],
  ["not cron", "not cron"],
  ["toString", "toString"],
  ["0 9 * * 1,1", "0 9 * * 1,1"],
  ["0 9 * * 0,7", "0 9 * * 0,7"],
])("%s reads %s", (cron, words) => expect(scheduleWords(cron)).toBe(words));
