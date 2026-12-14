import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { KubeConfig } from "@kubernetes/client-node";
import type { Config } from "@open-cowork/core";
import { afterAll, beforeAll, expect, test } from "vitest";
import { KubeAutomationCluster } from "../automations/k8s.js";
import { policyClusterFrom } from "../mcp/policy/k8s.js";
import { workspaceKubeFrom } from "../workspaces/kube.js";
import { kubeApis } from "./client.js";

const resources = (groupVersion: string, kinds: [string, string][]) =>
  JSON.stringify({
    kind: "APIResourceList",
    apiVersion: "v1",
    groupVersion,
    resources: kinds.map(([name, kind]) => ({
      name,
      kind,
      namespaced: true,
      singularName: "",
      verbs: [],
    })),
  });

/** Discovery and the pod list answer; every other request hangs, as on a stalled apiserver. */
const ANSWERS: Record<string, string> = {
  "/api/v1": resources("v1", [
    ["pods", "Pod"],
    ["secrets", "Secret"],
  ]),
  "/apis/agents.x-k8s.io/v1beta1": resources("agents.x-k8s.io/v1beta1", [
    ["sandboxes", "Sandbox"],
  ]),
  "/apis/batch/v1": resources("batch/v1", [
    ["jobs", "Job"],
    ["cronjobs", "CronJob"],
  ]),
  "/apis/toolhive.stacklok.dev/v1beta1": resources(
    "toolhive.stacklok.dev/v1beta1",
    [
      ["mcpauthzconfigs", "MCPAuthzConfig"],
      ["virtualmcpservers", "VirtualMCPServer"],
    ],
  ),
  "/apis/apps/v1": resources("apps/v1", [["deployments", "Deployment"]]),
  "/api/v1/namespaces/ns/pods": JSON.stringify({
    kind: "PodList",
    apiVersion: "v1",
    metadata: {},
    items: [{ metadata: { name: "job-pod" } }],
  }),
};

let server: Server;
let hangAll = false;
let kc: KubeConfig;
const seen: { path: string; agent?: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    seen.push({ path, agent: req.headers["user-agent"] });
    if (path === "/apis/agents.x-k8s.io/v1beta1/namespaces/ns/sandboxes/half") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"kind":"Sandbox",');
      return;
    }
    const body = ANSWERS[path];
    if (body === undefined || hangAll) return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  kc = new KubeConfig();
  kc.loadFromOptions({
    clusters: [
      { name: "c", server: `http://127.0.0.1:${port}`, skipTLSVerify: true },
    ],
    users: [{ name: "u", token: "test" }],
    contexts: [{ name: "x", cluster: "c", user: "u", namespace: "ns" }],
    currentContext: "x",
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const MCP = {
  namespace: "ns",
  policyName: "mcp-policy",
  vmcpName: "tools",
} as NonNullable<Config["mcp"]>;

const sandbox = {
  apiVersion: "agents.x-k8s.io/v1beta1",
  kind: "Sandbox",
  metadata: { name: "ws", namespace: "ns" },
};

/** Rejects once the 100 ms client timeout fires, not earlier for some other reason; 3 s allows a cold first request on CI. */
async function bounded(call: () => Promise<unknown>) {
  const t = performance.now();
  await expect(call()).rejects.toBeDefined();
  const ms = performance.now() - t;
  expect(ms).toBeGreaterThanOrEqual(95);
  expect(ms).toBeLessThan(3_000);
}

test("every call the adapters make gives up when the apiserver hangs", async () => {
  const { objects, core } = kubeApis(kc, 100);
  const ws = workspaceKubeFrom(objects, "ns");
  const auto = new KubeAutomationCluster({ api: objects, core, ns: "ns" });
  const policy = policyClusterFrom(objects, MCP);
  const calls: [string, () => Promise<unknown>][] = [
    ["server-side apply", () => ws.apply({ ...sandbox, spec: {} })],
    ["merge patch", () => ws.setMode("ws", "Suspended")],
    ["create", () => ws.createSandbox(sandbox)],
    ["read", () => ws.getSandbox("ws")],
    [
      "read in the context's namespace",
      () => objects.read({ ...sandbox, metadata: { name: "default-ns" } }),
    ],
    ["delete", () => ws.deletePod("ws")],
    ["list", () => auto.listJobs("a1")],
    ["Foreground delete", () => auto.deleteAll("cron")],
    ["pod log", () => auto.readLog("job", 1024)],
    ["policy apply", () => policy.apply({ policies: [] })],
    ["policy status", () => policy.readStatus()],
  ];
  for (const [name, call] of calls) {
    await bounded(call).catch((e) => {
      throw new Error(`${name}: ${e}`);
    });
  }
  const paths = seen.map((r) => r.path);
  expect(paths).toContain("/api/v1/namespaces/ns/pods/job-pod/log");
  expect(paths).toContain(
    "/apis/agents.x-k8s.io/v1beta1/namespaces/ns/sandboxes/default-ns",
  );
  expect(new Set(seen.map((r) => r.agent))).toEqual(new Set(["open-cowork"]));
}, 20_000);

test("a hung discovery request gives up too", async () => {
  hangAll = true;
  try {
    // A new client has an empty discovery cache, so its first call asks for the API's resources.
    await bounded(() =>
      workspaceKubeFrom(kubeApis(kc, 100).objects, "ns").getSandbox("ws"),
    );
  } finally {
    hangAll = false;
  }
});

test("a response that stalls after its headers gives up", async () => {
  await bounded(() =>
    workspaceKubeFrom(kubeApis(kc, 100).objects, "ns").getSandbox("half"),
  );
  expect(seen.map((r) => r.path)).toContain(
    "/apis/agents.x-k8s.io/v1beta1/namespaces/ns/sandboxes/half",
  );
});
