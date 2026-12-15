import {
  type EngineCtx,
  forEachEngine,
  testConfig,
} from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { afterAll, beforeAll } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import type { PocketClaims } from "../identity/claims.js";
import { ensureOrg, recordLogin } from "../identity/login.js";
import { authMigrationsFor } from "../migrate-all.js";
import { makeTestDeps } from "./deps.js";
import { type MockIdp, type MockUser, startMockIdp } from "./mock-idp.js";

export type FakeClock = { now(): number; advance(ms: number): void };

export type ServerCtx = EngineCtx & {
  deps: ServerDeps;
  app: Hono<AppEnv>;
  clock: FakeClock;
  /** The running mock Pocket ID, when the suite asked for one. */
  idp: MockIdp;
};

/** Starts at the real time and moves only when told. */
export function fakeClock(start = Date.now()): FakeClock {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

/** A stand-in that forwards reads and writes to the value `set` gives it, and throws if used before then. */
function late<T extends object>(what: string): { value: T; set(v: T): void } {
  let target: T | undefined;
  const real = (): T => {
    if (target === undefined) {
      throw new Error(`${what} is ready in beforeAll; read it inside a test`);
    }
    return target;
  };
  const value = new Proxy({} as T, {
    // Bound, so a class with private fields (Hono) sees itself as `this`.
    get: (_, k) => {
      const v = Reflect.get(real(), k);
      return typeof v === "function" ? v.bind(real()) : v;
    },
    set: (_, k, v) => Reflect.set(real(), k, v),
    has: (_, k) => Reflect.has(real(), k),
    ownKeys: () => Reflect.ownKeys(real()),
    getOwnPropertyDescriptor: (_, k) => {
      const d = Reflect.getOwnPropertyDescriptor(real(), k);
      return d === undefined ? undefined : { ...d, configurable: true };
    },
  });
  return { value, set: (v) => (target = v) };
}

/**
 * `forEachEngine` with Better Auth's tables migrated and the org seeded, and
 * per engine a `deps` (on the fake clock) and the `app` built on it. With
 * `idp`, a mock Pocket ID serving those users runs first and `deps` signs in
 * through it, recording each login.
 * Every field can be destructured at registration and read from the first test.
 */
export function forEachServerEngine(
  name: string,
  body: (ctx: ServerCtx) => void,
  opts: { idp?: MockUser[] } = {},
): void {
  forEachEngine(
    name,
    (engine) => {
      const deps = late<ServerDeps>("ctx.deps");
      const app = late<Hono<AppEnv>>("ctx.app");
      const idp = late<MockIdp>("ctx.idp");
      const clock = fakeClock();
      let running: MockIdp | undefined;
      beforeAll(async () => {
        await ensureOrg(engine.db, engine.config.org);
        let ctx = { db: engine.db, config: engine.config };
        let onLogin: ((c: PocketClaims) => Promise<unknown>) | undefined;
        if (opts.idp) {
          running = await startMockIdp({ users: opts.idp });
          idp.set(running);
          const { config } = engine;
          ctx = {
            ...ctx,
            config: {
              ...config,
              pocketId: { ...config.pocketId, issuer: running.issuer },
            },
          };
          onLogin = (c) => recordLogin(deps.value, c);
        }
        const built = makeTestDeps(ctx, { now: clock.now }, { onLogin });
        deps.set(built);
        app.set(createApp(built));
      });
      afterAll(() => running?.close());
      body({
        db: engine.db,
        config: engine.config,
        deps: deps.value,
        app: app.value,
        clock,
        idp: idp.value,
      });
    },
    // The auth schema depends on config fields every engine shares.
    { before: authMigrationsFor(testConfig) },
  );
}

export { makeTestDeps, unreachablePocket } from "./deps.js";
export { FakeAutomationCluster } from "./fake-cluster.js";
export { type RequestInit, request } from "./http.js";
export { fakeBilling, fakeCpa } from "./models.js";
