import { EventEmitter, once } from "node:events";
import type { Db } from "@open-cowork/core";
import { forEachPostgresPair, testConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test, vi } from "vitest";
import {
  lastAuditOf,
  seedUser,
  U1,
  U2,
  U3,
  U4,
  U5,
} from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { fakeBilling, fakeCpa } from "../testing/models.js";
import { UpstreamUnavailable } from "./errors.js";
import type { KeyRow } from "./key-billing-client.js";
import { callerScope } from "./key-material.js";
import {
  keyLabel,
  LlmKeyService,
  lookupModelKey,
  PUSH_LIMIT,
  SeatGate,
} from "./llm-keys.js";

const U6 = "00000000-0000-4000-8000-000000000006";
const ADMIN = { kind: "user" as const, userId: U2, isAdmin: true };

async function seedDefaults(db: Db, planId = "plan-default", concurrency = 3) {
  for (const period of ["week", "day"] as const) {
    await db.kysely
      .insertInto("app.budgets")
      .values({
        scope: "org",
        subject: testConfig.org.id,
        period,
        limit_usd: period === "week" ? "75" : "30",
        concurrency: period === "week" ? concurrency : null,
        kb_plan_id: planId,
        weekly_reset: period === "week" ? "Wed 13:00" : null,
      })
      .execute();
  }
}

function service(
  db: Db,
  o: { d7Decision?: string | null; userKeyRoute?: string | null } = {},
) {
  const cpa = fakeCpa();
  const billing = fakeBilling();
  const events = new EventEmitter();
  const lines: string[] = [];
  const svc = new LlmKeyService({
    db,
    keyring: testConfig.keyring,
    cpa,
    billing,
    seatGate: new SeatGate(),
    events,
    log: (l) => lines.push(l),
    now: Date.now,
    d7Decision: o.d7Decision ?? null,
    userKeyRoute: o.userKeyRoute ?? null,
    serviceKeyRoute: null,
  });
  return { svc, cpa, billing, events, lines };
}

