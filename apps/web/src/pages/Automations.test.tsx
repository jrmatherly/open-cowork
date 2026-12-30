import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { when } from "../api/admin";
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
  row,
  serve,
  statusText,
  writes,
} from "../test-admin";

afterEach(cleanup);

const ID = "11111111-1111-4111-8111-111111111111";
const auto = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: "daily-digest",
  ownerUserId: "u2",
  ownerEmail: "bea@x.test",
  schedule: "0 9 * * 1-5",
  timeZone: "America/New_York",
  model: "gpt-x",
  enabled: true,
  activeDeadlineSeconds: 900,
  status: "ok",
  statusReason: null,
  nextRunAt: "2026-12-11T14:00:00.000Z",
  promptPreview: "Summarise my inbox",
  applied: true,
  ...over,
});
const USERS = {
  users: [
    { id: "u1", email: "a@x" },
    { id: "u2", email: "bea@x.test" },
  ],
};
const RUN = {
  jobName: "daily-digest-m-1",
  trigger: "manual",
  startedAt: "2026-12-10T10:00:00.000Z",
  finishedAt: null,
  status: "running",
};
function page(more: Record<string, unknown> = {}, list: unknown = null) {
  return serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/automations": list ?? { automations: [auto()] },
    "GET /api/admin/automations/models": { models: ["gpt-x", "gpt-y"] },
    "GET /api/admin/users": USERS,
    ...more,
  });
}
const paths = (calls: Request[]) =>
  calls.map((r) => `${r.method} ${new URL(r.url).pathname}`);
const gets = (calls: Request[], path: string) =>
  paths(calls).filter((p) => p === `GET ${path}`).length;
/** A response the test releases by hand. */
function later() {
  let release = (_r: Response) => {};
  const answer = new Promise<Response>((r) => {
    release = r;
  });
  return { answer: () => answer, release };
}
const LINEAR = {
  provider: "linear",
  status: "connected",
  connectedAt: "2026-12-01T10:00:00.000Z",
  grantedScopes: ["read"],
  externalAccountId: "x",
  externalAccountLabel: "Acme",
  allowAutomations: false,
};

it("Automations page shows Not enabled on 404 and on 503 automations_not_configured", async () => {
  serve({ "GET /api/admin/me": ME, "GET /api/admin/users": USERS });
  let c = await at("/admin/automations");
  expect(c.textContent).toContain("Not enabled on this server");
  expect(alertText(c)).toEqual([]);
  expect(form(c, "New automation")).toBeNull();
  cleanup();

  page({}, () => refuse(503, "automations_not_configured"));
  c = await at("/admin/automations");
  expect(c.textContent).toContain("Not enabled on this server");
  expect(alertText(c)).toEqual([]);
});

it("lists automations with the owner's email and the next run", async () => {
  page();
  const c = await at("/admin/automations");
  const r = row(c, "daily-digest");
  expect(r.textContent).toContain("bea@x.test");
  expect(r.textContent).toContain("Weekdays at 09:00 (America/New_York)");
  expect(r.textContent).toContain("OK");
});

it("an automation not applied yet says it is retrying", async () => {
  page({}, { automations: [auto({ applied: false, nextRunAt: null })] });
  const c = await at("/admin/automations");
  expect(row(c, "daily-digest").textContent).toContain(
    "Not applied yet; retrying within 10 minutes",
  );
});

it("an archived automation reads Archived", async () => {
  page(
    {},
    {
      automations: [
        auto({ enabled: false, archivedAt: "2026-12-10T10:00:00.000Z" }),
      ],
    },
  );
  const c = await at("/admin/automations");
  expect(row(c, "daily-digest").cells[4]?.textContent).toBe("Archived");
});

it("an older server that omits applied shows the next run", async () => {
  const { applied: _, ...old } = auto();
  page({}, { automations: [old] });
  const c = await at("/admin/automations");
  const text = row(c, "daily-digest").textContent;
  expect(text).toContain(when("2026-12-11T14:00:00.000Z"));
  expect(text).not.toContain("Not applied yet");
});

