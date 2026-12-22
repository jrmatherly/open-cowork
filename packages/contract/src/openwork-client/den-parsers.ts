// Copied from different-ai/openwork apps/app/src/app/lib/den.ts @ cd51d80 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Blocks added in Phase B were taken at v0.18.79; drift.mjs lists their ranges.
// Local stubs for the source's imports: DenUser, DenPluginConfigObjectType, DenAssignedMarketplaceCapability,
// DenMeLibraryPlugin, DenPluginConfigObjectVersion, DenPluginConfigObject, DenPluginMembership, DenOrgPlugin,
// DenOrgPluginResolved (from ./den-types) and DenOrgGatewayProvider (den.ts:422, from @openwork/types).
// new code: local stub for the type den.ts imports from ./den-types.
type DenUser = {
  id: string;
  email: string;
  name: string | null;
};

export type DenOrgRole = string;

export type DenOrgSummary = {
  id: string;
  name: string;
  slug: string;
  role: DenOrgRole;
};

export type DenMcpToken = {
  token: string;
  appHostToken?: string;
  expiresAt: string;
  appHostExpiresAt?: string;
  organizationId: string;
  scopes: string[];
  resource: string;
};

export type DenDesktopHandoffExchangeOrganization = {
  id: string;
  slug: string | null;
  name: string | null;
};

export class DenApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "DenApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const DEN_SESSION_TERMINATION_CODES = new Set([
  "unauthorized",
  "invalid_session",
  "session_expired",
  "session_revoked",
  "session_not_found",
  "invalid_token",
  "token_expired",
  "token_revoked",
]);

