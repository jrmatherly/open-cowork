import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { latestMigration } from "./migrate.js";

test("0038 is the latest migration", () => {
  expect(latestMigration).toBe("0038_computer_machine_key");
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

forEachEngine("schema 0027 cloud chat runs and files", ({ db }) => {
  const session = async () => {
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
      cloud_chat: true,
    });
    return { id, user_id };
  };
  const run = (s: { id: string; user_id: string }, message_id = "msg_1") =>
    insert(db, "app.cloud_chat_runs", {
      id: `run_${randomUUID().replaceAll("-", "")}`,
      session_id: s.id,
      message_id,
      user_id: s.user_id,
    });
  const file = (session_id: string, idx = 0) =>
    insert(db, "app.cloud_chat_files", {
      session_id,
      message_id: "msg_1",
      idx,
      name: "a.png",
      mime: "image/png",
      data: Buffer.from("png"),
    });

  test("cloud_chat_runs_are_unique_per_message", async () => {
    const s = await session();
    await run(s);
    await expect(run(s)).rejects.toMatchObject({ code: "23505" });
    await run(s, "msg_2");
  });

  test("a_run_id_and_status_are_checked", async () => {
    const s = await session();
    for (const extra of [{ id: "run_x" }, { status: "running" }])
      await expect(
        insert(db, "app.cloud_chat_runs", {
          id: `run_${"0".repeat(32)}`,
          session_id: s.id,
          message_id: "msg_9",
          user_id: s.user_id,
          ...extra,
        }),
      ).rejects.toMatchObject({ code: "23514" });
  });

  test("cloud_chat_rows_go_with_their_session", async () => {
    const s = await session();
    await run(s);
    await file(s.id);
    await sql`delete from app.remote_sessions where id = ${s.id}`.execute(
      db.kysely,
    );
    for (const table of [
      "app.cloud_chat_runs",
      "app.cloud_chat_files",
    ] as const)
      expect(
        await db.kysely
          .selectFrom(table)
          .select("session_id")
          .where("session_id", "=", s.id)
          .execute(),
      ).toEqual([]);
  });

  test("a_cloud_chat_file_index_stops_at_19", async () => {
    const s = await session();
    await file(s.id, 19);
    await expect(file(s.id, 20)).rejects.toMatchObject({ code: "23514" });
  });

  test("a_cloud_chat_file_reads_back_byte_identical", async () => {
    const s = await session();
    await file(s.id);
    const row = await db.kysely
      .selectFrom("app.cloud_chat_files")
      .select(
        sql<string>`translate(encode(data, 'base64'), E'\n', '')`.as("b64"),
      )
      .where("session_id", "=", s.id)
      .executeTakeFirstOrThrow();
    expect(row.b64).toBe(Buffer.from("png").toString("base64"));
  });
});
