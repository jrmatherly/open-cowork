import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { latestMigration } from "./migrate.js";

test("latest_migration_is_0028_agent_skills_images", () => {
  expect(latestMigration).toBe("0028_agent_skills_images");
});

forEachEngine("schema 0024 artifacts", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const artifact = async (
    owner_id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await insert(db, "app.artifacts", {
      id,
      owner_id,
      title: "Report",
      html: "<p>hi</p>",
      revision_id: randomUUID(),
      source: "manual",
      ...extra,
    });
    return id;
  };
  const retire = (id: string) =>
    sql`update app.artifacts set retired_at = now() where id = ${id}`.execute(
      db.kysely,
    );

  test("two_live_rows_with_one_title_differing_in_case_conflict", async () => {
    const u = await user();
    await artifact(u, { title: "Sales" });
    await expect(artifact(u, { title: "SALES" })).rejects.toMatchObject({
      code: "23505",
    });
    await artifact(await user(), { title: "Sales" });
  });

  test("a_retired_row_frees_its_title", async () => {
    const u = await user();
    await retire(await artifact(u, { title: "Weekly" }));
    await artifact(u, { title: "weekly" });
  });

  test("a_retired_row_cannot_stay_pinned", async () => {
    const u = await user();
    const id = await artifact(u, { on_dashboard: true });
    await expect(retire(id)).rejects.toMatchObject({ code: "23514" });
  });

  test("html_over_524288_bytes_is_refused", async () => {
    const u = await user();
    await artifact(u, { title: "Max", html: "a".repeat(524288) });
    await expect(
      artifact(u, { title: "Over", html: "é".repeat(262145) }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("deleting_the_owner_deletes_the_rows", async () => {
    const u = await user();
    const id = await artifact(u);
    await sql`delete from app.users where id = ${u}`.execute(db.kysely);
    const left = await db.kysely
      .selectFrom("app.artifacts")
      .select("id")
      .where("id", "=", id)
      .execute();
    expect(left).toEqual([]);
  });
});
