// Vitest-free: P6's e2e server imports these directly.
import type { ServerDeps } from "../deps.js";
import { UpstreamUnavailable } from "../models/errors.js";
import type {
  KeyRow,
  PlanRow,
  PriceRow,
  RouteBindings,
} from "../models/key-billing-client.js";
import type { BillingClient, CpaKeysPort } from "../models/llm-keys.js";
import { buildModels } from "../models/wiring.js";

/** CPA's `access.api-keys` in memory. Set `fail` to make every call throw it. */
export function fakeCpa(): CpaKeysPort & {
  keys: string[];
  models: string[];
  fail: Error | undefined;
  calls: number;
  liveAfterAdd: boolean;
  /** Never answer: every call stays pending. */
  hang: boolean;
  /** The bearer of each `/v1/models` read. */
  modelKeys: string[];
} {
  const state = {
    keys: [] as string[],
    models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
    fail: undefined as Error | undefined,
    calls: 0,
    liveAfterAdd: true,
    hang: false,
    modelKeys: [] as string[],
  };
  const call = async () => {
    state.calls += 1;
    if (state.fail !== undefined) throw state.fail;
    // The real client gives up after its per-call timeout; a call that never settles would hold finishPush's transaction.
    if (state.hang) {
      await new Promise((r) => setTimeout(r, 300));
      throw new UpstreamUnavailable();
    }
  };
  return Object.assign(state, {
    async addKeys(keys: string[]) {
      await call();
      for (const k of keys) if (!state.keys.includes(k)) state.keys.push(k);
    },
    async removeKeys(keys: string[]) {
      await call();
      state.keys = state.keys.filter((k) => !keys.includes(k));
    },
    async listKeys() {
      await call();
      return [...state.keys];
    },
    async waitForKey(key: string) {
      await call();
      return state.liveAfterAdd && state.keys.includes(key);
    },
    async listModels(key: string) {
      await call();
      state.modelKeys.push(key);
      return [...state.models];
    },
  });
}

