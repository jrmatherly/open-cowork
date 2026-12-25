import { expect, test } from "vitest";
import { callProblem, QueryInput, withDates } from "./query.js";

const call = (args: Record<string, unknown> = {}, tool = "mail_search") => ({
  tool,
  arguments: args,
});
const ok = (v: unknown) => QueryInput.safeParse(v).success;

test("a_query_has_one_to_five_calls_and_utc_by_default", () => {
  expect(QueryInput.parse({ calls: [{ tool: "mail_search" }] })).toEqual({
    timeZone: "UTC",
    calls: [call()],
  });
  const calls = (n: number) => ({ calls: Array(n).fill(call()) });
  expect([0, 1, 5, 6].map((n) => ok(calls(n)))).toEqual([
    false,
    true,
    true,
    false,
  ]);
});

test("the_time_zone_is_a_zone_name", () => {
  for (const [timeZone, good] of [
    ["America/New_York", true],
    ["Mars/Olympus", false],
    ["+02:00", false],
    ["", false],
  ] as const)
    expect([timeZone, ok({ timeZone, calls: [call()] })]).toEqual([
      timeZone,
      good,
    ]);
});

test("arguments_are_limited_to_4_kib_of_json", () => {
  // {"q":"…"} is 8 bytes around the text; é is two bytes.
  const q = (s: string) => ok({ calls: [call({ q: s })] });
  expect(q("a".repeat(4096 - 8))).toBe(true);
  expect(q("a".repeat(4096 - 7))).toBe(false);
  expect(q("é".repeat(2045))).toBe(false);
  let deep: unknown = 1;
  for (let i = 0; i < 20_000; i++) deep = [deep];
  expect(ok({ calls: [call({ deep })] })).toBe(false);
});

test("a_tool_name_has_no_character_a_header_refuses", () => {
  for (const tool of ["", "mail search", "mail_\nx", "mail_é", "a".repeat(257)])
    expect([tool, ok({ calls: [call({}, tool)] })]).toEqual([tool, false]);
});

test("dates_become_days_in_the_querys_zone", () => {
  const now = Date.parse("2026-12-25T03:00:00Z");
  const args = { a: "{{today}}", b: "{{today-7}}", c: "{{today+1}}" };
  const dates = (timeZone: string) =>
    withDates({ timeZone, calls: [call(args)] }, now).calls[0]?.arguments;
  expect(dates("UTC")).toEqual({
    a: "2026-12-25",
    b: "2026-12-18",
    c: "2026-12-26",
  });
  expect(dates("America/New_York")).toEqual({
    a: "2026-12-24",
    b: "2026-12-17",
    c: "2026-12-25",
  });
});

test("dates_change_in_nested_strings_and_nowhere_else", () => {
  const query = {
    timeZone: "UTC",
    calls: [
      call({
        "{{today}}": 1,
        list: [{ q: "from {{today-366}} to {{today}}" }, null, true],
        far: "{{today+367}}",
        now: "{{now}}",
      }),
    ],
  };
  const before = structuredClone(query);
  expect(
    withDates(query, Date.parse("2026-12-25T12:00:00Z")).calls[0]?.arguments,
  ).toEqual({
    "{{today}}": 1,
    list: [{ q: "from 2025-12-24 to 2026-12-25" }, null, true],
    far: "{{today+367}}",
    now: "{{now}}",
  });
  expect(query).toEqual(before);
});

const BACKENDS = new Set(["mail", "google-drive", "google"]);
const problem = (tool: string, config: object | null = null) =>
  callProblem(tool, BACKENDS, config);

test("a_tool_of_a_synced_backend_has_no_problem", () => {
  for (const tool of ["mail_search", "google-drive_read", "google_x_y"])
    expect([tool, problem(tool), problem(tool, {})]).toEqual([
      tool,
      null,
      null,
    ]);
});

test("a_composite_or_an_unknown_service_is_named_and_refused", () => {
  for (const tool of [
    "execute_capability",
    "search_capabilities",
    "crm_read",
    "mail",
    "mail_",
    "Mail_search",
  ]) {
    expect(problem(tool), tool).toContain(`${tool} `);
    expect(problem(tool), tool).toContain("service");
  }
});

test("any_ask_or_deny_that_covers_the_tool_refuses_it", () => {
  const tool = "google-drive_read.file";
  const key = "tools_google-drive_read_file";
  for (const permission of [
    "ask",
    "deny",
    { [key]: "ask" },
    { [key]: { "*": "deny" } },
    { [key]: { "some/path": "ask" } },
    { "*": "ask" },
    { "tools_*": "deny" },
    { "tools_google-drive_*": "ask" },
    { "tools_google-drive_read?file": "ask" },
    { "TOOLS_google-drive_*": "ask" },
    { "*_read_*": "ask" },
    // OpenCode makes a trailing " *" optional.
    { [`${key} *`]: "ask" },
  ]) {
    const said = problem(tool, { permission });
    expect(said, JSON.stringify(permission)).toContain(`${tool} `);
    expect(said).toContain("rules");
  }
});

test("a_rule_for_another_tool_does_not", () => {
  const permission = {
    edit: "deny",
    "tools_mail_*": "ask",
    "tools_google_*": "ask",
    "tools_google-drive_read": "ask",
    "google-drive_read_file": "ask",
    // Only the wildcards are special.
    "tools_google-drive_read.file": "ask",
    "tools_.+": "ask",
    "tools_google-drive_rea[d]_file": "ask",
    "tools_google-drive_read_file": {},
  };
  expect(problem("google-drive_read_file", { permission })).toBeNull();
});

test("a_hostile_pattern_is_matched_quickly", () => {
  const started = performance.now();
  const permission = { [`${"*a".repeat(2_000)}b`]: "ask" };
  expect(problem(`mail_${"a".repeat(250)}`, { permission })).toBeNull();
  expect(performance.now() - started).toBeLessThan(1_000);
});
