import type { Config } from "@open-cowork/core";
import { expect, test } from "vitest";
import { compilePolicy } from "../cedar/compile.js";
import {
  mcpAuthzConfigBody,
  type ObjectApi,
  policyClusterFrom,
} from "./k8s.js";

const MCP: NonNullable<Config["mcp"]> = {
  introspection: { clientId: "vmcp-tools", clientSecret: "s" },
  namespace: "mcp",
  policyName: "mcp-policy",
  vmcpName: "tools",
  internalPort: 8081,
};

type Obj = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string };
} & Record<string, unknown>;

/** A KubernetesObjectApi that records patches and serves `objects` by kind and name. */
function fakeApi(objects: Obj[] = []) {
  const patches: {
    spec: Obj;
    fieldManager?: string;
    force?: boolean;
    strategy?: string;
  }[] = [];
  const api: ObjectApi = {
    patch: async (spec, _pretty, _dryRun, fieldManager, force, strategy) => {
      patches.push({ spec: spec as Obj, fieldManager, force, strategy });
      return {
        ...(spec as Obj),
        metadata: { ...(spec as Obj).metadata, generation: patches.length },
      } as never;
    },
    read: async (spec) => {
      const found = objects.find(
        (o) => o.kind === spec.kind && o.metadata.name === spec.metadata?.name,
      );
      if (found === undefined)
        throw Object.assign(new Error("not found"), { code: 404 });
      return found as never;
    },
  };
  return { api, patches };
}

test("body_matches_mcpauthzconfig_shape", () => {
  const compiled = compilePolicy([], []);
  expect(mcpAuthzConfigBody(compiled, MCP)).toEqual({
    apiVersion: "toolhive.stacklok.dev/v1beta1",
    kind: "MCPAuthzConfig",
    metadata: {
      name: "mcp-policy",
      namespace: "mcp",
      labels: { "app.kubernetes.io/managed-by": "open-cowork" },
    },
    spec: {
      type: "cedarv1",
      config: { policies: compiled.policies, entities_json: "[]" },
    },
  });
});

test("apply_uses_ssa_field_manager_open_cowork_with_force", async () => {
  const { api, patches } = fakeApi();
  const cluster = policyClusterFrom(api, MCP);
  const compiled = compilePolicy([], []);
  const body = mcpAuthzConfigBody(compiled, MCP);
  expect(await cluster.apply(compiled)).toEqual({ generation: 1 });
  expect(patches).toHaveLength(1);
  expect(patches[0]).toMatchObject({
    fieldManager: "open-cowork",
    force: true,
    strategy: "application/apply-patch+yaml",
  });
  expect(patches[0]?.spec).toEqual(body);
});

test("read_status_combines_authz_vmcp_and_deployment", async () => {
  const objects: Obj[] = [
    {
      apiVersion: "toolhive.stacklok.dev/v1beta1",
      kind: "MCPAuthzConfig",
      metadata: {
        name: "mcp-policy",
        namespace: "mcp",
        generation: 4,
      } as Obj["metadata"],
      status: {
        observedGeneration: 4,
        configHash: "h4",
        conditions: [
          { type: "Valid", status: "False", message: "empty policy list" },
        ],
      },
    },
    {
      apiVersion: "toolhive.stacklok.dev/v1beta1",
      kind: "VirtualMCPServer",
      metadata: { name: "tools", namespace: "mcp" },
      status: { authzConfigHash: "h3" },
    },
    {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name: "tools",
        namespace: "mcp",
        generation: 9,
      } as Obj["metadata"],
      spec: { replicas: 1 },
      status: {
        observedGeneration: 9,
        replicas: 1,
        updatedReplicas: 1,
        availableReplicas: 1,
      },
    },
  ];
  const status = await policyClusterFrom(
    fakeApi(objects).api,
    MCP,
  ).readStatus();
  expect(status).toEqual({
    generation: 4,
    observedGeneration: 4,
    valid: false,
    message: "empty policy list",
    configHash: "h4",
    vmcpAuthzConfigHash: "h3",
    rolloutComplete: true,
  });
  const rolling = objects.map((o) =>
    o.kind === "Deployment"
      ? {
          ...o,
          status: {
            observedGeneration: 9,
            replicas: 2,
            updatedReplicas: 1,
            availableReplicas: 1,
          },
        }
      : o,
  );
  expect(
    (await policyClusterFrom(fakeApi(rolling).api, MCP).readStatus())
      .rolloutComplete,
  ).toBe(false);
});

test("list_backends_reads_group_status_and_title_annotations", async () => {
  const objects: Obj[] = [
    {
      apiVersion: "toolhive.stacklok.dev/v1beta1",
      kind: "MCPGroup",
      metadata: { name: "tools", namespace: "mcp" },
      status: {
        servers: ["yardstick"],
        entries: ["deepwiki", "0-openwork-helper"],
        remoteProxies: ["rp"],
      },
    },
    {
      apiVersion: "toolhive.stacklok.dev/v1beta1",
      kind: "MCPServer",
      metadata: { name: "yardstick" },
      status: { phase: "Running" },
    },
    {
      apiVersion: "toolhive.stacklok.dev/v1beta1",
      kind: "MCPServerEntry",
      metadata: {
        name: "deepwiki",
        annotations: { "open-cowork/title": "DeepWiki" },
      } as Obj["metadata"],
      status: { phase: "Ready" },
    },
    {
      apiVersion: "toolhive.stacklok.dev/v1beta1",
      kind: "MCPServerEntry",
      metadata: { name: "0-openwork-helper" },
    },
    {
      apiVersion: "toolhive.stacklok.dev/v1beta1",
      kind: "MCPRemoteProxy",
      metadata: { name: "rp" },
    },
  ];
  const backends = await policyClusterFrom(
    fakeApi(objects).api,
    MCP,
  ).listBackends();
  expect(backends).toEqual([
    {
      id: "yardstick",
      kind: "MCPServer",
      crName: "yardstick",
      title: "yardstick",
      phase: "Running",
    },
    {
      id: "deepwiki",
      kind: "MCPServerEntry",
      crName: "deepwiki",
      title: "DeepWiki",
      phase: "Ready",
    },
    {
      id: "0-openwork-helper",
      kind: "MCPServerEntry",
      crName: "0-openwork-helper",
      title: "0-openwork-helper",
    },
    { id: "rp", kind: "MCPRemoteProxy", crName: "rp", title: "rp" },
  ]);
});