export function isDenSessionRevokedError(error: unknown): boolean {
  return (
    error instanceof DenApiError &&
    error.status === 401 &&
    DEN_SESSION_TERMINATION_CODES.has(error.code)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function normalizeDenBaseUrl(input: string | null | undefined): string | null {
  const value = (input ?? "").trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function readRuntimeConfigDenApiUrl(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const denApiUrl = typeof payload.denApiUrl === "string" ? payload.denApiUrl.trim() : "";
  return normalizeDenBaseUrl(denApiUrl);
}

function getUser(payload: unknown): DenUser | null {
  if (!isRecord(payload) || !isRecord(payload.user)) {
    return null;
  }

  const user = payload.user;
  if (typeof user.id !== "string" || typeof user.email !== "string") {
    return null;
  }

  return {
    id: user.id,
    email: user.email,
    name: typeof user.name === "string" ? user.name : null,
  };
}

function getToken(payload: unknown): string | null {
  if (!isRecord(payload) || typeof payload.token !== "string") {
    return null;
  }
  return payload.token.trim() || null;
}

function getExchangeOrganization(payload: unknown): DenDesktopHandoffExchangeOrganization | null {
  if (!isRecord(payload) || !isRecord(payload.organization)) {
    return null;
  }

  const organization = payload.organization;
  const id = typeof organization.id === "string" ? organization.id.trim() : "";
  if (!id) {
    return null;
  }

  return {
    id,
    slug: typeof organization.slug === "string" && organization.slug.trim() ? organization.slug.trim() : null,
    name: typeof organization.name === "string" && organization.name.trim() ? organization.name.trim() : null,
  };
}

function getExchangeConnectEnabled(payload: unknown): boolean | null {
  if (!isRecord(payload) || typeof payload.connectEnabled !== "boolean") {
    return null;
  }
  return payload.connectEnabled;
}

function getOrgList(payload: unknown): DenOrgSummary[] {
  if (!isRecord(payload) || !Array.isArray(payload.orgs)) {
    return [];
  }

  return payload.orgs.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    if (
      typeof entry.id !== "string" ||
      typeof entry.name !== "string" ||
      typeof entry.slug !== "string" ||
      typeof entry.role !== "string" ||
      !entry.role.trim()
    ) {
      return [];
    }

    return [
      {
        id: entry.id,
        name: entry.name,
        slug: entry.slug,
        role: entry.role.trim(),
      } satisfies DenOrgSummary,
    ];
  });
}

export function parseDenMcpToken(payload: unknown): DenMcpToken | null {
  if (
    !isRecord(payload) ||
    typeof payload.token !== "string" ||
    typeof payload.expiresAt !== "string" ||
    typeof payload.organizationId !== "string" ||
    typeof payload.resource !== "string"
  ) {
    return null;
  }
  return {
    token: payload.token,
    expiresAt: payload.expiresAt,
    organizationId: payload.organizationId,
    scopes: Array.isArray(payload.scopes)
      ? payload.scopes.filter((entry): entry is string => typeof entry === "string")
      : [],
    resource: payload.resource,
    ...(typeof payload.appHostToken === "string" && typeof payload.appHostExpiresAt === "string"
      ? { appHostToken: payload.appHostToken, appHostExpiresAt: payload.appHostExpiresAt }
      : {}),
  };
}

// new code: local stubs for the types the getters below use (den.ts:422 narrows @openwork/types' GatewayProviderSummary; the rest are from ./den-types).
type DenOrgGatewayProvider = { id: string; providerId: string; name: string; source: "openwork_gateway" };
type DenPluginConfigObjectType = "skill" | "agent" | "command" | "tool" | "mcp" | "hook" | "context" | "custom" | "workflow";
type DenAssignedMarketplaceCapability = { configObjectId: string; marketplaceId: string | null; objectType: DenPluginConfigObjectType; pluginId: string };
type DenMeLibraryPlugin = { id: string; name: string; description: string | null };
// new code: local stubs, shaped as the parsers below build them, for den-types' plugin types.
type DenPluginConfigObjectVersion = { id: string; rawSourceText: string | null; normalizedPayloadJson: Record<string, unknown> | null; sourceRevisionRef: string | null; createdAt: string | null };
export type DenPluginConfigObject = { id: string; objectType: DenPluginConfigObjectType; title: string; description: string | null; currentFileName: string | null; currentFileExtension: string | null; currentRelativePath: string | null; status: string; updatedAt: string | null; latestVersion: DenPluginConfigObjectVersion | null };
type DenPluginMembership = { id: string; pluginId: string; configObjectId: string; configObject?: DenPluginConfigObject };
type DenOrgPlugin = { id: string; name: string };
type DenOrgPluginResolved = { plugin: DenOrgPlugin; memberships: DenPluginMembership[] };

function getDenOrgGatewayProviders(payload: unknown): DenOrgGatewayProvider[] {
  const invalidPayload = () => new DenApiError(
    500,
    "invalid_gateway_providers_payload",
    "AI Gateway provider response was invalid.",
  );
  if (!isRecord(payload) || !Array.isArray(payload.inferenceProviders)) {
    throw invalidPayload();
  }

  return payload.inferenceProviders.map((provider: unknown) => {
    if (
      !isRecord(provider) ||
      typeof provider.id !== "string" || !provider.id.trim() ||
      typeof provider.providerId !== "string" || !provider.providerId.trim() ||
      typeof provider.name !== "string" || !provider.name.trim() ||
      provider.source !== "openwork_gateway"
    ) {
      throw invalidPayload();
    }
    return {
      id: provider.id,
      providerId: provider.providerId,
      name: provider.name,
      source: provider.source,
    };
  });
}

function parsePluginConfigObjectType(value: unknown): DenPluginConfigObjectType | null {
  if (value === "script") return "workflow";
  return value === "skill" || value === "agent" || value === "command" || value === "tool" ||
    value === "mcp" || value === "hook" || value === "context" || value === "custom" || value === "workflow"
    ? value
    : null;
}

function parsePluginConfigObjectVersion(value: unknown): DenPluginConfigObjectVersion | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  return {
    id: value.id,
    rawSourceText: typeof value.rawSourceText === "string" ? value.rawSourceText : null,
    normalizedPayloadJson: isRecord(value.normalizedPayloadJson) ? value.normalizedPayloadJson : null,
    sourceRevisionRef: typeof value.sourceRevisionRef === "string" ? value.sourceRevisionRef : null,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : null,
  };
}

