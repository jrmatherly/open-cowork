import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { columnTypes, forEachEngine, insert } from "../testing/index.js";

forEachEngine("schema 0009 models and budgets", ({ db }) => {
  const user = async () => {
    const id = `sub-${randomUUID()}`;
    await insert(db, "app.users", { id, email: `${id}@cowork.test` });
    return id;
  };
  const event = (extra: Record<string, unknown> = {}) => ({
    ts: new Date(),
    model: "m",
    provider: "cpa",
    request_id: "r1",
    ...extra,
  });

  test("new_columns_and_types", async () => {
    expect(await columnTypes(db, "app", "llm_keys")).toMatchObject({
      caller_scope: "text",
    });
    expect(await columnTypes(db, "app", "budgets")).toMatchObject({
      kb_plan_id: "text",
      weekly_reset: "text",
    });
    expect(await columnTypes(db, "app", "model_prices")).toMatchObject({
      source: "text",
    });
    expect(await columnTypes(db, "app", "usage_events")).toMatchObject({
      reasoning_tok: "bigint",
      execution_id: "text",
      failed: "boolean",
    });
    expect(await columnTypes(db, "app", "usage_daily")).toMatchObject({
      unpriced_requests: "integer",
    });
  });

  test("request_id_repeats_and_execution_id_is_unique", async () => {
    await insert(db, "app.usage_events", event({ execution_id: "e1" }));
    await insert(db, "app.usage_events", event({ execution_id: "e2" }));
    await expect(
      insert(db, "app.usage_events", event({ execution_id: "e2" })),
    ).rejects.toThrow();
  });

  test("cost_usd_is_nullable_without_default", async () => {
    await insert(
      db,
      "app.usage_events",
      event({ execution_id: `e-${randomUUID()}`, cost_usd: null }),
    );
    const u = await user();
    await insert(db, "app.usage_daily", {
      day: "2026-12-08",
      user_id: u,
      model: "m",
      cost_usd: null,
    });
    const r = await db.kysely
      .selectFrom("app.usage_daily")
      .select(["cost_usd", "unpriced_requests"])
      .where("user_id", "=", u)
      .executeTakeFirstOrThrow();
    expect(r).toEqual({ cost_usd: null, unpriced_requests: 0 });
  });

  test("caller_scope_is_unique", async () => {
    const key = (u: string) => ({
      user_id: u,
      prefix: "ocw_k_abcd",
      sha256: randomBytes(32),
      ciphertext: randomBytes(40),
      nonce: randomBytes(12),
      key_id: "k1",
      caller_scope: "scope-1",
    });
    await insert(db, "app.llm_keys", key(await user()));
    await expect(
      insert(db, "app.llm_keys", key(await user())),
    ).rejects.toThrow();
  });
});
