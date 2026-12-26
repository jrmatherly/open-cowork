import type { Db } from "@open-cowork/core";

// What sessions in the member's workspace and on their computers share.

export type ActionResult<T> =
  | T
  | { error: string; message?: string; retryable?: boolean };
export type Refusal = Exclude<ActionResult<never>, never>;

const OPEN_MAX = 5;
export const OPEN = ["starting", "running", "waiting"] as const;
export const SESSION_LIMIT: Refusal = {
  error: "session_limit",
  message: `You already have ${OPEN_MAX} cloud tasks running. Stop one or wait for one to finish.`,
};

/** The member's lock for whatever opens a session, so the cap holds across both targets. */
export const createLock = (userId: string) => `remote-session-create:${userId}`;

/** S4; call it under `createLock`, so no other count races the write after it. */
export async function atOpenMax(db: Db, userId: string): Promise<boolean> {
  const { n } = await db.kysely
    .selectFrom("app.remote_sessions")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("user_id", "=", userId)
    .where("state", "in", OPEN)
    .executeTakeFirstOrThrow();
  return Number(n) >= OPEN_MAX;
}

export const QUEUE_CLEARED = {
  queued_text: null,
  queued_message_id: null,
  queued_at: null,
  queued_agent: null,
  queued_model: null,
};

/**
 * F5: every move to `error` clears the queue, or send would answer session_starting for good;
 * and any request, which ended with the turn.
 */
export const errorSet = (now: Date, code: string, message: string) => ({
  ...QUEUE_CLEARED,
  state: "error" as const,
  error_code: code,
  error_message: message,
  waiting_for: null,
  pending: null,
  waiting_since: null,
  updated_at: now,
});
