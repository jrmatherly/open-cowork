import { act } from "react";
import { afterEach, expect, it } from "vitest";
import {
  alertText,
  at,
  button,
  cleanup,
  ME,
  refuse,
  serve,
} from "../test-admin";

afterEach(cleanup);

const row = (
  day: string,
  userId: string,
  model: string,
  costUsd: number | null,
  unpricedRequests = 0,
  email: string | null = null,
) => ({
  day,
  userId,
  email,
  model,
  requests: 2,
  inTok: 100,
  outTok: 10,
  costUsd,
  unpricedRequests,
});
const budgetsFor = (
  users: { userId: string; email: string; pct: number; blocked?: boolean }[],
) => ({
  defaults: null,
  users: users.map((u) => ({
    userId: u.userId,
    email: u.email,
    keyPreview: "ocw_k_x…",
    override: false,
    status: {
      weekly: { usedPercent: u.pct, resetsAt: null },
      daily: { usedPercent: 0, resetsAt: null },
      concurrency: { limit: 3, inUse: 0 },
      blocked: u.blocked ?? false,
    },
  })),
});

/** Each body row's cells, as text. */
const cells = (c: HTMLElement, table: string) =>
  [
    ...(c
      .querySelector(`table[aria-label="${table}"]`)
      ?.querySelectorAll("tbody tr") ?? []),
  ].map((tr) => [...tr.querySelectorAll("th, td")].map((td) => td.textContent));
const totals = (c: HTMLElement) =>
  c.querySelector('[aria-label="Totals"]')?.textContent ?? "";
const usageCalls = (calls: Request[]) =>
  calls.filter((r) => new URL(r.url).pathname === "/api/admin/usage");

async function setRange(c: HTMLElement, from: string, to: string) {
  const f = c.querySelector('form[aria-label="Date range"]') as HTMLFormElement;
  (f.querySelector('[name="from"]') as HTMLInputElement).value = from;
  (f.querySelector('[name="to"]') as HTMLInputElement).value = to;
  await act(async () => f.requestSubmit());
}

it("groups by user with weeklyPct", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": {
      rows: [
        row("2026-12-01", "u2", "m1", 1.5, 0, "bea@x.test"),
        row("2026-12-02", "u2", "m2", 0.25, 0, "bea@x.test"),
        row("2026-12-01", "u9", "m1", 2),
      ],
    },
    "GET /api/admin/budgets": budgetsFor([
      { userId: "u2", email: "bea@x.test", pct: 42.25 },
    ]),
  });
  const c = await at("/admin/usage");
  expect(cells(c, "Usage")).toEqual([
    ["bea@x.test", "4", "200", "20", "$1.75", "42.3%"],
    // Usage kept after a revoke: no budgets entry.
    ["u9", "2", "100", "10", "$2.00", "—"],
  ]);
  expect(totals(c)).toContain("$3.75");
});

it("a user with usage but no key is named by the email the usage rows carry", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": {
      rows: [row("2026-12-01", "u3", "m1", 1, 0, "cy@x.test")],
    },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  expect(cells(c, "Usage").map((r) => r[0])).toEqual(["cy@x.test"]);
});

it("range over 92 days shows the server's error", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": () =>
      refuse(
        400,
        "invalid_request",
        "from and to are YYYY-MM-DD, at most 92 days apart",
      ),
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  await setRange(c, "2026-01-01", "2026-06-30");
  const last = usageCalls(calls).at(-1) as Request;
  expect(new URL(last.url).searchParams.get("from")).toBe("2026-01-01");
  expect(new URL(last.url).searchParams.get("to")).toBe("2026-06-30");
  expect(alertText(c)).toContain(
    "from and to are YYYY-MM-DD, at most 92 days apart",
  );
});

it("empty range shows zero totals", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": { rows: [] },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  expect(cells(c, "Usage")).toEqual([]);
  expect(totals(c)).toContain("$0.00");
  expect(totals(c)).toContain("0 in");
  expect(totals(c)).toContain("0 out");
});

it("switching groupBy re-aggregates without a new request", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": {
      rows: [
        row("2026-12-01", "u2", "m1", 1),
        row("2026-12-01", "u3", "m1", 1),
        row("2026-12-02", "u2", "m2", 1),
      ],
    },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  const before = usageCalls(calls).length;
  await act(async () => button(c, "Model").click());
  expect(cells(c, "Usage")).toEqual([
    ["m1", "4", "200", "20", "$2.00"],
    ["m2", "2", "100", "10", "$1.00"],
  ]);
  await act(async () => button(c, "Day").click());
  expect(cells(c, "Usage").map((r) => r[0])).toEqual([
    "2026-12-01",
    "2026-12-02",
  ]);
  expect(usageCalls(calls).length).toBe(before);
});

it("null costUsd shows unpriced with its count", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": {
      rows: [row("2026-12-01", "u2", "m1", null, 2)],
    },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  const r = cells(c, "Usage")[0] ?? [];
  expect(r[4]).toBe("unpriced (2 requests; no total for 2 requests)");
  expect(r[4]).not.toContain("$");
  expect(totals(c)).toContain("unpriced (2 requests;");
});

