import { act } from "react";
import { afterEach, expect, it } from "vitest";
import {
  alertText,
  at,
  button,
  cleanup,
  field,
  form,
  ME,
  refuse,
  serve,
  statusText,
} from "../test-admin";

afterEach(cleanup);

const auditRow = (seq: number, action: string, actorSub: string | null) => ({
  seq,
  ts: "2026-12-01T10:00:00.000Z",
  actorSub,
  actorEmail: actorSub === null ? null : `${actorSub}@x.test`,
  actorKind: actorSub === null ? "system" : "user",
  action,
  targetType: "user",
  targetId: "u2",
  targetEmail: "u2@x.test",
  targetLabel: null,
  ip: null,
  result: "ok",
  error: null,
});
// The actor filter's choices; lines name people by the emails the rows carry.
const USERS = {
  users: [
    { id: "u1", email: "a@x.test" },
    { id: "u2", email: "b@x.test" },
  ],
};
const lines = (c: HTMLElement) =>
  [...c.querySelectorAll('ul[aria-label="Audit entries"] li')].map(
    (li) => li.textContent,
  );
const auditCalls = (calls: Request[]) =>
  calls
    .filter((r) => new URL(r.url).pathname === "/api/admin/audit")
    .map((r) => Object.fromEntries(new URL(r.url).searchParams));

it("Audit page renders admin.* rows with actor email", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": USERS,
    "GET /api/admin/audit/verify": { ok: true, brokenAt: null },
    "GET /api/admin/audit": {
      rows: [
        auditRow(9, "admin.user.groups_changed", "u1"),
        auditRow(8, "admin.user.created", "u1"),
      ],
      next: null,
    },
  });
  const c = await at("/admin/audit");
  expect(lines(c)).toHaveLength(2);
  expect(lines(c)[0]).toMatch(
    /^#9 · .+ · admin\.user\.groups_changed · by u1@x\.test · u2@x\.test$/,
  );
  expect(statusText(c).join(" ")).toContain("verified");
  expect(alertText(c)).toEqual([]);
  expect(button(c, "Show more")).toBeUndefined();
  expect(c.querySelector('form[aria-label="Filter"] label')?.textContent).toBe(
    "Action (exact)",
  );
});

it("broken chain shows an alert with brokenAt", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": USERS,
    "GET /api/admin/audit/verify": { ok: false, brokenAt: 42 },
    "GET /api/admin/audit": { rows: [], next: null },
  });
  const c = await at("/admin/audit");
  expect(alertText(c).join(" ")).toContain("42");
});

it("filters by action and actor, then shows more with before", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": USERS,
    "GET /api/admin/audit/verify": { ok: true, brokenAt: null },
    "GET /api/admin/audit": () => {
      const before = new URL((calls.at(-1) as Request).url).searchParams.get(
        "before",
      );
      return before === null
        ? { rows: [auditRow(9, "admin.sync", "u1")], next: 9 }
        : { rows: [auditRow(3, "admin.sync", "u1")], next: null };
    },
  });
  const c = await at("/admin/audit");
  field(c, "Filter", "action").value = "admin.sync";
  (
    form(c, "Filter")?.querySelector('[name="actor"]') as HTMLSelectElement
  ).value = "u1";
  await act(async () => form(c, "Filter")?.requestSubmit());
  await act(async () => button(c, "Show more").click());
  expect(auditCalls(calls)).toEqual([
    { limit: "50" },
    { limit: "50", action: "admin.sync", actor: "u1" },
    { limit: "50", action: "admin.sync", actor: "u1", before: "9" },
  ]);
  expect(lines(c).map((l) => l?.slice(0, 2))).toEqual(["#9", "#3"]);
  expect(button(c, "Show more")).toBeUndefined();
});

it("a failed load clears old rows and keeps the verify error", async () => {
  let fail = false;
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": USERS,
    "GET /api/admin/audit/verify": () => refuse(500, "internal", "verify down"),
    "GET /api/admin/audit": () =>
      fail
        ? refuse(500, "internal", "list down")
        : { rows: [auditRow(9, "admin.sync", "u1")], next: null },
  });
  const c = await at("/admin/audit");
  expect(lines(c)).toHaveLength(1);
  expect(alertText(c)).toEqual(["verify down"]);
  fail = true;
  field(c, "Filter", "action").value = "admin.other";
  await act(async () => form(c, "Filter")?.requestSubmit());
  expect(lines(c)).toEqual([]);
  expect(alertText(c)).toEqual(["verify down", "list down"]);
});

it("the action field offers the actions on the page", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": USERS,
    "GET /api/admin/audit/verify": { ok: true, brokenAt: null },
    "GET /api/admin/audit": {
      rows: [
        auditRow(3, "b", "u1"),
        auditRow(2, "a", "u1"),
        auditRow(1, "b", "u1"),
      ],
      next: null,
    },
  });
  const c = await at("/admin/audit");
  const input = c.querySelector('input[name="action"]') as HTMLInputElement;
  expect(input.list).not.toBeNull();
  expect([...(input.list?.options ?? [])].map((o) => o.value)).toEqual([
    "a",
    "b",
  ]);
});
