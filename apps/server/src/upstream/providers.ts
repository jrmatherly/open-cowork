import { type Config, type Db, open } from "@open-cowork/core";

export type ProviderId =
  | "github"
  | "google"
  | "microsoft"
  | "slack"
  | "atlassian"
  | "notion"
  | "linear"
  | "canva"
  | "airtable"
  | "miro"
  | "monday"
  | "hubspot"
  | "asana"
  | "box"
  | "zoom"
  | "dropbox";

export type ConnectionStatus = "connected" | "reconnect_required" | "revoked";

export const PROVIDER_IDS: readonly ProviderId[] = [
  "github",
  "google",
  "microsoft",
  "slack",
  "atlassian",
  "notion",
  "linear",
  "canva",
  "airtable",
  "miro",
  "monday",
  "hubspot",
  "asana",
  "box",
  "zoom",
  "dropbox",
];

export type ProviderSeed = {
  displayName: string;
  kind: "static" | "mcp_dcr";
  /** The MCP server's resource URL (no query), whose PRM names the AS; DCR providers only. */
  mcpResourceUrl: string | null;
  displayUrl: string;
  vmcpBackends: string[];
  /** Static providers only; DCR rows get these from the AS metadata at registration. */
  authorizeUrl: string | null;
  tokenUrl: string | null;
  revokeUrl: string | null;
  issuer: string | null;
  scopes: string[];
  extraAuthParams: Record<string, string>;
  tokenAuthMethod: "client_secret_post" | "client_secret_basic";
  pkce: boolean;
  refreshWindowDays: number | null;
  refreshMaxDays: number | null;
};

const GOOGLE_SCOPES = [
  "openid",
  "email",
  ...[
    "gmail.readonly",
    "gmail.compose",
    "gmail.modify",
    "drive.readonly",
    "drive.file",
    "drive",
    "documents",
    "spreadsheets",
    "calendar.calendarlist.readonly",
    "calendar.events.freebusy",
    "calendar.events.readonly",
    "calendar.events",
  ].map((s) => `https://www.googleapis.com/auth/${s}`),
];

// R1 §3.4, verbatim. Rotation on and PKCE off are one-way app settings (D20).
const SLACK_SCOPES =
  "search:read.public search:read.private search:read.mpim search:read.im search:read.files search:read.users channels:history groups:history mpim:history im:history channels:read groups:read im:read mpim:read chat:write reactions:read reactions:write canvases:read canvases:write users:read users:read.email files:read files:write lists:read lists:write todos:read todos:write emoji:read".split(
    " ",
  );

// D18/D21: no delete or manage scopes, and no Rovo (`search:rovo:agent-interface`, `read:all:twg`).
const ATLASSIAN_SCOPES = [
  "read:me",
  "read:account",
  "offline_access",
  "read:jira:agent-interface",
  "write:jira:agent-interface",
  "search:jira:agent-interface",
  "read:confluence:agent-interface",
  "write:confluence:agent-interface",
  "search:confluence:agent-interface",
];

// The 16 the Connect MCP names, in its order. Canva grants them at sign-in; the app needs only MCP turned on.
export const CANVA_SCOPES: readonly string[] =
  "profile:read design:meta:read design:content:write design:content:read folder:read folder:write brandtemplate:content:read brandtemplate:meta:read brandtemplate:content:write comment:write comment:read asset:read asset:write brandkit:read help:answers:read help:answers:write".split(
    " ",
  );

const AIRTABLE_SCOPES = [
  "data.records:read",
  "data.records:write",
  "schema.bases:read",
  "schema.bases:write",
  "data.recordComments:read",
  "data.recordComments:write",
  "workspacesAndBases:read",
];

const MIRO_SCOPES = ["boards:read", "boards:write"];

