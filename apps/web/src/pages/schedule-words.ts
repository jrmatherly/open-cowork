const MACRO: Record<string, string> = {
  "@yearly": "Every January 1 at 00:00",
  "@annually": "Every January 1 at 00:00",
  "@monthly": "On day 1 of every month at 00:00",
  "@weekly": "Every Sunday at 00:00",
  "@daily": "Every day at 00:00",
  "@midnight": "Every day at 00:00",
  "@hourly": "Every hour",
};
/** The cron macros the server accepts. */
export const MACROS = Object.keys(MACRO);
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** A cron schedule in words: the macros and `M H * * D` (D is `*`, `1-5` or a list of days); anything else is returned unchanged. */
export function scheduleWords(schedule: string): string {
  const macro = Object.hasOwn(MACRO, schedule) ? MACRO[schedule] : undefined;
  if (macro !== undefined) return macro;
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7](?:,[0-7])*)$/.exec(
    schedule,
  );
  if (m === null || Number(m[1]) > 59 || Number(m[2]) > 23) return schedule;
  const [, min = "", hour = "", days = ""] = m;
  const time = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
  if (days === "*") return `Every day at ${time}`;
  if (days === "1-5") return `Weekdays at ${time}`;
  const list = days.split(",").map(Number);
  // 0 and 7 are both Sunday, so a repeat in either form is left as cron.
  if (new Set(list.map((d) => d % 7)).size !== list.length) return schedule;
  return `${list.map((d) => DAY[d]).join(", ")} at ${time}`;
}
