import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert, tablesIn } from "../testing/index.js";
import { latestMigration, migrate } from "./migrate.js";

test("latest_migration_is_0038_computer_machine_key", () => {
  expect(latestMigration).toBe("0038_computer_machine_key");
});

forEachEngine("schema 0022 agent memory", ({ db }) => {
  const agent = async () => {
    const user_id = randomUUID();
    await insert(db, "app.users", {
      id: user_id,
      email: `${user_id}@x.test`,
      name: user_id,
    });
    const org_id = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id: org_id, slug: org_id, name: "Org" });
    const id = randomUUID();
    await insert(db, "app.personal_agents", {
      id,
      user_id,
      org_id,
      name: "A",
      brief: "b",
    });
    return id;
  };
  const memory = (agent_id: string, extra: Record<string, unknown> = {}) =>
    insert(db, "app.agent_memory", {
      agent_id,
      notes: "",
      version: 1,
      updated_at: new Date(),
      ...extra,
    });

  test("notes_over_20000_characters_are_refused", async () => {
    await memory(await agent(), { notes: "é".repeat(20000) });
    await expect(
      memory(await agent(), { notes: "a".repeat(20001) }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("version_0_is_refused", async () => {
    await expect(memory(await agent(), { version: 0 })).rejects.toMatchObject({
      code: "23514",
    });
  });

  test("deleting_the_agent_deletes_its_memory", async () => {
    const id = await agent();
    await memory(id, { notes: "likes tea" });
    await sql`delete from app.personal_agents where id = ${id}`.execute(
      db.kysely,
    );
    const left =
      await sql`select 1 from app.agent_memory where agent_id = ${id}`.execute(
        db.kysely,
      );
    expect(left.rows).toEqual([]);
  });

  test("0022_applies_to_a_database_already_at_0024", async () => {
    await migrate(db);
    await sql`delete from public.cowork_migrations where name = '0022_agent_memory'`.execute(
      db.kysely,
    );
    await sql`drop table app.agent_memory`.execute(db.kysely);
    expect(await tablesIn(db, "app")).not.toContain("agent_memory");
    await migrate(db);
    expect(await tablesIn(db, "app")).toContain("agent_memory");
  });
});
