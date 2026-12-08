import { type Db, hashToken, mintToken, parseToken } from "@open-cowork/core";

export type ClientKind = "desktop" | "cli" | "workspace" | "automation";
export type McpScope = "mcp:read" | "mcp:write";

export const MCP_SCOPES: readonly McpScope[] = ["mcp:read", "mcp:write"];
export const MCP_TOKEN_TTL_MS = 72 * 60 * 60 * 1000;

export type McpTokenRow = {
  id: string;
  user_id: string;
  client_kind: ClientKind;
  client_id: string;
  subject_ref: string | null;
  scopes: string[];
  created_at: Date;
  expires_at: Date;
  last_used_at: Date | null;
};

export type MintedToken = { token: string; tokenId: string; expiresAt: Date };

/** The `client_id` vMCP sees; for `desktop` the session in `subject_ref` is not part of it. */
export function clientIdFor(row: {
  client_kind: ClientKind;
  subject_ref: string | null;
  user_id: string;
}): string {
  switch (row.client_kind) {
    case "desktop":
      return "openwork-desktop";
    case "cli":
      return "opencode-cli";
    case "workspace":
      return `workspace:${row.user_id}`;
    case "automation":
      return `automation:${row.subject_ref}`;
  }
}

/** Mints one token and touches no other row. */
export async function mintMcpToken(
  db: Db,
  input: {
    userId: string;
    clientKind: ClientKind;
    subjectRef: string | null;
    scopes: McpScope[];
    now?: Date;
  },
): Promise<MintedToken> {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + MCP_TOKEN_TTL_MS);
  const { token, sha256 } = mintToken("mcp");
  const row = await db.kysely
    .insertInto("app.mcp_tokens")
    .values({
      sha256,
      user_id: input.userId,
      client_kind: input.clientKind,
      client_id: clientIdFor({
        client_kind: input.clientKind,
        subject_ref: input.subjectRef,
        user_id: input.userId,
      }),
      subject_ref: input.subjectRef,
      scopes: input.scopes,
      created_at: now,
      expires_at: expiresAt,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { token, tokenId: row.id, expiresAt };
}

/** A desktop token keyed to its desktop or browser session. Older tokens of that session are bounded on this one's first use (introspection), never here. */
export function mintDesktopToken(
  db: Db,
  userId: string,
  sessionId: string,
  scopes: McpScope[],
  now?: Date,
): Promise<MintedToken> {
  return mintMcpToken(db, {
    userId,
    clientKind: "desktop",
    subjectRef: sessionId,
    scopes,
    now,
  });
}

/** OpenCode v1 reads its remote config once per instance, so an earlier CLI token stays in use: this shortens nothing. */
export function mintCliToken(
  db: Db,
  userId: string,
  now?: Date,
): Promise<MintedToken> {
  return mintMcpToken(db, {
    userId,
    clientKind: "cli",
    subjectRef: null,
    scopes: [...MCP_SCOPES],
    now,
  });
}

/** The live row for `token`, or null when malformed, unknown, revoked or expired. */
export async function findActiveMcpToken(
  db: Db,
  token: string,
  now: Date = new Date(),
): Promise<McpTokenRow | null> {
  const raw = parseToken("mcp", token);
  if (raw === null) return null;
  const row = await db.kysely
    .selectFrom("app.mcp_tokens")
    .select([
      "id",
      "user_id",
      "client_kind",
      "client_id",
      "subject_ref",
      "scopes",
      "created_at",
      "expires_at",
      "last_used_at",
    ])
    .where("sha256", "=", hashToken(raw))
    .where("revoked_at", "is", null)
    .where("expires_at", ">", now)
    .executeTakeFirst();
  return row ?? null;
}
