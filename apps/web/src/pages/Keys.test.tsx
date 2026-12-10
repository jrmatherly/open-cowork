import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { at, button, cleanup, ME, serve } from "../test-admin";

afterEach(cleanup);

const DEFAULTS = {
  weeklyUsd: 50,
  dailyUsd: 10,
  concurrency: 4,
  weeklyReset: "Wed 13:00",
};
const BEA = {
  userId: "u2",
  email: "bea@x.test",
  keyPreview: "ocw_k_AbCd…",
  override: false,
  status: {
    weekly: { usedPercent: 42.5, resetsAt: "2026-12-16T13:00:00.000Z" },
    daily: { usedPercent: 10, resetsAt: "2026-12-11T00:00:00.000Z" },
    concurrency: { limit: 2, inUse: 1 },
    blocked: false,
  },
};
const CAL = {
  id: "u3",
  email: "cal@x.test",
  name: "Cal",
  status: "active",
  groups: ["cowork_users"],
  lastLoginAt: null,
  syncedAt: "2026-12-10T00:00:00.000Z",
};
const DIRECTORY = { users: [CAL], next: null };
const noContent = () => new Response(null, { status: 204 });
const refuse = (status: number, error: string) =>
  Response.json({ error }, { status });

const field = (c: HTMLElement, form: string, name: string) =>
  c.querySelector(
    `form[aria-label="${form}"] [name="${name}"]`,
  ) as HTMLInputElement;
const alertText = (c: HTMLElement) =>
  [...c.querySelectorAll('[role="alert"]')].map((e) => e.textContent);
const statusText = (c: HTMLElement) =>
  [...c.querySelectorAll('[role="status"]')].map((e) => e.textContent);
const writes = (calls: Request[]) => calls.filter((r) => r.method !== "GET");

it("Keys page shows % of weekly share", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: DEFAULTS, users: [BEA] },
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  expect(c.querySelector("h1")?.textContent).toBe("Model keys & Budgets");
  const cells = [...c.querySelectorAll("tbody td")].map((td) => td.textContent);
  expect(cells.slice(0, 6)).toEqual([
    "bea@x.test",
    "ocw_k_AbCd…",
    "42.5%",
    "10.0%",
    "1 of 2",
    "Default",
  ]);
});

it("rotate asks for confirmation and posts to /api/admin/model-keys/:userId/rotate", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: DEFAULTS, users: [BEA] },
    "GET /api/admin/users": DIRECTORY,
    "POST /api/admin/model-keys/u2/rotate": noContent,
  });
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const c = await at("/admin/keys");

  await act(async () => button(c, "Rotate key for bea@x.test").click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("resets their spent budget window"),
  );
  expect(writes(calls)).toEqual([]);

  confirm.mockReturnValue(true);
  await act(async () => button(c, "Rotate key for bea@x.test").click());
  expect(
    writes(calls).map((r) => `${r.method} ${new URL(r.url).pathname}`),
  ).toEqual(["POST /api/admin/model-keys/u2/rotate"]);
  expect(statusText(c)).toContain("Rotated the key for bea@x.test.");
});

it("override form sends null to reset to default", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [{ ...BEA, override: true }],
    },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/u2": noContent,
  });
  const c = await at("/admin/keys");
  const opener = button(c, "Edit budget for bea@x.test");
  await act(async () => opener.click());
  const heading = c.querySelector('form[aria-label="Budget override"] h2');
  expect(heading?.textContent).toBe("Budget for bea@x.test");
  expect(document.activeElement).toBe(heading);

  await act(async () => button(c, "Reset to default").click());
  const put = writes(calls)[0] as Request;
  expect(new URL(put.url).pathname).toBe("/api/admin/budgets/u2");
  expect(await put.json()).toBeNull();
  expect(c.querySelector('form[aria-label="Budget override"]')).toBeNull();
  expect(document.activeElement).toBe(button(c, "Edit budget for bea@x.test"));
});

it("page never renders a full ocw_k_ key", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: DEFAULTS, users: [BEA] },
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  expect(c.textContent).toContain("ocw_k_AbCd…");
  expect(document.body.innerHTML).not.toMatch(/ocw_k_[A-Za-z0-9_-]{43}/);
});

it('with defaults null the page says "Models are off until a default budget is set" and offers the default form pre-filled with concurrency 3 and Wed 13:00', async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: null, users: [] },
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  expect(c.textContent).toContain(
    "Models are off until a default budget is set",
  );
  expect(field(c, "Default budget", "concurrency").value).toBe("3");
  expect(field(c, "Default budget", "weeklyReset").value).toBe("Wed 13:00");
  expect(field(c, "Default budget", "weeklyUsd").value).toBe("");
});

