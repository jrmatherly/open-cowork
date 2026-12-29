import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { type EngineCtx, forEachEngine, insert } from "../testing/index.js";
import { latestMigration, migrate } from "./migrate.js";

function rows(db: EngineCtx["db"]) {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const agent = async () => {
    const id = randomUUID();
    const org = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id: org, slug: org, name: "Org" });
    await insert(db, "app.personal_agents", {
      id,
      org_id: org,
      user_id: await user(),
      name: "A",
      brief: "b",
    });
    return id;
  };
  const share = async (agent_id: string) => {
    const id = randomUUID();
    await insert(db, "app.agent_shares", {
      id,
      agent_id,
      user_id: await user(),
      role: "collaborator",
    });
    return id;
  };
  const turn = async (agent_id: string) => {
    const id = randomUUID();
    await insert(db, "app.agent_turns", {
      id,
      agent_id,
      client_message_id: randomUUID(),
      message: "hi",
    });
    return id;
  };
  const image = async (
    agent_id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = `fl_${randomUUID().replaceAll("-", "")}`;
    await insert(db, "app.agent_images", {
      id,
      agent_id,
      name: "a.png",
      media_type: "image/png",
      size: 3,
      data: Buffer.from("abc"),
      ...extra,
    });
    return id;
  };
  const images = async (agent_id: string) =>
    (
      await db.kysely
        .selectFrom("app.agent_images")
        .select("id")
        .where("agent_id", "=", agent_id)
        .execute()
    ).map((r) => r.id);
  return { agent, share, turn, image, images };
}

test("latest_migration_is_0038_computer_machine_key", () => {
  expect(latestMigration).toBe("0038_computer_machine_key");
});

forEachEngine("schema 0028 agent images", ({ db }) => {
  const { agent, share, turn, image, images } = rows(db);

  test("an_image_is_unsent_or_has_a_turn_and_a_place", async () => {
    const a = await agent();
    const turn_id = await turn(a);
    for (const half of [{ turn_id }, { idx: 0 }])
      await expect(image(a, half)).rejects.toMatchObject({ code: "23514" });
    const kept = [await image(a), await image(a, { turn_id, idx: 0 })];
    expect((await images(a)).sort()).toEqual(kept.sort());
  });

  test("deleting_the_agent_or_the_share_deletes_its_images", async () => {
    const a = await agent();
    const share_id = await share(a);
    const own = await image(a);
    await image(a, { share_id });
    await db.kysely
      .deleteFrom("app.agent_shares")
      .where("id", "=", share_id)
      .execute();
    expect(await images(a)).toEqual([own]);
    await db.kysely
      .deleteFrom("app.personal_agents")
      .where("id", "=", a)
      .execute();
    expect(await images(a)).toEqual([]);
  });
});

forEachEngine(
  "schema 0028 over an older database",
  ({ db }) => {
    test("an_existing_agent_has_no_skill_off", async () => {
      const { agent, turn } = rows(db);
      const a = await agent();
      const t = await turn(a);
      await migrate(db);
      expect(
        await db.kysely
          .selectFrom("app.personal_agents")
          .select("skills_off")
          .where("id", "=", a)
          .executeTakeFirst(),
      ).toEqual({ skills_off: [] });
      expect(
        await db.kysely
          .selectFrom("app.agent_turns")
          .select(["image_count", "text_only"])
          .where("id", "=", t)
          .executeTakeFirst(),
      ).toEqual({ image_count: 0, text_only: false });
    });
  },
  { until: "0027_cloud_chat_runs" },
);