// The read set, then four writes. Left out on purpose: deletes, in-meeting controls, changes to docs collaborators,
// workflow edits, and agentic_search:read:ask (it needs a ZoomMate licence).
const ZOOM_SCOPES = [
  "meeting:read:search",
  "meeting:read:assets",
  "cloud_recording:read:list_user_recordings",
  "cloud_recording:read:content",
  "my_notes:read:content",
  "hub:read:content",
  "docs:read:export",
  "docs:read:list_file_collaborators",
  "agentic_search:read:search",
  "workflow:read:definition",
  "workflow:read:list_definitions",
  "meeting:write:meeting",
  "meeting:update:meeting",
  "hub:write:content",
  "docs:write:import",
];

const DROPBOX_SCOPES = [
  "account_info.read",
  "files.metadata.read",
  "files.content.read",
  "files.content.write",
  "sharing.read",
  "sharing.write",
  "file_requests.read",
  "file_requests.write",
];

const dcr = (
  displayName: string,
  mcpResourceUrl: string,
  displayUrl: string,
  backend: string,
  scopes: string[],
  windows: { refreshWindowDays: number | null; refreshMaxDays: number | null },
): ProviderSeed => ({
  displayName,
  kind: "mcp_dcr",
  mcpResourceUrl,
  displayUrl,
  vmcpBackends: [backend],
  authorizeUrl: null,
  tokenUrl: null,
  revokeUrl: null,
  issuer: null,
  scopes,
  extraAuthParams: {},
  tokenAuthMethod: "client_secret_post",
  pkce: true,
  ...windows,
});

const MICROSOFT_TENANT = "<tenant>";

