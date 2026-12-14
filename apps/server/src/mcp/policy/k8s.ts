import {
  type KubeConfig,
  type KubernetesObject,
  type KubernetesObjectApi,
  PatchStrategy,
} from "@kubernetes/client-node";
import type { Config } from "@open-cowork/core";
import { kubeApis } from "../../k8s/client.js";

type Mcp = NonNullable<Config["mcp"]>;

const API_VERSION = "toolhive.stacklok.dev/v1beta1";
const FIELD_MANAGER = "open-cowork";

export type PolicyClusterStatus = {
  generation: number;
  observedGeneration: number;
  valid: boolean | null;
  message?: string;
  configHash: string | null;
  vmcpAuthzConfigHash: string | null;
  rolloutComplete: boolean;
};

export type BackendKind = "MCPServerEntry" | "MCPServer" | "MCPRemoteProxy";

export type ClusterBackend = {
  id: string;
  kind: BackendKind;
  crName: string;
  title: string;
  phase?: string;
};

export interface PolicyCluster {
  /** Server-side applies `mcp-policy` with these policies; the body is built from the cluster's own config. */
  apply(compiled: { policies: string[] }): Promise<{ generation: number }>;
  readStatus(): Promise<PolicyClusterStatus>;
  listBackends(): Promise<ClusterBackend[]>;
}

/** The two `KubernetesObjectApi` methods used, so tests can pass a fake. */
export type ObjectApi = Pick<KubernetesObjectApi, "patch" | "read">;

export function mcpAuthzConfigBody(
  compiled: { policies: string[] },
  mcp: Mcp,
): object {
  return {
    apiVersion: API_VERSION,
    kind: "MCPAuthzConfig",
    metadata: {
      name: mcp.policyName,
      namespace: mcp.namespace,
      labels: { "app.kubernetes.io/managed-by": FIELD_MANAGER },
    },
    spec: {
      type: "cedarv1",
      config: { policies: compiled.policies, entities_json: "[]" },
    },
  };
}

// biome-ignore lint/suspicious/noExplicitAny: Kubernetes objects are read field by field.
type Loose = KubernetesObject & Record<string, any>;

const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;
const names = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export function policyClusterFrom(api: ObjectApi, mcp: Mcp): PolicyCluster {
  const read = (apiVersion: string, kind: string, name: string) =>
    api.read({
      apiVersion,
      kind,
      metadata: { name, namespace: mcp.namespace },
    }) as Promise<Loose>;

  return {
    async apply(compiled) {
      const applied = (await api.patch(
        mcpAuthzConfigBody(compiled, mcp) as KubernetesObject,
        undefined,
        undefined,
        FIELD_MANAGER,
        true,
        PatchStrategy.ServerSideApply,
      )) as Loose;
      return { generation: num(applied.metadata?.generation) };
    },

    async readStatus() {
      const [authz, vmcp, deploy] = await Promise.all([
        read(API_VERSION, "MCPAuthzConfig", mcp.policyName),
        read(API_VERSION, "VirtualMCPServer", mcp.vmcpName),
        read("apps/v1", "Deployment", mcp.vmcpName),
      ]);
      const conditions: Loose[] = authz.status?.conditions ?? [];
      const valid = conditions.find((c) => c.type === "Valid");
      const d = deploy.status ?? {};
      const replicas = num(deploy.spec?.replicas ?? 1);
      return {
        generation: num(authz.metadata?.generation),
        observedGeneration: num(authz.status?.observedGeneration),
        valid: valid === undefined ? null : valid.status === "True",
        ...(str(valid?.message) !== null && { message: valid?.message }),
        configHash: str(authz.status?.configHash),
        vmcpAuthzConfigHash: str(vmcp.status?.authzConfigHash),
        rolloutComplete:
          num(d.observedGeneration) >= num(deploy.metadata?.generation) &&
          num(d.updatedReplicas) === replicas &&
          num(d.replicas) === replicas &&
          num(d.availableReplicas) >= 1,
      };
    },

    async listBackends() {
      const group = await read(API_VERSION, "MCPGroup", mcp.vmcpName);
      const s = group.status ?? {};
      const refs: [BackendKind, string][] = [
        ...names(s.servers).map((n): [BackendKind, string] => ["MCPServer", n]),
        ...names(s.entries).map((n): [BackendKind, string] => [
          "MCPServerEntry",
          n,
        ]),
        ...names(s.remoteProxies).map((n): [BackendKind, string] => [
          "MCPRemoteProxy",
          n,
        ]),
      ];
      return Promise.all(
        refs.map(async ([kind, crName]) => {
          const cr = await read(API_VERSION, kind, crName);
          const phase = str(cr.status?.phase);
          return {
            id: crName,
            kind,
            crName,
            title:
              str(cr.metadata?.annotations?.["open-cowork/title"]) ?? crName,
            ...(phase !== null && { phase }),
          };
        }),
      );
    },
  };
}

/** The in-cluster client; open-cowork's Role in `mcp` allows exactly these reads and the one patch. */
export function k8sPolicyCluster(kc: KubeConfig, mcp: Mcp): PolicyCluster {
  return policyClusterFrom(kubeApis(kc).objects, mcp);
}
