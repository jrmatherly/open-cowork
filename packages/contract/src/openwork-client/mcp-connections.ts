// Copied from different-ai/openwork apps/app/src/app/lib/den.ts @ cd51d80 (verbatim function bodies).
// Copied from different-ai/openwork apps/app/src/react-app/domains/connections/connection-sign-in-problem.ts @ cd51d80 (verbatim function bodies).
// Copied from different-ai/openwork packages/types/src/den/connection-state.ts @ cd51d80 (verbatim function bodies).
// Re-copied at v0.18.81: DenExternalMcpPreset; the connection, preset and connect-start parsers.
// Re-copied at v0.18.84: DenExternalMcpConnection and its parser; connectPollOutcome.
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Local stubs for the sources' imports: isRecord (den.ts's own, from ./den-parsers) and
// ConnectionRepairFacts (declared in connection-state.ts above the copied function).
import { isRecord } from "./den-parsers.js";
import {
  type McpRegistrationStatus,
  mcpRegistrationStatusSchema,
} from "./mcp-registration.js";

// new code: local stub for the type connection-state.ts declares above the copied function.
type ConnectionRepairFacts = {
  needsReconnect?: boolean;
  missingFeatures?: readonly string[];
  reconnectActionOwner?: string | null;
};

export type DenExternalMcpConnection = {
  readiness?: {
    status: "ready" | "could_not_verify";
    checkedAt: string;
    lastSuccessfulAt: string | null;
    reason: string | null;
    failure?: DenConnectionReadinessFailure | null;
    referenceId?: string;
    providerSettingsUrl?: string;
  } | null;
  setupRequired?: boolean;
  credentialHealth?: "unknown" | "ready" | "reconnect_required";
  id: string;
  name: string;
  url: string;
  authType: "oauth" | "apikey" | "none";
  credentialMode: "shared" | "per_member";
  exposeDirectly: boolean;
  connected: boolean;
  connectedAt: string | null;
  connectedForMe: boolean;
  reauthorizeSupported?: boolean;
  needsReconnect?: boolean;
  issuerReviewRequired?: boolean;
  reconnectActionOwner?: "member" | "organization_admin" | null;
  missingFeatures?: string[];
  externalAccountId?: string | null;
  grantedScopes?: string[];
  tenantId?: string | null;
  nativeProviderKey?: string | null;
};

export type DenExternalMcpPreset = {
  registrationStatus?: McpRegistrationStatus;
  presetId: string;
  displayName: string;
  description: string;
  url: string;
  authType: "oauth" | "apikey" | "none";
  requiresOAuthClient?: boolean;
  defaultOAuthClientId?: string;
};

export type DenMcpConnectionConnectStart = {
  status: "connected" | "needs_auth";
  authorizeUrl: string | null;
};

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

const CONNECTION_READINESS_FAILURES = ["sign_in_required", "sign_in_rejected", "setup_required", "provider_setup_required", "unavailable", "timed_out", "settings_changed", "tools_unreadable"] as const;
export type DenConnectionReadinessFailure = (typeof CONNECTION_READINESS_FAILURES)[number];

function parseConnectionReadinessFailure(value: unknown): DenConnectionReadinessFailure | null {
  return CONNECTION_READINESS_FAILURES.find((failure) => failure === value) ?? null;
}

export function parseConnectionReadiness(value: unknown): DenExternalMcpConnection["readiness"] {
  if (value === undefined) return undefined;
  if (!isRecord(value) || (value.status !== "ready" && value.status !== "could_not_verify")
    || typeof value.checkedAt !== "string" || !Number.isFinite(Date.parse(value.checkedAt))) return null;
  return {
    status: value.status,
    checkedAt: value.checkedAt,
    lastSuccessfulAt: typeof value.lastSuccessfulAt === "string" ? value.lastSuccessfulAt : null,
    reason: typeof value.reason === "string" ? value.reason : null,
    failure: parseConnectionReadinessFailure(value.failure),
    ...(typeof value.referenceId === "string" && value.referenceId.trim() ? { referenceId: value.referenceId } : {}),
    ...(typeof value.providerSettingsUrl === "string" && value.providerSettingsUrl.trim() ? { providerSettingsUrl: value.providerSettingsUrl } : {}),
  };
}

