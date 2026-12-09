// Copied from different-ai/openwork apps/server/src/cloud-provider-sync.ts @ cd51d80 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Local stubs for the source's imports: GatewayUsableModel and GatewayAuthorizationRequest
// (@openwork/types/den/gateway) and readProviderEnvNames (packages/types/src/managed-provider-config.ts:37-39).

// new code: local stubs for the imported gateway types; only the picked fields matter here.
type GatewayUsableModel = {
  upstreamModelId?: string;
  modelGroupId?: string;
  modelGroupName?: string;
  credentialSetId?: string;
  credentialSetName?: string;
};
type GatewayAuthorizationRequest = Record<string, unknown>;

type JsonRecord = Record<string, unknown>;

type DenProviderModel = {
  id: string;
  name: string;
  config: JsonRecord;
} & Partial<Pick<GatewayUsableModel, "upstreamModelId" | "modelGroupId" | "modelGroupName" | "credentialSetId" | "credentialSetName">>;

type DenProvider = {
  id: string;
  providerId: string;
  name: string;
  source: string | null;
  updatedAt: string | null;
  providerConfig: JsonRecord;
  models: DenProviderModel[];
  pinnedModelIds: string[];
};

type DenProviderConnection = DenProvider & {
  apiKey: string | null;
  apiKeys: Record<string, string> | null;
  memberCredentialState: "missing" | "active" | "blocked" | "stale" | "error" | null;
  declaredEnvNames: string[];
  credentialStatus: "ready" | "member_auth_required" | "org_credential_missing" | null;
  authUrl: string | null;
  authorizationRequests?: GatewayAuthorizationRequest[];
};

// new code: local stub for managed-provider-config.ts:37-39, whose readStringList is identical to this file's.
function readProviderEnvNames(providerConfig: JsonRecord): string[] {
  return readStringList(providerConfig.env);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequiredString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readOptionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

function parseJsonRecord(value: unknown): JsonRecord {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseApiKeys(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const entries: Array<[string, string]> = [];
  for (const [key, credential] of Object.entries(value)) {
    if (typeof credential === "string" && credential.trim().length > 0) {
      entries.push([key, credential]);
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function parseModel(value: unknown): DenProviderModel | null {
  if (!isRecord(value)) return null;
  const id = readRequiredString(value.id);
  const name = readRequiredString(value.name);
  if (!id || !name || (!isRecord(value.config) && typeof value.config !== "string")) return null;
  return {
    id, name, config: parseJsonRecord(value.config),
    upstreamModelId: readOptionalString(value.upstreamModelId) ?? undefined,
    modelGroupId: readOptionalString(value.modelGroupId) ?? undefined,
    modelGroupName: readOptionalString(value.modelGroupName) ?? undefined,
    credentialSetId: readOptionalString(value.credentialSetId) ?? undefined,
    credentialSetName: readOptionalString(value.credentialSetName) ?? undefined,
  };
}

function parseProvider(value: unknown, idPattern: RegExp = /^lpr_/i): DenProvider | null {
  if (!isRecord(value)) return null;
  const id = readRequiredString(value.id);
  const providerId = readRequiredString(value.providerId);
  const name = readRequiredString(value.name);
  if (!id || !idPattern.test(id) || !providerId || !name || !Array.isArray(value.models)) return null;

  const models: DenProviderModel[] = [];
  for (const modelValue of value.models) {
    const model = parseModel(modelValue);
    if (!model) return null;
    models.push(model);
  }

  return {
    id,
    providerId,
    name,
    source: readOptionalString(value.source),
    updatedAt: readOptionalString(value.updatedAt),
    providerConfig: parseJsonRecord(value.providerConfig),
    models,
    pinnedModelIds: [...new Set(readStringList(value.pinnedModelIds))].filter((id) => models.some((model) => model.id === id)),
  };
}

function parseProviderList(payload: unknown): DenProvider[] {
  if (!isRecord(payload) || !Array.isArray(payload.llmProviders)) {
    throw new Error("den_llm_provider_list_invalid_response");
  }
  const providers: DenProvider[] = [];
  for (const value of payload.llmProviders) {
    const provider = parseProvider(value);
    if (!provider) throw new Error("den_llm_provider_list_invalid_response");
    providers.push(provider);
  }
  return providers;
}

function parseProviderConnection(payload: unknown, listed: DenProvider): DenProviderConnection {
  const expectedId = listed.id;
  if (!isRecord(payload) || !isRecord(payload.llmProvider)) {
    throw new Error(`den_llm_provider_connect_invalid_response_${expectedId}`);
  }
  const provider = parseProvider(payload.llmProvider);
  if (!provider || provider.id !== expectedId) {
    throw new Error(`den_llm_provider_connect_invalid_response_${expectedId}`);
  }
  const memberCredential = payload.llmProvider.memberCredential;
  const memberCredentialState = isRecord(memberCredential)
    && (memberCredential.state === "missing"
      || memberCredential.state === "active"
      || memberCredential.state === "blocked"
      || memberCredential.state === "stale"
      || memberCredential.state === "error")
    ? memberCredential.state
    : null;
  if (memberCredential !== undefined && memberCredentialState === null) {
    throw new Error(`den_llm_provider_connect_invalid_response_${expectedId}`);
  }
  return {
    ...provider,
    apiKey: typeof payload.llmProvider.apiKey === "string" ? payload.llmProvider.apiKey : null,
    apiKeys: parseApiKeys(payload.llmProvider.apiKeys),
    memberCredentialState,
    declaredEnvNames: readProviderEnvNames(listed.providerConfig),
    credentialStatus: null,
    authUrl: null,
  };
}

// new code: the exports the contract checks use.
export type { DenProvider };
export { parseProviderConnection, parseProviderList };
