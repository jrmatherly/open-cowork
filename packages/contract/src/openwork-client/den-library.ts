// Copied from different-ai/openwork apps/app/src/app/lib/den-library.ts @ v0.18.82 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the org directory reader is copied. No local stubs.
export type DenLibraryTeam = {
  id: string;
  name: string;
  memberIds: string[];
};

export type DenLibraryMember = {
  id: string;
  name: string;
  email: string | null;
};

export type DenLibraryOrgDirectory = {
  currentMemberId: string | null;
  canSetUpConnectors?: boolean;
  ownerName?: string;
  members: DenLibraryMember[];
  teams: DenLibraryTeam[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const readString = (value: unknown) => (typeof value === "string" ? value : null);

export function parseDenLibraryOrgDirectory(payload: unknown): DenLibraryOrgDirectory {
  const root = isRecord(payload) ? payload : {};
  const currentMember = isRecord(root.currentMember) ? root.currentMember : null;
  const members = Array.isArray(root.members)
    ? root.members.flatMap((member): DenLibraryMember[] => {
      if (!isRecord(member) || typeof member.id !== "string") return [];
      const user = isRecord(member.user) ? member.user : null;
      const email = readString(user?.email);
      const name = readString(user?.name)?.trim() || email || member.id;
      return [{ id: member.id, name, email }];
    })
    : [];
  const teams = Array.isArray(root.teams)
    ? root.teams.flatMap((team): DenLibraryTeam[] => {
      if (!isRecord(team) || typeof team.id !== "string" || typeof team.name !== "string") return [];
      const memberIds = Array.isArray(team.memberIds)
        ? team.memberIds.filter((id): id is string => typeof id === "string")
        : [];
      return [{ id: team.id, name: team.name, memberIds }];
    })
    : [];
  const permissions = currentMember?.permissions;
  const owner = isRecord(root.organization) && isRecord(root.organization.owner) ? root.organization.owner : null;
  const ownerName = readString(owner?.name)?.trim();
  return {
    currentMemberId: readString(currentMember?.id), members, teams,
    ...(Array.isArray(permissions) ? { canSetUpConnectors: permissions.includes("connections.manage") && permissions.includes("connections.view") } : {}),
    ...(ownerName && owner?.memberId !== currentMember?.id ? { ownerName } : {}),
  };
}