function parseDenExternalMcpConnection(value: unknown): DenExternalMcpConnection | null {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.url !== "string" ||
    (value.authType !== "oauth" && value.authType !== "apikey" && value.authType !== "none") ||
    (value.credentialMode !== "shared" && value.credentialMode !== "per_member")
  ) {
    return null;
  }

  return {
    id: value.id,
    ...(value.readiness !== undefined ? { readiness: parseConnectionReadiness(value.readiness) } : {}),
    ...(typeof value.setupRequired === "boolean" ? { setupRequired: value.setupRequired } : {}),
    ...(value.credentialHealth === "unknown" || value.credentialHealth === "ready" || value.credentialHealth === "reconnect_required"
      ? { credentialHealth: value.credentialHealth } : {}),
    name: value.name,
    url: value.url,
    authType: value.authType,
    credentialMode: value.credentialMode,
    exposeDirectly: value.exposeDirectly === true,
    connected: value.connected === true,
    connectedAt: typeof value.connectedAt === "string" ? value.connectedAt : null,
    connectedForMe: value.connectedForMe === true,
    reauthorizeSupported: value.reauthorizeSupported === true,
    ...(typeof value.needsReconnect === "boolean" ? { needsReconnect: value.needsReconnect } : {}),
    ...(typeof value.issuerReviewRequired === "boolean" ? { issuerReviewRequired: value.issuerReviewRequired } : {}),
    ...(value.reconnectActionOwner === "member" || value.reconnectActionOwner === "organization_admin" || value.reconnectActionOwner === null
      ? { reconnectActionOwner: value.reconnectActionOwner }
      : {}),
    ...(Array.isArray(value.missingFeatures) ? { missingFeatures: readStringArray(value.missingFeatures) } : {}),
    ...(typeof value.externalAccountId === "string" || value.externalAccountId === null ? { externalAccountId: value.externalAccountId } : {}),
    ...(Array.isArray(value.grantedScopes) ? { grantedScopes: readStringArray(value.grantedScopes) } : {}),
    ...(typeof value.tenantId === "string" || value.tenantId === null ? { tenantId: value.tenantId } : {}),
    ...(typeof value.nativeProviderKey === "string" || value.nativeProviderKey === null ? { nativeProviderKey: value.nativeProviderKey } : {}),
  };
}

function getDenExternalMcpConnections(payload: unknown): DenExternalMcpConnection[] {
  if (!isRecord(payload) || !Array.isArray(payload.connections)) {
    return [];
  }

  return payload.connections.flatMap((connection) => {
    const parsed = parseDenExternalMcpConnection(connection);
    return parsed ? [parsed] : [];
  });
}

function parseDenExternalMcpPreset(value: unknown): DenExternalMcpPreset | null {
  if (
    !isRecord(value) ||
    typeof value.presetId !== "string" ||
    typeof value.displayName !== "string" ||
    typeof value.description !== "string" ||
    typeof value.url !== "string" ||
    (value.authType !== "oauth" && value.authType !== "apikey" && value.authType !== "none")
  ) {
    return null;
  }

  const registration = mcpRegistrationStatusSchema.safeParse(value.registrationStatus);
  return {
    ...(registration.success ? { registrationStatus: registration.data } : {}),
    presetId: value.presetId,
    displayName: value.displayName,
    description: value.description,
    url: value.url,
    authType: value.authType,
    ...(value.requiresOAuthClient === true ? { requiresOAuthClient: true } : {}),
    ...(typeof value.defaultOAuthClientId === "string" && value.defaultOAuthClientId.trim()
      ? { defaultOAuthClientId: value.defaultOAuthClientId }
      : {}),
  };
}

function getDenExternalMcpPresets(payload: unknown): DenExternalMcpPreset[] {
  if (!isRecord(payload) || !Array.isArray(payload.presets)) {
    return [];
  }

  return payload.presets.flatMap((preset) => {
    const parsed = parseDenExternalMcpPreset(preset);
    return parsed ? [parsed] : [];
  });
}

