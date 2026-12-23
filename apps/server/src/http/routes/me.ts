import {
  MANAGED_OPENCODE_CONFIG_APPLIED_HEADER,
  MANAGED_OPENCODE_CONFIG_CAPABILITY_HEADER,
  MANAGED_OPENCODE_CONFIG_RESTORED_HEADER,
} from "@open-cowork/contract";
import {
  desktopManagedConfig,
  desktopSettingsOf,
  getValidPublished,
} from "@open-cowork/core";
import { type Context, Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import {
  OCW_DESKTOP_PROVIDER_ID,
  OCW_PROVIDER_ID,
} from "../../models/offered.js";
import { SKILL_PLUGIN_ID, SKILL_PLUGIN_NAME } from "../../skills/catalog.js";
import { memberSkillsOn, orgSkills } from "../../skills/current.js";
import { activeSkills, configObjectOf } from "../../skills/private.js";
import { usableConnections } from "../../upstream/connections-route.js";
import { recordAppliedConfig } from "../../workspace-tools/ask.js";
import { HttpError } from "../errors.js";
import { type Principal, requireUser } from "../principal.js";
import { TESTED_DESKTOP_VERSION } from "./app-version.js";
import { BRAND_LOGO_PATH, readLogo } from "./public.js";

const text = (raw: unknown, name: string): string | undefined => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const v = (raw as Record<string, unknown>)[name];
  return typeof v === "string" && v !== "" ? v : undefined;
};

/** Steers the desktop's agent: the org's Google tools for content, the built-in transfer tools (v2 names) for whole files. */
export const GOOGLE_TOOLS_PROMPT =
  "For Google Drive, Docs, Sheets, Calendar and Gmail, use the organization's google-drive, google-docs, google-sheets, google-calendar and google-gmail tools to find, read and edit content. To move a whole file between the workspace and Google Drive, or to attach workspace files to a Gmail draft, use the built-in transfer tools: drive_pull_file, drive_push_file, drive_file_status, openwork_drive_upload and openwork_gmail_draft. Pass connectionId google-workspace to the ones that take it, so the member can have an approval remembered. They move the bytes outside the conversation, so never put file content into tool arguments to move a file. The organization's tool policy applies to both routes.";

// The desktop's hash headers are its own text: only a well-formed hash is logged, and only 8 characters of it.
const hashHeader = (v: string | undefined): string | null =>
  v === undefined ? null : /^[a-f0-9]{64}$/.test(v) ? v.slice(0, 8) : "invalid";

// The client's batch size for /v1/resolved-plugins.
const MAX_PLUGIN_IDS = 100;

