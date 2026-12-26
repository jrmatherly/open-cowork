import { OCW_TOOLS_MCP_ID } from "@open-cowork/core";
import { z } from "zod";
import { validZone } from "../automations/schema.js";
import { COMPOSITE_TOOLS, NAME } from "../mcp/cedar/compile.js";

const ARGUMENTS_MAX_BYTES = 4 * 1024;
const DAYS_MAX = 366;

/** What a live artifact asks for each time it opens. */
export type ArtifactQuery = {
  timeZone: string;
  calls: { tool: string; arguments: Record<string, unknown> }[];
};

function fits(args: unknown): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(args)) <= ARGUMENTS_MAX_BYTES;
  } catch {
    // Nesting so deep that JSON.stringify runs out of stack.
    return false;
  }
}

export const QueryInput: z.ZodType<ArtifactQuery> = z.object({
  timeZone: z
    .string()
    .refine(validZone, "timeZone must be a time zone name")
    .default("UTC")
    .describe("The zone of the dates, such as Europe/Paris."),
  calls: z
    .array(
      z.object({
        // It goes into a request header, so only a tool name's own characters.
        tool: z.string().max(256).regex(NAME),
        arguments: z
          .record(z.string(), z.unknown())
          .refine(fits, "The arguments of one call are over 4 KiB")
          .default({}),
      }),
    )
    .min(1)
    .max(5),
});

/** `q` with `{{today}}`, `{{today+N}}` and `{{today-N}}` in argument strings as days in its zone. */
export function withDates(q: ArtifactQuery, now: number): ArtifactQuery {
  // en-CA writes YYYY-MM-DD.
  const today = Date.parse(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: q.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now),
  );
  const day = (all: string, offset: string | undefined) =>
    Math.abs(Number(offset ?? 0)) > DAYS_MAX
      ? all
      : new Date(today + Number(offset ?? 0) * 86_400_000)
          .toISOString()
          .slice(0, 10);
  const dated = (v: unknown): unknown =>
    typeof v === "string"
      ? v.replace(/\{\{today([+-]\d{1,3})?\}\}/g, day)
      : Array.isArray(v)
        ? v.map(dated)
        : typeof v === "object" && v !== null
          ? datedFields(v)
          : v;
  const datedFields = (o: object) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, dated(v)]));
  return {
    ...q,
    calls: q.calls.map((c) => ({ ...c, arguments: datedFields(c.arguments) })),
  };
}

/** The synced backend that serves `tool`: the longest one that prefixes it. */
export const backendOf = (
  tool: string,
  backends: ReadonlySet<string>,
): string | undefined =>
  [...backends]
    .filter((b) => tool.startsWith(`${b}_`) && tool.length > b.length + 1)
    .sort((a, b) => b.length - a.length)[0];

/**
 * OpenCode's wildcards: `*` is any text, `?` is one character. A mismatch
 * retries only the last `*`, so the time is at most pattern times text.
 */
function matches(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let from = 0;
  while (t < text.length) {
    if (pattern[p] === "*") {
      star = p++;
      from = t;
    } else if (pattern[p] === "?" || pattern[p] === text[t]) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++from;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whether a permission key covers `action`. Case is ignored, as OpenCode does on Windows, and a trailing " *" is optional. */
function covers(key: string, action: string): boolean {
  const [k, a] = [key.toLowerCase(), action.toLowerCase()];
  return matches(k, a) || (k.endsWith(" *") && matches(k.slice(0, -2), a));
}

const restricts = (rule: unknown): boolean =>
  rule === "ask" ||
  rule === "deny" ||
  (typeof rule === "object" &&
    rule !== null &&
    Object.values(rule).some(restricts));

/** Whether an organization rule asks about `tool`, a full name as vMCP lists it, or denies it. */
export function isRestricted(tool: string, orgConfig: object | null): boolean {
  const permission = (orgConfig as { permission?: unknown } | null)?.permission;
  const action = `${OCW_TOOLS_MCP_ID}_${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  return typeof permission === "object" && permission !== null
    ? Object.entries(permission).some(
        ([key, rule]) => restricts(rule) && covers(key, action),
      )
    : restricts(permission);
}

/** Why a live artifact may not call `tool`, or null. Nobody is there to answer an organization's "ask". */
export function callProblem(
  tool: string,
  backends: ReadonlySet<string>,
  orgConfig: object | null,
): string | null {
  if ((COMPOSITE_TOOLS as readonly string[]).includes(tool))
    return `${tool} can't run in a live artifact. Name the service's own tool, as <service>_<tool>.`;
  if (backendOf(tool, backends) === undefined)
    return `${tool} is not a tool of any service here. Name it as <service>_<tool>.`;
  return isRestricted(tool, orgConfig)
    ? `${tool} can't run in a live artifact, because your organization's rules ask about it or deny it.`
    : null;
}
