import type { Db, Tx } from "@open-cowork/core";

/** A lookup from user id to email, for the ids given. An id with no user row,
    such as "system", maps to null. */
export async function emailsOf(
  db: Db,
  ids: Iterable<string | null>,
): Promise<(id: string | null) => string | null> {
  const wanted = [
    ...new Set([...ids].filter((id): id is string => id !== null)),
  ];
  const rows =
    wanted.length === 0
      ? []
      : await db.kysely
          .selectFrom("app.users")
          .select(["id", "email"])
          .where("id", "in", wanted)
          .execute();
  const byId = new Map(rows.map((u) => [u.id, u.email]));
  return (id) => (id === null ? null : (byId.get(id) ?? null));
}

/** The ids of active users with this email, compared case-insensitively.
    Emails are not unique: a user removed from Pocket ID and created again keeps
    the old row (status "removed") beside the new one. */
export async function activeUserIdsByEmail(
  trx: Tx,
  email: string,
): Promise<string[]> {
  const rows = await trx
    .selectFrom("app.users")
    .select("id")
    .where("status", "=", "active")
    .where((eb) => eb(eb.fn("lower", ["email"]), "=", email.toLowerCase()))
    .execute();
  return rows.map((r) => r.id);
}
