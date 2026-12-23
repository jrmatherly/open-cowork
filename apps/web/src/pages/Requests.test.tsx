import { act } from "react";
import { afterEach, expect, it } from "vitest";
import {
  alertText,
  at,
  button,
  cleanup,
  confirmWith,
  ME,
  noContent,
  refuse,
  row,
  serve,
  statusText,
  writes,
} from "../test-admin";

afterEach(cleanup);

const SKILLS_OFF = { enabled: false, requests: [] };
const APPROVE = "Approve: full fresh allowance, daily and weekly";
const ID = "0b9c2f9e-5a3c-4b1e-9d6a-1f2e3d4c5b6a";
const WAITING = {
  id: ID,
  kind: "usage_reset",
  userId: "u2",
  email: "bea@x.test",
  reason: "Finishing the quarterly report",
  status: "pending",
  createdAt: "2026-12-19T09:00:00.000Z",
  expiresAt: "2026-12-20T00:00:00.000Z",
  reviewedBy: null,
  reviewedAt: null,
  timeframe: "day",
  policyName: "Default",
  usedMicroUsd: 10_250_000,
  baseAllowanceMicroUsd: 10_000_000,
  allowanceMicroUsd: 10_000_000,
};
const APPROVED = {
  ...WAITING,
  id: "1b9c2f9e-5a3c-4b1e-9d6a-1f2e3d4c5b6a",
  userId: "u3",
  email: "cal@x.test",
  status: "approved",
  timeframe: "week",
  reviewedBy: "a@x",
  reviewedAt: "2026-12-18T10:00:00.000Z",
};
const EXPIRED = {
  ...WAITING,
  id: "2b9c2f9e-5a3c-4b1e-9d6a-1f2e3d4c5b6a",
  userId: "u4",
  email: null,
  status: "expired",
};

function page(
  requests: unknown[],
  extra: Record<string, unknown> = {},
): Promise<HTMLElement> {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/requests": { requests },
    "GET /api/admin/skill-requests": SKILLS_OFF,
    ...extra,
  });
  return at("/admin/requests");
}

it("the_limit_counts_an_earlier_extension", async () => {
  // A week approval extended the day too; the day ran out again: the allowance includes the extension.
  const c = await page([
    {
      ...WAITING,
      usedMicroUsd: 70_000_000,
      baseAllowanceMicroUsd: 50_000_000,
      allowanceMicroUsd: 70_000_000,
    },
  ]);
  const cells = [...row(c, "bea@x.test").querySelectorAll("td")].map(
    (td) => td.textContent,
  );
  expect(cells[1]).toBe("Daily limit, $70.00 of $70.00");
});

it("shows_waiting_requests_with_the_limit_and_reason", async () => {
  const c = await page([WAITING]);
  expect(c.querySelector("h1")?.textContent).toBe("Requests");
  const r = row(c, "bea@x.test");
  const cells = [...r.querySelectorAll("td")].map((td) => td.textContent);
  expect(cells.slice(0, 3)).toEqual([
    "bea@x.test",
    "Daily limit, $10.25 of $10.00",
    "Finishing the quarterly report",
  ]);
});

it("the_approve_button_names_the_full_allowance", async () => {
  const c = await page([WAITING]);
  expect(button(c, `${APPROVE}, for bea@x.test`)).toBeDefined();
  expect(button(c, "Decline, for bea@x.test")).toBeDefined();
});

it("approve_confirms_then_posts_and_reloads", async () => {
  const confirm = confirmWith(true);
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/requests": { requests: [WAITING] },
    "GET /api/admin/skill-requests": SKILLS_OFF,
    [`POST /api/admin/requests/${ID}/approve`]: noContent,
  });
  const c = await at("/admin/requests");
  await act(async () => button(c, `${APPROVE}, for bea@x.test`).click());
  expect(confirm).toHaveBeenCalledWith(
    "Approve the request from bea@x.test? This resets their daily and weekly spend to zero now, so they get a full fresh allowance for both. Their plan and limits do not change. The desktop told them they asked for a smaller amount.",
  );
  expect(writes(calls).map((r) => new URL(r.url).pathname)).toEqual([
    `/api/admin/requests/${ID}/approve`,
  ]);
  expect(statusText(c)).toContain("Approved. Their spend is reset.");
  expect(
    calls.filter((r) => new URL(r.url).pathname === "/api/admin/requests"),
  ).toHaveLength(2);
});

it("a_cancelled_confirm_posts_nothing", async () => {
  confirmWith(false);
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/requests": { requests: [WAITING] },
    "GET /api/admin/skill-requests": SKILLS_OFF,
  });
  const c = await at("/admin/requests");
  await act(async () => button(c, `${APPROVE}, for bea@x.test`).click());
  await act(async () => button(c, "Decline, for bea@x.test").click());
  expect(writes(calls)).toEqual([]);
});

