import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  alertText,
  at,
  button,
  cleanup,
  confirmWith,
  field,
  form,
  ME,
  noContent,
  refuse,
  serve,
  statusText,
  writes,
} from "../test-admin";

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
const BEA_OVERRIDE = {
  userId: "u2",
  weeklyUsd: 40,
  dailyUsd: 8,
  concurrency: 2,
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

it("Keys page shows % of weekly share", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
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

const WITH_OVERRIDES = {
  defaults: DEFAULTS,
  users: [{ ...BEA, override: true }],
  overrides: [
    BEA_OVERRIDE,
    { userId: "u3", weeklyUsd: 15, dailyUsd: 3, concurrency: 3 },
  ],
};

it("an overridden user's cell shows the amounts", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": WITH_OVERRIDES,
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  const cells = [...c.querySelectorAll("tbody td")].map((td) => td.textContent);
  expect(cells[5]).toBe("Override: $40.00/week, $8.00/day");
});

it("the editor opens with the override's amounts", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": WITH_OVERRIDES,
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  await act(async () => button(c, "Edit budget for bea@x.test").click());
  expect(field(c, "Budget for bea@x.test", "weeklyUsd").value).toBe("40");
  expect(field(c, "Budget for bea@x.test", "dailyUsd").value).toBe("8");
});

it("a user on the default budget gets empty inputs", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  await act(async () => button(c, "Edit budget for bea@x.test").click());
  expect(field(c, "Budget for bea@x.test", "weeklyUsd").value).toBe("");
  expect(field(c, "Budget for bea@x.test", "dailyUsd").value).toBe("");
});

it("Override for any user opens with an existing override", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": WITH_OVERRIDES,
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  const pick = c.querySelector(
    'form[aria-label="Override for any user"] select',
  ) as HTMLSelectElement;
  pick.value = "u3";
  await act(async () => button(c, "Edit budget").click());
  expect(field(c, "Budget for cal@x.test", "weeklyUsd").value).toBe("15");
  expect(field(c, "Budget for cal@x.test", "dailyUsd").value).toBe("3");
  expect(field(c, "Budget for cal@x.test", "concurrency").value).toBe("3");
});

it("rotate asks for confirmation and posts to /api/admin/model-keys/:userId/rotate", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
    "POST /api/admin/model-keys/u2/rotate": noContent,
  });
  const confirm = confirmWith(false);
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
      overrides: [BEA_OVERRIDE],
    },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/u2": noContent,
  });
  const c = await at("/admin/keys");
  const opener = button(c, "Edit budget for bea@x.test");
  await act(async () => opener.click());
  const heading = form(c, "Budget for bea@x.test")?.querySelector("h2");
  expect(heading?.textContent).toBe("Budget for bea@x.test");
  expect(document.activeElement).toBe(heading);

  await act(async () => button(c, "Reset to default").click());
  const put = writes(calls)[0] as Request;
  expect(new URL(put.url).pathname).toBe("/api/admin/budgets/u2");
  expect(await put.json()).toBeNull();
  expect(form(c, "Budget for bea@x.test")).toBeNull();
  expect(document.activeElement).toBe(button(c, "Edit budget for bea@x.test"));
});

it("page never renders a full ocw_k_ key", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  expect(c.textContent).toContain("ocw_k_AbCd…");
  expect(document.body.innerHTML).not.toMatch(/ocw_k_[A-Za-z0-9_-]{43}/);
});

it('with defaults null the page says "Models are off until a default budget is set" and offers the default form pre-filled with concurrency 3 and Wed 13:00', async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: null, users: [], overrides: [] },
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
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/default": noContent,
  });
  const confirm = confirmWith(false);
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
    "GET /api/admin/budgets": { defaults: null, users: [], overrides: [] },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/default": noContent,
  });
  const confirm = confirmWith(true);
  const c = await at("/admin/keys");
  field(c, "Default budget", "weeklyUsd").value = "50";
  field(c, "Default budget", "dailyUsd").value = "10";
  await act(async () => button(c, "Save default budget").click());
  expect(confirm).toHaveBeenCalledWith(
    "This turns on models for every member. While the 5-user seat limit is on (server setting OCW_D7_DECISION), a 6th user gets no key.",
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
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
    "POST /api/admin/model-keys/u2/rotate": () => refuse(404, "no_model_key"),
  };
  serve(bodies);
  confirmWith(true);
  const c = await at("/admin/keys");
  await act(async () => button(c, "Rotate key for bea@x.test").click());
  expect(alertText(c)).toEqual(["This user has no key yet"]);

  bodies["POST /api/admin/model-keys/u2/rotate"] = () =>
    refuse(503, "upstream_unavailable");
  await act(async () => button(c, "Rotate key for bea@x.test").click());
  expect(alertText(c)).toEqual([]);
  expect(statusText(c)).toContain(
    "Rotated. The new key is still being set up and usually works within 5 minutes; if it does not, the model service may need attention.",
  );
});

