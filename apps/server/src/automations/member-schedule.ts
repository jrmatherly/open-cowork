import { z } from "zod";
import { issuesMessage, standardFields } from "./schema.js";

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const timezone = z.string().min(1);
const hour = z.int().min(0).max(23);
const minute = z.int().min(0).max(59);
const days = z.array(z.int().min(0).max(6)).min(1);

const Schedule = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("daily"), timezone, hour, minute }),
  z.strictObject({
    kind: z.literal("weekly"),
    timezone,
    daysOfWeek: days,
    hour,
    minute,
  }),
  z
    .strictObject({
      kind: z.literal("interval"),
      timezone,
      everyHours: z.int().min(1).max(24),
      daysOfWeek: days.default(EVERY_DAY),
      startHour: hour.default(0),
      endHour: z.int().min(1).max(24).default(24),
    })
    .refine((s) => s.endHour > s.startHour, {
      message: "endHour must be after startHour",
      path: ["endHour"],
    }),
]);

export type ClientSchedule = z.output<typeof Schedule>;

const SUPPORTED = new Set(["daily", "weekly", "interval"]);

const dayList = (d: number[]) =>
  [...new Set(d)].sort((a, b) => a - b).join(",");

/** A client schedule as our cron and zone, or the message for a 400. */
export function cronOf(
  schedule: unknown,
):
  | { ok: true; cron: string; timeZone: string }
  | { ok: false; message: string } {
  const kind = (schedule as { kind?: unknown } | null)?.kind;
  if (typeof kind === "string" && !SUPPORTED.has(kind))
    return {
      ok: false,
      message:
        "This server runs daily, weekly and every-few-hours schedules only.",
    };
  const parsed = Schedule.safeParse(schedule);
  if (!parsed.success)
    return { ok: false, message: issuesMessage(parsed.error, "schedule.") };
  const s = parsed.data;
  switch (s.kind) {
    case "daily":
      return {
        ok: true,
        cron: `${s.minute} ${s.hour} * * *`,
        timeZone: s.timezone,
      };
    case "weekly":
      return {
        ok: true,
        cron: `${s.minute} ${s.hour} * * ${dayList(s.daysOfWeek)}`,
        timeZone: s.timezone,
      };
    case "interval": {
      const dow =
        new Set(s.daysOfWeek).size === 7 ? "*" : dayList(s.daysOfWeek);
      return {
        ok: true,
        cron: `0 ${s.startHour}-${s.endHour - 1}/${s.everyHours} * * ${dow}`,
        timeZone: s.timezone,
      };
    }
  }
}

/** `1-3,5` as [1,2,3,5], sorted and deduplicated; [] when a range runs backwards or past 6. */
function expandDays(field: string): number[] {
  if (field === "*") return EVERY_DAY;
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [from = "", to = from] = part.split("-");
    const [a, b] = [Number(from), Number(to)];
    if (b > 6 || a > b) return [];
    for (let d = a; d <= b; d++) out.add(d);
  }
  return [...out].sort((x, y) => x - y);
}

const DAYS = String.raw`(\*|\d(?:-\d)?(?:,\d(?:-\d)?)*)`;
const AT = new RegExp(String.raw`^(\d{1,2}) (\d{1,2}) \* \* ${DAYS}$`);
const INTERVAL = new RegExp(
  String.raw`^0 (\d{1,2})-(\d{1,2})/(\d{1,2}) \* \* ${DAYS}$`,
);

/** The client kind for a stored cron, or null when no kind expresses it. */
export function scheduleOf(cron: string, tz: string): ClientSchedule | null {
  const fields = standardFields(cron);
  if (fields === null) return null;
  let candidate: unknown = null;
  const at = AT.exec(fields);
  if (at) {
    const [, minute, hour, dow = ""] = at.map(String);
    candidate =
      dow === "*"
        ? {
            kind: "daily",
            timezone: tz,
            hour: Number(hour),
            minute: Number(minute),
          }
        : {
            kind: "weekly",
            timezone: tz,
            daysOfWeek: expandDays(dow),
            hour: Number(hour),
            minute: Number(minute),
          };
  }
  const every = INTERVAL.exec(fields);
  if (every) {
    const [, start, last, step, dow = ""] = every.map(String);
    candidate = {
      kind: "interval",
      timezone: tz,
      everyHours: Number(step),
      daysOfWeek: expandDays(dow),
      startHour: Number(start),
      endHour: Number(last) + 1,
    };
  }
  // The schema's ranges (hours, minutes, steps, a non-empty day list) are the read-back checks too.
  const parsed = Schedule.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** S13: whether the desktop can show a row at all (a schedule kind and a non-blank prompt). */
export const expressible = (a: { cron: string; tz: string; prompt: string }) =>
  scheduleOf(a.cron, a.tz) !== null && a.prompt.trim() !== "";
