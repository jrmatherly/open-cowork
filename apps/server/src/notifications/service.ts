import { createHash } from "node:crypto";
import { sql, type Tx, withTx } from "@open-cowork/core";
import { z } from "zod";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import type { MemberClientKind } from "../mcp/tokens.js";

export const PER_MINUTE = 10;
export const PER_DAY = 30;
const DAY_MS = 86_400_000;
export const KEEP_MS = 30 * DAY_MS;
export const DEDUPE_MS = DAY_MS;

export type NotificationView = {
  id: string;
  title: string;
  message: string;
  link: null;
  level: "interrupt";
  source: "tool" | "api";
  deliveries: [
    { destination: "desktop"; status: "queued" | "sent"; reason: null },
  ];
  createdAt: string;
};

type Sent = {
  result: "delivered" | "duplicate";
  notification: NotificationView;
};
type Deps = Pick<ServerDeps, "db" | "now">;
type Row = {
  id: string;
  title: string;
  message: string;
  source: "tool" | "api";
  desktop_claimed_at: Date | null;
  created_at: Date;
};

const COLUMNS = [
  "id",
  "title",
  "message",
  "source",
  "desktop_claimed_at",
  "created_at",
] as const;

const view = (r: Row): NotificationView => ({
  id: r.id,
  title: r.title,
  message: r.message,
  link: null,
  level: "interrupt",
  source: r.source,
  deliveries: [
    {
      destination: "desktop",
      status: r.desktop_claimed_at === null ? "queued" : "sent",
      reason: null,
    },
  ],
  createdAt: r.created_at.toISOString(),
});

function defaultTitle(message: string): string {
  const line = (message.split(/\r?\n/, 1)[0] ?? "").trimEnd();
  return [...line].slice(0, 120).join("");
}

export function sendNotification(
  deps: Deps,
  from: {
    userId: string;
    clientKind: MemberClientKind;
    subjectRef: string | null;
  },
  input: { message: string; title?: string; key?: string },
  /** `quota: false` is for the server's own security notices: a filled quota must not hide one. `trx` sends within the caller's transaction. */
  opts: { quota?: false; trx?: Tx } = {},
): Promise<Sent> {
  const title = input.title ?? defaultTitle(input.message);
  const dedupe =
    input.key !== undefined
      ? `k:${input.key}`
      : `m:${createHash("sha256")
          .update(JSON.stringify([title, input.message]))
          .digest("hex")}`;
  const insert = async (trx: Tx): Promise<Sent> => {
    await sql`select pg_advisory_xact_lock(hashtext('notifications.send'), hashtext(${from.userId}))`.execute(
      trx,
    );
    // After the lock: the desktop only shows rows newer than the newest it has seen, so stamps must follow commit order.
    const now = deps.now();
    await trx
      .deleteFrom("app.notifications")
      .where("user_id", "=", from.userId)
      .where("created_at", "<", new Date(now - KEEP_MS))
      .execute();
    const earlier = await trx
      .selectFrom("app.notifications")
      .select([...COLUMNS])
      .where("user_id", "=", from.userId)
      .where("dedupe", "=", dedupe)
      .where("created_at", ">", new Date(now - DEDUPE_MS))
      .orderBy("created_at", "desc")
      .executeTakeFirst();
    if (earlier) return { result: "duplicate", notification: view(earlier) };

    const r = await sql<{
      newest: Date | null;
      minute: string | number;
      day: string | number;
    }>`select max(created_at) as newest,
        count(*) filter (where created_at > ${new Date(now - 60_000)}) as minute,
        count(*) filter (where created_at > ${new Date(now - DAY_MS)}) as day
      from app.notifications where user_id = ${from.userId}`.execute(trx);
    const counts = r.rows[0];
    if (opts.quota !== false && Number(counts?.minute) >= PER_MINUTE) {
      throw new HttpError(
        429,
        "rate_limited",
        "Too many notifications in the last minute. Wait a minute before sending another.",
      );
    }
    if (opts.quota !== false && Number(counts?.day) >= PER_DAY) {
      throw new HttpError(
        429,
        "rate_limited",
        "The limit of 30 notifications in 24 hours is reached. Try again later.",
      );
    }
    const newest = counts?.newest ? new Date(counts.newest).getTime() : 0;
    const row = await trx
      .insertInto("app.notifications")
      .values({
        user_id: from.userId,
        title,
        message: input.message,
        dedupe,
        source: "tool",
        client_kind: from.clientKind,
        subject_ref: from.subjectRef,
        created_at: new Date(Math.max(now, newest + 1)),
      })
      .returning([...COLUMNS])
      .executeTakeFirstOrThrow();
    return { result: "delivered", notification: view(row) };
  };
  return opts.trx === undefined ? withTx(deps.db, insert) : insert(opts.trx);
}

export async function listNotifications(
  deps: Deps,
  userId: string,
  limit: number,
): Promise<NotificationView[]> {
  const rows = await deps.db.kysely
    .selectFrom("app.notifications")
    .select([...COLUMNS])
    .where("user_id", "=", userId)
    .where("created_at", ">=", new Date(deps.now() - KEEP_MS))
    .orderBy("created_at", "desc")
    .limit(limit)
    .execute();
  return rows.map(view);
}

/** `null` when the member has no such notification. */
export async function claimNotification(
  deps: Deps,
  userId: string,
  id: string,
): Promise<boolean | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const claimed = await deps.db.kysely
    .updateTable("app.notifications")
    .set({ desktop_claimed_at: new Date(deps.now()) })
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .where("desktop_claimed_at", "is", null)
    .returning("id")
    .executeTakeFirst();
  if (claimed) return true;
  const mine = await deps.db.kysely
    .selectFrom("app.notifications")
    .select("id")
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return mine ? false : null;
}
