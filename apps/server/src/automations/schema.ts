import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import { OCW_DESKTOP_PROVIDER_ID, OCW_PROVIDER_ID } from "../models/offered.js";

const MIN_INTERVAL_MINUTES = 15;
const DEFAULT_TIME_ZONE = "America/New_York";

/** The descriptors Kubernetes' cron.ParseStandard accepts, as 5 fields (cron-parser lacks `@midnight`). */
const DESCRIPTORS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};
const MONTHS = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)$/i;
const DAYS = /^(sun|mon|tue|wed|thu|fri|sat)$/i;

/**
 * Whether one field is something both Kubernetes and cron-parser read the same way: numbers, `*`,
 * ranges, lists and steps, `?` in the day fields, and names in the month and day-of-week fields.
 * It refuses cron-parser extensions Kubernetes rejects (`L`, `W`, `H`, `#`) and day-of-week 7.
 */
function fieldOk(field: string, index: number): boolean {
  return field.split(",").every((part) => {
    const [range = "", step, extra] = part.split("/");
    if (extra !== undefined || (step !== undefined && !/^\d+$/.test(step)))
      return false;
    if (range === "*") return true;
    if (range === "?") return index === 2 || index === 4;
    const ends = range.split("-");
    if (ends.length > 2) return false;
    return ends.every((atom) => {
      if (/^\d+$/.test(atom)) return index !== 4 || Number(atom) <= 6;
      return (
        (index === 3 && MONTHS.test(atom)) || (index === 4 && DAYS.test(atom))
      );
    });
  });
}

/** The 5-field form of a schedule Kubernetes accepts, or null. */
function standardFields(schedule: string): string | null {
  const descriptor = DESCRIPTORS[schedule];
  if (descriptor !== undefined) return descriptor;
  const fields = schedule.trim().split(/\s+/);
  return fields.length === 5 && fields.every(fieldOk) ? fields.join(" ") : null;
}

/** The shortest gap between the next 50 fire times, in minutes, evaluated in `tz`. */
export function minIntervalMinutes(schedule: string, tz: string): number {
  const fields = standardFields(schedule);
  if (fields === null) throw new Error("unsupported schedule");
  const it = CronExpressionParser.parse(fields, {
    tz,
    currentDate: new Date("2026-01-01T00:00:00Z"),
  });
  let prev = it.next().getTime();
  let min = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 50; i++) {
    const next = it.next().getTime();
    min = Math.min(min, next - prev);
    prev = next;
  }
  return min / 60_000;
}

function validZone(tz: string): boolean {
  if (/^local$/i.test(tz)) return false;
  if (!tz.split("/").every((p) => /^[A-Za-z.\-_0-9+]{1,14}$/.test(p)))
    return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const AutomationInput = z.strictObject({
  name: z
    .string()
    .regex(
      /^[a-z0-9]([a-z0-9-]{0,36}[a-z0-9])?$/,
      "name must be 1-38 lowercase letters, digits or hyphens, starting and ending with a letter or digit",
    ),
  schedule: z.string().refine((s) => standardFields(s) !== null, {
    message:
      "schedule must have 5 fields or be one of @yearly, @annually, @monthly, @weekly, @daily, @midnight, @hourly",
  }),
  timeZone: z
    .string()
    .refine(validZone, { message: "timeZone must be a time zone name" })
    .default(DEFAULT_TIME_ZONE),
  prompt: z.string().min(1).max(16_000),
  model: z.string().min(1),
  enabled: z.boolean(),
  activeDeadlineSeconds: z.int().min(60).max(7200),
  ownerUserId: z.string().min(1),
});
export type AutomationInput = z.infer<typeof AutomationInput>;

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };
type InvalidRequest = { error: "invalid_request"; message: string };

const invalid = (message: string): Result<never, InvalidRequest> => ({
  ok: false,
  error: { error: "invalid_request", message },
});

/** The bare model id from `<id>`, `ocw-llms/<id>` or the desktop editor's `lpr_ocw_llms/<id>`. */
function bareModel(model: string): string | null {
  const slash = model.indexOf("/");
  if (slash === -1) return model;
  const prefix = model.slice(0, slash);
  return prefix === OCW_PROVIDER_ID || prefix === OCW_DESKTOP_PROVIDER_ID
    ? model.slice(slash + 1)
    : null;
}

/** Parses an automation create body; `offered` is the org's model list. */
export function validateAutomation(
  input: unknown,
  offered: string[],
): Result<AutomationInput, InvalidRequest> {
  const parsed = AutomationInput.safeParse(input);
  if (!parsed.success)
    return invalid(parsed.error.issues.map((i) => i.message).join("; "));
  const value = parsed.data;
  const model = bareModel(value.model);
  if (model === null || !offered.includes(model))
    return invalid(`model ${value.model} is not offered`);
  if (minIntervalMinutes(value.schedule, value.timeZone) < MIN_INTERVAL_MINUTES)
    return invalid(
      `schedule fires more often than every ${MIN_INTERVAL_MINUTES} minutes`,
    );
  return { ok: true, value: { ...value, model } };
}