export const PROVIDER_CATALOGUE: Record<ProviderId, ProviderSeed> = {
  github: {
    displayName: "GitHub",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://api.githubcopilot.com/mcp/x/all",
    vmcpBackends: ["github"],
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    revokeUrl: "https://api.github.com/applications/{client_id}/grant",
    issuer: null,
    // GitHub App permissions, not OAuth scopes (D16).
    scopes: [],
    extraAuthParams: { prompt: "select_account" },
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: 180,
    refreshMaxDays: null,
  },
  google: {
    displayName: "Google Workspace",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://gmailmcp.googleapis.com/mcp/v1self",
    vmcpBackends: [
      "google-gmail",
      "google-drive",
      "google-calendar",
      "google-docs",
      "google-sheets",
    ],
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    revokeUrl: "https://oauth2.googleapis.com/revoke",
    issuer: "https://accounts.google.com",
    scopes: GOOGLE_SCOPES,
    extraAuthParams: {
      access_type: "offline",
      prompt: "consent select_account",
    },
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: 180,
    refreshMaxDays: null,
  },
  microsoft: {
    displayName: "Microsoft 365",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://graph.microsoft.com",
    vmcpBackends: ["ms365"],
    authorizeUrl: `https://login.microsoftonline.com/${MICROSOFT_TENANT}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${MICROSOFT_TENANT}/oauth2/v2.0/token`,
    revokeUrl: null,
    issuer: `https://login.microsoftonline.com/${MICROSOFT_TENANT}/v2.0`,
    scopes: [
      "openid",
      "profile",
      "offline_access",
      "User.Read",
      "Mail.ReadWrite",
      "Mail.Send",
      "Calendars.ReadWrite",
      "Files.ReadWrite.All",
      // Needed by tools in the mail, calendar and files presets. Place.ReadWrite.All
      // (update-place) is left out: it edits the org's rooms.
      "MailboxSettings.ReadWrite",
      "Calendars.Read.Shared",
      "Place.Read.All",
      "SensitivityLabel.Read",
      // The ms-365-mcp-server 0.202.0 `teams` preset in org mode: every tool's
      // first workScopes group, minus what Chat.ReadWrite implies.
      "CallTranscripts.Read.All",
      "Channel.Create",
      "Channel.Delete.All",
      "Channel.ReadBasic.All",
      "ChannelMessage.Read.All",
      "ChannelMessage.ReadWrite",
      "ChannelMessage.Send",
      "ChannelSettings.Read.All",
      "ChannelSettings.ReadWrite.All",
      "Chat.Create",
      "Chat.ReadWrite",
      "ChatMember.Read",
      "ChatMessage.Send",
      "OnlineMeetingArtifact.Read.All",
      "OnlineMeetingRecording.Read.All",
      "OnlineMeetingTranscript.Read.All",
      "OnlineMeetings.Read",
      "OnlineMeetings.ReadWrite",
      "Presence.Read",
      "Presence.Read.All",
      "Presence.ReadWrite",
      "Team.ReadBasic.All",
      "TeamMember.Read.All",
      "TeamMember.ReadWrite.All",
      "TeamsActivity.Send",
      "TeamsAppInstallation.ReadForUser",
      "TeamsTab.Create",
      "TeamsTab.Read.All",
      "TeamworkCustomEmoji.Create",
      "TeamworkCustomEmoji.Read",
      "VirtualEvent.Read",
    ],
    extraAuthParams: { prompt: "select_account" },
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: 90,
    refreshMaxDays: null,
  },
  slack: {
    displayName: "Slack",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://mcp.slack.com/mcp",
    vmcpBackends: ["slack"],
    authorizeUrl: "https://slack.com/oauth/v2_user/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.user.access",
    revokeUrl: "https://slack.com/api/auth.revoke",
    issuer: null,
    scopes: SLACK_SCOPES,
    extraAuthParams: {},
    tokenAuthMethod: "client_secret_post",
    // PKCE would make the app a public client for good and cap refresh tokens at 30 days.
    pkce: false,
    refreshWindowDays: null,
    refreshMaxDays: null,
  },
  atlassian: dcr(
    "Atlassian",
    "https://mcp.atlassian.com/v2/mcp",
    "https://mcp.atlassian.com/v2/mcp",
    "atlassian",
    ATLASSIAN_SCOPES,
    { refreshWindowDays: 90, refreshMaxDays: null },
  ),
  // Scopes come from the AS metadata; the refresh token dies 180 days after connecting, however often it is used.
  notion: dcr(
    "Notion",
    "https://mcp.notion.com/mcp",
    "https://mcp.notion.com/mcp",
    "notion",
    [],
    { refreshWindowDays: null, refreshMaxDays: 180 },
  ),
  linear: dcr(
    "Linear",
    "https://mcp.linear.app/mcp",
    "https://mcp.linear.app/mcp",
    "linear",
    ["read", "write"],
    { refreshWindowDays: 25, refreshMaxDays: null },
  ),
  // Connect MCP (D100); access 4 h, refresh single-use, idle lifetime undocumented.
  canva: {
    displayName: "Canva",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://api.canva.com/connect/v1/mcp",
    vmcpBackends: ["canva"],
    authorizeUrl: "https://www.canva.com/api/oauth/authorize",
    tokenUrl: "https://api.canva.com/auth/v1/oauth/token",
    revokeUrl: "https://api.canva.com/rest/v1/oauth/revoke",
    issuer: "https://www.canva.com",
    scopes: [...CANVA_SCOPES],
    extraAuthParams: {},
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: null,
    refreshMaxDays: null,
  },
  // The PRM names the root as the resource; /mcp is only the endpoint.
  airtable: dcr(
    "Airtable",
    "https://mcp.airtable.com",
    "https://mcp.airtable.com/mcp",
    "airtable",
    AIRTABLE_SCOPES,
    { refreshWindowDays: 60, refreshMaxDays: null },
  ),
  miro: dcr(
    "Miro",
    "https://mcp.miro.com/",
    "https://mcp.miro.com/",
    "miro",
    MIRO_SCOPES,
    { refreshWindowDays: null, refreshMaxDays: null },
  ),
  // Each monday account's admin approves the connector before members can connect.
  monday: dcr(
    "monday.com",
    "https://mcp.monday.com/mcp",
    "https://mcp.monday.com/mcp",
    "monday",
    [],
    { refreshWindowDays: null, refreshMaxDays: null },
  ),
  // The connector's scopes follow its tools and what the member grants, so none are sent.
  hubspot: {
    displayName: "HubSpot",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://mcp.hubspot.com",
    vmcpBackends: ["hubspot"],
    authorizeUrl: "https://mcp.hubspot.com/oauth/authorize/user",
    tokenUrl: "https://mcp.hubspot.com/oauth/v3/token",
    // Documented for HubSpot's own API; not yet confirmed for MCP tokens.
    revokeUrl: "https://api.hubapi.com/oauth/2026-09/token/revoke",
    issuer: "https://mcp.hubspot.com",
    scopes: [],
    extraAuthParams: {},
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: null,
    refreshMaxDays: null,
  },
  // Its tokens come from an "MCP app" and work only on the MCP server.
  asana: {
    displayName: "Asana",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://mcp.asana.com/v2/mcp",
    vmcpBackends: ["asana"],
    authorizeUrl: "https://app.asana.com/-/oauth_authorize",
    tokenUrl: "https://app.asana.com/-/oauth_token",
    revokeUrl: "https://app.asana.com/-/oauth_revoke",
    issuer: "https://app.asana.com",
    scopes: ["default"],
    extraAuthParams: {},
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: null,
    refreshMaxDays: null,
  },
  box: {
    displayName: "Box",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://mcp.box.com",
    vmcpBackends: ["box"],
    authorizeUrl: "https://account.box.com/api/oauth2/authorize",
    tokenUrl: "https://api.box.com/oauth2/token",
    revokeUrl: "https://api.box.com/oauth2/revoke",
    issuer: "https://api.box.com",
    scopes: ["root_readwrite", "ai.readwrite"],
    extraAuthParams: {},
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: 60,
    refreshMaxDays: null,
  },
  zoom: {
    displayName: "Zoom",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://mcp.zoom.us/mcp/zoom/streamable",
    vmcpBackends: ["zoom"],
    authorizeUrl: "https://zoom.us/oauth/authorize",
    tokenUrl: "https://zoom.us/oauth/token",
    revokeUrl: "https://zoom.us/oauth/revoke",
    issuer: "https://zoom.us",
    scopes: ZOOM_SCOPES,
    extraAuthParams: {},
    tokenAuthMethod: "client_secret_basic",
    pkce: true,
    refreshWindowDays: 90,
    refreshMaxDays: null,
  },
  dropbox: {
    displayName: "Dropbox",
    kind: "static",
    mcpResourceUrl: null,
    displayUrl: "https://mcp.dropbox.com/mcp",
    vmcpBackends: ["dropbox"],
    authorizeUrl: "https://www.dropbox.com/oauth2/authorize",
    tokenUrl: "https://api.dropboxapi.com/oauth2/token",
    revokeUrl: "https://api.dropboxapi.com/2/auth/token/revoke",
    issuer: "https://www.dropbox.com",
    scopes: DROPBOX_SCOPES,
    // Without it Dropbox issues no refresh token.
    extraAuthParams: { token_access_type: "offline" },
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: null,
    refreshMaxDays: null,
  },
};

