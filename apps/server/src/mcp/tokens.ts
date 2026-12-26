import { createHmac, hkdfSync } from "node:crypto";
import {
  type Db,
  hashToken,
  type Keyring,
  mintToken,
  parseToken,
  sql,
  TOKEN_PREFIX,
  type Tx,
} from "@open-cowork/core";
import { isUuid } from "../http/uuid.js";

export type ClientKind =
  | "desktop"
  | "cli"
  | "workspace"
  | "automation"
  | "artifact"
  | "app-host";
/** The kinds that act for a member: a grant can name them, and a notification can come from them. */
export type MemberClientKind = Exclude<ClientKind, "artifact" | "app-host">;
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

/** The skill canary's principal: no user, no row, known only to introspection. */
export const CANARY_CLIENT_ID = "open-cowork-canary";
/** A skill URI no catalog lists; the canary reads it to catch a backend that serves unlisted ones. */
export const ABSENT_SKILL_URI = "skill://open-cowork-canary-absent/SKILL.md";
export const CANARY_WINDOW_MS = 60 * 60_000;

const derived = new WeakMap<Buffer, Buffer>();

/** The canary's bearer for hour `window` under the keyring's current key. HKDF keeps the keyring key from doing a second job raw. */
export function canaryTokenFor(keyring: Keyring, window: number): string {
  const key = keyring.keys.get(keyring.current);
  if (key === undefined) throw new Error("The keyring has no current key");
  let k = derived.get(key);
  if (k === undefined) {
    k = Buffer.from(
      hkdfSync(
        "sha256",
        key,
        Buffer.alloc(0),
        "open-cowork skill-canary v1",
        32,
      ),
    );
    derived.set(key, k);
  }
  const mac = createHmac("sha256", k).update(`skill-canary:${window}`);
  return `${TOKEN_PREFIX.mcp}${mac.digest("base64url")}`;
}

/** The canary's bearer for the hour holding `at`. */
export const canaryToken = (keyring: Keyring, at: number): string =>
  canaryTokenFor(keyring, Math.floor(at / CANARY_WINDOW_MS));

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
    case "artifact":
      return `artifact:${row.user_id}`;
    case "app-host":
      return `app-host:${row.user_id}`;
  }
}

/** Mints one token and touches no other row. */
export async function mintMcpToken(
  db: Db | Tx,
  input: {
    userId: string;
    clientKind: ClientKind;
    subjectRef: string | null;
    scopes: McpScope[];
    now?: Date;
    ttlMs?: number;
  },
): Promise<MintedToken> {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? MCP_TOKEN_TTL_MS));
  const { token, sha256 } = mintToken("mcp");
  const row = await ("kysely" in db ? db.kysely : db)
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
  db: Db | Tx,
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

/**
 * What a desktop's app host opens app pages with (D108). It ends with its desktop session, and at the
 * expiry the session had here: the desktop never renews it (openwork#7917), so a newer one shortens no other.
 */
export function mintAppHostToken(
  db: Db | Tx,
  userId: string,
  sessionId: string,
  expiresAt: Date,
  now: Date = new Date(),
): Promise<MintedToken> {
  return mintMcpToken(db, {
    userId,
    clientKind: "app-host",
    subjectRef: sessionId,
    scopes: ["mcp:read"],
    now,
    ttlMs: expiresAt.getTime() - now.getTime(),
  });
}

/** OpenCode v1 reads its remote config once per instance, so an earlier CLI token stays in use: this shortens nothing. */
export function mintCliToken(
  db: Db | Tx,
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

/** Whether `id` names a desktop session nobody ended, or a browser session, whose row a sign-out deletes. */
async function sessionExists(db: Db, id: string): Promise<boolean> {
  if (!isUuid(id)) {
    const { rows } =
      await sql`select 1 from auth.session where id = ${id}`.execute(db.kysely);
    return rows.length > 0;
  }
  const row = await db.kysely
    .selectFrom("app.sessions_desktop")
    .select("id")
    .where("id", "=", id)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return row !== undefined;
}

/** The live row for `token`, or null when malformed, unknown, revoked, expired, a CLI token whose owner has no active model key, or a desktop or app host token whose session has ended. */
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
  if (row === undefined) return null;
  // A CLI token is minted with the model key, so it lives only while that user has an active key (fail-closed if the revoke event was missed).
  if (row.client_kind === "cli") {
    const key = await db.kysely
      .selectFrom("app.llm_keys")
      .select("id")
      .where("user_id", "=", row.user_id)
      .where("status", "=", "active")
      .executeTakeFirst();
    if (key === undefined) return null;
  }
  // A sign-out revokes its session's tokens in a second write, which can fail. A page call's own token names no session.
  if (
    row.client_kind === "desktop" &&
    row.subject_ref !== null &&
    !(await sessionExists(db, row.subject_ref))
  )
    return null;
  // This kind lives for weeks, so it does not rely on the revocation at sign-out alone.
  if (row.client_kind === "app-host") {
    const session = await db.kysely
      .selectFrom("app.sessions_desktop")
      .select("id")
      .where("id", "=", row.subject_ref)
      .where("user_id", "=", row.user_id)
      .where("revoked_at", "is", null)
      .where("expires_at", ">", now)
      .executeTakeFirst();
    if (session === undefined) return null;
  }
  return row;
}