function parsePluginConfigObject(value: unknown): DenPluginConfigObject | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.title !== "string") return null;
  const objectType = parsePluginConfigObjectType(value.objectType);
  if (!objectType) return null;
  return {
    id: value.id,
    objectType,
    title: value.title,
    description: typeof value.description === "string" ? value.description : null,
    currentFileName: typeof value.currentFileName === "string" ? value.currentFileName : null,
    currentFileExtension: typeof value.currentFileExtension === "string" ? value.currentFileExtension : null,
    currentRelativePath: typeof value.currentRelativePath === "string" ? value.currentRelativePath : null,
    status: typeof value.status === "string" ? value.status : "active",
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
    latestVersion: parsePluginConfigObjectVersion(value.latestVersion),
  };
}

function parsePluginMembership(value: unknown): DenPluginMembership | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.pluginId !== "string" || typeof value.configObjectId !== "string") {
    return null;
  }
  const configObject = parsePluginConfigObject(value.configObject);
  return {
    id: value.id,
    pluginId: value.pluginId,
    configObjectId: value.configObjectId,
    ...(configObject ? { configObject } : {}),
  };
}
function getOrgPluginResolved(plugin: DenOrgPlugin, payload: unknown): DenOrgPluginResolved {
  const memberships = isRecord(payload) && Array.isArray(payload.items)
    ? payload.items.flatMap((item) => {
        const membership = parsePluginMembership(item);
        return membership ? [membership] : [];
      })
    : [];
  return { plugin, memberships };
}

function hasModeledObjectType(value: unknown): boolean {
  return !isRecord(value) || typeof value.objectType !== "string" || parsePluginConfigObjectType(value.objectType) !== null;
}

function getAssignedMarketplaceCapabilities(payload: unknown): DenAssignedMarketplaceCapability[] {
  if (!isRecord(payload) || !Array.isArray(payload.items)) return [];
  return payload.items.flatMap((item) => {
    if (
      !isRecord(item)
      || typeof item.configObjectId !== "string"
      || (item.marketplaceId !== null && typeof item.marketplaceId !== "string")
      || typeof item.objectType !== "string"
      || typeof item.pluginId !== "string"
    ) {
      return [];
    }
    const objectType = parsePluginConfigObjectType(item.objectType);
    return objectType ? [{
      configObjectId: item.configObjectId,
      marketplaceId: item.marketplaceId,
      objectType,
      pluginId: item.pluginId,
    }] : [];
  });
}

function getMeLibraryPlugins(payload: unknown): DenMeLibraryPlugin[] {
  if (!isRecord(payload) || !Array.isArray(payload.items)) return [];
  return payload.items.flatMap((item) => {
    if (!isRecord(item) || item.type !== "plugin" || typeof item.id !== "string" || typeof item.name !== "string") {
      return [];
    }
    return [{
      id: item.id,
      name: item.name,
      description: typeof item.description === "string" ? item.description : null,
    }];
  });
}

// new code: wraps the /v1/features filter from getDeploymentFeatures, minus its fetch.
function deploymentFeatures(payload: unknown): Record<string, boolean> {
  const features = isRecord(payload) && isRecord(payload.features) ? payload.features : {};
  return Object.fromEntries(Object.entries(features).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
}

// new code: wraps how requestJson turns an error body into DenApiError's code, minus its fetch.
function errorCode(payload: unknown): string {
  const code = isRecord(payload) && typeof payload.error === "string" ? payload.error : "request_failed";
  return code;
}

// new code: exports for accepts.ts; the copied declarations above keep their original modifiers.
export {
  DEN_SESSION_TERMINATION_CODES,
  deploymentFeatures,
  errorCode,
  getAssignedMarketplaceCapabilities,
  getDenOrgGatewayProviders,
  getExchangeConnectEnabled,
  getExchangeOrganization,
  getMeLibraryPlugins,
  getOrgList,
  getOrgPluginResolved,
  getToken,
  getUser,
  hasModeledObjectType,
  isRecord,
  readRuntimeConfigDenApiUrl,
};