it("override save sends the current concurrency", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/u2": noContent,
    "PUT /api/admin/budgets/u3": noContent,
  });
  const c = await at("/admin/keys");

  // A key holder keeps the limit the plugin reports.
  await act(async () => button(c, "Edit budget for bea@x.test").click());
  field(c, "Budget for bea@x.test", "weeklyUsd").value = "20";
  field(c, "Budget for bea@x.test", "dailyUsd").value = "5";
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
  expect(form(c, "Budget for cal@x.test")).not.toBeNull();
  field(c, "Budget for cal@x.test", "weeklyUsd").value = "30";
  field(c, "Budget for cal@x.test", "dailyUsd").value = "6";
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
    "GET /api/admin/budgets": { defaults: null, users: [], overrides: [] },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/u3": noContent,
  });
  const c = await at("/admin/keys");
  const pick = c.querySelector(
    'form[aria-label="Override for any user"] select',
  ) as HTMLSelectElement;
  pick.value = "u3";
  await act(async () => button(c, "Edit budget").click());
  field(c, "Budget for cal@x.test", "weeklyUsd").value = "30";
  field(c, "Budget for cal@x.test", "dailyUsd").value = "6";
  await act(async () => button(c, "Save override").click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("turns on models for cal@x.test"),
  );
  expect(writes(calls)).toHaveLength(0);

  confirm.mockReturnValue(true);
  await act(async () => button(c, "Save override").click());
  expect(writes(calls)).toHaveLength(1);
});

it("override save sends a changed concurrency, prefilled with the current limit", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/u2": noContent,
  });
  const c = await at("/admin/keys");
  await act(async () => button(c, "Edit budget for bea@x.test").click());
  const limit = field(c, "Budget for bea@x.test", "concurrency");
  expect(limit.value).toBe("2");
  expect([limit.min, limit.max, limit.step, limit.required]).toEqual([
    "1",
    "8",
    "1",
    true,
  ]);
  field(c, "Budget for bea@x.test", "weeklyUsd").value = "20";
  field(c, "Budget for bea@x.test", "dailyUsd").value = "5";
  limit.value = "6";
  await act(async () => button(c, "Save override").click());
  expect(await (writes(calls)[0] as Request).json()).toEqual({
    weeklyUsd: 20,
    dailyUsd: 5,
    concurrency: 6,
  });
});

it("with no default budget, Reset to default is disabled and says why", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: null,
      users: [{ ...BEA, override: true }],
      overrides: [BEA_OVERRIDE],
    },
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  await act(async () => button(c, "Edit budget for bea@x.test").click());
  expect(button(c, "Reset to default").disabled).toBe(true);
  expect(form(c, "Budget for bea@x.test")?.textContent).toContain(
    "No default budget to return to",
  );
});

it("revoke confirms that a new key follows on the next sync and posts to /api/admin/model-keys/:userId/revoke", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
    "POST /api/admin/model-keys/u2/revoke": noContent,
  });
  const confirm = confirmWith(false);
  const c = await at("/admin/keys");

  await act(async () => button(c, "Revoke key for bea@x.test").click());
  const ask = confirm.mock.calls[0]?.[0];
  expect(ask).toContain("new key is issued automatically on their next sync");
  expect(ask).toContain("members group (Users & Groups)");
  expect(writes(calls)).toEqual([]);

  confirm.mockReturnValue(true);
  await act(async () => button(c, "Revoke key for bea@x.test").click());
  expect(
    writes(calls).map((r) => `${r.method} ${new URL(r.url).pathname}`),
  ).toEqual(["POST /api/admin/model-keys/u2/revoke"]);
  expect(statusText(c)).toContain("Revoked the key for bea@x.test.");
});