export type WorkloadSubject =
  | { kind: "workspace"; userId: string }
  | { kind: "automation"; userId: string; automationId: string };

/** The longest automation run. Older automation tokens stay valid this long after a newer one's first use. */
export const MAX_ACTIVE_DEADLINE_SECONDS = 7200;

/** `<origin>/mcp/agent/connections/tools`: the `tools` MCP entry and the token audience. */
export function MCP_TOOLS_URL(baseUrl: string): string {
  return `${new URL(baseUrl).origin}/mcp/agent/connections/tools`;
}

/** A token for a workspace or automation pod. Earlier tokens are never shortened here: they are bounded when this one is first used (introspection). */
export function mintWorkloadToken(
  db: Db,
  subject: WorkloadSubject,
  now?: Date,
): Promise<MintedToken> {
  return mintMcpToken(db, {
    userId: subject.userId,
    clientKind: subject.kind,
    subjectRef:
      subject.kind === "workspace" ? subject.userId : subject.automationId,
    scopes: [...MCP_SCOPES],
    now,
  });
}

/** Revokes every live token of one workspace or automation now; returns how many. */
export async function revokeWorkloadTokens(
  db: Db | Tx,
  subject: { kind: "workspace" | "automation"; subjectRef: string },
  now: Date = new Date(),
): Promise<number> {
  const r = await ("kysely" in db ? db.kysely : db)
    .updateTable("app.mcp_tokens")
    .set({ revoked_at: now })
    .where("client_kind", "=", subject.kind)
    .where("subject_ref", "=", subject.subjectRef)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}

/** Revokes every live token minted from the desktop or browser session `sessionId`. Call it once the session's end can no longer be missed by a mint, which holds the session's row. */
export async function revokeSessionTokens(
  db: Db | Tx,
  sessionId: string,
  now: Date = new Date(),
): Promise<void> {
  await ("kysely" in db ? db.kysely : db)
    .updateTable("app.mcp_tokens")
    .set({ revoked_at: now })
    .where("client_kind", "in", ["desktop", "app-host"])
    .where("subject_ref", "=", sessionId)
    .where("revoked_at", "is", null)
    .execute();
}

/** Revokes the one token `tokenId` if it is live; says whether it did. Its subject's other tokens stay live. */
export async function revokeMcpToken(
  db: Db | Tx,
  tokenId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const r = await ("kysely" in db ? db.kysely : db)
    .updateTable("app.mcp_tokens")
    .set({ revoked_at: now })
    .where("id", "=", tokenId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return r.numUpdatedRows > 0n;
}

/** Revokes every live CLI token of `userId` now; returns how many. Pass the transaction that ends the model key they were minted with. */
export async function revokeCliTokens(
  db: Db | Tx,
  userId: string,
  now: Date = new Date(),
): Promise<number> {
  const r = await ("kysely" in db ? db.kysely : db)
    .updateTable("app.mcp_tokens")
    .set({ revoked_at: now })
    .where("client_kind", "=", "cli")
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Deletes tokens dead (expired or revoked) for over a week; returns how many. Only dead credentials, so no audit row. */
export async function purgeDeadMcpTokens(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - WEEK_MS);
  const r = await db.kysely
    .deleteFrom("app.mcp_tokens")
    .where((eb) =>
      eb.or([eb("expires_at", "<", cutoff), eb("revoked_at", "<", cutoff)]),
    )
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}
