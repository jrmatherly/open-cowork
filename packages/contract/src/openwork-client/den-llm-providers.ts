// Copied from different-ai/openwork apps/app/src/app/lib/den.ts @ cd51d80 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Local stub for the source's own helper: isRecord (den.ts:583, from ./den-parsers).
import { isRecord } from "./den-parsers.js";

export type DenOrgLlmProviderModel = {
  id: string;
  name: string;
  config: Record<string, unknown>;
  createdAt: string | null;
};

export type DenOrgLlmProviderAccess = {
  allMembers: boolean;
  teamNames: string[];
  memberCount: number;
};

export type DenOrgLlmProvider = {
  id: string;
  source: "models_dev" | "custom" | "openwork";
  providerId: string;
  name: string;
  providerConfig: Record<string, unknown>;
  hasApiKey: boolean;
  runtimeEnvKeys?: string[];
  hasMyCredential?: boolean;
  credentialMode?: "shared" | "per_member";
  access?: DenOrgLlmProviderAccess;
  models: DenOrgLlmProviderModel[];
  pinnedModelIds?: string[];
  createdAt: string | null;
  updatedAt: string | null;
};

function parseStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
  return value;
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseDenOrgLlmProviderModel(value: unknown): DenOrgLlmProviderModel | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") {
    return null;
  }

  return {
    id: value.id,
    name: value.name,
    config: parseJsonRecord(value.config),
    createdAt: typeof value.createdAt === "string" ? value.createdAt : null,
  };
}

function parseDenOrgLlmProviderAccess(value: Record<string, unknown>): DenOrgLlmProviderAccess {
  const teams = Array.isArray(value.teams) ? value.teams : [];
  return {
    allMembers: value.allMembers === true,
    teamNames: teams.flatMap((team) => isRecord(team) && typeof team.name === "string" && team.name.trim() ? [team.name.trim()] : []),
    memberCount: Array.isArray(value.members) ? value.members.length : 0,
  };
}

function parseDenOrgLlmProvider(value: unknown): DenOrgLlmProvider | null {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.providerId !== "string" ||
    typeof value.name !== "string" ||
    (value.source !== "models_dev" &&
      value.source !== "custom" &&
      value.source !== "openwork")
  ) {
    return null;
  }

  return {
    id: value.id,
    source: value.source,
    providerId: value.providerId,
    name: value.name,
    providerConfig: parseJsonRecord(value.providerConfig),
    hasApiKey: value.hasApiKey === true,
    runtimeEnvKeys: parseStringList(value.runtimeEnvKeys),
    pinnedModelIds: [...new Set(parseStringList(value.pinnedModelIds))],
    ...(typeof value.hasMyCredential === "boolean" ? { hasMyCredential: value.hasMyCredential } : {}),
    ...(value.credentialMode === "shared" || value.credentialMode === "per_member" ? { credentialMode: value.credentialMode } : {}),
    ...(isRecord(value.access) ? { access: parseDenOrgLlmProviderAccess(value.access) } : {}),
    models: Array.isArray(value.models)
      ? value.models.flatMap((model) => {
          const parsed = parseDenOrgLlmProviderModel(model);
          return parsed ? [parsed] : [];
        })
      : [],
    createdAt: typeof value.createdAt === "string" ? value.createdAt : null,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
  };
}

function getDenOrgLlmProviders(payload: unknown): DenOrgLlmProvider[] {
  if (!isRecord(payload) || !Array.isArray(payload.llmProviders)) {
    return [];
  }

  return payload.llmProviders.flatMap((provider) => {
    const parsed = parseDenOrgLlmProvider(provider);
    return parsed ? [parsed] : [];
  });
}

// new code: the export the contract check uses.
export { getDenOrgLlmProviders };
