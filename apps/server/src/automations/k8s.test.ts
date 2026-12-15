import { ApiException, PatchStrategy } from "@kubernetes/client-node";
import type { Config } from "@open-cowork/core";
import { testAutomationsConfig, testConfig } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { FakeAutomationCluster } from "../testing/fake-cluster.js";
import {
  type AutomationObjectApi,
  KubeAutomationCluster,
  type PodLogApi,
} from "./k8s.js";
import { ownerLabel, renderCronJob, renderSecret } from "./render.js";
import type { AutomationRow } from "./schema.js";

const config: Config = { ...testConfig, automations: testAutomationsConfig };
const ID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const row: AutomationRow = {
  id: ID,
  user_id: "user-1",
  name: "daily-digest",
  cron: "0 9 * * *",
  tz: "America/New_York",
  prompt: "prompt text",
  model: "claude-sonnet-5-5",
  enabled: true,
  active_deadline_seconds: 1800,
  status: "ok",
  mcp_token_id: null,
};

// biome-ignore lint/suspicious/noExplicitAny: Kubernetes objects are read field by field.
type Loose = Record<string, any>;

const fail = (code: number) =>
  new ApiException(code, "Unsuccessful HTTP Request", {}, {});

/** Records each call; `answer` decides what a call returns or throws. */
function fakeApi(
  answer: (op: string, args: unknown[]) => unknown = () => ({}),
) {
  const calls: { op: string; args: Loose[] }[] = [];
  const call =
    (op: string) =>
    async (...args: Loose[]) => {
      calls.push({ op, args });
      const a = answer(op, args);
      if (a instanceof Error) throw a;
      return a;
    };
  const api = {
    create: call("create"),
    delete: call("delete"),
    patch: call("patch"),
    read: call("read"),
    list: call("list"),
  } as unknown as AutomationObjectApi;
  return { api, calls };
}

function fakeCore(log = "") {
  const reads: Loose[] = [];
  const core: PodLogApi = {
    readNamespacedPodLog: async (p) => {
      reads.push(p);
      return log;
    },
  };
  return { core, reads };
}

const cluster = (api: AutomationObjectApi, core = fakeCore().core) =>
  new KubeAutomationCluster({ api, core, ns: "automations" });

test("applyCronJob sends a server-side apply with fieldManager open-cowork", async () => {
  const { api, calls } = fakeApi();
  await cluster(api).applyCronJob(renderCronJob(row, config));
  expect(calls[0]?.op).toBe("patch");
  expect(calls[0]?.args[0]).toMatchObject({
    apiVersion: "batch/v1",
    kind: "CronJob",
    metadata: { namespace: "automations" },
  });
  expect(calls[0]?.args.slice(1)).toEqual([
    undefined,
    undefined,
    "open-cowork",
    true,
    PatchStrategy.ServerSideApply,
  ]);
});

test("applySecret applies the whole Secret, all four keys", async () => {
  const { api, calls } = fakeApi();
  await cluster(api).applySecret(renderSecret(row, config, "k", "t"));
  expect(calls[0]?.op).toBe("patch");
  expect(Object.keys(calls[0]?.args[0]?.data).sort()).toEqual([
    "COWORK_MCP_TOKEN",
    "OCW_PROMPT",
    "OPENCODE_CONFIG_CONTENT",
    "TOKEN",
  ]);
});

test("getCronJob returns null on a 404 and rethrows anything else", async () => {
  expect(await cluster(fakeApi(() => fail(404)).api).getCronJob("x")).toBe(
    null,
  );
  await expect(
    cluster(fakeApi(() => fail(403)).api).getCronJob("x"),
  ).rejects.toThrow();
  const { api, calls } = fakeApi(() => ({ kind: "CronJob" }));
  expect(await cluster(api).getCronJob("x")).toEqual({ kind: "CronJob" });
  expect(calls[0]?.args[0]).toEqual({
    apiVersion: "batch/v1",
    kind: "CronJob",
    metadata: { name: "x", namespace: "automations" },
  });
});

test("deleteAll removes the CronJob with Foreground propagation and the Secret", async () => {
  const { api, calls } = fakeApi(() => fail(404));
  await cluster(api).deleteAll("auto-x");
  expect(calls.map((c) => [c.args[0]?.kind, c.args[0]?.metadata])).toEqual([
    ["CronJob", { name: "auto-x", namespace: "automations" }],
    ["Secret", { name: "auto-x", namespace: "automations" }],
  ]);
  expect(calls[0]?.args[5]).toBe("Foreground");
});

test("deleteJob passes the propagation policy", async () => {
  const { api, calls } = fakeApi();
  await cluster(api).deleteJob("auto-x-m1");
  await cluster(api).deleteJob("auto-x-m1", "Foreground");
  expect(calls[0]?.args[0]).toMatchObject({
    apiVersion: "batch/v1",
    kind: "Job",
  });
  expect(calls.map((c) => c.args[5])).toEqual(["Background", "Foreground"]);
});

