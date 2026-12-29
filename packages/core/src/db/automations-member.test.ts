import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { latestMigration } from "./migrate.js";

test("0038 is the latest migration", () => {
  expect(latestMigration).toBe("0038_computer_machine_key");
});

forEachEngine("schema 0016 automations member", ({ db }) => {
  const row = async (extra: Record<string, unknown> = {}) => {
    const u = randomUUID();
    await insert(db, "app.users", { id: u, email: `${u}@x.test`, name: u });
    const o = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id: o, slug: o, name: "Org" });
    return {
      user_id: u,
      org_id: o,
      name: `a-${randomUUID().slice(0, 8)}`,
      cron: "0 7 * * *",
      prompt: "Summarise my day",
      model: "claude-sonnet-5-5",
      cronjob_name: `auto-${randomUUID()}`,
      ...extra,
    };
  };

  test("0016 adds a nullable title and archived_at", async () => {
    const r = await db.kysely
      .insertInto("app.automations")
      .values(await row())
      .returning(["title", "archived_at"])
      .executeTakeFirstOrThrow();
    expect(r.title).toBeNull();
    expect(r.archived_at).toBeNull();
  });

  test("title rejects an empty string and 121 characters", async () => {
    for (const title of ["a", "a".repeat(120)])
      await insert(db, "app.automations", await row({ title }));
    for (const title of ["", "a".repeat(121)])
      await expect(
        insert(db, "app.automations", await row({ title })),
      ).rejects.toThrow(/automations_title_check/);
  });
});
