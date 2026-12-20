import { expect, test } from "vitest";
import { fakeCpaHttp } from "../testing/cpa-http.js";
import { AuthBackoff } from "./auth-backoff.js";
import { CpaClient } from "./cpa-client.js";
import { CpaAuthFailed, UpstreamUnavailable } from "./errors.js";
import { KeyBillingClient } from "./key-billing-client.js";

const opts = { baseUrl: "http://cpa.test", managementKey: "test-mgmt" };
const instant = async () => {};

test("addKeys retries on 412 and keeps foreign keys", async () => {
  const fake = fakeCpaHttp({ keys: ["svc-main"], failFirstPutWith: 412 });
  await new CpaClient({ ...opts, fetch: fake.fetch }).addKeys(["ocw_k_x"]);
  expect(fake.state.keys()).toEqual(["svc-main", "ocw_k_x"]);
  expect(fake.state.puts).toBe(2);
  expect(fake.state.lastIfMatch).toBe(fake.state.etagAtSecondRead);
});

test("removeKeys removes only the named key", async () => {
  const fake = fakeCpaHttp({ keys: ["svc-main", "ocw_k_x"] });
  await new CpaClient({ ...opts, fetch: fake.fetch }).removeKeys(["ocw_k_x"]);
  expect(fake.state.keys()).toEqual(["svc-main"]);
});

test("addKeys is idempotent", async () => {
  const fake = fakeCpaHttp({ keys: ["svc-main", "ocw_k_x"] });
  await new CpaClient({ ...opts, fetch: fake.fetch }).addKeys(["ocw_k_x"]);
  expect(fake.state.puts).toBe(0);
});

test("management calls carry the management key", async () => {
  const fake = fakeCpaHttp({ keys: [] });
  await new CpaClient({ ...opts, fetch: fake.fetch }).listKeys();
  expect(fake.seen[0]?.auth).toBe("Bearer test-mgmt");
});

test("waitForKey polls /v1/models with the new key until it stops answering 401", async () => {
  const fake = fakeCpaHttp({ modelsAnswers: [401, 401, 200] });
  const backoff = new AuthBackoff({ now: () => 0, log: () => {} });
  const cpa = new CpaClient({
    ...opts,
    fetch: fake.fetch,
    sleep: instant,
    backoff,
  });
  expect(await cpa.waitForKey("ocw_k_new")).toBe(true);
  const gets = fake.seen.filter((s) => s.path === "/v1/models");
  expect(gets).toHaveLength(3);
  expect(gets.every((g) => g.auth === "Bearer ocw_k_new")).toBe(true);
  const sleeps: number[] = [];
  const always = fakeCpaHttp({ modelsAnswers: Array(20).fill(401) });
  const c2 = new CpaClient({
    ...opts,
    fetch: always.fetch,
    sleep: async (ms) => void sleeps.push(ms),
    backoff,
  });
  expect(await c2.waitForKey("ocw_k_new")).toBe(false);
  expect(always.seen.filter((s) => s.path === "/v1/models")).toHaveLength(10);
  expect(sleeps).toEqual(Array(9).fill(300));
  // A user key's 401 never trips the management backoff.
  await expect(c2.listKeys()).resolves.toEqual([]);
});

test("listModels reads data[].id with the given key", async () => {
  const fake = fakeCpaHttp();
  expect(
    await new CpaClient({ ...opts, fetch: fake.fetch }).listModels("ocw_k_u1"),
  ).toEqual(["m1", "m2"]);
  expect(fake.seen[0]?.auth).toBe("Bearer ocw_k_u1");
  const refused = fakeCpaHttp({ modelsAnswers: [401] });
  await expect(
    new CpaClient({ ...opts, fetch: refused.fetch }).listModels("ocw_k_u1"),
  ).rejects.toBeInstanceOf(UpstreamUnavailable);
});

test("syncKeys sends the full CPA list", async () => {
  const fake = fakeCpaHttp({ keys: ["svc-main", "svc-assay"] });
  const cpa = new CpaClient({ ...opts, fetch: fake.fetch });
  await new KeyBillingClient({ ...opts, fetch: fake.fetch }).syncKeys(
    await cpa.listKeys(),
  );
  expect(fake.lastBody("/keys/sync")).toEqual({
    keys: ["svc-main", "svc-assay"],
    allow_empty: false,
  });
});

test("bind, unbind and concurrency bodies", async () => {
  const fake = fakeCpaHttp();
  const b = new KeyBillingClient({ ...opts, fetch: fake.fetch });
  await b.bindPlan("s1", "p1");
  await b.setConcurrency("s1", 3);
  await b.unbind("s1");
  expect(fake.lastBody("/keys/bind")).toEqual({ scope: "s1", plan_id: "p1" });
  expect(fake.lastBody("/keys/concurrency")).toEqual({
    scope: "s1",
    concurrency_limit: 3,
  });
  expect(fake.lastBody("/keys/unbind")).toEqual({ scope: "s1" });
});

