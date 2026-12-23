import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";

const hex = () => randomUUID().replaceAll("-", "");

forEachEngine("schema 0030 member skills", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const skill = async (owner_id: string, extra: object = {}) => {
    const id = `plg_${hex()}`;
    await insert(db, "app.member_skills", {
      id,
      object_id: `cob_${hex()}`,
      owner_id,
      name: "notes",
      title: "Notes",
      ...extra,
    });
    return id;
  };
  const version = async (skill_id: string, extra: object = {}) => {
    const id = randomUUID();
    await insert(db, "app.member_skill_versions", {
      id,
      skill_id,
      markdown: "é",
      description: "",
      sha256: "0".repeat(64),
      size: 2,
      ...extra,
    });
    return id;
  };
  const ask = (skill_id: string, version_id: string, extra: object = {}) =>
    insert(db, "app.skill_share_requests", {
      id: randomUUID(),
      skill_id,
      version_id,
      status: "pending",
      ...extra,
    });
  const count = async (
    table:
      | "app.member_skills"
      | "app.member_skill_versions"
      | "app.skill_share_requests",
  ) => (await db.kysely.selectFrom(table).select("id").execute()).length;

  test("a_name_is_taken_once_per_member_until_archived", async () => {
    const a = await user();
    await skill(a, { archived_at: new Date() });
    await skill(a);
    await expect(skill(a)).rejects.toMatchObject({ code: "23505" });
    await skill(await user());
  });

  test("bad_names_and_sizes_are_refused", async () => {
    const a = await user();
    for (const name of ["Notes", "a--b", "", "x".repeat(65)])
      await expect(skill(a, { name }), name).rejects.toMatchObject({
        code: "23514",
      });
    const s = await skill(a);
    // Bytes, not characters.
    await expect(version(s, { size: 1 })).rejects.toMatchObject({
      code: "23514",
    });
    const markdown = "x".repeat(65_537);
    await expect(
      version(s, { markdown, size: markdown.length }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("a_request_names_a_version_of_its_own_skill_and_keeps_it", async () => {
    const s = await skill(await user());
    const v = await version(s);
    const other = await version(await skill(await user()));
    await expect(ask(s, other)).rejects.toMatchObject({ code: "23503" });
    await ask(s, v);
    await expect(ask(s, v)).rejects.toMatchObject({ code: "23505" });
    await expect(
      db.kysely
        .deleteFrom("app.member_skill_versions")
        .where("id", "=", v)
        .execute(),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(ask(s, v, { status: "approved" })).rejects.toMatchObject({
      code: "23514",
    });
  });

  test("deleting_the_member_deletes_everything", async () => {
    await db.kysely.deleteFrom("app.users").execute();
    const a = await user();
    const s = await skill(a);
    await ask(s, await version(s));
    await db.kysely.deleteFrom("app.users").where("id", "=", a).execute();
    expect([
      await count("app.member_skills"),
      await count("app.member_skill_versions"),
      await count("app.skill_share_requests"),
    ]).toEqual([0, 0, 0]);
  });
});