test("listJobs selects by automation id; listManagedCronJobs by managed-by", async () => {
  const { api, calls } = fakeApi((_op, args) => ({
    items:
      args[1] === "CronJob"
        ? [{ metadata: { name: "auto-a" } }, { metadata: { name: "auto-b" } }]
        : [{ metadata: { name: "job-1" } }],
  }));
  const c = cluster(api);
  expect((await c.listJobs(ID)).map((j) => j.metadata?.name)).toEqual([
    "job-1",
  ]);
  expect(await c.listManagedCronJobs()).toEqual(["auto-a", "auto-b"]);
  expect(calls[0]?.args.slice(0, 3)).toEqual([
    "batch/v1",
    "Job",
    "automations",
  ]);
  expect(calls[0]?.args[7]).toBe(`open-cowork.dev/automation-id=${ID}`);
  expect(calls[1]?.args.slice(0, 3)).toEqual([
    "batch/v1",
    "CronJob",
    "automations",
  ]);
  expect(calls[1]?.args[7]).toBe("app.kubernetes.io/managed-by=open-cowork");
});

test("listOwnerJobs lists by the owner label", async () => {
  const { api, calls } = fakeApi(() => ({
    items: [{ metadata: { name: "job-1" } }],
  }));
  expect(
    (await cluster(api).listOwnerJobs("user-1")).map((j) => j.metadata?.name),
  ).toEqual(["job-1"]);
  expect(calls[0]?.args.slice(0, 3)).toEqual([
    "batch/v1",
    "Job",
    "automations",
  ]);
  expect(calls[0]?.args[7]).toBe(
    `open-cowork.dev/owner=${ownerLabel("user-1")}`,
  );
  expect(ownerLabel("user-1")).toMatch(/^[0-9a-f]{16}$/);
});

test("the fake lists an owner's Jobs by the same label", async () => {
  const fake = new FakeAutomationCluster();
  await fake.applyCronJob(renderCronJob(row, config));
  const job = fake.runScheduled("auto-0f1e2d3c-daily-digest");
  await fake.createJob({
    metadata: { name: "other", labels: { "open-cowork.dev/owner": "x" } },
  });
  expect(
    (await fake.listOwnerJobs("user-1")).map((j) => j.metadata?.name),
  ).toEqual([job.metadata?.name]);
  expect(await fake.listOwnerJobs("user-2")).toEqual([]);
});

test("readLog returns the last maxBytes of the newest pod's tailLines read", async () => {
  const { api, calls } = fakeApi(() => ({
    items: [
      {
        metadata: {
          name: "auto-x-m1-zzzzz",
          creationTimestamp: "2026-12-12T09:00:00Z",
        },
      },
      {
        metadata: {
          name: "auto-x-m1-abcde",
          creationTimestamp: "2026-12-12T09:05:00Z",
        },
      },
    ],
  }));
  const { core, reads } = fakeCore("0123456789");
  expect(await cluster(api, core).readLog("auto-x-m1", 4)).toBe("6789");
  expect(calls[0]?.args.slice(0, 3)).toEqual(["v1", "Pod", "automations"]);
  expect(calls[0]?.args[7]).toBe("batch.kubernetes.io/job-name=auto-x-m1");
  expect(reads[0]).toEqual({
    name: "auto-x-m1-abcde",
    namespace: "automations",
    container: "opencode",
    tailLines: 500,
    limitBytes: 1 << 20,
  });
});

test("readLog is empty when the Job has no pod, its container has not started, or the pod went", async () => {
  expect(
    await cluster(fakeApi(() => ({ items: [] })).api).readLog("j", 10),
  ).toBe("");
  const waiting: PodLogApi = {
    readNamespacedPodLog: async () => {
      throw fail(400);
    },
  };
  const gone: PodLogApi = {
    readNamespacedPodLog: async () => {
      throw fail(404);
    },
  };
  for (const core of [waiting, gone])
    expect(
      await cluster(
        fakeApi(() => ({ items: [{ metadata: { name: "p" } }] })).api,
        core,
      ).readLog("j", 10),
    ).toBe("");
});

test("the fake cluster's scheduled run copies jobTemplate labels onto the Job", async () => {
  const fake = new FakeAutomationCluster();
  await fake.applyCronJob(renderCronJob(row, config));
  const job = fake.runScheduled("auto-0f1e2d3c-daily-digest");
  expect(job.metadata?.labels?.["open-cowork.dev/automation-id"]).toBe(ID);
  expect((await fake.listJobs(ID)).map((j) => j.metadata?.name)).toEqual([
    job.metadata?.name,
  ]);
});

test("the fake keeps a CronJob's uid and deletes only the Jobs it owns", async () => {
  const fake = new FakeAutomationCluster();
  await fake.applyCronJob(renderCronJob(row, config));
  const name = "auto-0f1e2d3c-daily-digest";
  const uid = (await fake.getCronJob(name))?.metadata?.uid;
  expect(uid).toBeTruthy();
  await fake.applyCronJob(renderCronJob(row, config));
  expect((await fake.getCronJob(name))?.metadata?.uid).toBe(uid);
  const owned = fake.runScheduled(name);
  expect(owned.metadata?.ownerReferences?.[0]).toMatchObject({
    kind: "CronJob",
    uid,
    controller: true,
  });
  await fake.createJob({
    metadata: { name: "stray", labels: owned.metadata?.labels },
  });
  await fake.deleteAll(name);
  expect((await fake.listJobs(ID)).map((j) => j.metadata?.name)).toEqual([
    "stray",
  ]);
});
