import { expect, test } from "vitest";
import { fakeCpaHttp } from "../testing/cpa-http.js";
import { KeyBillingClient } from "./key-billing-client.js";
import {
  nextAnchors,
  WEEKLY_RESET_DEFAULT,
  WEEKLY_RESET_PATTERN,
} from "./plan-schedule.js";

const opts = { baseUrl: "http://cpa.test", managementKey: "test-mgmt" };

test("createPlan sends cycle_anchor_at on both windows, each in (now, now+period]", async () => {
  const now = new Date("2026-12-08T15:00:00Z"); // a Tuesday
  const fake = fakeCpaHttp({ keys: [] });
  const billing = new KeyBillingClient({
    ...opts,
    fetch: fake.fetch,
    now: () => now.getTime(),
  });
  expect(
    await billing.createPlan({
      name: "default",
      weeklyUsd: 50,
      dailyUsd: 20,
      weeklyReset: "Wed 13:00",
    }),
  ).toBe("plan-new");
  const body = fake.lastBody("/plans") as {
    windows: {
      name: string;
      period_seconds: number;
      amount: number;
      cycle_anchor_at: string;
    }[];
  };
  const [weekly, daily] = body.windows;
  expect(body).toMatchObject({
    name: "default",
    currency: "USD",
    shared_quota: false,
  });
  expect(weekly).toMatchObject({
    name: "weekly",
    period_seconds: 604800,
    amount: 50,
  });
  expect(daily).toMatchObject({
    name: "daily",
    period_seconds: 86400,
    amount: 20,
  });
  expect(weekly?.cycle_anchor_at).toBe("2026-12-09T13:00:00.000Z");
  expect(daily?.cycle_anchor_at).toBe("2026-12-09T13:00:00.000Z");
});

test("nextAnchors at exactly the reset time moves one period on", () => {
  const at = new Date("2026-12-09T13:00:00Z"); // Wednesday 13:00
  expect(nextAnchors("Wed 13:00", at)).toEqual({
    weekly: "2026-12-16T13:00:00.000Z",
    daily: "2026-12-10T13:00:00.000Z",
  });
  expect(nextAnchors("Mon 09:00", new Date("2026-12-08T08:00:00Z"))).toEqual({
    weekly: "2026-12-14T09:00:00.000Z",
    daily: "2026-12-08T09:00:00.000Z",
  });
  expect(WEEKLY_RESET_DEFAULT).toBe("Wed 13:00");
  expect(WEEKLY_RESET_PATTERN.test("Wed 13:00")).toBe(true);
  expect(WEEKLY_RESET_PATTERN.test("Wednesday 13:00")).toBe(false);
  expect(WEEKLY_RESET_PATTERN.test("Wed 24:00")).toBe(false);
});

test("updatePlan keeps window ids and anchors and changes only amount", async () => {
  const fake = fakeCpaHttp();
  fake.state.plans = [
    {
      id: "p1",
      name: "default",
      windows: [
        {
          id: "w1",
          name: "weekly",
          period_seconds: 604800,
          amount: 50,
          cycle_anchor_at: "2026-12-09T13:00:00Z",
        },
        {
          id: "w2",
          name: "daily",
          period_seconds: 86400,
          amount: 20,
          cycle_anchor_at: "2026-12-09T13:00:00Z",
        },
      ],
    },
  ];
  const billing = new KeyBillingClient({
    ...opts,
    fetch: fake.fetch,
    now: () => Date.parse("2026-12-08T15:00:00Z"),
  });
  await billing.updatePlan("p1", {
    weeklyUsd: 75,
    dailyUsd: 30,
    weeklyReset: "Wed 13:00",
  });
  const patch = fake.seen.find((s) => s.method === "PATCH");
  expect(patch?.body).toEqual({
    id: "p1",
    windows: [
      {
        id: "w1",
        name: "weekly",
        period_seconds: 604800,
        amount: 75,
        cycle_anchor_at: "2026-12-09T13:00:00Z",
      },
      {
        id: "w2",
        name: "daily",
        period_seconds: 86400,
        amount: 30,
        cycle_anchor_at: "2026-12-09T13:00:00Z",
      },
    ],
  });
  // A changed reset sends new anchors.
  await billing.updatePlan("p1", {
    weeklyUsd: 75,
    dailyUsd: 30,
    weeklyReset: "Mon 09:00",
  });
  const moved = [...fake.seen].reverse().find((s) => s.method === "PATCH")
    ?.body as { windows: { cycle_anchor_at: string }[] };
  expect(moved.windows.map((w) => w.cycle_anchor_at)).toEqual([
    "2026-12-14T09:00:00.000Z",
    "2026-12-09T09:00:00.000Z",
  ]);
});