forEachServerEngine("llm key lifecycle", ({ db }) => {
  async function setup(
    o: {
      defaults?: null;
      d7Decision?: string | null;
      userKeyRoute?: string | null;
    } = {},
  ) {
    for (const t of ["app.llm_keys", "app.budgets"] as const)
      await db.kysely.deleteFrom(t).execute();
    await db.kysely.deleteFrom("app.users").execute();
    for (const u of [U1, U2, U3, U4, U5]) await seedUser(db, u);
    if (o.defaults !== null) await seedDefaults(db);
    return { db, ...service(db, o) };
  }
  const liveRows = () =>
    db.kysely
      .selectFrom("app.llm_keys")
      .selectAll()
      .where("status", "<>", "revoked")
      .execute();

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.llm_keys").execute();
  });

  test("ensureKey creates once, stores no plaintext, binds plan and concurrency 3", async () => {
    const { svc, cpa, billing, events } = await setup();
    const changed: unknown[] = [];
    events.on("key-changed", (p) => changed.push(p));
    const a = await svc.ensureKey(U1);
    const b = await svc.ensureKey(U1);
    expect(changed).toEqual([{ userId: U1, reason: "created" }]);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.llmKeyId).toBe(a.llmKeyId);
    const row = await db.kysely
      .selectFrom("app.llm_keys")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(Buffer.from(row.ciphertext).includes(Buffer.from("ocw_k_"))).toBe(
      false,
    );
    expect(row.pushed_at).not.toBeNull();
    expect(row.prefix).toMatch(/^ocw_k_.{4}$/);
    expect(cpa.keys).toHaveLength(1);
    expect(row.caller_scope).toBe(callerScope(cpa.keys[0] ?? ""));
    expect(billing.bindings[row.caller_scope ?? ""]).toEqual({
      planId: "plan-default",
      concurrency: 3,
    });
    expect(billing.synced.at(-1)).toEqual(cpa.keys);
    expect((await lastAuditOf(db, "model_key.created"))?.targetId).toBe(row.id);
  });

  test("no key is created while the default budget is unset", async () => {
    const { svc, cpa } = await setup({ defaults: null });
    await expect(svc.ensureKey(U1)).rejects.toMatchObject({
      status: 503,
      code: "budget_not_configured",
    });
    expect(
      await db.kysely.selectFrom("app.llm_keys").selectAll().execute(),
    ).toHaveLength(0);
    expect(cpa.keys).toHaveLength(0);
  });

  test("rotate is rejected for non-admin callers", async () => {
    const { svc } = await setup();
    await svc.ensureKey(U1);
    await expect(
      svc.rotate(U1, { kind: "user", userId: U1, isAdmin: false }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  test("rotate keeps one live row, swaps the CPA key and emits key-changed", async () => {
    const { svc, cpa, billing, events } = await setup();
    await svc.ensureKey(U1);
    const before = [...cpa.keys];
    const oldScope = callerScope(before[0] ?? "");
    const seen = once(events, "key-changed");
    await svc.rotate(U1, ADMIN);
    expect(await liveRows()).toHaveLength(1);
    expect(cpa.keys).toHaveLength(1);
    expect(cpa.keys[0]).not.toBe(before[0]);
    expect(billing.unbound).toContain(oldScope);
    expect((await seen)[0]).toEqual({ userId: U1, reason: "rotated" });
    expect((await lastAuditOf(db, "model_key.rotate"))?.actorSub).toBe(U2);
  });

  test("a failed push during rotate still removes the old key from CPA", async () => {
    const { svc, cpa, billing, events } = await setup();
    await svc.ensureKey(U1);
    const oldKey = cpa.keys[0] ?? "";
    expect(oldKey).toMatch(/^ocw_k_/);
    const changed: unknown[] = [];
    events.on("key-changed", (p) => changed.push(p));
    cpa.addKeys = async () => {
      throw new UpstreamUnavailable();
    };
    await expect(svc.rotate(U1, ADMIN)).rejects.toMatchObject({ status: 503 });
    expect(cpa.keys).not.toContain(oldKey);
    expect(billing.unbound).toContain(callerScope(oldKey));
    expect(changed).toEqual([]);
  });

  test("ensureKey that lands a late rotated key emits rotated", async () => {
    const { svc, cpa, events } = await setup();
    await svc.ensureKey(U1);
    const add = cpa.addKeys.bind(cpa);
    cpa.addKeys = async () => {
      throw new UpstreamUnavailable();
    };
    await expect(svc.rotate(U1, ADMIN)).rejects.toMatchObject({ status: 503 });
    cpa.addKeys = add;
    const changed: unknown[] = [];
    events.on("key-changed", (p) => changed.push(p));
    expect((await svc.ensureKey(U1)).created).toBe(false);
    expect(changed).toEqual([{ userId: U1, reason: "rotated" }]);
    await svc.ensureKey(U1);
    expect(changed).toHaveLength(1);
  });

  test("a minted key is labelled with its owner", async () => {
    const { svc, cpa, billing } = await setup();
    const owner = keyLabel({ id: U1, email: `${U1}@x.test` });
    await svc.ensureKey(U1);
    expect(billing.labels[callerScope(cpa.keys[0] ?? "")]).toBe(owner);
    await svc.rotate(U1, ADMIN);
    expect(billing.labels[callerScope(cpa.keys[0] ?? "")]).toBe(owner);
  });

  test("a failed label does not fail the push", async () => {
    const { svc, cpa, billing, lines } = await setup();
    billing.setLabel = async () => {
      throw new UpstreamUnavailable();
    };
    await svc.ensureKey(U1);
    const row = (await liveRows())[0];
    expect(row?.pushed_at).not.toBeNull();
    expect(cpa.keys).toHaveLength(1);
    expect(billing.bindings[row?.caller_scope ?? ""]?.planId).toBe(
      "plan-default",
    );
    expect(lines).toContain("warn: key label failed");
    expect(lines.some((l) => l.includes("@"))).toBe(false);
  });

  test("revoke removes the key from CPA and marks the row revoked", async () => {
    const { svc, cpa, billing, events } = await setup();
    await svc.ensureKey(U1);
    const scope = callerScope(cpa.keys[0] ?? "");
    const seen = once(events, "key-changed");
    await svc.revoke(U1, ADMIN);
    const row = await db.kysely
      .selectFrom("app.llm_keys")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("revoked");
    expect(row.revoked_at).not.toBeNull();
    expect(cpa.keys).toHaveLength(0);
    expect(billing.unbound).toContain(scope);
    expect((await seen)[0]).toEqual({ userId: U1, reason: "revoked" });
  });

  test("revoke keeps the plugin scope bound while CPA removal fails", async () => {
    const { svc, cpa, billing } = await setup();
    await svc.ensureKey(U1);
    const scope = callerScope(cpa.keys[0] ?? "");
    cpa.fail = new UpstreamUnavailable();
    await svc.revoke(U1, ADMIN);
    expect(billing.unbound).not.toContain(scope);
  });

  test("revoke ends a key it cannot open", async () => {
    const { svc, events, lines } = await setup();
    await svc.ensureKey(U1);
    await db.kysely
      .updateTable("app.llm_keys")
      .set({ key_id: "k99" })
      .execute();
    const changed: unknown[] = [];
    events.on("key-changed", (p) => changed.push(p));
    await svc.revoke(U1, ADMIN);
    expect(await liveRows()).toEqual([]);
    expect(
      lines.filter((l) =>
        l.startsWith("warn: model key removal left CPA behind"),
      ),
    ).toHaveLength(1);
    expect(changed).toEqual([{ userId: U1, reason: "revoked" }]);
  });

  test("rotate replaces a key it cannot open", async () => {
    const { svc, lines } = await setup();
    const { llmKeyId: old } = await svc.ensureKey(U1);
    await db.kysely
      .updateTable("app.llm_keys")
      .set({ key_id: "k99" })
      .execute();
    const { llmKeyId } = await svc.rotate(U1, ADMIN);
    expect(llmKeyId).not.toBe(old);
    expect(await liveRows()).toMatchObject([
      { id: llmKeyId, pushed_at: expect.any(Date) },
    ]);
    expect(
      await db.kysely
        .selectFrom("app.llm_keys")
        .select("status")
        .where("id", "=", old)
        .executeTakeFirst(),
    ).toEqual({ status: "revoked" });
    expect(
      lines.filter((l) =>
        l.startsWith("warn: model key removal left CPA behind"),
      ),
    ).toHaveLength(1);
  });

  test("a CPA failure leaves pushed_at null and the key row in place", async () => {
    const { svc, cpa } = await setup();
    cpa.fail = new UpstreamUnavailable();
    await expect(svc.ensureKey(U1)).rejects.toMatchObject({
      status: 503,
      code: "upstream_unavailable",
    });
    const rows = await liveRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.pushed_at).toBeNull();
    cpa.fail = undefined;
    expect((await svc.ensureKey(U1)).created).toBe(false);
    expect((await liveRows())[0]?.pushed_at).not.toBeNull();
  });

  test("a failed plan bind takes the key back out of CPA", async () => {
    const { svc, cpa, billing } = await setup();
    billing.fail = new UpstreamUnavailable();
    await expect(svc.ensureKey(U1)).rejects.toMatchObject({ status: 503 });
    expect(cpa.keys).toEqual([]);
    expect((await liveRows())[0]?.pushed_at).toBeNull();
    billing.fail = undefined;
    await svc.ensureKey(U1);
    expect(cpa.keys).toHaveLength(1);
    expect((await liveRows())[0]?.pushed_at).not.toBeNull();
  });

  test("with no user key route a push makes no routes call", async () => {
    const { svc, billing } = await setup();
    await svc.ensureKey(U1);
    expect(billing.routed).toEqual([]);
  });

  test("a pushed key's scope is bound to the user key route", async () => {
    const { svc, billing } = await setup({ userKeyRoute: "r-api" });
    await svc.ensureKey(U1);
    const scope = (await liveRows())[0]?.caller_scope ?? "";
    expect(billing.routed).toEqual([{ scope, routeId: "r-api" }]);
  });

  test("a failed route bind takes the key back out of CPA", async () => {
    const { svc, cpa, billing } = await setup({ userKeyRoute: "r-api" });
    const bindRoute = billing.bindRoute;
    billing.bindRoute = async () => {
      throw new UpstreamUnavailable();
    };
    await expect(svc.ensureKey(U1)).rejects.toMatchObject({ status: 503 });
    expect(cpa.keys).toEqual([]);
    expect((await liveRows())[0]?.pushed_at).toBeNull();
    billing.bindRoute = bindRoute;
    await svc.ensureKey(U1);
    expect(cpa.keys).toHaveLength(1);
    expect((await liveRows())[0]?.pushed_at).not.toBeNull();
  });

  test("a second push of the same key cannot take the live key back out", async () => {
    const { svc, cpa, billing } = await setup();
    cpa.fail = new UpstreamUnavailable();
    await expect(svc.ensureKey(U1)).rejects.toThrow();
    cpa.fail = undefined;
    const id = (await liveRows())[0]?.id ?? "";
    const bind = billing.bindPlan.bind(billing);
    let binds = 0;
    billing.bindPlan = async (scope, planId) => {
      binds += 1;
      if (binds > 1) throw new UpstreamUnavailable();
      return bind(scope, planId);
    };
    await Promise.allSettled([
      svc.finishPush(id, "created"),
      svc.finishPush(id, "created"),
    ]);
    expect(cpa.keys).toContain(await svc.getActiveKeyPlaintext(U1));
    expect((await liveRows())[0]?.pushed_at).not.toBeNull();
  });

  test("seat gate blocks the 6th user without a D7 record", async () => {
    const { svc } = await setup({ d7Decision: null });
    await seedUser(db, U6);
    for (const u of [U1, U2, U3, U4, U5]) await svc.ensureKey(u);
    await expect(svc.ensureKey(U6)).rejects.toMatchObject({
      status: 403,
      code: "seat_limit_pending_d7",
    });
    await expect(svc.ensureKey(U1)).resolves.toMatchObject({ created: false });
  });

  test("seat gate admits the 6th user once d7Decision is set", async () => {
    const { svc } = await setup({ d7Decision: "decisions/x.md" });
    await seedUser(db, U6);
    for (const u of [U1, U2, U3, U4, U5]) await svc.ensureKey(u);
    await expect(svc.ensureKey(U6)).resolves.toMatchObject({ created: true });
  });

  test("lookupModelKey finds active and revoked keys and rejects malformed ones", async () => {
    const { svc, cpa } = await setup();
    const { llmKeyId } = await svc.ensureKey(U1);
    const key = cpa.keys[0] ?? "";
    expect(await lookupModelKey(db, key)).toEqual({
      userId: U1,
      llmKeyId,
      status: "active",
    });
    await svc.revoke(U1, ADMIN);
    expect(await lookupModelKey(db, key)).toEqual({
      userId: U1,
      llmKeyId,
      status: "revoked",
    });
    expect(await lookupModelKey(db, "ocw_k_short")).toBeNull();
    expect(await lookupModelKey(db, "svc-main")).toBeNull();
    expect(await lookupModelKey(db, `ocw_k_${"a".repeat(43)}`)).toBeNull();
  });

  test("ensureKey for a user with a pushed key takes no lock and calls no port", async () => {
    const { svc, cpa, billing } = await setup();
    await svc.ensureKey(U1);
    const calls = cpa.calls + billing.calls;
    let transactions = 0;
    const counted: Db = {
      ...db,
      kysely: new Proxy(db.kysely, {
        get(target, k) {
          if (k === "transaction") transactions += 1;
          const v = Reflect.get(target, k);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    };
    const fast = new LlmKeyService({ ...svc.options, db: counted });
    expect((await fast.ensureKey(U1)).created).toBe(false);
    expect(transactions).toBe(0);
    expect(cpa.calls + billing.calls).toBe(calls);
  });

  test("anyLiveKeyPlaintext returns a pushed active key or null", async () => {
    const { svc, cpa } = await setup();
    expect(await svc.anyLiveKeyPlaintext()).toBeNull();
    await svc.ensureKey(U1);
    expect(await svc.anyLiveKeyPlaintext()).toBe(cpa.keys[0]);
    expect(await svc.getActiveKeyPlaintext(U1)).toBe(cpa.keys[0]);
    expect(await svc.getActiveKeyPlaintext(U2)).toBeNull();
    await svc.revoke(U1, ADMIN);
    expect(await svc.anyLiveKeyPlaintext()).toBeNull();
  });

  test("audit: a system revoke is actorKind system with no actorSub", async () => {
    const { svc } = await setup();
    await svc.ensureKey(U1);
    await svc.revoke(U1, { kind: "system" });
    const audit = await lastAuditOf(db, "model_key.revoke");
    expect(audit).toMatchObject({ actorSub: null, actorKind: "system" });
  });
});

test("keyLabel is the email, or the user id when the email is over 64 characters", () => {
  expect(keyLabel({ id: U1, email: "ann@example.test" })).toBe(
    "ann@example.test",
  );
  const long = `${"a".repeat(52)}@example.test`;
  expect(long).toHaveLength(65);
  expect(keyLabel({ id: U1, email: long })).toBe(U1);
  expect(keyLabel({ id: U1, email: long.slice(1) })).toBe(long.slice(1));
  expect(keyLabel({ id: U1, email: " ann@example.test " })).toBe(
    "ann@example.test",
  );
  expect(keyLabel({ id: U1, email: "  " })).toBe(U1);
});

/** Holds every `addKeys` until `release`; `count` is the calls that reached it. */
function holdAdds(cpa: ReturnType<typeof fakeCpa>) {
  let count = 0;
  const gate = Promise.withResolvers<void>();
  const add = cpa.addKeys.bind(cpa);
  cpa.addKeys = async (keys) => {
    count += 1;
    await gate.promise;
    return add(keys);
  };
  return { count: () => count, release: () => gate.resolve() };
}

forEachPostgresPair("llm key lifecycle on PostgreSQL", ({ a, b }) => {
  test("cap: first keys past the cap wait for a slot and then land", async () => {
    const users = [U1, U2, U3, U4, U5].slice(0, PUSH_LIMIT + 1);
    for (const u of users) await seedUser(a, u);
    await seedDefaults(a);
    const { svc, cpa } = service(a);
    const hold = holdAdds(cpa);
    const calls = users.map((u) => svc.ensureKey(u));
    try {
      await vi.waitFor(
        () => expect(hold.count()).toBeGreaterThanOrEqual(PUSH_LIMIT),
        { timeout: 10_000 },
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(hold.count()).toBe(PUSH_LIMIT);
    } finally {
      hold.release();
    }
    await Promise.all(calls);
    const rows = await a.kysely
      .selectFrom("app.llm_keys")
      .select("pushed_at")
      .where("status", "=", "active")
      .execute();
    expect(rows).toHaveLength(PUSH_LIMIT + 1);
    expect(rows.every((r) => r.pushed_at !== null)).toBe(true);
  }, 30_000);

  test("cap: a push that fails frees its slot for a queued key", async () => {
    const users = [U1, U2, U3, U4, U5].slice(0, PUSH_LIMIT + 1);
    for (const u of users) await seedUser(a, u);
    await seedDefaults(a);
    const { svc, cpa } = service(a);
    const hold = holdAdds(cpa);
    const held = cpa.addKeys;
    const failGate = Promise.withResolvers<void>();
    let first = true;
    cpa.addKeys = async (keys) => {
      if (!first) return held(keys);
      first = false;
      await failGate.promise;
      throw new UpstreamUnavailable();
    };
    const settled = Promise.allSettled(users.map((u) => svc.ensureKey(u)));
    try {
      // The failing push never reaches hold, so hold sees the other cap-1 pushes.
      await vi.waitFor(() => expect(hold.count()).toBe(PUSH_LIMIT - 1), {
        timeout: 10_000,
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(hold.count()).toBe(PUSH_LIMIT - 1);
      failGate.resolve();
      await vi.waitFor(() => expect(hold.count()).toBe(PUSH_LIMIT), {
        timeout: 5_000,
      });
    } finally {
      failGate.resolve();
      hold.release();
    }
    const results = await settled;
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const rows = await a.kysely
      .selectFrom("app.llm_keys")
      .select("pushed_at")
      .where("status", "=", "active")
      .execute();
    expect(rows.filter((r) => r.pushed_at !== null)).toHaveLength(PUSH_LIMIT);
  }, 30_000);

  test("cap: rotate pushes even when the cap is full", async () => {
    const users = [U1, U3, U4, U5].slice(0, PUSH_LIMIT);
    for (const u of [...users, U6]) await seedUser(a, u);
    await seedDefaults(a);
    const { svc, cpa } = service(a);
    await svc.ensureKey(U6);
    const hold = holdAdds(cpa);
    const held = users.map((u) => svc.ensureKey(u));
    let rotation: Promise<{ llmKeyId: string }> | undefined;
    try {
      await vi.waitFor(() => expect(hold.count()).toBe(PUSH_LIMIT), {
        timeout: 10_000,
      });
      rotation = svc.rotate(U6, ADMIN);
      await vi.waitFor(() => expect(hold.count()).toBe(PUSH_LIMIT + 1), {
        timeout: 5_000,
      });
    } finally {
      hold.release();
    }
    await Promise.all(held);
    if (rotation === undefined) throw new Error("rotate never started");
    const { llmKeyId } = await rotation;
    const fresh = await a.kysely
      .selectFrom("app.llm_keys")
      .select("pushed_at")
      .where("id", "=", llmKeyId)
      .executeTakeFirstOrThrow();
    expect(fresh.pushed_at).not.toBeNull();
  }, 30_000);

  test("concurrent ensureKey creates one key", async () => {
    await seedUser(a, U1);
    await seedDefaults(a);
    const [x, y] = await Promise.all([
      service(a).svc.ensureKey(U1),
      service(b).svc.ensureKey(U1),
    ]);
    expect(x.llmKeyId).toBe(y.llmKeyId);
    expect(
      await a.kysely.selectFrom("app.llm_keys").selectAll().execute(),
    ).toHaveLength(1);
  }, 30_000);

  test("concurrent first keys for two users cannot both pass the seat gate at 4", async () => {
    for (const u of [U1, U2, U3, U4, U5, U6]) await seedUser(a, u);
    await seedDefaults(a);
    const sa = service(a).svc;
    for (const u of [U1, U2, U3, U4]) await sa.ensureKey(u);
    const results = await Promise.allSettled([
      sa.ensureKey(U5),
      service(b).svc.ensureKey(U6),
    ]);
    const refused = results.filter(
      (r) =>
        r.status === "rejected" &&
        (r.reason as { code?: string }).code === "seat_limit_pending_d7",
    );
    expect(refused).toHaveLength(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  }, 30_000);

  test("rotate whose key another push holds does not emit", async () => {
    await seedUser(a, U1);
    await seedDefaults(a);
    const first = service(a);
    await first.svc.ensureKey(U1);
    // Holds rotate between its commit and its own push, so the other push can take the new key's lock first.
    let armed = false;
    const atPush = Promise.withResolvers<void>();
    const pushOpen = Promise.withResolvers<void>();
    const gated: Db = {
      ...a,
      kysely: new Proxy(a.kysely, {
        get(target, k) {
          if (k === "transaction" && armed)
            return () => ({
              execute: async (fn: never) => {
                atPush.resolve();
                await pushOpen.promise;
                return target.transaction().execute(fn);
              },
            });
          const v = Reflect.get(target, k);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    };
    const rotated: unknown[] = [];
    first.events.on("key-changed", (p) => rotated.push(p));
    const rotator = new LlmKeyService({
      ...first.svc.options,
      db: gated,
      log: (l) => {
        if (l.includes("model_key.rotate")) armed = true;
      },
    });
    const other = service(b);
    const landed: unknown[] = [];
    other.events.on("key-changed", (p) => landed.push(p));
    const adding = Promise.withResolvers<void>();
    const addReleased = Promise.withResolvers<void>();
    const add = other.cpa.addKeys.bind(other.cpa);
    other.cpa.addKeys = async (keys) => {
      adding.resolve();
      await addReleased.promise;
      return add(keys);
    };

    const rotation = rotator.rotate(U1, ADMIN);
    await atPush.promise;
    const ensure = other.svc.ensureKey(U1);
    await adding.promise;
    pushOpen.resolve();
    await rotation;
    addReleased.resolve();
    expect((await ensure).created).toBe(false);
    expect(rotated).toEqual([]);
    expect(landed).toEqual([{ userId: U1, reason: "rotated" }]);
    const live = await a.kysely
      .selectFrom("app.llm_keys")
      .select("pushed_at")
      .where("status", "=", "active")
      .executeTakeFirstOrThrow();
    expect(live.pushed_at).not.toBeNull();
  }, 30_000);
});

function exhaustedRow(scope: string): KeyRow {
  const dim = (limit: number, used: number) => ({
    metric: "amount" as const,
    limit,
    used,
    remaining: Math.max(0, limit - used),
    used_percent: (used / limit) * 100,
    blocked: used >= limit,
  });
  return {
    scope,
    in_config: true,
    plan_id: "plan-1",
    concurrency_limit: 3,
    current_concurrency: 0,
    blocked: true,
    unlimited: false,
    windows: [
      {
        id: "plan-1-d",
        name: "daily",
        period_seconds: 86400,
        started: true,
        blocked: true,
        start_at: "2026-12-19T13:00:00Z",
        end_at: "2026-12-20T13:00:00Z",
        dimensions: [dim(30, 30)],
      },
      {
        id: "plan-1-w",
        name: "weekly",
        period_seconds: 604800,
        started: true,
        blocked: false,
        start_at: "2026-12-16T13:00:00Z",
        end_at: "2026-12-23T13:00:00Z",
        dimensions: [dim(75, 30)],
      },
    ],
  };
}

test("fake resetKeys zeroes the named key only and keeps its window ends", async () => {
  const billing = fakeBilling();
  billing.keyRows = [exhaustedRow("s1"), exhaustedRow("s2")];
  await billing.resetKeys(["s1"]);
  expect(billing.resets).toEqual([["s1"]]);
  const [s1, s2] = await billing.listKeys();
  expect(s1?.blocked).toBe(false);
  expect(
    s1?.windows.map((w) => [w.blocked, w.started, w.start_at, w.end_at]),
  ).toEqual([
    [false, true, "2026-12-19T13:00:00Z", "2026-12-20T13:00:00Z"],
    [false, true, "2026-12-16T13:00:00Z", "2026-12-23T13:00:00Z"],
  ]);
  expect(s1?.windows.flatMap((w) => w.dimensions)).toEqual([
    {
      metric: "amount",
      limit: 30,
      used: 0,
      remaining: 30,
      used_percent: 0,
      blocked: false,
    },
    {
      metric: "amount",
      limit: 75,
      used: 0,
      remaining: 75,
      used_percent: 0,
      blocked: false,
    },
  ]);
  expect(s2).toEqual(exhaustedRow("s2"));
});

test("fake resetKeys fails on fail, failReset or an unknown key without resetting", async () => {
  const billing = fakeBilling();
  billing.keyRows = [exhaustedRow("s1")];
  billing.failReset = new UpstreamUnavailable();
  await expect(billing.resetKeys(["s1"])).rejects.toBe(billing.failReset);
  expect(await billing.listKeys()).toEqual([exhaustedRow("s1")]);
  billing.failReset = undefined;
  await expect(billing.resetKeys(["s1", "gone"])).rejects.toBeInstanceOf(
    UpstreamUnavailable,
  );
  expect(await billing.listKeys()).toEqual([exhaustedRow("s1")]);
  billing.fail = new UpstreamUnavailable();
  await expect(billing.resetKeys(["s1"])).rejects.toBe(billing.fail);
  expect(billing.resets).toEqual([]);
});

test("fake resetKeys refuses an empty list without a call", async () => {
  const billing = fakeBilling();
  await expect(billing.resetKeys([])).rejects.toThrow(
    "resetKeys needs a scope",
  );
  expect(billing.calls).toBe(0);
  expect(billing.resets).toEqual([]);
});

test("fake resetKeys refuses a deleted key and a key with no plan", async () => {
  const billing = fakeBilling();
  billing.keyRows = [
    { ...exhaustedRow("s1"), deleted_at: "2026-12-19T00:00:00Z" },
  ];
  await expect(billing.resetKeys(["s1"])).rejects.toBeInstanceOf(
    UpstreamUnavailable,
  );
  billing.keyRows = null;
  await billing.bindRoute("svc", "r1");
  await expect(billing.resetKeys(["svc"])).rejects.toBeInstanceOf(
    UpstreamUnavailable,
  );
  expect(billing.resets).toEqual([]);
});

test("fake lateReset applies the reset then throws", async () => {
  const billing = fakeBilling();
  billing.keyRows = [exhaustedRow("s1")];
  billing.lateReset = new UpstreamUnavailable();
  await expect(billing.resetKeys(["s1"])).rejects.toBe(billing.lateReset);
  expect(billing.resets).toEqual([["s1"]]);
  const [s1] = await billing.listKeys();
  expect(s1?.windows.flatMap((w) => w.dimensions.map((d) => d.used))).toEqual([
    0, 0,
  ]);
});
