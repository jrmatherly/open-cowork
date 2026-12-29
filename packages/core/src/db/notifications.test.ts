import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { latestMigration } from "./migrate.js";

test("0038 is the latest migration", () => {
  expect(latestMigration).toBe("0038_computer_machine_key");
});

forEachEngine("schema 0023 notifications", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const notify = async (user_id: string, extra: Record<string, unknown> = {}) =>
    db.kysely
      .insertInto("app.notifications")
      .values({
        user_id,
        title: "Done",
        message: "Your run finished.",
        dedupe: "d1",
        source: "tool",
        client_kind: "desktop",
        created_at: new Date(),
        ...extra,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
      .then((r) => r.id);

  test("a_row_inserts_and_reads_back", async () => {
    const id = await notify(await user(), { subject_ref: "ses_1" });
    const row = await db.kysely
      .selectFrom("app.notifications")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(row.desktop_claimed_at).toBeNull();
    expect(row).toMatchObject({
      title: "Done",
      source: "tool",
      client_kind: "desktop",
      subject_ref: "ses_1",
    });
    expect(row.created_at).toBeInstanceOf(Date);
  });

  test("bad_values_are_refused", async () => {
    const u = await user();
    for (const extra of [
      { title: "" },
      { title: "x".repeat(121) },
      { message: "x".repeat(2001) },
      { source: "cli" },
      { client_kind: "phone" },
    ])
      await expect(notify(u, extra)).rejects.toMatchObject({ code: "23514" });
  });

  test("deleting_the_user_deletes_the_rows", async () => {
    const u = await user();
    await notify(u);
    await notify(u, { dedupe: "d2" });
    await sql`delete from app.users where id = ${u}`.execute(db.kysely);
    const left = await db.kysely
      .selectFrom("app.notifications")
      .select("id")
      .where("user_id", "=", u)
      .execute();
    expect(left).toEqual([]);
  });
});
