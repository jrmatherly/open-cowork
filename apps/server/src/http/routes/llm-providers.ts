import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import {
  BudgetNotConfigured,
  SeatLimitError,
  UpstreamUnavailable,
} from "../../models/errors.js";
import {
  OCW_DESKTOP_PROVIDER_ID,
  OCW_LLM_PUBLIC_PATH,
  OCW_PROVIDER_ID,
} from "../../models/offered.js";
import { HttpError } from "../errors.js";
import { type Principal, requireUser } from "../principal.js";

/** The desktop connects every listed provider with an 8 s timeout; answer well inside it. */
const BUDGET_MS = 6_000;

type Models = NonNullable<ServerDeps["models"]>;

/**
 * Rejects with `UpstreamUnavailable` once `ms` pass. The work goes on; each CPA
 * call has its own 2 s limit, and a key left with `pushed_at` null is finished
 * by the reconciler.
 */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UpstreamUnavailable()), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Creates the caller's key if needed, then builds the provider the desktop syncs, with the key. */
async function provider(deps: ServerDeps, models: Models, userId: string) {
  await models.keys.ensureKey(userId);
  const key = await models.keys.getActiveKeyPlaintext(userId);
  if (key === null) throw new UpstreamUnavailable();
  const ids = await models.offeredModels(key);
  const row = await deps.db.kysely
    .selectFrom("app.llm_keys")
    .select("created_at")
    .where("user_id", "=", userId)
    .where("status", "=", "active")
    .executeTakeFirst();
  // Revoked between the two reads.
  if (row === undefined) throw new UpstreamUnavailable();
  return {
    key,
    body: {
      id: OCW_DESKTOP_PROVIDER_ID,
      providerId: OCW_PROVIDER_ID,
      name: "Open CoWork",
      source: "custom",
      // A rotation makes a new row, so the desktop sees the provider changed.
      updatedAt: new Date(row.created_at).toISOString(),
      providerConfig: {
        npm: "@ai-sdk/openai-compatible",
        env: ["OCW_LLMS_API_KEY"],
        options: {
          baseURL: new URL(OCW_LLM_PUBLIC_PATH, deps.config.publicUrl).href,
        },
      },
      models: ids.map((id) => ({ id, name: id, config: { tool_call: true } })),
    },
  };
}

/** The MIT desktop's org LLM providers: one provider, `lpr_ocw_llms`, keyed per user. */
export function llmProvidersRoute(
  deps: ServerDeps,
  o: { budgetMs?: number } = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const user = requireUser(deps);
  const budget = o.budgetMs ?? BUDGET_MS;

  app.get("/v1/llm-providers", user, async (c) => {
    const p = c.var.principal as Principal;
    const { models } = deps;
    if (models === undefined) return c.json({ llmProviders: [] });
    try {
      const { body } = await within(budget, provider(deps, models, p.userId));
      return c.json({ llmProviders: [body] });
    } catch (e) {
      // A user who may not have a key yet sees no provider rather than an error.
      if (e instanceof SeatLimitError || e instanceof BudgetNotConfigured)
        return c.json({ llmProviders: [] });
      throw e;
    }
  });

  app.get("/v1/llm-providers/:id/connect", user, async (c) => {
    if (c.req.param("id") !== OCW_DESKTOP_PROVIDER_ID)
      throw new HttpError(404, "not_found");
    const { models } = deps;
    if (models === undefined) throw new HttpError(503, "models_not_configured");
    const p = c.var.principal as Principal;
    const { key, body } = await within(
      budget,
      provider(deps, models, p.userId),
    );
    return c.json({ llmProvider: { ...body, apiKey: key } });
  });

  return app;
}
