// Vitest-free, so later workspace suites can share it.
import { EventEmitter } from "node:events";
import type { ServerDeps } from "../deps.js";
import type { SandboxStatus, WorkspaceKube } from "../workspaces/kube.js";
import {
  claimName,
  routeBackend,
  workspaceName,
} from "../workspaces/render.js";

// biome-ignore lint/suspicious/noExplicitAny: Kubernetes objects are read field by field.
type Loose = Record<string, any>;

/** P5's key service and model list, answering as told. */
export function fakeModels() {
  const state = {
    refusal: undefined as Error | undefined,
    plaintext: "ocw_k_test-key" as string | null,
    ensured: 0,
  };
  const models = {
    keys: {
      async ensureKey() {
        state.ensured += 1;
        if (state.refusal !== undefined) throw state.refusal;
        return { llmKeyId: "k", created: false };
      },
      async getActiveKeyPlaintext() {
        return state.plaintext;
      },
    },
    billing: {},
    events: new EventEmitter(),
    offeredModels: async () => ["m1"],
    authBackoff: {},
  } as unknown as NonNullable<ServerDeps["models"]>;
  return Object.assign(state, { models });
}

/**
 * A cluster in memory. `calls` names each write in order, e.g.
 * `apply:HTTPRoute:launcher` or `setMode:Running`. A created Sandbox stays not
 * Ready until a test calls `markReady`, as the controller would.
 */
export function fakeKube(): WorkspaceKube & {
  calls: string[];
  /** The body of each `createSandbox`, in order. */
  created: Loose[];
  /** Every applied object, in order. */
  applied: Loose[];
  claims: Set<string>;
  sandboxes: Map<string, SandboxStatus>;
  routes: Map<string, "launcher" | "sandbox">;
  /** Each Secret's data, decoded. */
  secrets: Map<string, Record<string, string>>;
  /** When set, `createClaim` throws it. */
  claimError: Error | undefined;
  markReady(slug: string): void;
} {
  const sandboxes = new Map<string, SandboxStatus>();
  const routes = new Map<string, "launcher" | "sandbox">();
  const secrets = new Map<string, Record<string, string>>();
  const claims = new Set<string>();
  const calls: string[] = [];
  const created: Loose[] = [];
  const applied: Loose[] = [];
  const kube = {
    calls,
    created,
    applied,
    claims,
    sandboxes,
    routes,
    secrets,
    claimError: undefined as Error | undefined,
    markReady(slug: string) {
      const s = sandboxes.get(workspaceName(slug));
      if (s === undefined) throw new Error(`no sandbox for ${slug}`);
      Object.assign(s, { ready: true, suspended: false, nodeName: "node-1" });
    },
    async apply(obj: object) {
      const o = obj as Loose;
      applied.push(o);
      const name: string = o.metadata.name;
      if (o.kind === "HTTPRoute") {
        const backend = routeBackend(o);
        routes.set(o.metadata.labels["cowork/user"], backend);
        calls.push(`apply:HTTPRoute:${backend}`);
        return;
      }
      if (o.kind === "Secret") {
        secrets.set(
          name,
          Object.fromEntries(
            Object.entries(o.data as Record<string, string>).map(([k, v]) => [
              k,
              Buffer.from(v, "base64").toString(),
            ]),
          ),
        );
      }
      calls.push(`apply:${o.kind}`);
    },
    async createClaim(obj: object) {
      calls.push("createClaim");
      if (kube.claimError !== undefined) throw kube.claimError;
      claims.add((obj as Loose).metadata.name);
    },
    async createSandbox(obj: object) {
      const o = obj as Loose;
      calls.push("createSandbox");
      created.push(o);
      if (!sandboxes.has(o.metadata.name)) {
        sandboxes.set(o.metadata.name, {
          mode: o.spec.operatingMode,
          ready: false,
          suspended: true,
          nodeName: null,
          podIPs: [],
        });
      }
    },
    async getSandbox(name: string) {
      const s = sandboxes.get(name);
      return s === undefined ? null : { ...s };
    },
    async getRouteBackend(slug: string) {
      return routes.get(slug) ?? null;
    },
    async setMode(name: string, mode: "Running" | "Suspended") {
      calls.push(`setMode:${mode}`);
      const s = sandboxes.get(name);
      if (s === undefined) throw new Error(`no sandbox ${name}`);
      s.mode = mode;
      if (mode === "Suspended")
        Object.assign(s, { ready: false, suspended: true, nodeName: null });
    },
    async deletePod(name: string) {
      calls.push("deletePod");
      const s = sandboxes.get(name);
      if (s !== undefined) s.ready = false;
    },
    async remove(slug: string, opts: { purge: boolean }) {
      calls.push(`remove:${opts.purge ? "purge" : "keep"}`);
      routes.delete(slug);
      if (opts.purge) {
        sandboxes.delete(workspaceName(slug));
        secrets.delete(workspaceName(slug));
        claims.delete(claimName(slug));
      }
    },
  };
  return kube;
}