test("bindRoute puts the scope's whole bindings to /keys/routes", async () => {
  const fake = fakeCpaHttp();
  await new KeyBillingClient({ ...opts, fetch: fake.fetch }).bindRoute(
    "s1",
    "r1",
  );
  expect(fake.seen.at(-1)?.method).toBe("PUT");
  expect(fake.lastBody("/keys/routes")).toEqual({
    scope: "s1",
    bindings: { route_ids: ["r1"] },
  });
});

test("bindRoute keeps the scope's other routes and rules and adds this route", async () => {
  const fake = fakeCpaHttp();
  await new KeyBillingClient({ ...opts, fetch: fake.fetch }).bindRoute(
    "s1",
    "r1",
    { route_ids: ["cheap", "r1"], denied_models: ["opus"] },
  );
  expect(fake.lastBody("/keys/routes")).toEqual({
    scope: "s1",
    bindings: { route_ids: ["cheap", "r1"], denied_models: ["opus"] },
  });
});

test("setLabel posts {scope, label} to /keys/label", async () => {
  const fake = fakeCpaHttp();
  await new KeyBillingClient({ ...opts, fetch: fake.fetch }).setLabel(
    "s1",
    "ann@example.test",
  );
  expect(fake.lastBody("/keys/label")).toEqual({
    scope: "s1",
    label: "ann@example.test",
  });
});

test("resetKeys posts {mode, scopes} to /keys/reset", async () => {
  const fake = fakeCpaHttp();
  await new KeyBillingClient({ ...opts, fetch: fake.fetch }).resetKeys(["s1"]);
  expect(fake.seen.at(-1)?.method).toBe("POST");
  // The plugin decodes the body strictly (p: internal/plugin/admin.go:230-240 @ v1.5.6).
  expect(fake.lastBody("/keys/reset")).toStrictEqual({
    mode: "all",
    scopes: ["s1"],
  });
});

test("resetKeys refuses an empty list without a call", async () => {
  const fake = fakeCpaHttp();
  await expect(
    new KeyBillingClient({ ...opts, fetch: fake.fetch }).resetKeys([]),
  ).rejects.toThrow();
  expect(fake.seen).toHaveLength(0);
});

test("resetKeys is UpstreamUnavailable on a 400", async () => {
  const fake = fakeCpaHttp({ status: 400 });
  await expect(
    new KeyBillingClient({ ...opts, fetch: fake.fetch }).resetKeys(["s1"]),
  ).rejects.toBeInstanceOf(UpstreamUnavailable);
});

test("listPrices asks for the named models in batches and reads a bare array", async () => {
  const fake = fakeCpaHttp();
  const ids = Array.from({ length: 120 }, (_, i) => `m${i}`);
  const rows = await new KeyBillingClient({
    ...opts,
    fetch: fake.fetch,
  }).listPrices(ids);
  expect(rows).toHaveLength(120);
  const gets = fake.seen.filter((s) =>
    s.path.startsWith("/v0/management/plugins/cpa-key-billing/prices"),
  );
  expect(gets).toHaveLength(3);
  expect(gets.every((g) => g.path.includes("include_custom=false"))).toBe(true);
});

test("a 502 raises UpstreamUnavailable and the message has no key", async () => {
  const fake = fakeCpaHttp({ status: 502 });
  const err = await new CpaClient({ ...opts, fetch: fake.fetch })
    .listKeys()
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(UpstreamUnavailable);
  expect(String((err as Error).message)).not.toMatch(/ocw_k_|Bearer|test-mgmt/);
});

test("a call that does not answer in 2 s raises UpstreamUnavailable", async () => {
  const fake = fakeCpaHttp({ hang: true });
  await expect(
    new CpaClient({ ...opts, fetch: fake.fetch, timeoutMs: 20 }).listKeys(),
  ).rejects.toBeInstanceOf(UpstreamUnavailable);
});

test("an auth failure is not retried within 15 minutes", async () => {
  let now = 0;
  const lines: string[] = [];
  const backoff = new AuthBackoff({
    now: () => now,
    log: (l) => lines.push(l),
  });
  const fake = fakeCpaHttp({ status: 401 });
  const cpa = new CpaClient({ ...opts, fetch: fake.fetch, backoff });
  await expect(cpa.listKeys()).rejects.toBeInstanceOf(CpaAuthFailed);
  now += 14 * 60_000;
  await expect(cpa.listKeys()).rejects.toBeInstanceOf(CpaAuthFailed);
  expect(fake.seen).toHaveLength(1);
  now += 60_000;
  await expect(cpa.listKeys()).rejects.toBeInstanceOf(CpaAuthFailed);
  expect(fake.seen).toHaveLength(2);
  expect(lines.some((l) => l.includes("cpa_auth_failed"))).toBe(true);
  expect(lines.join("\n")).not.toContain("test-mgmt");
});