/** The signed-in user's identity, orgs and desktop config. */
export function meRoutes(deps: ServerDeps): Hono<AppEnv> {
  const { config } = deps;
  const app = new Hono<AppEnv>();
  const user = requireUser(deps);
  // shortcut: one check per path, so a logo file fixed in place needs a restart before desktops get its URL.
  const logoChecks = new Map<string, Promise<boolean>>();
  const logoServed = (path: string) => {
    let ok = logoChecks.get(path);
    if (ok === undefined) {
      ok = readLogo(path).then((bytes) => {
        if (bytes === null)
          deps.log(
            "warn: DESKTOP_BRAND_LOGO_FILE is unreadable, empty or over 256 KiB; desktops get no logo",
          );
        return bytes !== null;
      });
      logoChecks.set(path, ok);
    }
    return ok;
  };

  app.get("/v1/me", user, (c) => {
    const p = c.var.principal as Principal;
    return c.json({
      user: { id: p.userId, email: p.email, name: p.name },
      session: { activeOrganizationId: p.orgId },
    });
  });

  app.get("/v1/me/orgs", user, async (c) => {
    const p = c.var.principal as Principal;
    const orgs = await deps.db.kysely
      .selectFrom("app.memberships as m")
      .innerJoin("app.orgs as o", "o.id", "m.org_id")
      .select(["o.id", "o.name", "o.slug", "m.role"])
      .where("m.user_id", "=", p.userId)
      .orderBy("o.id")
      .execute();
    // The client's device enrolment requires activeOrgId to equal /v1/me's activeOrganizationId.
    const active = orgs.find((o) => o.id === p.orgId);
    return c.json({
      orgs,
      activeOrgId: p.orgId,
      activeOrgSlug:
        active?.slug ?? (p.orgId === config.org.id ? config.org.slug : null),
    });
  });

  app.post("/v1/me/active-organization", user, async (c) => {
    const p = c.var.principal as Principal;
    const raw: unknown = await c.req.json().catch(() => null);
    const id = text(raw, "organizationId");
    const slug = text(raw, "organizationSlug");
    if (id === undefined && slug === undefined) {
      throw new HttpError(
        400,
        "invalid_request",
        "Send organizationId or organizationSlug",
      );
    }
    const { org } = config;
    if ((id ?? org.id) !== org.id || (slug ?? org.slug) !== org.slug) {
      return c.json({ error: "organization_not_found" }, 404);
    }
    if (p.via !== "browser") {
      await deps.db.kysely
        .updateTable("app.sessions_desktop")
        .set({ org_id: org.id })
        .where("id", "=", p.sessionId)
        .execute();
    }
    return c.json({ activeOrganizationId: org.id, activeOrgSlug: org.slug });
  });

  // The last sent/applied pair logged per desktop session (M5).
  const loggedPairs = new Map<string, string>();

  // The client's org and sandbox headers are ignored: there is one org and no sandbox policy yet. The managed-config headers are read.
  app.get("/v1/me/desktop-config", user, async (c) => {
    // The desktop pushes this to its local server and keeps it; only an explicit false turns Connect off again.
    const connectEnabled = true;
    const row = await getValidPublished(deps.db, config.org.id, {
      origin: config.publicUrl,
    });
    const { onboardingPrompts, onboardingPromptDescriptions } =
      desktopSettingsOf(row?.config ?? null);
    const p = c.var.principal as Principal;
    // The desktop keys remembered upload choices by this scope and refuses an upload whenever it cannot read it fresh.
    const ownAccount = {
      enabled: true,
      organizationId: p.orgId,
      memberId: p.userId,
    };
    const desktopOnly =
      p.via === "workspace"
        ? {}
        : {
            browserUploadPermissions: ownAccount,
            // With no file_send rule every send asks, and the member can have the answer remembered.
            fileSendPermissions: ownAccount,
            // Earlier chats move to v2, and the desktop never switches back by itself (client engine-v2-preview.ts:1559-1590, managed-desktop-policy.ts:298).
            opencodeV2Only: true,
            // The client has no admin exemption, so the role is resolved here.
            allowCustomProviders: p.isAdmin,
            allowLocalModels: p.isAdmin,
            // The alpha channel ignores /v1/app-version; this list caps it at one patch past, and only while signed in.
            allowedDesktopVersions: [TESTED_DESKTOP_VERSION],
            // publish_artifact needs the token exchange, the same condition as notify in org.ts.
            ...(config.mcp?.exchangeClientSecret !== undefined && {
              dashboardEnabled: true,
            }),
          };
    const capable =
      c.req.header(MANAGED_OPENCODE_CONFIG_CAPABILITY_HEADER) === "1" &&
      p.via === "desktop";
    const managed =
      capable && row?.config
        ? desktopManagedConfig(row.config, row.version)
        : undefined;
    if (capable) {
      const header = c.req.header(MANAGED_OPENCODE_CONFIG_APPLIED_HEADER);
      recordAppliedConfig(
        p.sessionId,
        header !== undefined && /^[a-f0-9]{64}$/.test(header) ? header : null,
      );
      const sent = managed?.hash.slice(0, 8) ?? null;
      const applied = hashHeader(
        c.req.header(MANAGED_OPENCODE_CONFIG_APPLIED_HEADER),
      );
      const pair = `sent ${sent ?? "none"} applied ${applied ?? "none"}`;
      if (
        (sent !== null || applied !== null) &&
        loggedPairs.get(p.sessionId) !== pair
      ) {
        // shortcut: a cleared map repeats one line per desktop session; move to a per-session column if open sessions pass 1,000.
        if (loggedPairs.size >= 1000) loggedPairs.clear();
        loggedPairs.set(p.sessionId, pair);
        deps.log(`desktop-config: user ${p.userId} managed config ${pair}`);
      }
      const restored = hashHeader(
        c.req.header(MANAGED_OPENCODE_CONFIG_RESTORED_HEADER),
      );
      // The desktop resends this until one read succeeds, so it is not deduplicated.
      if (restored !== null)
        deps.log(
          `desktop-config: user ${p.userId} restored its managed config ${restored}`,
        );
    }
    const brand = config.desktop;
    const extras = {
      // S11: a workspace serves no automation routes. The desktop runner stays off.
      ...(deps.automations !== undefined &&
        p.via !== "workspace" && { automationsEnabled: true }),
      desktopAutomationsEnabled: false,
      onboardingPrompts,
      onboardingPromptDescriptions,
      ...desktopOnly,
      ...(managed && { managedOpencodeConfig: managed }),
      ...(brand?.brandAccent && { brandAccentColor: brand.brandAccent }),
      ...(brand?.brandLogoFile &&
        (await logoServed(brand.brandLogoFile)) && {
          brandLogoUrl: `${config.publicUrl}${BRAND_LOGO_PATH}`,
        }),
    };
    const model = (row?.config as { model?: unknown } | null)?.model;
    const prefix = `${OCW_PROVIDER_ID}/`;
    if (
      typeof model !== "string" ||
      !model.startsWith(prefix) ||
      model.length === prefix.length
    )
      return c.json({ connectEnabled, ...extras });
    // The desktop keys our provider by its list id; a workspace's pod mounts it as ocw-llms.
    return c.json({
      connectEnabled,
      defaultModel: {
        providerID:
          p.via === "workspace" ? OCW_PROVIDER_ID : OCW_DESKTOP_PROVIDER_ID,
        modelID: model.slice(prefix.length),
        source: "organization",
      },
      ...extras,
    });
  });

  // Not served to workspaces (WORKSPACE_ROUTES): the prompt is a desktop setting (D33), and their server tolerates the 404.
  app.get("/v1/me/prompts", user, async (c) => {
    const row = await getValidPublished(deps.db, config.org.id, {
      origin: config.publicUrl,
    });
    const { prompt } = desktopSettingsOf(row?.config ?? null);
    const prompts = [];
    if (prompt !== undefined)
      prompts.push({
        id: "org-prompt",
        source: "organization",
        content: prompt,
      });
    // The org's Google tools come through vMCP, so without MCP there is nothing to steer to.
    if (
      config.mcp !== undefined &&
      (await usableConnections(deps, c.var.principal as Principal)).some(
        (u) => u.id === "google",
      )
    )
      prompts.push({
        id: "org-google-tools",
        source: "organization",
        content: GOOGLE_TOOLS_PROMPT,
      });
    return c.json({ prompts });
  });

  // The desktop onboarding page fails on a 404 here (no fallback, unlike its other lists); we offer no marketplaces.
  app.get("/v1/marketplaces", user, (c) => c.json({ items: [] }));

  // The Activity bell loads these as one inventory, so a 404 on any shows "Couldn't refresh."; canShare false hides "Open in Den".
  app.get("/v1/inference-providers", user, (c) =>
    c.json({ inferenceProviders: [] }),
  );
  app.get("/v1/resources/marketplace-capabilities", user, (c) =>
    c.json({ items: [] }),
  );
  const ownSkills = async (c: Context<AppEnv>) =>
    memberSkillsOn(deps)
      ? activeSkills(deps.db, (c.var.principal as Principal).userId)
      : [];
  // A workspace mounts the org's skills natively, and its UI never asks for /v1/resolved-plugins.
  app.get("/v1/me/library", user, async (c) => {
    if ((c.var.principal as Principal).via === "workspace")
      return c.json({ items: [] });
    const count = orgSkills(deps).skills.length;
    const org = {
      type: "plugin",
      id: SKILL_PLUGIN_ID,
      name: SKILL_PLUGIN_NAME,
      description: "Skills your organization published.",
      componentKinds: ["skill"],
      componentCount: count,
      role: "viewer",
      edges: [],
    };
    const own = (await ownSkills(c)).map((s) => ({
      type: "plugin",
      id: s.id,
      name: s.title,
      description: s.description,
      componentKinds: ["skill"],
      componentCount: 1,
      role: "owner",
      edges: [{ kind: "mine" }],
    }));
    return c.json({ items: count === 0 ? own : [org, ...own] });
  });
  // Every requested id is answered: any failures[id], or an id left out, makes the client drop the whole Library.
  app.get("/v1/resolved-plugins", user, async (c) => {
    const ids = (c.req.query("pluginIds") ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id !== "");
    if (ids.length > MAX_PLUGIN_IDS) {
      throw new HttpError(
        400,
        "invalid_request",
        `Ask for at most ${MAX_PLUGIN_IDS} plugins at a time`,
      );
    }
    const catalog = orgSkills(deps);
    const skillItems = catalog.skills.map((s) => ({
      id: `${SKILL_PLUGIN_ID}:${s.name}`,
      pluginId: SKILL_PLUGIN_ID,
      configObjectId: s.name,
      configObject: {
        id: s.name,
        objectType: "skill",
        title: s.name,
        description: s.description,
        currentFileName: "SKILL.md",
        currentFileExtension: "md",
        currentRelativePath: `skills/${s.name}/SKILL.md`,
        status: "active",
        updatedAt: null,
        latestVersion: { id: catalog.revision },
      },
    }));
    const items = new Map<string, object[]>([[SKILL_PLUGIN_ID, skillItems]]);
    for (const s of await ownSkills(c))
      items.set(s.id, [
        {
          id: `${s.id}:${s.object_id}`,
          pluginId: s.id,
          configObjectId: s.object_id,
          configObject: configObjectOf(s),
        },
      ]);
    return c.json({
      plugins: Object.fromEntries(
        ids.map((id) => [id, { items: items.get(id) ?? [] }]),
      ),
      failures: {},
    });
  });
  app.get("/v1/inference-providers/device-share-options", user, (c) =>
    c.json({
      canShare: false,
      blocker: "gateway_unavailable",
      managerName: null,
      verificationRequired: false,
      providers: [],
    }),
  );

  // The desktop's engine asks on every prompt and caches "off" only on 404 feature_disabled; an empty list reads as enabled.
  app.get("/v1/computers", user, () => {
    throw new HttpError(
      404,
      "feature_disabled",
      "Computers aren't available on this server.",
    );
  });

  // The desktop's device reporter stops retrying only on 404 feature_disabled.
  app.get("/v1/remote-devices", user, (c) => c.json({ devices: [] }));
  app.put("/v1/remote-devices/this-computer", user, () => {
    throw new HttpError(
      404,
      "feature_disabled",
      "Remote devices aren't available on this server.",
    );
  });
  app.post("/v1/remote-devices", user, () => {
    throw new HttpError(
      404,
      "feature_disabled",
      "Adding computers isn't available on this server.",
    );
  });

  return app;
}
