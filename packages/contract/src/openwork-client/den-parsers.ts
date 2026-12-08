// Copied from different-ai/openwork apps/app/src/app/lib/den.ts @ cd51d80 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Local stubs for the source's imports: DenUser (from ./den-types).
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
  getExchangeConnectEnabled,
  getExchangeOrganization,
  getOrgList,
  getToken,
  getUser,
  isRecord,
  readRuntimeConfigDenApiUrl,
};
