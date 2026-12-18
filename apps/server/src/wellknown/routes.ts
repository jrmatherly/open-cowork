import {
  getValidPublished,
  renderRemoteConfig,
  withTx,
} from "@open-cowork/core";
import { Hono } from "hono";
import { adminWrite } from "../admin/audit-write.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { memberAccess } from "../http/member-access.js";
import { notMemberPage } from "../http/pages.js";
import { BEARER, type Principal, requireBrowser } from "../http/principal.js";
import { accessOf } from "../identity/access.js";
import { MCP_TOOLS_URL, mintCliToken } from "../mcp/tokens.js";
import { UpstreamUnavailable } from "../models/errors.js";
import { lookupModelKey } from "../models/llm-keys.js";
import { listOfferedModels, OCW_LLM_PUBLIC_PATH } from "../models/offered.js";
import { within } from "../models/within.js";
import { podAgentMap } from "../skills/pod-agents.js";
import { cliPage, KEY_FILE } from "./cli-page.js";
import { REVEAL_JS } from "./reveal.js.js";

/** ensureKey can wait ~45 s on a hung CPA; answer the page and the CLI within this bound instead. */
const BUDGET_MS = 6_000;

/** The OpenCode CLI's org origin (spec §14a): the well-known document, the per-user remote config and the `/cli` setup page. */
export function wellknownRoutes(
  deps: ServerDeps,
  o: { budgetMs?: number } = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const budget = o.budgetMs ?? BUDGET_MS;
  let warnedVersion: number | null = null;

  app.get("/.well-known/opencode", (c) => {
    c.header("cache-control", "max-age=300");
    return c.json({
      auth: {
        command: ["sh", "-c", `cat "${KEY_FILE}"`],
        env: "TOKEN",
      },
      remote_config: {
        url: new URL("/api/opencode/config", deps.config.publicUrl).href,
        headers: { authorization: "Bearer {env:TOKEN}" },
      },
    });
  });

  app.get("/api/opencode/config", async (c) => {
    const { config } = deps;
    const sent = BEARER.exec(c.req.header("authorization") ?? "")?.[1];
    const found =
      sent === undefined ? null : await lookupModelKey(deps.db, sent);
    if (found?.status !== "active") throw new HttpError(401, "invalid_token");
    const access = await accessOf(deps.db, config, found.userId);
    if (!access?.isMember) throw new HttpError(401, "invalid_token");

    const models = await within(budget, listOfferedModels(deps)).catch(
      (e: unknown) => {
        if (e instanceof UpstreamUnavailable) return null;
        throw e;
      },
    );
    const row = await getValidPublished(deps.db, config.org.id, {
      origin: config.publicUrl,
    });
    if (row !== null && row.config === null && warnedVersion !== row.version) {
      warnedVersion = row.version;
      deps.log(`org_config_invalid version=${row.version}`);
    }
    let tools: { url: string; token: string } | null = null;
    if (config.mcp !== undefined) {
      const { token } = await withTx(deps.db, async (trx) => {
        // A rotate or revoke updates this row and then ends its cli tokens in one transaction; the share lock orders this mint before or after both.
        const key = await trx
          .selectFrom("app.llm_keys")
          .select("status")
          .where("id", "=", found.llmKeyId)
          .forShare()
          .executeTakeFirst();
        if (key?.status !== "active") throw new HttpError(401, "invalid_token");
        return mintCliToken(trx, access.user.id, new Date(deps.now()));
      });
      tools = { url: MCP_TOOLS_URL(config.publicUrl), token };
    }
    return c.json(
      renderRemoteConfig({
        baseURL: new URL(OCW_LLM_PUBLIC_PATH, config.publicUrl).href,
        apiKey: "{env:TOKEN}",
        models,
        published: row?.config ?? null,
        tools,
        orgAgents: deps.skills
          ? podAgentMap(deps.skills.current(), deps.log)
          : undefined,
      }),
    );
  });

  app.get("/cli", async (c) => {
    const access = await memberAccess(deps, deps.config, c);
    if (access === "signed_out") {
      return c.redirect(`/auth/sign-in?next=${encodeURIComponent("/cli")}`);
    }
    if (access === "not_member") {
      return c.html(notMemberPage(deps.config.pocketId.usersGroup), 403);
    }
    c.header("cache-control", "no-store");
    return c.html(cliPage(new URL(deps.config.publicUrl).origin));
  });

  app.get("/cli/reveal.js", (c) =>
    c.body(REVEAL_JS, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
    }),
  );

  app.post("/cli/reveal", requireBrowser(deps, "public"), async (c) => {
    const { models } = deps;
    if (models === undefined) throw new HttpError(503, "models_not_configured");
    const p = c.var.principal as Principal;
    const { llmKeyId, key } = await within(
      budget,
      (async () => {
        const { llmKeyId } = await models.keys.ensureKey(p.userId);
        return {
          llmKeyId,
          key: await models.keys.getActiveKeyPlaintext(p.userId),
        };
      })(),
    );
    if (key === null) throw new UpstreamUnavailable();
    // The key calls above run outside the audit transaction.
    await adminWrite(
      deps,
      c,
      {
        action: "model_key.revealed",
        targetType: "llm_key",
        targetId: llmKeyId,
        after: { prefix: key.slice(0, 10) },
      },
      async () => undefined,
    );
    c.header("cache-control", "no-store");
    return c.json({ key });
  });

  return app;
}
