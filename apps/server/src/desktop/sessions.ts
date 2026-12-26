import {
  hashToken,
  mintToken,
  parseToken,
  type Tx,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";

export const DESKTOP_SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
/** Extend at most once a day, so a busy client does not write on every request. */
export const SLIDE_AFTER_MS = 24 * 3600 * 1000;
/** A workspace web UI's session: shorter, slides hourly, and never outlives a week from sign-in. */
export const WORKSPACE_SESSION_TTL_MS = 12 * 3600 * 1000;
export const WORKSPACE_SLIDE_AFTER_MS = 3600 * 1000;
export const WORKSPACE_SESSION_MAX_MS = 7 * 24 * 3600 * 1000;

type Via = "handoff" | "device" | "workspace";

const LIFETIME: Record<
  Via,
  { ttl: number; slideAfter: number; maxAge: number }
> = {
  handoff: {
    ttl: DESKTOP_SESSION_TTL_MS,
    slideAfter: SLIDE_AFTER_MS,
    maxAge: Number.POSITIVE_INFINITY,
  },
  device: {
    ttl: DESKTOP_SESSION_TTL_MS,
    slideAfter: SLIDE_AFTER_MS,
    maxAge: Number.POSITIVE_INFINITY,
  },
  workspace: {
    ttl: WORKSPACE_SESSION_TTL_MS,
    slideAfter: WORKSPACE_SLIDE_AFTER_MS,
    maxAge: WORKSPACE_SESSION_MAX_MS,
  },
};

/**
 * A workspace session or `web` grant is good only on its owner's ws- host
 * (`wsOwner`); any other only off every ws- host.
 */
export function onItsHost(
  workspace: boolean,
  userId: string,
  wsOwner: string | undefined,
): boolean {
  return workspace ? wsOwner === userId : wsOwner === undefined;
}

export type DesktopSession = {
  id: string;
  userId: string;
  orgId: string | null;
  via: Via;
  expiresAt: Date;
};

/** Mints an `ocw_s_` token and stores only its hash. */
export async function createDesktopSession(
  deps: Pick<ServerDeps, "db" | "now">,
  opts: {
    userId: string;
    orgId: string;
    via: Via;
    userAgent?: string;
  },
  trx?: Tx,
): Promise<{ token: string; expiresAt: Date }> {
  const now = new Date(deps.now());
  const expiresAt = new Date(now.getTime() + LIFETIME[opts.via].ttl);
  const { token, sha256 } = mintToken("session");
  await (trx ?? deps.db.kysely)
    .insertInto("app.sessions_desktop")
    .values({
      sha256,
      user_id: opts.userId,
      org_id: opts.orgId,
      via: opts.via,
      user_agent: opts.userAgent ?? null,
      created_at: now,
      last_used_at: now,
      expires_at: expiresAt,
    })
    .execute();
  return { token, expiresAt };
}

/**
 * The live session `token` names, refused off its host (`onItsHost`). A live
 * use slides `expires_at` to now + 30 days and stamps `last_used_at`, at most
 * once per `SLIDE_AFTER_MS`; a workspace session slides to now + 12 h hourly,
 * capped at 7 days from creation.
 */
export async function resolveDesktopSession(
  deps: Pick<ServerDeps, "db" | "now">,
  token: string,
  wsOwner?: string,
): Promise<
  | { ok: true; session: DesktopSession }
  | { ok: false; code: "invalid_token" | "session_expired" | "session_revoked" }
> {
  const parsed = parseToken("session", token);
  if (parsed === null) return { ok: false, code: "invalid_token" };
  const { db } = deps;
  const row = await db.kysely
    .selectFrom("app.sessions_desktop as s")
    .innerJoin("app.users as u", "u.id", "s.user_id")
    .select([
      "s.id",
      "s.user_id",
      "s.org_id",
      "s.via",
      "s.created_at",
      "s.expires_at",
      "s.revoked_at",
      "u.status",
    ])
    .where("s.sha256", "=", hashToken(parsed))
    .executeTakeFirst();
  if (row === undefined) return { ok: false, code: "invalid_token" };
  // First, so a request off the token's host learns nothing and extends nothing.
  if (!onItsHost(row.via === "workspace", row.user_id, wsOwner)) {
    return { ok: false, code: "invalid_token" };
  }
  if (row.revoked_at !== null || row.status !== "active") {
    return { ok: false, code: "session_revoked" };
  }
  const now = new Date(deps.now());
  if (row.expires_at.getTime() <= now.getTime()) {
    return { ok: false, code: "session_expired" };
  }
  const { ttl, slideAfter, maxAge } = LIFETIME[row.via];
  const cap = row.created_at.getTime() + maxAge;
  let expiresAt = row.expires_at;
  if (
    expiresAt.getTime() - now.getTime() < ttl - slideAfter &&
    expiresAt.getTime() < cap
  ) {
    expiresAt = new Date(Math.min(now.getTime() + ttl, cap));
    await db.kysely
      .updateTable("app.sessions_desktop")
      .set({ expires_at: expiresAt, last_used_at: now })
      .where("id", "=", row.id)
      .execute();
  }
  return {
    ok: true,
    session: {
      id: row.id,
      userId: row.user_id,
      orgId: row.org_id,
      via: row.via,
      expiresAt,
    },
  };
}

/**
 * Ends the session and the MCP tokens minted from it. The desktop keeps its tokens over a sign-out and asks
 * for a new pair only when the main one is refused, so one left alive keeps a dead page credential in use.
 */
export async function revokeDesktopSession(
  deps: Pick<ServerDeps, "db" | "now">,
  sessionId: string,
): Promise<void> {
  const now = new Date(deps.now());
  await withTx(deps.db, async (t) => {
    await t
      .updateTable("app.sessions_desktop")
      .set({ revoked_at: now })
      .where("id", "=", sessionId)
      .where("revoked_at", "is", null)
      .execute();
    await t
      .updateTable("app.mcp_tokens")
      .set({ revoked_at: now })
      .where("subject_ref", "=", sessionId)
      .where("revoked_at", "is", null)
      .execute();
  });
}
