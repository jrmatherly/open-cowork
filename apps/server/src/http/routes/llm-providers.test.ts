import { accepts } from "@open-cowork/contract";
import { beforeEach, expect, test, vi } from "vitest";
import { UpstreamUnavailable } from "../../models/errors.js";
import { OCW_DESKTOP_PROVIDER_ID } from "../../models/offered.js";
import { setDefaultBudget } from "../../models/plans.js";
import { buildModels } from "../../models/wiring.js";
import {
  createDesktopSessionRow,
  seedUser,
  U1,
  U2,
  U3,
  U4,
  U5,
} from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";
import { fakeBilling, fakeCpa } from "../../testing/models.js";
import { toErrorBody } from "../errors.js";
import { llmProvidersRoute } from "./llm-providers.js";

const U6 = "00000000-0000-4000-8000-000000000006";
const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};
const LIST = "/v1/llm-providers";

type Provider = {
  id: string;
  updatedAt: string;
  providerConfig: { options: { baseURL: string } };
  models: { id: string }[];
};
const read = async (res: Response) =>
  (await res.json()) as {
    llmProviders: Provider[];
    llmProvider: Provider & { apiKey: string };
  };
const CONNECT = `/v1/llm-providers/${OCW_DESKTOP_PROVIDER_ID}/connect`;

