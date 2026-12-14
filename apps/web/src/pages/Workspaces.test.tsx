import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  alertText,
  at,
  button,
  cleanup,
  confirmWith,
  field,
  ME,
  noContent,
  refuse,
  row,
  serve,
  statusText,
  writes,
} from "../test-admin";

afterEach(cleanup);

const ws = (over: Record<string, unknown>) => ({
  userId: "u2",
  email: "bea@x.test",
  slug: "bea",
  host: "ws-bea.example.test",
  state: "ready",
  lastActiveAt: "2026-12-01T10:00:00.000Z",
  idleMinutes: 30,
  nodeName: "node-1",
  ...over,
});
const LIST = {
  workspaces: [
    ws({}),
    ws({ userId: "u3", email: "cy@x.test", slug: "cy", state: "suspended" }),
  ],
  settings: { idleMinutes: 30, maxRunning: 3 },
};
const page = (more: Record<string, unknown> = {}, list: unknown = LIST) =>
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/workspaces": list,
    ...more,
  });

it("Workspaces page lists states and suspends", async () => {
  const calls = page({ "POST /api/admin/workspaces/u2/suspend": noContent });
  const confirm = confirmWith(true);
  const c = await at("/admin/workspaces");
  expect(row(c, "bea@x.test").textContent).toContain("Ready");
  expect(row(c, "cy@x.test").textContent).toContain("Suspended");
  expect(c.textContent).toContain("At most 3 running");
  expect(button(c, "Resume workspace for bea@x.test")).toBeUndefined();

  await act(async () => button(c, "Suspend workspace for bea@x.test").click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("Suspend the workspace for bea@x.test?"),
  );
  expect(writes(calls).map((r) => new URL(r.url).pathname)).toEqual([
    "/api/admin/workspaces/u2/suspend",
  ]);
  expect(statusText(c)).toContain("Suspended the workspace for bea@x.test.");
  expect(
    calls.filter((r) => new URL(r.url).pathname === "/api/admin/workspaces"),
  ).toHaveLength(2);
});

it("purge asks for the slug before DELETE", async () => {
  const calls = page({ "DELETE /api/admin/workspaces/u2": noContent });
  const prompt = vi.fn((_ask: string): string | null => "wrong");
  vi.stubGlobal("prompt", prompt);
  const c = await at("/admin/workspaces");
  const purge = button(c, "Purge workspace for bea@x.test");

  await act(async () => purge.click());
  const ask = String(prompt.mock.calls[0]?.[0]);
  expect(ask).toContain(
    "Every file stored in it is deleted, along with its address, sandbox, service and secret. This cannot be undone.",
  );
  expect(ask).toContain("Type its slug, bea, to confirm.");
  expect(writes(calls)).toHaveLength(0);
  expect(alertText(c)).toContain("The slug did not match; nothing was purged");

  prompt.mockReturnValue("bea");
  await act(async () => purge.click());
  const [del] = writes(calls);
  expect(del?.method).toBe("DELETE");
  expect(await del?.json()).toEqual({ purge: true, confirm: "bea" });
});

it("remove keeps data and sends purge false", async () => {
  const calls = page({ "DELETE /api/admin/workspaces/u2": noContent });
  const confirm = confirmWith(true);
  const c = await at("/admin/workspaces");
  await act(async () => button(c, "Remove workspace for bea@x.test").click());
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("kept"));
  expect(await writes(calls)[0]?.json()).toEqual({ purge: false });
});

it("full resume shows All N slots in use", async () => {
  page({ "POST /api/admin/workspaces/u3/resume": () => refuse(409, "full") });
  const c = await at("/admin/workspaces");
  await act(async () => button(c, "Resume workspace for cy@x.test").click());
  expect(alertText(c)).toContain(
    "All 3 slots in use. Suspend a running workspace first.",
  );
});

