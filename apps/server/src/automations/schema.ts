import type { AutomationStatus } from "@open-cowork/core";
import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import { MAX_ACTIVE_DEADLINE_SECONDS } from "../mcp/tokens.js";
import { OCW_DESKTOP_PROVIDER_ID, OCW_PROVIDER_ID } from "../models/offered.js";

const MIN_INTERVAL_MINUTES = 15;
/** The time limit of a new cloud automation, and of a desktop one, which its page cannot change (D93). */
export const CLOUD_DEADLINE_SECONDS = 900;
export const DESKTOP_DEADLINE_SECONDS = 3600;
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
 * Whether one field is in a subset both Kubernetes and cron-parser read the same way: 1-2 digit
 * numbers, `*`, ranges, lists and steps, `?` in the day fields, and names in the month and
 * day-of-week fields. It refuses cron-parser extensions Kubernetes rejects (`L`, `W`, `H`, `#`)
 * and day-of-week 7. Range limits are left to cron-parser (`validSchedule`).
 */
function fieldOk(field: string, index: number): boolean {
  return field.split(",").every((part) => {
    const [range = "", step, extra] = part.split("/");
    if (extra !== undefined || (step !== undefined && !/^\d{1,2}$/.test(step)))
      return false;
    if (range === "*") return true;
    if (range === "?") return index === 2 || index === 4;
    const ends = range.split("-");
    if (ends.length > 2) return false;
    return ends.every((atom) => {
      if (/^\d{1,2}$/.test(atom)) return index !== 4 || Number(atom) <= 6;
      return (
        (index === 3 && MONTHS.test(atom)) || (index === 4 && DAYS.test(atom))
      );
    });
  });
}

/** The 5-field form of a schedule Kubernetes accepts, or null. */
export function standardFields(schedule: string): string | null {
  if (Object.hasOwn(DESCRIPTORS, schedule))
    return DESCRIPTORS[schedule] ?? null;
  const fields = schedule.trim().split(/\s+/);
  return fields.length === 5 && fields.every(fieldOk) ? fields.join(" ") : null;
}

/**
 * The shortest gap between the next 50 fire times from 2026-01-01, in minutes, evaluated in `tz`.
 * shortcut: a sample, so a rare short gap (a month boundary) can be missed; the 15-minute floor is a rate limit, not a guarantee.
 */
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

/** Searches that failed, by schedule, zone and hour. */
const failed = new Set<string>();

/**
 * The first fire time after `from`, evaluated in `tz`, or null for a schedule Kubernetes refuses. Throws where cron-parser
 * finds none, as on the day before the April clock change of Australia/Lord_Howe. That takes it about 3 s of CPU, so a
 * failure stands for the hour, or a few such rows would hold the server on every read and pass.
 */
export function nextRunAt(
  schedule: string,
  tz: string,
  from: Date,
): Date | null {
  const fields = standardFields(schedule);
  if (fields === null) return null;
  const key = `${fields}|${tz}|${Math.floor(from.getTime() / 3_600_000)}`;
  if (failed.has(key)) throw new Error("no next time found");
  try {
    return CronExpressionParser.parse(fields, { tz, currentDate: from })
      .next()
      .toDate();
  } catch (e) {
    if (failed.size >= 1_000) failed.clear();
    failed.add(key);
    throw e;
  }
}

/**
 * Kubernetes' form, and values cron-parser can schedule. This also refuses some schedules
 * Kubernetes would take, such as `0 0 30 2 *` (a day that never comes) or overlapping lists.
 */
function validSchedule(schedule: string): boolean {
  try {
    minIntervalMinutes(schedule, "UTC");
    return true;
  } catch {
    return false;
  }
}

/**
 * An IANA zone name as Go's time.LoadLocation reads it: case-sensitive, no offsets, no `Local`.
 * Intl is case-insensitive and takes offsets, so each part must start with an uppercase letter,
 * and a name Intl resolves to itself must match its case exactly.
 * shortcut: an alias Intl renames (Asia/Kolkata -> Asia/Calcutta) is not case-checked past its first letter; the CronJob apply refuses it.
 */
