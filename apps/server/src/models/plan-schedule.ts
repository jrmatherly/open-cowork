export const WEEKLY_RESET_DEFAULT = "Wed 13:00";
export const WEEKLY_RESET_PATTERN =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([01]\d|2[0-3]):[0-5]\d$/;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_MS = 86_400_000;

function parse(weeklyReset: string): {
  day: number;
  hour: number;
  minute: number;
} {
  const m = WEEKLY_RESET_PATTERN.exec(weeklyReset);
  if (m === null) throw new Error("weeklyReset must look like Wed 13:00");
  const [hour, minute] = weeklyReset.slice(4).split(":").map(Number);
  return {
    day: DAYS.indexOf(m[1] as string),
    hour: hour ?? 0,
    minute: minute ?? 0,
  };
}

/**
 * The plugin anchors each window: the weekly one at the next `weeklyReset`
 * strictly after `now`, the daily one at the next occurrence of that time of day.
 * Both fall in (now, now + period].
 */
export function nextAnchors(
  weeklyReset: string,
  now: Date,
): { weekly: string; daily: string } {
  const { day, hour, minute } = parse(weeklyReset);
  const daily = new Date(now);
  daily.setUTCHours(hour, minute, 0, 0);
  if (daily.getTime() <= now.getTime()) daily.setTime(daily.getTime() + DAY_MS);
  const weekly = new Date(daily);
  weekly.setTime(
    weekly.getTime() + ((day - weekly.getUTCDay() + 7) % 7) * DAY_MS,
  );
  return { weekly: weekly.toISOString(), daily: daily.toISOString() };
}

/** Does this anchor fall on `weeklyReset`'s weekday and time? */
export function anchorMatches(anchor: string, weeklyReset: string): boolean {
  const { day, hour, minute } = parse(weeklyReset);
  const a = new Date(anchor);
  return (
    a.getUTCDay() === day &&
    a.getUTCHours() === hour &&
    a.getUTCMinutes() === minute
  );
}
