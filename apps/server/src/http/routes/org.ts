import { Hono } from "hono";
import { computersEnabled } from "../../computers/enabled.js";
import type { AppEnv, ServerDeps } from "../../deps.js";
import { isWorkspace, type Principal, requireUser } from "../principal.js";

/**
 * Client-only features, audited at v0.18.84: none calls an org route we don't serve,
 * except the fire-and-forget usage ping (POST /v1/org/feature-usage): `quiet.ts` answers it 204 (D77), a workspace host 404, and the client ignores both.
 * v0.18.82 no longer reads `sideQuestions`, `sideChatActions` and `singleSlotSidePane`; older desktops still do.
 * From v0.18.84 `unifiedFileActions` is always on there, and so is `automationSimpleReview` below; older desktops still read both.
 * `artifactWindows` opens an artifact in its own window; without it a Mac member is told to ask an administrator.
 * Never add `organizationSetting`: that page needs an org id in the client's own format.
 * Never add `computerTerminals`: it offers a shell on another computer outside its sandbox (D94).
 * Never add `windowsLocalSandbox`: with it a Windows computer offers to be a target, which `computerCaller` refuses (D94).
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
  "artifactWindows",
];

const features = Object.fromEntries(ORG_FEATURES.map((k) => [k, true]));

/** Everyone for whom `accessOf` says `isMember`, by name then id. */
async function membersOf({ db, config }: ServerDeps) {
  const rows = await db.kysely
    .selectFrom("app.users as u")
    .innerJoin("app.user_groups as g", "g.user_id", "u.id")
    .select(["u.id", "u.name", "u.email"])
    .where("u.status", "=", "active")
    .where("g.group_name", "=", config.pocketId.usersGroup)
    .orderBy("u.name")
    .orderBy("u.id")
    .execute();
  return rows.map(({ id, name, email }) => ({ id, user: { name, email } }));
}

export function orgRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // The client keeps only boolean values; its agents UI opens on `personalAgents === true` (S2: only with agents).
  // The simple review card creates cloud automations; with no runner answer it tries a desktop one, which we refuse with a message unless `DESKTOP_AUTOMATIONS` is on.
  // `pluginAgents` makes the page call the local `openwork.plugin-agents/refresh`, which reads `agent://index.json`;
  // without MCP there is nothing to read, and a workspace's pod does not load that plugin.
  // The share picker reads `members`. From v0.18.82 the web UI's feature poll asks for `?view=settings` and gets no names;
  // the desktop's local server reads its feature flags from the full view and drops the names.
  // Never add `currentMember` (it shows Share on every automation, whose save we refuse) or `organization`.
  app.get("/v1/org", requireUser(deps), async (c) =>
    c.json({
      features: {
        ...features,
        ...(deps.automations !== undefined && { automationSimpleReview: true }),
        ...(deps.agents !== undefined && { personalAgents: true }),
        ...(deps.config.mcp !== undefined &&
          !isWorkspace(c) && { pluginAgents: true }),
        ...(deps.config.mcp?.exchangeClientSecret !== undefined && {
          notify: true,
        }),
        // D44: a workspace's own UI would start cloud chats on its own pod.
        ...((c.var.principal as Principal).via === "desktop" &&
          deps.remoteSessions !== undefined && { cloudChats: true }),
        ...((c.var.principal as Principal).via === "desktop" &&
          computersEnabled(deps) && { computers: true }),
      },
      // A script on the pod's page holds a workspace bearer. Only the share picker reads the names, and sharing is refused there.
      ...(deps.agents !== undefined &&
        !isWorkspace(c) &&
        c.req.query("view") !== "settings" && {
          members: await membersOf(deps),
          teams: [],
        }),
    }),
  );
  return app;
}