type ScopeRule =
  | { editable: false }
  | {
      editable: true;
      /** null: any scope the forbidden patterns allow. */
      allowed: readonly string[] | null;
      required: readonly string[];
    };

// GitHub takes App permissions (D16); Notion and Linear may ignore `scope`; monday.com and HubSpot have
// no scopes to choose; Asana has only `default`; Box's are fixed by its admin and none is read-only.
// Microsoft needs id_token oid/preferred_username and a refresh token; Google id_token sub/email.
const SCOPE_RULES: Record<ProviderId, ScopeRule> = {
  github: { editable: false },
  notion: { editable: false },
  linear: { editable: false },
  atlassian: {
    editable: true,
    allowed: ATLASSIAN_SCOPES,
    required: ["offline_access"],
  },
  microsoft: {
    editable: true,
    allowed: null,
    required: ["openid", "profile", "offline_access"],
  },
  google: { editable: true, allowed: null, required: ["openid", "email"] },
  slack: { editable: true, allowed: null, required: [] },
  canva: { editable: true, allowed: CANVA_SCOPES, required: [] },
  airtable: { editable: true, allowed: AIRTABLE_SCOPES, required: [] },
  miro: { editable: true, allowed: MIRO_SCOPES, required: [] },
  monday: { editable: false },
  hubspot: { editable: false },
  asana: { editable: false },
  box: { editable: false },
  zoom: { editable: true, allowed: ZOOM_SCOPES, required: [] },
  dropbox: { editable: true, allowed: DROPBOX_SCOPES, required: [] },
};