forEachServerEngine("v1 llm providers", ({ db, config, deps, app, clock }) => {
  let bearer = "";
  let cpa = fakeCpa();
  let billing = fakeBilling();
  const models = () => {
    if (deps.models === undefined) throw new Error("no models");
    return deps.models;
  };

  beforeEach(async () => {
    for (const t of [
      "app.llm_keys",
      "app.budgets",
      "app.model_prices",
      "app.users",
    ] as const)
      await db.kysely.deleteFrom(t).execute();
    await seedUser(db, U1);
    bearer = await createDesktopSessionRow(db, U1);
    cpa = fakeCpa();
    billing = fakeBilling();
    billing.prices = cpa.models.map((model_id) => ({
      model_id,
      input_per_1m: 1,
      output_per_1m: 2,
      source: "reference",
      in_models: true,
    }));
    deps.models = buildModels(deps, { cpa, billing });
    await setDefaultBudget({ ...deps, models: models() }, DEF, {
      kind: "system",
    });
  });

  const mirror = (model: string) =>
    db.kysely
      .insertInto("app.model_prices")
      .values({
        model,
        effective_from: new Date("2026-12-01T00:00:00Z"),
        input_per_mtok: "3",
        output_per_mtok: "15",
        source: "reference",
      })
      .execute();

  test("list parses with both MIT client parsers and names the desktop key", async () => {
    const res = await request(app, "GET", LIST, { bearer });
    expect(res.status).toBe(200);
    const body = await read(res);
    expect(accepts.llmProviders(body)).toBe(true);
    expect(body.llmProviders[0]?.id).toBe(OCW_DESKTOP_PROVIDER_ID);
    expect(body.llmProviders[0]?.providerConfig.options.baseURL).toBe(
      new URL("/llm/v1", config.publicUrl).href,
    );
    expect(
      body.llmProviders[0]?.models.map((m: { id: string }) => m.id),
    ).toEqual(cpa.models);
    expect(JSON.stringify(body)).not.toMatch(/ocw_k_/);
  });

  test("a workspace session lists none and mints no key", async () => {
    const ws = await createDesktopSessionRow(db, U1, "workspace");
    const res = await request(app, "GET", LIST, {
      bearer: ws,
      env: { wsOwner: U1 },
    });
    expect(res.status).toBe(200);
    const body = await read(res);
    expect(body).toEqual({ llmProviders: [] });
    expect(accepts.llmProviders(body)).toBe(true);
    expect(
      await db.kysely.selectFrom("app.llm_keys").selectAll().execute(),
    ).toEqual([]);
  });

  test("connect returns the caller's own key under llmProvider.apiKey", async () => {
    const list = await read(await request(app, "GET", LIST, { bearer }));
    const body = await read(await request(app, "GET", CONNECT, { bearer }));
    expect(accepts.llmProviderConnect(body, list.llmProviders[0])).toBe(true);
    expect(body.llmProvider.apiKey).toBe(
      await models().keys.getActiveKeyPlaintext(U1),
    );
  });

  test("updatedAt changes when the key is rotated", async () => {
    const before = (await read(await request(app, "GET", LIST, { bearer })))
      .llmProviders[0]?.updatedAt;
    clock.advance(1_000);
    await models().keys.rotate(U1, { kind: "user", userId: U2, isAdmin: true });
    const after = (await read(await request(app, "GET", LIST, { bearer })))
      .llmProviders[0]?.updatedAt;
    expect(after).not.toBe(before);
  });

  test("connect returns 503 when CPA is unreachable", async () => {
    cpa.fail = new UpstreamUnavailable();
    const res = await request(app, "GET", CONNECT, { bearer });
    expect(res.status).toBe(503);
    expect(await read(res)).toEqual({ error: "upstream_unavailable" });
  });

  test("connect answers 503 within its budget and leaves pushed_at null when CPA hangs", async () => {
    cpa.hang = true;
    const quick = llmProvidersRoute(deps, { budgetMs: 50 });
    quick.onError((e, c) => {
      const [status, body] = toErrorBody(e);
      return c.json(body, status);
    });
    const started = Date.now();
    const res = await request(quick, "GET", CONNECT, { bearer });
    expect(res.status).toBe(503);
    expect(await read(res)).toEqual({ error: "upstream_unavailable" });
    expect(Date.now() - started).toBeLessThan(2_000);
    // The budget also covers the key's insert, which carries on after the 503.
    const row = await vi.waitFor(
      () =>
        db.kysely
          .selectFrom("app.llm_keys")
          .select("pushed_at")
          .executeTakeFirstOrThrow(),
      { timeout: 10_000 },
    );
    expect(row.pushed_at).toBeNull();
  }, 15_000);

  test("list reads the catalog with the caller's own key", async () => {
    await request(app, "GET", LIST, { bearer });
    expect(cpa.modelKeys).toEqual([
      await models().keys.getActiveKeyPlaintext(U1),
    ]);
  });

  test("list serves the price mirror when the plugin is down", async () => {
    await models().keys.ensureKey(U1);
    await mirror("mirror-a");
    billing.fail = new UpstreamUnavailable();
    const res = await request(app, "GET", LIST, { bearer });
    expect(res.status).toBe(200);
    const body = await read(res);
    expect(accepts.llmProviders(body)).toBe(true);
    expect(
      body.llmProviders[0]?.models.map((m: { id: string }) => m.id),
    ).toEqual(["mirror-a"]);
  });

  test("list is 503 when no model is known", async () => {
    await models().keys.ensureKey(U1);
    billing.fail = new UpstreamUnavailable();
    const res = await request(app, "GET", LIST, { bearer });
    expect(res.status).toBe(503);
    expect(await read(res)).toEqual({ error: "upstream_unavailable" });
  });

  test("list omits lpr_ocw_llms for a user blocked by the seat gate", async () => {
    for (const u of [U2, U3, U4, U5, U6]) {
      await seedUser(db, u);
      await models().keys.ensureKey(u);
    }
    const res = await request(app, "GET", LIST, { bearer });
    expect(res.status).toBe(200);
    expect(await read(res)).toEqual({ llmProviders: [] });
    const connect = await request(app, "GET", CONNECT, { bearer });
    expect(connect.status).toBe(403);
    expect(await connect.json()).toEqual({ error: "seat_limit_pending_d7" });
  });

  test("without a default budget the list omits lpr_ocw_llms and connect is 503 budget_not_configured", async () => {
    await db.kysely.deleteFrom("app.budgets").execute();
    expect(await read(await request(app, "GET", LIST, { bearer }))).toEqual({
      llmProviders: [],
    });
    const res = await request(app, "GET", CONNECT, { bearer });
    expect(res.status).toBe(503);
    expect(await read(res)).toEqual({ error: "budget_not_configured" });
  });

  test("without config.cpa the list is empty and connect is 503 models_not_configured", async () => {
    deps.models = undefined;
    const list = await request(app, "GET", LIST, { bearer });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ llmProviders: [] });
    const res = await request(app, "GET", CONNECT, { bearer });
    expect(res.status).toBe(503);
    expect(await read(res)).toEqual({ error: "models_not_configured" });
  });

  test("unknown provider id is 404 not_found", async () => {
    const res = await request(
      app,
      "GET",
      "/v1/llm-providers/lpr_other/connect",
      { bearer },
    );
    expect(res.status).toBe(404);
    expect(await read(res)).toEqual({ error: "not_found" });
  });

  test("unauthenticated is 401", async () => {
    for (const path of [LIST, CONNECT]) {
      const res = await request(app, "GET", path);
      expect(res.status).toBe(401);
      expect(await read(res)).toEqual({
        error: "unauthorized",
        message: "Sign in first",
      });
    }
  });
});