it("the schedule reads in words", async () => {
  page(
    {},
    {
      automations: [
        auto({ schedule: "0 18 * * 1-5", timeZone: "Europe/London" }),
        auto({ id: "2", name: "odd-one", schedule: "*/5 * * * *" }),
      ],
    },
  );
  const c = await at("/admin/automations");
  const words = [...row(c, "daily-digest").cells].find((td) =>
    td.textContent?.startsWith("Weekdays"),
  );
  expect(words?.textContent).toBe("Weekdays at 18:00 (Europe/London)");
  expect(words?.title).toBe("0 18 * * 1-5");
  const raw = [...row(c, "odd-one").cells].find((td) =>
    td.textContent?.startsWith("*/5"),
  );
  expect(raw?.textContent).toBe("*/5 * * * * (America/New_York)");
  expect(raw?.title).toBe("");
});

const SERVICES = {
  [`GET /api/admin/automations/${ID}/runs`]: { runs: [] },
  [`GET /api/admin/automations/${ID}/upstream`]: {
    connections: [
      { ...LINEAR, provider: "github", externalAccountLabel: "Octo" },
      LINEAR,
    ],
  },
  "GET /api/admin/upstream-providers": {
    providers: [{ id: "github", displayName: "GitHub" }],
  },
};

it("a connected service shows its display name", async () => {
  page(SERVICES);
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  const table = c.querySelector(
    'table[aria-label="Services of daily-digest"]',
  ) as HTMLTableElement;
  const cells = [...table.querySelectorAll("td")].map((td) => td.textContent);
  expect(cells).toContain("GitHub");
  expect(cells).not.toContain("github");
  expect(button(c, "Allow automations to use GitHub")).toBeInstanceOf(
    HTMLButtonElement,
  );
});

it("an unknown provider falls back to its id", async () => {
  page(SERVICES);
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  expect(row(c, "Acme").cells[0]?.textContent).toBe("linear");
});

