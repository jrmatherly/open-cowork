import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import { type Principal, requireUser } from "../principal.js";

/**
 * Client-only desktop features, audited at v0.18.82: none calls an org route we don't serve,
 * except the fire-and-forget usage ping (POST /v1/org/feature-usage), which `quiet.ts` answers 204 (D77).
 * v0.18.82 no longer reads `sideQuestions`, `sideChatActions` and `singleSlotSidePane`; older desktops still do.
 * Never add `organizationSetting`: that page needs an org id in the client's own format.
 * `compactChatActivity` also asks models for reasoning summaries; our openai-compatible models have no setting it changes, though an admin's own provider may.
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
  "compactChatActivity",
];

const features = Object.fromEntries(ORG_FEATURES.map((k) => [k, true]));

export function orgRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // The client keeps only boolean values; its agents UI opens on `personalAgents === true` (S2: only with agents).
  // The simple review card creates cloud automations; with no runner answer it tries a desktop one, which we refuse with a message.
  // At v0.18.82 `pluginAgents` only calls the desktop's local `openwork.plugin-agents/refresh`, which reads `agent://index.json`; without MCP there is nothing to read.
  app.get("/v1/org", requireUser(deps), (c) =>
    c.json({
      features: {
        ...features,
        ...(deps.automations !== undefined && { automationSimpleReview: true }),
        ...(deps.agents !== undefined && { personalAgents: true }),
        ...(deps.config.mcp !== undefined && { pluginAgents: true }),
        ...(deps.config.mcp?.exchangeClientSecret !== undefined && {
          notify: true,
        }),
        // D44: a workspace's own UI would start cloud chats on its own pod.
        ...((c.var.principal as Principal).via === "desktop" &&
          deps.remoteSessions !== undefined && { cloudChats: true }),
      },
    }),
  );
  return app;
}