it("changing weeklyReset asks for confirmation that it resets every user's window", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: DEFAULTS, users: [BEA] },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/default": noContent,
  });
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const c = await at("/admin/keys");
  expect(field(c, "Default budget", "weeklyUsd").value).toBe("50");

  // Same reset time: no confirmation.
  await act(async () => button(c, "Save default budget").click());
  expect(confirm).not.toHaveBeenCalled();
  expect(writes(calls)).toHaveLength(1);

  field(c, "Default budget", "weeklyReset").value = "Mon 09:00";
  await act(async () => button(c, "Save default budget").click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("resets every user's spent budget window"),
  );
  expect(writes(calls)).toHaveLength(1);

  confirm.mockReturnValue(true);
  await act(async () => button(c, "Save default budget").click());
  expect(await (writes(calls)[1] as Request).json()).toEqual({
    weeklyUsd: 50,
    dailyUsd: 10,
    concurrency: 4,
    weeklyReset: "Mon 09:00",
  });
});

it("503 models_not_configured shows not configured", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": () => refuse(503, "models_not_configured"),
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  expect(alertText(c)).toEqual(["Models are not configured on this server"]);
  expect(c.querySelector('form[aria-label="Default budget"]')).toBeNull();
});

it("first default save confirms that it turns models on and names the 5-seat limit", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: null, users: [] },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/default": noContent,
  });
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  const c = await at("/admin/keys");
  field(c, "Default budget", "weeklyUsd").value = "50";
  field(c, "Default budget", "dailyUsd").value = "10";
  await act(async () => button(c, "Save default budget").click());
  expect(confirm).toHaveBeenCalledWith(
    "This turns on models for every member. Until the D7 decision is recorded, at most 5 users get a key; the 6th sees seat_limit_pending_d7.",
  );
  const put = writes(calls)[0] as Request;
  expect(new URL(put.url).pathname).toBe("/api/admin/budgets/default");
  expect(await put.json()).toEqual({
    weeklyUsd: 50,
    dailyUsd: 10,
    concurrency: 3,
    weeklyReset: "Wed 13:00",
  });
});

it("rotate 404 no_model_key shows no key yet; 503 after rotate shows still being set up", async () => {
  const bodies: Record<string, unknown> = {
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: DEFAULTS, users: [BEA] },
    "GET /api/admin/users": DIRECTORY,
    "POST /api/admin/model-keys/u2/rotate": () => refuse(404, "no_model_key"),
  };
  serve(bodies);
  vi.stubGlobal("confirm", () => true);
  const c = await at("/admin/keys");
  await act(async () => button(c, "Rotate key for bea@x.test").click());
  expect(alertText(c)).toEqual(["This user has no key yet"]);

  bodies["POST /api/admin/model-keys/u2/rotate"] = () =>
    refuse(503, "upstream_unavailable");
  await act(async () => button(c, "Rotate key for bea@x.test").click());
  expect(alertText(c)).toEqual([]);
  expect(statusText(c)).toContain(
    "Rotated; the new key is still being set up and will work within 5 minutes",
  );
});

it("override save sends the current concurrency", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: DEFAULTS, users: [BEA] },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/u2": noContent,
    "PUT /api/admin/budgets/u3": noContent,
  });
  const c = await at("/admin/keys");

  // A key holder keeps the limit the plugin reports.
  await act(async () => button(c, "Edit budget for bea@x.test").click());
  field(c, "Budget override", "weeklyUsd").value = "20";
  field(c, "Budget override", "dailyUsd").value = "5";
  await act(async () => button(c, "Save override").click());
  expect(await (writes(calls)[0] as Request).json()).toEqual({
    weeklyUsd: 20,
    dailyUsd: 5,
    concurrency: 2,
  });

  // A user with no key yet gets the default's limit.
  const pick = c.querySelector(
    'form[aria-label="Override for any user"] select',
  ) as HTMLSelectElement;
  expect([...pick.options].map((o) => o.textContent)).toEqual(["cal@x.test"]);
  pick.value = "u3";
  await act(async () => button(c, "Edit budget").click());
  expect(
    c.querySelector('form[aria-label="Budget override"] h2')?.textContent,
  ).toBe("Budget for cal@x.test");
  field(c, "Budget override", "weeklyUsd").value = "30";
  field(c, "Budget override", "dailyUsd").value = "6";
  await act(async () => button(c, "Save override").click());
  const put = writes(calls)[1] as Request;
  expect(new URL(put.url).pathname).toBe("/api/admin/budgets/u3");
  expect(await put.json()).toEqual({
    weeklyUsd: 30,
    dailyUsd: 6,
    concurrency: 4,
  });
});

it("an override while models are off confirms that it turns models on for that user", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: null, users: [] },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/u3": noContent,
  });
  const c = await at("/admin/keys");
  const pick = c.querySelector(
    'form[aria-label="Override for any user"] select',
  ) as HTMLSelectElement;
  pick.value = "u3";
  await act(async () => button(c, "Edit budget").click());
  field(c, "Budget override", "weeklyUsd").value = "30";
  field(c, "Budget override", "dailyUsd").value = "6";
  await act(async () => button(c, "Save override").click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("turns on models for cal@x.test"),
  );
  expect(writes(calls)).toHaveLength(0);

  confirm.mockReturnValue(true);
  await act(async () => button(c, "Save override").click());
  expect(writes(calls)).toHaveLength(1);
});