export function validZone(tz: string): boolean {
  if (tz === "Local") return false;
  if (!tz.split("/").every((p) => /^[A-Z][A-Za-z.\-_0-9+]{0,13}$/.test(p)))
    return false;
  try {
    const resolved = new Intl.DateTimeFormat(undefined, {
      timeZone: tz,
    }).resolvedOptions().timeZone;
    return resolved.toLowerCase() !== tz.toLowerCase() || resolved === tz;
  } catch {
    return false;
  }
}

export const MAX_PROMPT_CHARS = 16_000;
/** A member-facing name (the desktop's `name`), stored as `title`. */
export const Title = z.string().trim().min(1).max(120);

/** Where an automation runs. `modelProvider` null means the organization's models. */
const Placement = z.discriminatedUnion("target", [
  z.strictObject({ target: z.literal("cloud") }),
  z.strictObject({
    target: z.literal("desktop"),
    /** The id the desktop chose, without an org suffix. */
    runnerRef: z.string().min(1),
    workspaceId: z.string().min(1).max(240).nullable(),
    modelProvider: z.string().min(1).max(160).nullable(),
    modelVariant: z.string().min(1).max(60).nullable(),
  }),
]);
export type Placement = z.infer<typeof Placement>;

export const AutomationInput = z.strictObject({
  name: z
    .string()
    .regex(
      /^[a-z0-9]([a-z0-9-]{0,36}[a-z0-9])?$/,
      "name must be 1-38 lowercase letters, digits or hyphens, starting and ending with a letter or digit",
    ),
  schedule: z.string().refine(validSchedule, {
    message:
      "schedule must be a valid 5-field cron expression or one of @yearly, @annually, @monthly, @weekly, @daily, @midnight, @hourly",
  }),
  timeZone: z
    .string()
    .refine(validZone, { message: "timeZone must be a time zone name" })
    .default(DEFAULT_TIME_ZONE),
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
  model: z.string().min(1),
  enabled: z.boolean(),
  activeDeadlineSeconds: z.int().min(60).max(MAX_ACTIVE_DEADLINE_SECONDS),
  ownerUserId: z.string().min(1),
  title: Title.optional(),
  // new code: C2's routines. Stored on create; update never changes it.
  agentId: z.uuid().optional(),
  // new code: absent on create means the cloud, absent on update means unchanged. Never from the admin API.
  placement: Placement.optional(),
});
export type AutomationInput = z.infer<typeof AutomationInput>;

type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };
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

/** Zod issues as `path: message; …`, each path behind `prefix`. */
export function issuesMessage(error: z.ZodError, prefix = ""): string {
  return error.issues
    .map((i) =>
      i.path.length > 0
        ? `${prefix}${i.path.join(".")}: ${i.message}`
        : i.message,
    )
    .join("; ");
}

/** Parses an automation create body; `offered` is the org's model list. */
export function validateAutomation(
  input: unknown,
  offered: string[],
): Result<AutomationInput, InvalidRequest> {
  const parsed = AutomationInput.safeParse(input);
  if (!parsed.success) return invalid(issuesMessage(parsed.error));
  const value = parsed.data;
  const foreign =
    value.placement?.target === "desktop" &&
    value.placement.modelProvider !== null;
  const model = foreign ? value.model : bareModel(value.model);
  if (model === null || (!foreign && !offered.includes(model)))
    return invalid(`model ${value.model} is not offered`);
  if (minIntervalMinutes(value.schedule, value.timeZone) < MIN_INTERVAL_MINUTES)
    return invalid(
      `schedule fires more often than every ${MIN_INTERVAL_MINUTES} minutes`,
    );
  return { ok: true, value: { ...value, model } };
}

/** The `app.automations` columns the render and the reconciler read. */
export type AutomationRow = {
  id: string;
  user_id: string;
  name: string;
  cron: string;
  tz: string;
  prompt: string;
  /** Bare model id, without a provider prefix. */
  model: string;
  enabled: boolean;
  active_deadline_seconds: number;
  status: AutomationStatus;
  mcp_token_id: string | null;
  /** Set for a personal agent's routine. */
  agent_id: string | null;
  /** A `desktop` row runs on the member's computer: nothing in the cluster exists for it. */
  execution_target: "cloud" | "desktop";
  runner_ref: string | null;
  workspace_id: string | null;
  model_provider: string | null;
  model_variant: string | null;
  next_due_at: Date | null;
};