/** The scope rule as the admin view reports it; a fixed provider allows and requires nothing. */
export function scopeRuleOf(id: ProviderId): {
  scopesEditable: boolean;
  allowedScopes: string[] | null;
  requiredScopes: string[];
} {
  const rule = SCOPE_RULES[id];
  return rule.editable
    ? {
        scopesEditable: true,
        allowedScopes: rule.allowed === null ? null : [...rule.allowed],
        requiredScopes: [...rule.required],
      }
    : { scopesEditable: false, allowedScopes: [], requiredScopes: [] };
}

export type ScopeOverrideError = {
  error: "scopes_not_editable" | "scope_forbidden" | "scope_required";
  message: string;
};

/** Why an admin's scope override (null resets it) is refused for this provider, or null when it is allowed. */
export function checkScopeOverride(
  id: ProviderId,
  scopes: string[] | null,
): ScopeOverrideError | null {
  const rule = SCOPE_RULES[id];
  if (!rule.editable)
    return {
      error: "scopes_not_editable",
      message: `The ${id} scopes cannot be changed`,
    };
  if (scopes === null) return null;
  // The authorize URL joins scopes with a space (a comma for Slack), so one element must never carry two.
  const forbidden = scopes.find(
    (s) =>
      /[\s,*]/.test(s) ||
      (id === "microsoft" && /(^|\/)\.default$/i.test(s)) ||
      (rule.allowed !== null && !rule.allowed.includes(s)),
  );
  if (forbidden !== undefined)
    return {
      error: "scope_forbidden",
      message: `The scope ${forbidden} is not allowed for ${id}`,
    };
  if (scopes.length === 0)
    return { error: "scope_required", message: "The scope list is empty" };
  const missing = rule.required.find((s) => !scopes.includes(s));
  if (missing !== undefined)
    return {
      error: "scope_required",
      message: `The scope ${missing} is required for ${id}`,
    };
  return null;
}

/** The admin's override when one is set, else the catalogue default. */
export const effectiveScopes = (r: {
  scopes: string[];
  scopes_override: string[] | null;
}): string[] => r.scopes_override ?? r.scopes;

/** Effective scopes a connection never asked for. Null `requested` predates 0013 and is never stale. */
export const missingScopes = (
  effective: string[],
  requested: string[] | null,
): string[] =>
  requested === null ? [] : effective.filter((s) => !requested.includes(s));

const AUDIENCE_PREFIX = "urn:open-cowork:upstream:";

export function audienceFor(p: ProviderId): string {
  return `${AUDIENCE_PREFIX}${p}`;
}

export function providerFromAudience(aud: string): ProviderId | null {
  if (!aud.startsWith(AUDIENCE_PREFIX)) return null;
  const id = aud.slice(AUDIENCE_PREFIX.length);
  return (PROVIDER_IDS as readonly string[]).includes(id)
    ? (id as ProviderId)
    : null;
}

export function isProviderId(s: string): s is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(s);
}

export function redirectUriFor(publicUrl: string, p: ProviderId): string {
  return `${new URL(publicUrl).origin}/oauth/upstream/callback/${p}`;
}

/**
 * Upserts the catalogue's non-secret columns. It never touches `enabled`,
 * `allow_automations_default`, the scope override or the DCR columns, and on a DCR row never the
 * endpoints and auth method its registration wrote.
 */