it("a P5 refusal on resume shows its own text", async () => {
  page({
    "POST /api/admin/workspaces/u3/resume": () =>
      refuse(403, "seat_limit_pending_d7"),
  });
  const c = await at("/admin/workspaces");
  await act(async () => button(c, "Resume workspace for cy@x.test").click());
  expect(alertText(c)).toContain(
    "No model key for this user: the 5-user seat limit is still on (server setting OCW_D7_DECISION)",
  );
});

for (const [status, code, text] of [
  [409, "workspace_quota_exceeded", "purge a departed member"],
  [503, "no_model_keys", "no model key"],
] as const) {
  it(`${code} on resume shows its own text`, async () => {
    page({
      "POST /api/admin/workspaces/u3/resume": () => refuse(status, code),
    });
    const c = await at("/admin/workspaces");
    await act(async () => button(c, "Resume workspace for cy@x.test").click());
    expect(alertText(c).join(" ")).toContain(text);
  });
}

it("idle timeout edits inside an editor, validated before PATCH", async () => {
  const calls = page({
    "PATCH /api/admin/workspaces/u2": () =>
      refuse(400, "invalid_request", "idleMinutes too big"),
  });
  const c = await at("/admin/workspaces");
  const open = button(c, "Idle timeout for bea@x.test");
  await act(async () => open.click());
  expect(document.activeElement?.textContent).toBe(
    "Idle timeout for bea@x.test",
  );
  const input = field(c, "Idle timeout for bea@x.test", "idleMinutes");
  input.value = "2";
  await act(async () => input.form?.requestSubmit());
  expect(writes(calls)).toHaveLength(0);
  expect(alertText(c)).toEqual([
    "Enter a whole number of minutes from 5 to 1440",
  ]);

  input.value = "60";
  await act(async () => input.form?.requestSubmit());
  expect(await writes(calls)[0]?.json()).toEqual({ idleMinutes: 60 });
  expect(alertText(c)).toEqual(["idleMinutes too big"]);

  await act(async () => button(c, "Cancel").click());
  expect(document.activeElement).toBe(open);
});

it("404 shows Not enabled on this server; 503 shows Workspaces are not enabled", async () => {
  serve({ "GET /api/admin/me": ME });
  let c = await at("/admin/workspaces");
  expect(c.textContent).toContain("Not enabled on this server");
  expect(alertText(c)).toEqual([]);
  cleanup();

  page({}, () => refuse(503, "workspaces_not_configured"));
  c = await at("/admin/workspaces");
  expect(c.textContent).toContain("Workspaces are not enabled");
  expect(alertText(c)).toEqual([]);
});

it("resume names the state it answers", async () => {
  page({
    "POST /api/admin/workspaces/u3/resume": { state: "starting" },
  });
  const c = await at("/admin/workspaces");
  await act(async () => button(c, "Resume workspace for cy@x.test").click());
  expect(statusText(c)).toContain(
    "Resume requested for cy@x.test. State now: Starting.",
  );
});

it("an unknown resume state shows as is", async () => {
  page(
    { "POST /api/admin/workspaces/u2/resume": { state: "mystery" } },
    { ...LIST, workspaces: [ws({ state: "absent" })] },
  );
  const c = await at("/admin/workspaces");
  await act(async () => button(c, "Resume workspace for bea@x.test").click());
  expect(statusText(c)).toContain(
    "Resume requested for bea@x.test. State now: mystery.",
  );
});

it("a write refused with workspaces_not_configured says so", async () => {
  page({
    "POST /api/admin/workspaces/u3/resume": () =>
      refuse(503, "workspaces_not_configured", "Service Unavailable"),
  });
  const c = await at("/admin/workspaces");
  await act(async () => button(c, "Resume workspace for cy@x.test").click());
  expect(alertText(c)).toEqual(["Workspaces are not enabled"]);
});

it("row buttons' accessible names start with their visible text", async () => {
  page();
  const c = await at("/admin/workspaces");
  for (const b of row(c, "bea@x.test").querySelectorAll("button"))
    expect(b.getAttribute("aria-label")).toMatch(
      new RegExp(`^${b.textContent}`),
    );
});