function getDenMcpConnectionConnectStart(payload: unknown): DenMcpConnectionConnectStart | null {
  if (
    !isRecord(payload) ||
    (payload.status !== "connected" && payload.status !== "needs_auth")
  ) {
    return null;
  }

  return {
    status: payload.status,
    authorizeUrl: typeof payload.authorizeUrl === "string" ? payload.authorizeUrl : null,
  };
}

const PROVIDER_SETTINGS_PAGES: Record<string, string | null> = {
  "api.slack.com": "Open Slack app settings",
};

export type ProviderSettingsLink = { url: string; label: string };

export function providerSettingsLink(value: unknown, connectionName: string): ProviderSettingsLink | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!Object.hasOwn(PROVIDER_SETTINGS_PAGES, url.hostname)) return null;
  const label = PROVIDER_SETTINGS_PAGES[url.hostname] ?? `Open ${connectionName.trim() || "service"} settings`;
  return { url: url.toString(), label };
}

const FALLBACK_REASONS: Partial<Record<DenConnectionReadinessFailure, string>> = {
  provider_setup_required: "The service needs a setting changed before it can connect. Ask whoever manages the service's app to check its settings.",
  sign_in_rejected: "The service did not accept the sign-in. Try again.",
  sign_in_required: "Sign-in did not finish. Try again.",
};

export type ConnectionSignInProblem = {
  failure: DenConnectionReadinessFailure | null;
  reason: string;
  settings: ProviderSettingsLink | null;
};

type ProblemConnection = Pick<DenExternalMcpConnection, "name" | "readiness">;

function problemFrom(connection: ProblemConnection): ConnectionSignInProblem | null {
  const readiness = connection.readiness;
  if (!readiness || readiness.status !== "could_not_verify") return null;
  const failure = readiness.failure ?? null;
  const reason = readiness.reason?.trim() || (failure ? FALLBACK_REASONS[failure] : undefined) || "The last sign-in did not connect. Try again.";
  return {
    failure,
    reason,
    settings: failure === "provider_setup_required" ? providerSettingsLink(readiness.providerSettingsUrl, connection.name) : null,
  };
}

export function providerSetupProblem(connection: ProblemConnection): ConnectionSignInProblem | null {
  const problem = problemFrom(connection);
  return problem?.failure === "provider_setup_required" ? problem : null;
}

export type ConnectAttempt = {
  startedAt: number;
  previousCheckedAt: string | null;
};

const CLOCK_SKEW_MS = 60_000;

export type ConnectPollOutcome =
  | { kind: "connected" }
  | { kind: "failed"; problem: ConnectionSignInProblem }
  | { kind: "waiting" };

export function connectPollOutcome(
  match: (ProblemConnection & Pick<DenExternalMcpConnection, "connectedForMe" | "connectedAt">) | undefined,
  attempt: ConnectAttempt,
  options: { previousConnectedAt: string | null; reconnectPending: boolean },
): ConnectPollOutcome {
  if (!match) return { kind: "waiting" };
  if (match.connectedForMe && !options.reconnectPending && typeof match.connectedAt === "string"
    && match.connectedAt.length > 0 && (!options.previousConnectedAt || match.connectedAt > options.previousConnectedAt)) {
    return { kind: "connected" };
  }
  const readiness = match.readiness;
  if (!readiness || readiness.status !== "could_not_verify" || readiness.checkedAt === attempt.previousCheckedAt) return { kind: "waiting" };
  const checkedAt = Date.parse(readiness.checkedAt);
  if (!Number.isFinite(checkedAt) || checkedAt < attempt.startedAt - CLOCK_SKEW_MS) return { kind: "waiting" };
  const problem = problemFrom(match);
  return problem ? { kind: "failed", problem } : { kind: "waiting" };
}

export function connectionNeedsReconnect(connection: Pick<ConnectionRepairFacts, "needsReconnect" | "missingFeatures">): boolean {
  return connection.needsReconnect === true || (connection.missingFeatures?.length ?? 0) > 0;
}

// new code: the source keeps these module-private; the contract's accepts functions call them.
export {
  getDenExternalMcpConnections,
  getDenExternalMcpPresets,
  getDenMcpConnectionConnectStart,
  parseDenExternalMcpConnection,
  readStringArray,
};
