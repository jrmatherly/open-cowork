import { ApiException, PatchStrategy } from "@kubernetes/client-node";
import { expect, test } from "vitest";
import { type ObjectApi, workspaceKubeFrom } from "./kube.js";

// biome-ignore lint/suspicious/noExplicitAny: Kubernetes objects are read field by field.
type Loose = Record<string, any>;

const fail = (code: number, message = "") =>
  new ApiException(code, "Unsuccessful HTTP Request", { message }, {});

/** Records each call; `answer` decides what a call returns or throws. */
function fakeApi(answer: (op: string, spec: Loose) => unknown = () => ({})) {
  const calls: { op: string; spec: Loose; args: unknown[] }[] = [];
  const call =
    (op: string) =>
    async (spec: Loose, ...args: unknown[]) => {
      calls.push({ op, spec, args });
      const a = answer(op, spec);
      if (a instanceof Error) throw a;
      return a;
    };
  const api = {
    create: call("create"),
    delete: call("delete"),
    patch: call("patch"),
    read: call("read"),
  } as unknown as ObjectApi;
  return { api, calls };
}

const claim = {
  apiVersion: "v1",
  kind: "PersistentVolumeClaim",
  metadata: { name: "data-ws-a", namespace: "workspaces" },
};

test("apply is a forced server-side apply by open-cowork", async () => {
  const { api, calls } = fakeApi();
  await workspaceKubeFrom(api, "workspaces").apply(claim);
  expect(calls[0]).toMatchObject({ op: "patch", spec: claim });
  expect(calls[0]?.args).toEqual([
    undefined,
    undefined,
    "open-cowork",
    true,
    PatchStrategy.ServerSideApply,
  ]);
});

test("createClaim: AlreadyExists is fine, a quota 403 is 409 workspace_quota_exceeded, any other 403 propagates", async () => {
  const kube = (e: Error) =>
    workspaceKubeFrom(
      fakeApi((op) => (op === "read" ? fail(404) : e)).api,
      "workspaces",
    );
  await expect(kube(fail(409)).createClaim(claim)).resolves.toBeUndefined();
  await expect(
    kube(
      fail(
        403,
        'persistentvolumeclaims "data-ws-a" is forbidden: exceeded quota: workspaces',
      ),
    ).createClaim(claim),
  ).rejects.toMatchObject({ status: 409, code: "workspace_quota_exceeded" });
  const other = fail(403, "forbidden: User cannot create");
  await expect(kube(other).createClaim(claim)).rejects.toBe(other);
});

test("createClaim never creates a claim that exists: quota admission would refuse it", async () => {
  const { api, calls } = fakeApi((op) =>
    op === "read" ? claim : fail(403, "exceeded quota"),
  );
  await workspaceKubeFrom(api, "workspaces").createClaim(claim);
  expect(calls.map((c) => c.op)).toEqual(["read"]);
});

test("createSandbox creates as open-cowork-mode and tolerates AlreadyExists", async () => {
  const { api, calls } = fakeApi();
  const body = {
    apiVersion: "agents.x-k8s.io/v1beta1",
    kind: "Sandbox",
    metadata: { name: "ws-a", namespace: "workspaces" },
  };
  await workspaceKubeFrom(api, "workspaces").createSandbox(body);
  expect(calls[0]).toMatchObject({
    op: "create",
    spec: body,
    args: [undefined, undefined, "open-cowork-mode"],
  });
  await expect(
    workspaceKubeFrom(fakeApi(() => fail(409)).api, "workspaces").createSandbox(
      body,
    ),
  ).resolves.toBeUndefined();
});

test("getSandbox reads spec mode and status; NotFound is null", async () => {
  const sandbox = {
    spec: { operatingMode: "Running" },
    status: {
      conditions: [
        { type: "Ready", status: "True" },
        { type: "Suspended", status: "False", reason: "NotSuspended" },
      ],
      nodeName: "node-1",
      podIPs: [{ ip: "10.0.0.5" }],
    },
  };
  const kube = workspaceKubeFrom(fakeApi(() => sandbox).api, "workspaces");
  expect(await kube.getSandbox("ws-a")).toEqual({
    mode: "Running",
    ready: true,
    suspended: false,
    nodeName: "node-1",
    podIPs: ["10.0.0.5"],
  });
  const fresh = workspaceKubeFrom(
    fakeApi(() => ({ spec: { operatingMode: "Suspended" } })).api,
    "workspaces",
  );
  expect(await fresh.getSandbox("ws-a")).toEqual({
    mode: "Suspended",
    ready: false,
    suspended: false,
    nodeName: null,
    podIPs: [],
  });
  expect(
    await workspaceKubeFrom(
      fakeApi(() => fail(404)).api,
      "workspaces",
    ).getSandbox("ws-a"),
  ).toBeNull();
});

test("getRouteBackend names the backend; NotFound is null", async () => {
  const route = (name: string) => ({
    spec: { rules: [{ backendRefs: [{ name }] }] },
  });
  expect(
    await workspaceKubeFrom(
      fakeApi(() => route("open-cowork")).api,
      "workspaces",
    ).getRouteBackend("a"),
  ).toBe("launcher");
  expect(
    await workspaceKubeFrom(
      fakeApi(() => route("ws-a")).api,
      "workspaces",
    ).getRouteBackend("a"),
  ).toBe("sandbox");
  expect(
    await workspaceKubeFrom(
      fakeApi(() => fail(404)).api,
      "workspaces",
    ).getRouteBackend("a"),
  ).toBeNull();
});

test("setMode merge-patches spec.operatingMode as open-cowork-mode", async () => {
  const { api, calls } = fakeApi();
  await workspaceKubeFrom(api, "workspaces").setMode("ws-a", "Running");
  expect(calls[0]?.spec).toEqual({
    apiVersion: "agents.x-k8s.io/v1beta1",
    kind: "Sandbox",
    metadata: { name: "ws-a", namespace: "workspaces" },
    spec: { operatingMode: "Running" },
  });
  expect(calls[0]?.args).toEqual([
    undefined,
    undefined,
    "open-cowork-mode",
    undefined,
    PatchStrategy.MergePatch,
  ]);
});

test("deletePod deletes the pod named after the Sandbox; NotFound is fine", async () => {
  const { api, calls } = fakeApi(() => fail(404));
  await workspaceKubeFrom(api, "workspaces").deletePod("ws-a");
  expect(calls[0]).toMatchObject({
    op: "delete",
    spec: {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: "ws-a", namespace: "workspaces" },
    },
  });
});

test("remove deletes route and policy; purge also the Sandbox, Service, Secret and claim; NotFound is fine", async () => {
  const deleted = async (purge: boolean) => {
    const { api, calls } = fakeApi(() => fail(404));
    await workspaceKubeFrom(api, "workspaces").remove("a", { purge });
    return calls.map((c) => `${c.spec.kind}/${c.spec.metadata.name}`);
  };
  expect(await deleted(false)).toEqual([
    "HTTPRoute/ws-a",
    "SecurityPolicy/ws-a",
  ]);
  expect(await deleted(true)).toEqual([
    "HTTPRoute/ws-a",
    "SecurityPolicy/ws-a",
    "Sandbox/ws-a",
    "Service/ws-a",
    "Secret/ws-a",
    "PersistentVolumeClaim/data-ws-a",
  ]);
  const other = fail(403);
  await expect(
    workspaceKubeFrom(fakeApi(() => other).api, "workspaces").remove("a", {
      purge: false,
    }),
  ).rejects.toBe(other);
});
