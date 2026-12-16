import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { latestMigration } from "./migrate.js";

test("0018 is the latest migration", () => {
  expect(latestMigration).toBe("0018_remote_sessions");
});

forEachEngine("schema 0018 remote sessions", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const session = async (
    user_id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = `ses_${randomUUID().replaceAll("-", "")}`;
    await insert(db, "app.remote_sessions", {
      id,
      user_id,
      title: "T",
      state: "starting",
      ...extra,
    });
    return id;
  };

  test("a row inserts with its defaults", async () => {
    const id = await session(await user());
    const row = await db.kysely
      .selectFrom("app.remote_sessions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.version).toBe(1);
    expect(row.engine_created).toBe(false);
    expect(row.queued_text).toBeNull();
    expect(row.pending).toBeNull();
    expect(row.created_at).toBeInstanceOf(Date);
  });

  test("a bad id, an error without a code, and a half-set queue are refused", async () => {
    const u = await user();
    for (const extra of [
      { id: "ses_short" },
      { state: "error" },
      { state: "running", error_code: "x" },
      { queued_text: "hi" },
      { queued_message_id: "m", queued_at: new Date() },
    ])
      await expect(session(u, extra)).rejects.toMatchObject({ code: "23514" });
  });

  test("deleting the user deletes the row", async () => {
    const u = await user();
    const id = await session(u);
    await sql`delete from app.users where id = ${u}`.execute(db.kysely);
    const left = await db.kysely
      .selectFrom("app.remote_sessions")
      .select("id")
      .where("id", "=", id)
      .execute();
    expect(left).toEqual([]);
  });
});
