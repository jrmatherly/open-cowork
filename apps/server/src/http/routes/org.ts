import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import { requireUser } from "../principal.js";

/**
 * Client-only desktop features, audited at v0.18.79: none calls an org route we don't serve,
 * except the fire-and-forget usage ping (POST /v1/org/feature-usage), whose 404 the client ignores.
 */
export const ORG_FEATURES: readonly string[] = [
  "sideQuestions",
  "parentSideChats",
  "sideChatActions",
  "singleSlotSidePane",
  "dictationPushToTalk",
  "composerPasteLinks",
  "unifiedFileActions",
  "assistantProseClipboard",
];

const features = Object.fromEntries(ORG_FEATURES.map((k) => [k, true]));

export function orgRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // The client keeps only boolean values; its agents UI opens on `personalAgents === true` (S2: only with agents).
  app.get("/v1/org", requireUser(deps), (c) =>
    c.json({
      features:
        deps.agents === undefined
          ? features
          : { ...features, personalAgents: true },
    }),
  );
  return app;
}