it("a daily limit above the weekly limit is refused inline, without confirming or sending", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: null, users: [BEA], overrides: [] },
    "GET /api/admin/users": DIRECTORY,
  });
  const confirm = confirmWith(true);
  const c = await at("/admin/keys");

  field(c, "Default budget", "weeklyUsd").value = "10";
  field(c, "Default budget", "dailyUsd").value = "20";
  await act(async () => button(c, "Save default budget").click());
  expect(
    form(c, "Default budget")?.querySelector('[role="alert"]')?.textContent,
  ).toBe("The daily limit cannot be above the weekly limit.");

  await act(async () => button(c, "Edit budget for bea@x.test").click());
  field(c, "Budget for bea@x.test", "weeklyUsd").value = "10";
  field(c, "Budget for bea@x.test", "dailyUsd").value = "20";
  await act(async () => button(c, "Save override").click());
  expect(
    form(c, "Budget for bea@x.test")?.querySelector('[role="alert"]')
      ?.textContent,
  ).toBe("The daily limit cannot be above the weekly limit.");

  expect(confirm).not.toHaveBeenCalled();
  expect(writes(calls)).toEqual([]);
});

it("the weekly reset input carries the server's pattern", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: DEFAULTS, users: [], overrides: [] },
    "GET /api/admin/users": DIRECTORY,
  });
  const confirm = confirmWith(true);
  const c = await at("/admin/keys");
  const reset = field(c, "Default budget", "weeklyReset");
  expect(reset.title).not.toBe("");
  reset.value = "wed 13:00";
  expect(reset.validity.patternMismatch).toBe(true);
  reset.value = "Wed 24:00";
  expect(reset.validity.patternMismatch).toBe(true);
  reset.value = "Sun 23:59";
  expect(reset.validity.patternMismatch).toBe(false);

  reset.value = "wed 13:00";
  await act(async () => button(c, "Save default budget").click());
  expect(confirm).not.toHaveBeenCalled();
  expect(writes(calls)).toEqual([]);
});

it("Override for any user lists only directory users who hold no key", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": {
      users: [{ ...CAL, id: "u2", email: "bea@x.test" }, CAL],
      next: null,
    },
  });
  const c = await at("/admin/keys");
  const pick = form(c, "Override for any user")?.querySelector(
    "select",
  ) as HTMLSelectElement;
  expect([...pick.options].map((o) => o.textContent)).toEqual(["cal@x.test"]);
  expect(form(c, "Override for any user")?.textContent).toContain(
    "For a user who has no key yet.",
  );
});

it("the keys table has an accessible name and shows reset times with a time zone", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": DIRECTORY,
  });
  const c = await at("/admin/keys");
  expect(c.querySelector("table")?.getAttribute("aria-label")).toBe(
    "Model keys",
  );
  expect(c.querySelectorAll("tbody td")[6]?.textContent).toBe(
    new Date(BEA.status.weekly.resetsAt).toLocaleString(undefined, {
      timeZoneName: "short",
    }),
  );
});

it("a failed directory load shows its own alert and keeps the keys table", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": {
      defaults: DEFAULTS,
      users: [BEA],
      overrides: [],
    },
    "GET /api/admin/users": () => refuse(503, "upstream_unavailable"),
  });
  const c = await at("/admin/keys");
  expect(alertText(c)).toEqual(["Users: The budget service is not answering"]);
  expect(c.querySelector("tbody td")?.textContent).toBe("bea@x.test");
});

it("override 404 not_found says the user is not in the directory", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/budgets": { defaults: DEFAULTS, users: [], overrides: [] },
    "GET /api/admin/users": DIRECTORY,
    "PUT /api/admin/budgets/u3": () => refuse(404, "not_found"),
  });
  const c = await at("/admin/keys");
  await act(async () => button(c, "Edit budget").click());
  field(c, "Budget for cal@x.test", "weeklyUsd").value = "30";
  field(c, "Budget for cal@x.test", "dailyUsd").value = "6";
  await act(async () => button(c, "Save override").click());
  expect(alertText(c)).toEqual(["That user is not in the directory"]);
});