it("a priced figure that misses a null-cost row says how many requests it misses", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": {
      rows: [
        row("2026-12-01", "u2", "m1", 1.5, 0, "bea@x.test"),
        // A row stored by an older server nulled its whole total once one request was unpriced.
        { ...row("2026-12-02", "u2", "m1", null, 1), requests: 5 },
      ],
    },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  expect(cells(c, "Usage")[0]?.[4]).toBe(
    "$1.50 + unpriced (1 request; no total for 5 requests)",
  );
});

it("a priced row with unpriced requests shows its cost plus the count", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": {
      rows: [
        { ...row("2026-12-01", "u2", "m1", 1.5, 1), requests: 5 },
        { ...row("2026-12-01", "u3", "m2", 0, 2), requests: 2 },
        row("2026-12-02", "u3", "m2", 0.25),
      ],
    },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  await act(async () => button(c, "Day").click());
  expect(cells(c, "Usage").map((r) => r[4])).toEqual([
    "$1.50 + 3 unpriced requests",
    "$0.25",
  ]);
  await act(async () => button(c, "User").click());
  expect(cells(c, "Usage").map((r) => r[4])).toEqual([
    "$1.50 + 1 unpriced request",
    "$0.25 + 2 unpriced requests",
  ]);
  await act(async () => button(c, "Model").click());
  expect(cells(c, "Usage").map((r) => r[4])).toContain(
    "$0.25 + 2 unpriced requests",
  );
  expect(totals(c)).toContain("$1.75 + 3 unpriced requests");
});

it("a row whose every request is unpriced shows unpriced, never $0", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": { rows: [row("2026-12-01", "u2", "m1", 0, 2)] },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  expect(cells(c, "Usage")[0]?.[4]).toBe("unpriced (2 requests)");
});

it("an old null-cost row beside an all-unpriced row shows no dollar figure", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": {
      rows: [
        { ...row("2026-12-01", "u2", "m1", null, 1), requests: 5 },
        row("2026-12-02", "u2", "m1", 0, 2),
      ],
    },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  expect(cells(c, "Usage")[0]?.[4]).toBe(
    "unpriced (3 requests; no total for 5 requests)",
  );
});

it("503 models_not_configured shows not configured", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": () => refuse(503, "models_not_configured"),
    "GET /api/admin/budgets": () => refuse(503, "models_not_configured"),
  });
  const c = await at("/admin/usage");
  expect(alertText(c)).toEqual(["Models are not configured on this server"]);
});

it("a budgets failure keeps the usage table and says the weekly share is missing", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": { rows: [row("2026-12-01", "u2", "m1", 1)] },
    "GET /api/admin/budgets": () => refuse(502, "upstream_unavailable"),
  });
  const c = await at("/admin/usage");
  expect(cells(c, "Usage")).toEqual([["u2", "2", "100", "10", "$1.00", "—"]]);
  expect(alertText(c)).toEqual([
    "Weekly share: The budget service is not answering",
  ]);
});

it("an older range's late answer does not replace the newer one", async () => {
  let releaseFirst = () => {};
  const first = new Promise<void>((r) => {
    releaseFirst = r;
  });
  let n = 0;
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": async () => {
      n += 1;
      if (n === 1) {
        await first;
        return Response.json({ rows: [row("2026-11-01", "u2", "old", 1)] });
      }
      return Response.json({ rows: [row("2026-12-01", "u2", "new", 1)] });
    },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  await setRange(c, "2026-12-01", "2026-12-02");
  await act(async () => releaseFirst());
  await act(async () => button(c, "Model").click());
  expect(cells(c, "Usage").map((r) => r[0])).toEqual(["new"]);
});

it("spend under half a cent is not shown as $0.00", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": { rows: [row("2026-12-01", "u2", "m1", 0.001)] },
    "GET /api/admin/budgets": budgetsFor([]),
  });
  const c = await at("/admin/usage");
  expect(cells(c, "Usage")[0]?.[4]).toBe("< $0.01");
});

/** The "Used this week" cell of the one row. */
async function weeklyCell(pct: number, blocked = false) {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/usage": { rows: [row("2026-12-01", "u2", "m1", 1)] },
    "GET /api/admin/budgets": budgetsFor([
      { userId: "u2", email: "bea@x.test", pct, blocked },
    ]),
  });
  const c = await at("/admin/usage");
  return c.querySelector(
    'table[aria-label="Usage"] tbody tr td:last-child',
  ) as HTMLElement;
}

it("a blocked user's weekly share says over budget", async () => {
  const td = await weeklyCell(40, true);
  expect(td.textContent).toBe("40.0%, over budget");
  expect(td.className).toBe("over");
});

it("100 percent says over budget", async () => {
  const td = await weeklyCell(100);
  expect(td.textContent).toBe("100.0%, over budget");
  expect(td.className).toBe("over");
});

it("99.9 percent does not", async () => {
  const td = await weeklyCell(99.9);
  expect(td.textContent).toBe("99.9%");
  expect(td.className).toBe("");
});
