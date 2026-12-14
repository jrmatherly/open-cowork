import {
  ApiException,
  type KubeConfig,
  type KubernetesObject,
  type KubernetesObjectApi,
  PatchStrategy,
} from "@kubernetes/client-node";
import { HttpError } from "../http/errors.js";
import { kubeApis } from "../k8s/client.js";
import { claimName, routeBackend, workspaceName } from "./render.js";

export type SandboxStatus = {
  /** `spec.operatingMode`, the field open-cowork writes. */
  mode: "Running" | "Suspended";
  ready: boolean;
  /** The `Suspended` condition: the pod is gone. */
  suspended: boolean;
  nodeName: string | null;
  podIPs: string[];
};

export interface WorkspaceKube {
  /** Server-side apply as `open-cowork`, forced; a Sandbox apply never names `spec.operatingMode`. */
  apply(obj: object): Promise<void>;
  /** Plain create of the claim; AlreadyExists is fine; a quota refusal throws 409 `workspace_quota_exceeded`. */
  createClaim(obj: object): Promise<void>;
  /** Plain create as `open-cowork-mode`, so that manager owns `spec.operatingMode` from the first write; AlreadyExists is fine. */
  createSandbox(obj: object): Promise<void>;
  getSandbox(name: string): Promise<SandboxStatus | null>;
  getRouteBackend(slug: string): Promise<"launcher" | "sandbox" | null>;
  setMode(name: string, mode: "Running" | "Suspended"): Promise<void>;
  /** The pod is named after the Sandbox. */
  deletePod(name: string): Promise<void>;
  /** Route and policy always; Sandbox, Service, Secret and claim when `purge`. NotFound is fine. */
  remove(slug: string, opts: { purge: boolean }): Promise<void>;
}

/** The `KubernetesObjectApi` methods used, so tests can pass a fake. */
export type ObjectApi = Pick<
  KubernetesObjectApi,
  "create" | "delete" | "patch" | "read"
>;

// biome-ignore lint/suspicious/noExplicitAny: Kubernetes objects are read field by field.
type Loose = KubernetesObject & Record<string, any>;

const SANDBOX = { apiVersion: "agents.x-k8s.io/v1beta1", kind: "Sandbox" };
const ROUTE = { apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute" };
const POLICY = {
  apiVersion: "gateway.envoyproxy.io/v1alpha1",
  kind: "SecurityPolicy",
};
const MODE_MANAGER = "open-cowork-mode";

const isCode = (e: unknown, code: number) =>
  e instanceof ApiException && e.code === code;

/** `p`, or null when it fails with HTTP `code`. */
export async function unless<T>(
  code: number,
  p: Promise<T>,
): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (isCode(e, code)) return null;
    throw e;
  }
}

const conditionTrue = (status: Loose["status"], type: string) =>
  (status?.conditions ?? []).some(
    (c: Loose) => c.type === type && c.status === "True",
  );

export function workspaceKubeFrom(
  api: ObjectApi,
  namespace: string,
): WorkspaceKube {
  const ref = (kind: { apiVersion: string; kind: string }, name: string) => ({
    ...kind,
    metadata: { name, namespace },
  });
  const del = (obj: KubernetesObject) => unless(404, api.delete(obj));
  return {
    async apply(obj) {
      await api.patch(
        obj as KubernetesObject,
        undefined,
        undefined,
        "open-cowork",
        true,
        PatchStrategy.ServerSideApply,
      );
    },

    async createClaim(obj) {
      // Quota admission runs before the AlreadyExists check, so creating an existing claim at the cap is refused.
      if (
        (await unless(
          404,
          api.read(obj as Parameters<ObjectApi["read"]>[0]),
        )) !== null
      ) {
        return;
      }
      try {
        await unless(409, api.create(obj as KubernetesObject));
      } catch (e) {
        if (
          isCode(e, 403) &&
          JSON.stringify((e as ApiException<unknown>).body).includes(
            "exceeded quota",
          )
        ) {
          throw new HttpError(409, "workspace_quota_exceeded");
        }
        throw e;
      }
    },

    async createSandbox(obj) {
      await unless(
        409,
        api.create(obj as KubernetesObject, undefined, undefined, MODE_MANAGER),
      );
    },

    async getSandbox(name) {
      const sb = (await unless(
        404,
        api.read(ref(SANDBOX, name)),
      )) as Loose | null;
      if (sb === null) return null;
      const ips: unknown[] = sb.status?.podIPs ?? [];
      return {
        mode: sb.spec?.operatingMode === "Suspended" ? "Suspended" : "Running",
        ready: conditionTrue(sb.status, "Ready"),
        suspended: conditionTrue(sb.status, "Suspended"),
        nodeName: sb.status?.nodeName || null,
        podIPs: ips.filter((ip) => typeof ip === "string"),
      };
    },

    async getRouteBackend(slug) {
      const route = (await unless(
        404,
        api.read(ref(ROUTE, workspaceName(slug))),
      )) as Loose | null;
      return route === null ? null : routeBackend(route);
    },

    async setMode(name, mode) {
      await api.patch(
        {
          ...ref(SANDBOX, name),
          spec: { operatingMode: mode },
        } as KubernetesObject,
        undefined,
        undefined,
        MODE_MANAGER,
        undefined,
        PatchStrategy.MergePatch,
      );
    },

    async deletePod(name) {
      await del(ref({ apiVersion: "v1", kind: "Pod" }, name));
    },

    async remove(slug, { purge }) {
      const name = workspaceName(slug);
      await del(ref(ROUTE, name));
      await del(ref(POLICY, name));
      if (!purge) return;
      await del(ref(SANDBOX, name));
      await del(ref({ apiVersion: "v1", kind: "Service" }, name));
      await del(ref({ apiVersion: "v1", kind: "Secret" }, name));
      await del(
        ref(
          { apiVersion: "v1", kind: "PersistentVolumeClaim" },
          claimName(slug),
        ),
      );
    },
  };
}

/** The in-cluster client, bound to the workspace namespace. */
export function k8sWorkspaceKube(
  kc: KubeConfig,
  namespace: string,
): WorkspaceKube {
  return workspaceKubeFrom(kubeApis(kc).objects, namespace);
}
