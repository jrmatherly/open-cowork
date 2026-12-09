// Vitest-free: P6's e2e server imports these directly.
import type { CpaKeysPort, KeyBillingPort } from "../models/llm-keys.js";

/** CPA's `access.api-keys` in memory. Set `fail` to make every call throw it. */
export function fakeCpa(): CpaKeysPort & {
  keys: string[];
  models: string[];
  fail: Error | undefined;
  calls: number;
  liveAfterAdd: boolean;
} {
  const state = {
    keys: [] as string[],
    models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
    fail: undefined as Error | undefined,
    calls: 0,
    liveAfterAdd: true,
  };
  const call = () => {
    state.calls += 1;
    if (state.fail !== undefined) throw state.fail;
  };
  return Object.assign(state, {
    async addKeys(keys: string[]) {
      call();
      for (const k of keys) if (!state.keys.includes(k)) state.keys.push(k);
    },
    async removeKeys(keys: string[]) {
      call();
      state.keys = state.keys.filter((k) => !keys.includes(k));
    },
    async listKeys() {
      call();
      return [...state.keys];
    },
    async waitForKey(key: string) {
      call();
      return state.liveAfterAdd && state.keys.includes(key);
    },
    async listModels(_key: string) {
      call();
      return [...state.models];
    },
  });
}

/** cpa-key-billing's bindings in memory, keyed by caller scope. */
export function fakeBilling(): KeyBillingPort & {
  bindings: Record<string, { planId: string; concurrency: number }>;
  synced: string[][];
  unbound: string[];
  fail: Error | undefined;
  calls: number;
} {
  const state = {
    bindings: {} as Record<string, { planId: string; concurrency: number }>,
    synced: [] as string[][],
    unbound: [] as string[],
    fail: undefined as Error | undefined,
    calls: 0,
  };
  const call = () => {
    state.calls += 1;
    if (state.fail !== undefined) throw state.fail;
  };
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
  });
}
