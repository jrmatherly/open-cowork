import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { latestMigration } from "./migrate.js";

test("0024 is the latest migration", () => {
  expect(latestMigration).toBe("0024_artifacts");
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

forEachEngine("schema 0020 cloud chats", ({ db }) => {
  const session = async (extra: Record<string, unknown> = {}) => {
    const user_id = randomUUID();
    await insert(db, "app.users", {
      id: user_id,
      email: `${user_id}@x.test`,
      name: user_id,
    });
    const id = `ses_${randomUUID().replaceAll("-", "")}`;
    await insert(db, "app.remote_sessions", {
      id,
      user_id,
      title: "T",
      state: "idle",
      ...extra,
    });
    return id;
  };
  const queued = {
    queued_text: "hi",
    queued_message_id: "msg_1",
    queued_at: new Date(),
  };

  test("a_row_defaults_to_not_a_cloud_chat", async () => {
    const id = await session();
    const row = await db.kysely
      .selectFrom("app.remote_sessions")
      .select(["cloud_chat", "queued_agent", "queued_model"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      cloud_chat: false,
      queued_agent: null,
      queued_model: null,
    });
  });

  test("an_agent_or_model_without_a_queued_prompt_is_refused", async () => {
    for (const extra of [{ queued_agent: "build" }, { queued_model: "m1" }])
      await expect(session(extra)).rejects.toMatchObject({ code: "23514" });
  });

  test("an_agent_other_than_build_or_plan_is_refused", async () => {
    await expect(
      session({ ...queued, queued_agent: "nope" }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("a_queued_prompt_may_carry_both", async () => {
    const id = await session({
      ...queued,
      cloud_chat: true,
      queued_agent: "plan",
      queued_model: "m1",
    });
    const row = await db.kysely
      .selectFrom("app.remote_sessions")
      .select(["cloud_chat", "queued_agent", "queued_model"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      cloud_chat: true,
      queued_agent: "plan",
      queued_model: "m1",
    });
  });
});