it("enable toggle sends PATCH {enabled}", async () => {
  const calls = page({
    [`PATCH /api/admin/automations/${ID}`]: auto({ enabled: false }),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Disable daily-digest").click());
  const [p] = writes(calls);
  expect(p?.method).toBe("PATCH");
  expect(await p?.json()).toEqual({ enabled: false });
  expect(statusText(c)).toContain("daily-digest disabled.");
  expect(gets(calls, "/api/admin/automations")).toBe(2);
  expect(gets(calls, "/api/admin/automations/models")).toBe(1);
  expect(gets(calls, "/api/admin/users")).toBe(1);
  expect(gets(calls, "/api/admin/upstream-providers")).toBe(1);
});

it("run now posts and refreshes runs", async () => {
  let runs: unknown[] = [];
  const calls = page({
    [`POST /api/admin/automations/${ID}/run`]: () => {
      runs = [RUN];
      return Response.json({ jobName: RUN.jobName }, { status: 202 });
    },
    [`GET /api/admin/automations/${ID}/runs`]: () => Response.json({ runs }),
    [`GET /api/admin/automations/${ID}/upstream`]: { connections: [] },
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Run now: daily-digest").click());
  expect(paths(calls)).toContain(`POST /api/admin/automations/${ID}/run`);
  expect(statusText(c)).toContain("Started daily-digest-m-1.");
  const runsTable = c.querySelector('table[aria-label="Runs of daily-digest"]');
  expect(runsTable?.textContent).toContain("daily-digest-m-1");
  expect(runsTable?.textContent).toContain("Running");
  expect(c.textContent).toContain("Succeeded means the model answered");

  // With the panel open, a second run refetches only the runs, and never the list.
  await act(async () => button(c, "Run now: daily-digest").click());
  expect(gets(calls, `/api/admin/automations/${ID}/runs`)).toBe(2);
  expect(gets(calls, `/api/admin/automations/${ID}/upstream`)).toBe(1);
  expect(gets(calls, "/api/admin/automations")).toBe(1);
});

it("409 shows Already running", async () => {
  page({
    [`POST /api/admin/automations/${ID}/run`]: () =>
      refuse(409, "already_running"),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Run now: daily-digest").click());
  expect(alertText(c)).toContain("Already running");
});

it("a refused run shows in the open runs panel", async () => {
  page({
    [`GET /api/admin/automations/${ID}/runs`]: { runs: [RUN] },
    [`GET /api/admin/automations/${ID}/upstream`]: { connections: [] },
    [`POST /api/admin/automations/${ID}/run`]: () =>
      Response.json(
        { error: "automation_not_runnable", status: "invalid_model" },
        { status: 409 },
      ),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  await act(async () => button(c, "Run now: daily-digest").click());
  const panel = c.querySelector(
    'section[aria-label="Runs and services for daily-digest"]',
  ) as HTMLElement;
  const message = "Cannot run while paused: the model is no longer offered";
  expect(alertText(panel)).toEqual([message]);
  expect(alertText(c)).toEqual([message]);
});

it("a suspended automation's Run now is disabled", async () => {
  page({}, { automations: [auto({ status: "suspended_no_key" })] });
  const c = await at("/admin/automations");
  expect(button(c, "Run now: daily-digest").disabled).toBe(true);
});

it("a disabled but ok automation can still run", async () => {
  page({}, { automations: [auto({ enabled: false })] });
  const c = await at("/admin/automations");
  expect(button(c, "Run now: daily-digest").disabled).toBe(false);
});

it("a run's log opens as text", async () => {
  page({
    [`GET /api/admin/automations/${ID}/runs`]: { runs: [RUN] },
    [`GET /api/admin/automations/${ID}/upstream`]: { connections: [] },
    [`GET /api/admin/automations/${ID}/runs/${RUN.jobName}/log`]: () =>
      new Response("line one\nWARN mcp tool failed", {
        headers: { "content-type": "text/plain" },
      }),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  await act(async () => button(c, `Log for ${RUN.jobName}`).click());
  expect(c.querySelector("pre")?.textContent).toBe(
    "line one\nWARN mcp tool failed",
  );
});

it("opening Runs moves focus to the panel heading, and Close returns it", async () => {
  page({
    [`GET /api/admin/automations/${ID}/runs`]: { runs: [RUN] },
    [`GET /api/admin/automations/${ID}/upstream`]: { connections: [] },
  });
  const c = await at("/admin/automations");
  const open = button(c, "Runs for daily-digest");
  await act(async () => open.click());
  expect(document.activeElement?.textContent).toBe("Runs of daily-digest");
  await act(async () => button(c, "Close runs").click());
  expect(document.activeElement).toBe(open);
});

it("a failed log load shows in the runs panel", async () => {
  page({
    [`GET /api/admin/automations/${ID}/runs`]: { runs: [RUN] },
    [`GET /api/admin/automations/${ID}/upstream`]: { connections: [] },
    [`GET /api/admin/automations/${ID}/runs/${RUN.jobName}/log`]: () =>
      refuse(404, "not_found"),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  await act(async () => button(c, `Log for ${RUN.jobName}`).click());
  expect(alertText(c)).toEqual([
    "Not found. It may have been removed; reload the page.",
  ]);
  expect(c.querySelector("pre")).toBeNull();
});

it("when both panel loads fail, both errors show", async () => {
  page({
    [`GET /api/admin/automations/${ID}/runs`]: () =>
      refuse(500, "internal", "runs broke"),
    [`GET /api/admin/automations/${ID}/upstream`]: () =>
      refuse(500, "internal", "services broke"),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  expect(alertText(c)).toEqual(["runs broke", "services broke"]);
});

it("a panel load still in flight when the panel closes does not reopen it", async () => {
  const slow = later();
  let first = true;
  page({
    [`GET /api/admin/automations/${ID}/runs`]: () => {
      if (first) {
        first = false;
        return Response.json({ runs: [] });
      }
      return slow.answer();
    },
    [`GET /api/admin/automations/${ID}/upstream`]: { connections: [] },
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  await act(async () => button(c, "Runs for daily-digest").click());
  await act(async () => button(c, "Close runs").click());
  await act(async () => slow.release(Response.json({ runs: [RUN] })));
  expect(
    c.querySelector('[aria-label="Runs and services for daily-digest"]'),
  ).toBeNull();
});

it("status suspended_no_key shows why the automation is paused, including statusReason", async () => {
  page(
    {},
    {
      automations: [
        auto({
          status: "suspended_no_key",
          statusReason: "seat_limit_pending_d7",
        }),
      ],
    },
  );
  const c = await at("/admin/automations");
  expect(row(c, "daily-digest").textContent).toContain(
    "Paused: the owner has no model key (seat_limit_pending_d7)",
  );
});

it("status suspended_over_budget says the agent reached its budget", async () => {
  page({}, { automations: [auto({ status: "suspended_over_budget" })] });
  const c = await at("/admin/automations");
  expect(row(c, "daily-digest").textContent).toContain(
    "Paused: the agent reached its monthly budget",
  );
});

it("owner_only 403 shows inline and keeps the nav", async () => {
  const calls = page({
    [`GET /api/admin/automations/${ID}/runs`]: { runs: [] },
    [`GET /api/admin/automations/${ID}/upstream`]: { connections: [LINEAR] },
    [`PUT /api/admin/automations/${ID}/upstream/linear`]: () =>
      refuse(403, "owner_only"),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  const panel = c.querySelector('[aria-label="Services for daily-digest"]');
  expect(panel?.textContent).toContain("every automation bea@x.test owns");
  await act(async () => button(c, "Allow automations to use linear").click());
  const [put] = writes(calls);
  expect(await put?.json()).toEqual({ allowAutomations: true });
  expect(alertText(panel as HTMLElement)).toEqual([
    "Only the automation's owner (bea@x.test) can change this",
  ]);
  expect(c.querySelector('nav[aria-label="Main"]')).not.toBeNull();
  expect(c.textContent).not.toContain("You are no longer an admin");
});

it("an allowed opt-in refetches only the services", async () => {
  let allow = false;
  const calls = page({
    [`GET /api/admin/automations/${ID}/runs`]: { runs: [] },
    [`GET /api/admin/automations/${ID}/upstream`]: () =>
      Response.json({ connections: [{ ...LINEAR, allowAutomations: allow }] }),
    [`PUT /api/admin/automations/${ID}/upstream/linear`]: () => {
      allow = true;
      return noContent();
    },
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  await act(async () => button(c, "Allow automations to use linear").click());
  expect(statusText(c)).toContain(
    "linear now usable by automations of bea@x.test.",
  );
  expect(row(c, "Acme").textContent).toContain("Yes");
  expect(gets(calls, `/api/admin/automations/${ID}/upstream`)).toBe(2);
  expect(gets(calls, `/api/admin/automations/${ID}/runs`)).toBe(1);
  expect(gets(calls, "/api/admin/automations")).toBe(1);
});

it("a service with no connection has no Allow button", async () => {
  page({
    [`GET /api/admin/automations/${ID}/runs`]: { runs: [] },
    [`GET /api/admin/automations/${ID}/upstream`]: {
      connections: [{ ...LINEAR, status: null, externalAccountLabel: null }],
    },
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for daily-digest").click());
  expect(row(c, "linear").textContent).toContain("Not connected");
  expect(row(c, "linear").querySelector("button")).toBeNull();
});

async function fill(c: HTMLElement, values: Record<string, string>) {
  for (const [k, v] of Object.entries(values)) {
    field(c, "New automation", k).value = v;
  }
  await act(async () => form(c, "New automation")?.requestSubmit());
}
const GOOD = {
  name: "weekly-report",
  ownerUserId: "u2",
  schedule: "@weekly",
  timeZone: "",
  model: "gpt-y",
  prompt: "Write the report",
  activeDeadlineSeconds: "600",
};

it("create validates name and deadline before sending", async () => {
  const calls = page();
  const c = await at("/admin/automations");
  await fill(c, { ...GOOD, name: "Bad_Name" });
  expect(alertText(c).join(" ")).toContain("Name: lowercase letters");
  await fill(c, { ...GOOD, activeDeadlineSeconds: "30" });
  expect(alertText(c).join(" ")).toContain("60 to 7200");
  await fill(c, { ...GOOD, schedule: "0 9 * *" });
  expect(alertText(c).join(" ")).toContain("five fields");
  expect(writes(calls)).toHaveLength(0);
});

it("create starts with no owner or model chosen, and says so", async () => {
  const calls = page();
  const c = await at("/admin/automations");
  expect(c.textContent).toContain("Time zone (empty means America/New_York)");
  const { ownerUserId: _o, model: _m, ...rest } = GOOD;
  await fill(c, rest);
  expect(alertText(c)).toEqual(["Choose an owner"]);
  await fill(c, { ownerUserId: "u2" });
  expect(alertText(c)).toEqual(["Choose a model"]);
  expect(writes(calls)).toHaveLength(0);
});

it("create sends the input and omits an empty time zone", async () => {
  const calls = page({
    "POST /api/admin/automations": () =>
      Response.json(auto({ name: "weekly-report" }), { status: 201 }),
  });
  const c = await at("/admin/automations");
  await fill(c, GOOD);
  expect(await writes(calls)[0]?.json()).toEqual({
    name: "weekly-report",
    ownerUserId: "u2",
    schedule: "@weekly",
    model: "gpt-y",
    prompt: "Write the report",
    activeDeadlineSeconds: 600,
    enabled: true,
  });
  expect(statusText(c)).toContain("weekly-report created.");
});

it("create shows seat_limit_pending_d7 inline", async () => {
  page({
    "POST /api/admin/automations": () => refuse(403, "seat_limit_pending_d7"),
  });
  const c = await at("/admin/automations");
  await fill(c, GOOD);
  expect(alertText(c)).toContain(
    "No model key for the owner: the 5-user seat limit is still on (server setting OCW_D7_DECISION)",
  );
});

it("run now on a non-ok automation shows automation_not_runnable with its status, and owner_not_member inline", async () => {
  page({
    [`POST /api/admin/automations/${ID}/run`]: () =>
      Response.json(
        { error: "automation_not_runnable", status: "invalid_model" },
        { status: 409 },
      ),
    "POST /api/admin/automations": () => refuse(409, "owner_not_member"),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Run now: daily-digest").click());
  expect(alertText(c)).toContain(
    "Cannot run while paused: the model is no longer offered",
  );

  await fill(c, GOOD);
  expect(alertText(c)).toEqual([
    "The owner is not a member of the users group",
  ]);
});

it("a write refused with automations_not_configured says so", async () => {
  page({
    [`PATCH /api/admin/automations/${ID}`]: () =>
      refuse(503, "automations_not_configured", "Service Unavailable"),
  });
  const c = await at("/admin/automations");
  await act(async () => button(c, "Disable daily-digest").click());
  expect(alertText(c)).toEqual(["Automations are not enabled on this server"]);
});

it("edit loads the prompt and PATCHes only changed fields, never name or owner", async () => {
  const calls = page({
    [`GET /api/admin/automations/${ID}`]: {
      ...auto(),
      prompt: "Summarise my inbox in full",
    },
    [`PATCH /api/admin/automations/${ID}`]: auto(),
  });
  const c = await at("/admin/automations");
  const open = button(c, "Edit daily-digest");
  await act(async () => open.click());
  expect(document.activeElement?.textContent).toBe("Edit daily-digest");
  expect(field(c, "Edit daily-digest", "name")).toBeNull();
  expect(field(c, "Edit daily-digest", "model").value).toBe("gpt-x");
  expect(form(c, "Edit daily-digest")?.textContent).toContain(
    "empty keeps the current zone",
  );
  const prompt = field(c, "Edit daily-digest", "prompt");
  expect(prompt.value).toBe("Summarise my inbox in full");
  prompt.value = "New prompt";
  await act(async () => prompt.form?.requestSubmit());
  expect(await writes(calls)[0]?.json()).toEqual({ prompt: "New prompt" });
  expect(document.activeElement).toBe(open);
});

it("of two Edit clicks, a late answer to the first is dropped", async () => {
  const ID2 = "22222222-2222-4222-8222-222222222222";
  const slow = later();
  page(
    {
      [`GET /api/admin/automations/${ID}`]: slow.answer,
      [`GET /api/admin/automations/${ID2}`]: {
        ...auto({ id: ID2, name: "nightly" }),
        prompt: "p",
      },
    },
    { automations: [auto(), auto({ id: ID2, name: "nightly" })] },
  );
  const c = await at("/admin/automations");
  await act(async () => {
    button(c, "Edit daily-digest").click();
  });
  await act(async () => button(c, "Edit nightly").click());
  await act(async () =>
    slow.release(Response.json({ ...auto(), prompt: "old" })),
  );
  expect(form(c, "Edit nightly")).not.toBeNull();
  expect(form(c, "Edit daily-digest")).toBeNull();
});

it("row buttons' accessible names start with their visible text", async () => {
  page();
  const c = await at("/admin/automations");
  for (const b of row(c, "daily-digest").querySelectorAll("button"))
    expect(b.getAttribute("aria-label")).toMatch(
      new RegExp(`^${b.textContent}`),
    );
});

it("delete confirms and sends DELETE", async () => {
  const calls = page({
    [`DELETE /api/admin/automations/${ID}`]: noContent,
  });
  const confirm = confirmWith(true);
  const c = await at("/admin/automations");
  await act(async () => button(c, "Delete daily-digest").click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("Delete daily-digest?"),
  );
  expect(paths(writes(calls))).toEqual([`DELETE /api/admin/automations/${ID}`]);
});

it("a failed users load still lists automations with the owner's email", async () => {
  page({ "GET /api/admin/users": () => refuse(500, "internal") });
  const c = await at("/admin/automations");
  expect(row(c, "daily-digest").textContent).toContain("bea@x.test");
  expect(alertText(c).join(" ")).toContain("Users: ");
});

const ON_MAC = {
  id: ID,
  name: "morning-brief",
  executionTarget: "desktop",
};

it("says where each automation runs, and an older server's all run in the cloud", async () => {
  page({}, { automations: [auto(), auto({ ...ON_MAC, id: "x" })] });
  const c = await at("/admin/automations");
  expect(row(c, "daily-digest").textContent).toContain("Cloud");
  expect(row(c, "morning-brief").textContent).toContain("Member's computer");
});

it("a desktop automation can only be disabled, looked at and deleted", async () => {
  const actions = (c: HTMLElement) =>
    [...row(c, "morning-brief").querySelectorAll("button")].map(
      (b) => b.textContent,
    );
  page({}, { automations: [auto(ON_MAC)] });
  let c = await at("/admin/automations");
  expect(actions(c)).toEqual(["Disable", "Runs", "Delete"]);
  expect(row(c, "morning-brief").textContent).toContain(
    when("2026-12-11T14:00:00.000Z"),
  );
  cleanup();
  page({}, { automations: [auto({ ...ON_MAC, enabled: false })] });
  c = await at("/admin/automations");
  expect(actions(c)).toEqual(["Runs", "Delete"]);
});

it("the runs of a desktop automation show times and outcomes, no log and no services", async () => {
  page(
    {
      [`GET /api/admin/automations/${ID}/runs`]: {
        runs: [
          { ...RUN, jobName: "drun_1", status: "skipped", startedAt: null },
          { ...RUN, jobName: "drun_2", status: "cancelled" },
        ],
      },
      [`GET /api/admin/automations/${ID}/upstream`]: { connections: [LINEAR] },
    },
    { automations: [auto(ON_MAC)] },
  );
  const c = await at("/admin/automations");
  await act(async () => button(c, "Runs for morning-brief").click());
  const panel = c.querySelector(
    '[aria-label="Runs and services for morning-brief"]',
  );
  expect(panel?.textContent).toContain("Missed");
  expect(panel?.textContent).toContain("Cancelled");
  expect(panel?.textContent).not.toContain("drun_");
  expect(panel?.textContent).not.toContain("Services");
  expect(
    [...(panel?.querySelectorAll("button") ?? [])].map((b) => b.textContent),
  ).toEqual(["Close runs"]);
});