export async function seedProviders(db: Db, config: Config): Promise<void> {
  const tenant = config.upstream?.microsoft?.tenantId;
  const now = new Date();
  for (const id of PROVIDER_IDS) {
    const p = PROVIDER_CATALOGUE[id];
    // Without a tenant the Microsoft provider cannot be configured; the placeholder keeps the row well-formed.
    const url = (u: string | null) =>
      u === null
        ? null
        : u.replace(MICROSOFT_TENANT, tenant ?? "organizations");
    const common = {
      display_name: p.displayName,
      kind: p.kind,
      mcp_resource_url: p.mcpResourceUrl,
      display_url: p.displayUrl,
      vmcp_backends: p.vmcpBackends,
      scopes: p.scopes,
      extra_auth_params: JSON.stringify(p.extraAuthParams),
      pkce: p.pkce,
      refresh_window_days: p.refreshWindowDays,
      refresh_max_days: p.refreshMaxDays,
      updated_at: now,
    };
    const endpoints = {
      authorize_url: url(p.authorizeUrl),
      token_url: url(p.tokenUrl),
      revoke_url: url(p.revokeUrl),
      issuer: url(p.issuer),
      token_auth_method: p.tokenAuthMethod,
    };
    await db.kysely
      .insertInto("app.upstream_providers")
      .values({ id, ...common, ...endpoints })
      .onConflict((oc) =>
        oc
          .column("id")
          .doUpdateSet(
            p.kind === "static" ? { ...common, ...endpoints } : common,
          ),
      )
      .execute();
  }
}

/** A provider as the OAuth client uses it: the stored row plus its resolved client credentials. */
export type ProviderRow = {
  id: ProviderId;
  displayName: string;
  kind: "static" | "mcp_dcr";
  mcpResourceUrl: string | null;
  displayUrl: string;
  vmcpBackends: string[];
  authorizeUrl: string | null;
  tokenUrl: string | null;
  revokeUrl: string | null;
  issuer: string | null;
  scopes: string[];
  extraAuthParams: Record<string, string>;
  tokenAuthMethod: string;
  pkce: boolean;
  refreshWindowDays: number | null;
  refreshMaxDays: number | null;
  enabled: boolean;
  allowAutomationsDefault: boolean;
  dcrRegisteredAt: Date | null;
  /** `<publicUrl>/oauth/upstream/callback/<id>`, registered with the provider. */
  redirectUri: string;
  /** From config for static providers; the registered DCR client otherwise; null when not configured. */
  client: { id: string; secret: string } | null;
};

/** The provider's row, with its client: `config.upstream` for static ones, the sealed DCR secret for the rest. */
export async function loadProvider(
  db: Db,
  config: Config,
  id: ProviderId,
): Promise<ProviderRow> {
  const r = await db.kysely
    .selectFrom("app.upstream_providers")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  let client: ProviderRow["client"] = null;
  if (r.kind === "static") {
    const c = config.upstream?.[id as keyof NonNullable<Config["upstream"]>];
    client =
      c === undefined ? null : { id: c.clientId, secret: c.clientSecret };
  } else if (
    r.dcr_client_id !== null &&
    r.dcr_client_secret_enc !== null &&
    r.dcr_client_secret_nonce !== null &&
    r.dcr_client_secret_key_id !== null
  ) {
    const secret = await open(
      config.keyring,
      {
        ciphertext: Buffer.from(r.dcr_client_secret_enc),
        nonce: Buffer.from(r.dcr_client_secret_nonce),
        keyId: r.dcr_client_secret_key_id,
      },
      dcrSecretAad(id),
    );
    client = { id: r.dcr_client_id, secret: secret.toString("utf8") };
  }
  return {
    id,
    displayName: r.display_name,
    kind: r.kind,
    mcpResourceUrl: r.mcp_resource_url,
    displayUrl: r.display_url,
    vmcpBackends: r.vmcp_backends,
    authorizeUrl: r.authorize_url,
    tokenUrl: r.token_url,
    revokeUrl: r.revoke_url,
    issuer: r.issuer,
    scopes: effectiveScopes(r),
    extraAuthParams: (r.extra_auth_params ?? {}) as Record<string, string>,
    tokenAuthMethod: r.token_auth_method,
    pkce: r.pkce,
    refreshWindowDays: r.refresh_window_days,
    refreshMaxDays: r.refresh_max_days,
    enabled: r.enabled,
    allowAutomationsDefault: r.allow_automations_default,
    dcrRegisteredAt: r.dcr_registered_at,
    redirectUri: redirectUriFor(config.publicUrl, id),
    client,
  };
}

export const dcrSecretAad = (id: ProviderId) =>
  Buffer.from(`upstream-dcr:${id}`);