it("decline_posts_and_reloads", async () => {
  const confirm = confirmWith(true);
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/requests": { requests: [WAITING] },
    "GET /api/admin/skill-requests": SKILLS_OFF,
    [`POST /api/admin/requests/${ID}/decline`]: noContent,
  });
  const c = await at("/admin/requests");
  await act(async () => button(c, "Decline, for bea@x.test").click());
  expect(confirm).toHaveBeenCalledWith(
    "Decline the request from bea@x.test? They cannot ask again until this limit resets.",
  );
  expect(writes(calls).map((r) => new URL(r.url).pathname)).toEqual([
    `/api/admin/requests/${ID}/decline`,
  ]);
  expect(statusText(c)).toContain("Declined.");
  expect(
    calls.filter((r) => new URL(r.url).pathname === "/api/admin/requests"),
  ).toHaveLength(2);
});

it("a_failed_approve_reloads_and_keeps_its_error", async () => {
  confirmWith(true);
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/requests": { requests: [WAITING] },
    "GET /api/admin/skill-requests": SKILLS_OFF,
    [`POST /api/admin/requests/${ID}/approve`]: () =>
      refuse(503, "reset_unconfirmed"),
  });
  const c = await at("/admin/requests");
  await act(async () => button(c, `${APPROVE}, for bea@x.test`).click());
  expect(
    calls.filter((r) => new URL(r.url).pathname === "/api/admin/requests"),
  ).toHaveLength(2);
  expect(alertText(c).join(" ")).toContain("did not confirm the reset");
});

it("a_stale_request_shows_its_error_text", async () => {
  confirmWith(true);
  const c = await page([WAITING], {
    [`POST /api/admin/requests/${ID}/approve`]: () =>
      refuse(409, "request_not_pending", "This request is no longer waiting."),
  });
  await act(async () => button(c, `${APPROVE}, for bea@x.test`).click());
  expect(alertText(c)).toEqual([
    "This request is no longer waiting. Reload the page.",
  ]);
});

it("an_unconfirmed_reset_never_says_nothing_changed", async () => {
  confirmWith(true);
  const c = await page([WAITING], {
    [`POST /api/admin/requests/${ID}/approve`]: () =>
      refuse(503, "reset_unconfirmed", "The budget service did not confirm."),
  });
  await act(async () => button(c, `${APPROVE}, for bea@x.test`).click());
  expect(alertText(c)).toEqual([
    "The budget service did not confirm the reset, and the request is still waiting. The reset may have applied: check the member's row on the Keys page before you try again.",
  ]);
  expect(c.textContent).not.toContain("Nothing was changed");
});

it("each_refusal_code_has_its_own_text", async () => {
  confirmWith(true);
  const cases: [number, string, string][] = [
    [
      409,
      "no_model_key",
      "This member has no model key, so there is nothing to reset. Decline the request.",
    ],
    [
      409,
      "reset_not_available",
      "This member has no usage limit to reset now. Decline the request.",
    ],
    [
      503,
      "upstream_unavailable",
      "The budget service is not answering. Nothing was changed.",
    ],
    [503, "models_not_configured", "Models are not set up on this server."],
  ];
  for (const [status, code, text] of cases) {
    const c = await page([WAITING], {
      [`POST /api/admin/requests/${ID}/approve`]: () => refuse(status, code),
    });
    await act(async () => button(c, `${APPROVE}, for bea@x.test`).click());
    expect(alertText(c)).toEqual([text]);
    cleanup();
    confirmWith(true);
  }
});

it("reviewed_rows_show_status_and_reviewer", async () => {
  const c = await page([APPROVED, EXPIRED]);
  expect(c.textContent).toContain("No requests are waiting.");
  const approved = [...row(c, "cal@x.test").querySelectorAll("td")].map(
    (td) => td.textContent,
  );
  expect(approved.slice(0, 4)).toEqual([
    "cal@x.test",
    "Weekly limit, $10.25 of $10.00",
    "Approved",
    "a@x",
  ]);
  // No email: the user id stands in; an expired row has no reviewer.
  const expired = [...row(c, "u4").querySelectorAll("td")].map(
    (td) => td.textContent,
  );
  expect(expired.slice(0, 4)).toEqual([
    "u4",
    "Daily limit, $10.25 of $10.00",
    "Expired",
    "—",
  ]);
});

it("empty_state", async () => {
  const c = await page([]);
  expect(c.textContent).toContain("No requests are waiting.");
  expect(c.querySelectorAll("table")).toHaveLength(0);
});
