export const POCKET_PROVIDER_ID = "pocket-id";

export const OIDC_SCOPES = ["openid", "profile", "email", "groups"] as const;

export type PocketClaims = {
  sub: string;
  email: string;
  name: string | null;
  groups: string[];
};

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

/** Pocket ID's claims, or null when `sub` or `email` is missing or `groups` is not a list of names. */
export function parsePocketClaims(profile: unknown): PocketClaims | null {
  if (typeof profile !== "object" || profile === null) return null;
  const { sub, email, name, groups } = profile as Record<string, unknown>;
  if (!nonEmpty(sub) || !nonEmpty(email)) return null;
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === "string")) {
    return null;
  }
  return {
    sub,
    email,
    name: nonEmpty(name) ? name : null,
    groups: [...groups],
  };
}