/** cpa-key-billing in memory: bindings and labels by caller scope, plans, key rows and prices. Set `fail` to make every call throw it. */
export function fakeBilling(): BillingClient & {
  bindings: Record<string, { planId: string; concurrency: number }>;
  labels: Record<string, string>;
  /** Route ids bound to each caller scope. */
  routes: Record<string, string[]>;
  /** Inline rule fields bound to each caller scope, beside its route ids. */
  rules: Record<string, Record<string, unknown>>;
  /** Every `bindRoute` call, in order. */
  routed: { scope: string; routeId: string }[];
  plans: Record<string, PlanRow>;
  synced: string[][];
  unbound: string[];
  /** When set, `listKeys` answers these instead of rows derived from `bindings`. */
  keyRows: KeyRow[] | null;
  prices: PriceRow[];
  /** Every plan create and update, in order. */
  planCalls: { op: "create" | "update"; id: string; weeklyReset: string }[];
  /** Every reset that applied, in order. */
  resets: string[][];
  fail: Error | undefined;
  /** Thrown by `resetKeys` only, before it applies: the reset failed while `listKeys` still answers. */
  failReset: Error | undefined;
  /** Thrown by `resetKeys` after it applies: a reset that answered after the client's timeout. */
  lateReset: Error | undefined;
  calls: number;
} {
  let n = 0;
  const state = {
    bindings: {} as Record<string, { planId: string; concurrency: number }>,
    labels: {} as Record<string, string>,
    routes: {} as Record<string, string[]>,
    rules: {} as Record<string, Record<string, unknown>>,
    routed: [] as { scope: string; routeId: string }[],
    plans: {} as Record<string, PlanRow>,
    synced: [] as string[][],
    unbound: [] as string[],
    keyRows: null as KeyRow[] | null,
    prices: [] as PriceRow[],
    planCalls: [] as {
      op: "create" | "update";
      id: string;
      weeklyReset: string;
    }[],
    resets: [] as string[][],
    fail: undefined as Error | undefined,
    failReset: undefined as Error | undefined,
    lateReset: undefined as Error | undefined,
    calls: 0,
  };
  const rowsOf = (): KeyRow[] => {
    if (state.keyRows !== null) return state.keyRows;
    // A key with only a route (a service key) is listed too, with no plan.
    const scopes = new Set([
      ...Object.keys(state.bindings),
      ...Object.keys(state.routes),
    ]);
    return [...scopes].map((scope) => ({
      scope,
      label: state.labels[scope],
      in_config: true,
      plan_id: state.bindings[scope]?.planId,
      concurrency_limit: state.bindings[scope]?.concurrency ?? 0,
      current_concurrency: 0,
      blocked: false,
      unlimited: false,
      route_bindings: {
        ...state.rules[scope],
        route_ids: state.routes[scope] ?? null,
      },
      windows: [],
    }));
  };
  const call = () => {
    state.calls += 1;
    if (state.fail !== undefined) throw state.fail;
  };
  const windows = (
    p: { weeklyUsd: number; dailyUsd: number; weeklyReset: string },
    id: string,
  ) => [
    {
      id: `${id}-w`,
      name: "weekly",
      period_seconds: 604800,
      amount: p.weeklyUsd,
      cycle_anchor_at: p.weeklyReset,
    },
    {
      id: `${id}-d`,
      name: "daily",
      period_seconds: 86400,
      amount: p.dailyUsd,
      cycle_anchor_at: p.weeklyReset,
    },
  ];
  return Object.assign(state, {
    async syncKeys(all: string[]) {
      call();
      state.synced.push([...all]);
    },
    async bindPlan(scope: string, planId: string) {
      call();
      state.bindings[scope] = {
        planId,
        concurrency: state.bindings[scope]?.concurrency ?? 0,
      };
    },
    async setConcurrency(scope: string, limit: number) {
      call();
      state.bindings[scope] = {
        planId: state.bindings[scope]?.planId ?? "",
        concurrency: limit,
      };
    },
    async unbind(scope: string) {
      call();
      state.unbound.push(scope);
      delete state.bindings[scope];
    },
    async setLabel(scope: string, label: string) {
      call();
      state.labels[scope] = label;
    },
    async bindRoute(scope: string, routeId: string, keep?: RouteBindings) {
      call();
      state.routed.push({ scope, routeId });
      const { route_ids, ...rule } = keep ?? { route_ids: null };
      state.routes[scope] = [
        ...(route_ids ?? []).filter((id) => id !== routeId),
        routeId,
      ];
      state.rules[scope] = rule;
    },
    async listKeys(): Promise<KeyRow[]> {
      call();
      return rowsOf();
    },
    /** As the plugin: every dimension of the named keys back to 0, each window's start and end kept. Plans here are never shared, so no pool is reset. */
    async resetKeys(scopes: string[]) {
      if (scopes.length === 0) throw new Error("resetKeys needs a scope");
      call();
      if (state.failReset !== undefined) throw state.failReset;
      // The plugin refuses the whole call for an unknown, deleted or planless key (an HTTP 400).
      const rows = rowsOf();
      if (
        scopes.some(
          (s) => !rows.some((r) => r.scope === s && r.plan_id && !r.deleted_at),
        )
      )
        throw new UpstreamUnavailable();
      state.resets.push([...scopes]);
      if (state.keyRows !== null)
        state.keyRows = state.keyRows.map((r) =>
          scopes.includes(r.scope)
            ? {
                ...r,
                blocked: false,
                windows: r.windows.map((w) => ({
                  ...w,
                  blocked: false,
                  dimensions: w.dimensions.map((d) => ({
                    ...d,
                    used: 0,
                    remaining: d.limit,
                    used_percent: 0,
                    blocked: false,
                  })),
                })),
              }
            : r,
        );
      if (state.lateReset !== undefined) throw state.lateReset;
    },
    async listPlans() {
      call();
      return Object.values(state.plans);
    },
    async createPlan(p: {
      name: string;
      weeklyUsd: number;
      dailyUsd: number;
      weeklyReset: string;
    }) {
      call();
      n += 1;
      const id = `plan-${n}`;
      state.plans[id] = { id, name: p.name, windows: windows(p, id) };
      state.planCalls.push({ op: "create", id, weeklyReset: p.weeklyReset });
      return id;
    },
    async updatePlan(
      id: string,
      p: { weeklyUsd: number; dailyUsd: number; weeklyReset: string },
    ) {
      call();
      const plan = state.plans[id];
      if (plan === undefined) throw new Error(`no plan ${id}`);
      state.plans[id] = { ...plan, windows: windows(p, id) };
      state.planCalls.push({ op: "update", id, weeklyReset: p.weeklyReset });
    },
    async listPrices(ids: string[]) {
      call();
      return state.prices.filter((r) => ids.includes(r.model_id));
    },
  });
}

/** `deps` with `models` built on fresh fakes; `cpa` starts holding a service key it does not own. */
export function withModels(deps: ServerDeps) {
  const cpa = fakeCpa();
  cpa.keys = ["svc-main"];
  const billing = fakeBilling();
  const models = buildModels(deps, { cpa, billing });
  return { deps: { ...deps, models }, cpa, billing, models };
}
