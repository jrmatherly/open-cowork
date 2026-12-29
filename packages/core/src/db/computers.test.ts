import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { countWhere, forEachEngine, insert } from "../testing/index.js";
import { migrate } from "./migrate.js";

const NOT_NULL = "23502";
const FOREIGN_KEY = "23503";
const UNIQUE = "23505";
const CHECK = "23514";

forEachEngine("schema 0034 computers", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const computer = async (user_id: string, extra: object = {}) => {
    const id = randomUUID();
    await insert(db, "app.computers", {
      id,
      user_id,
      runner_ref: id,
      label: "Mac",
      created_at: new Date(),
      ...extra,
    });
    return id;
  };
  const grant = (
    user_id: string,
    target_id: string,
    source_id: string,
    extra: object = {},
  ) =>
    insert(db, "app.computer_grants", {
      user_id,
      target_id,
      source_id,
      folders: ["/Users/a/Projects"],
      writable_folders: [],
      reported_at: new Date(),
      ...extra,
    });
  const command = async (
    user_id: string,
    target_id: string,
    source_id: string,
    extra: object = {},
  ) => {
    const id = randomUUID();
    await insert(db, "app.computer_commands", {
      id,
      user_id,
      target_id,
      source_id,
      status: "pending",
      tool: "shell",
      call_json: "{}",
      run_budget_ms: 120_000,
      created_at: new Date(),
      pickup_deadline: new Date(),
      ...extra,
    });
    return id;
  };

  // 0034 landed after 0037, so a database already at 0037 gets it out of name order.
  test("a_database_at_0037_still_gets_0034", async () => {
    await sql`drop table app.computer_commands, app.computer_grants, app.computers`.execute(
      db.kysely,
    );
    await sql`delete from public.cowork_migrations where name in ('0034_computers', '0038_computer_machine_key')`.execute(
      db.kysely,
    );

    await migrate(db);

    expect(
      await countWhere(
        db,
        "public.cowork_migrations",
        "name",
        "0034_computers",
      ),
    ).toBe(1);
    const u = await user();
    const [target, source] = [await computer(u), await computer(u)];
    await grant(u, target, source);
    await command(u, target, source);
  });

  test("a_machine_key_is_stored_as_a_sha256_only", async () => {
    const u = await user();
    await computer(u, { machine_key_sha256: Buffer.alloc(32) });
    await expect(
      computer(u, { machine_key_sha256: Buffer.from("a".repeat(64)) }),
    ).rejects.toMatchObject({ code: CHECK });
  });

  test("one_live_row_per_member_and_runner", async () => {
    const u = await user();
    const runner_ref = "desktop-1";
    const first = await computer(u, { runner_ref });
    await expect(computer(u, { runner_ref })).rejects.toMatchObject({
      code: UNIQUE,
      constraint: "computers_live_runner",
    });
    await computer(await user(), { runner_ref });
    await computer(u, { runner_ref: "desktop-2" });
    await db.kysely
      .updateTable("app.computers")
      .set({ removed_at: new Date() })
      .where("id", "=", first)
      .execute();
    await computer(u, { runner_ref });
  });

  test("a_computer_row_is_bounded", async () => {
    const u = await user();
    for (const [extra, constraint] of [
      [{ label: "" }, "computers_label_check"],
      [{ label: "x".repeat(81) }, "computers_label_check"],
      [{ platform: "ios" }, "computers_platform_check"],
      [{ access_choice: "ask" }, "computers_access_choice_check"],
    ] as const)
      await expect(
        computer(u, extra),
        JSON.stringify(extra),
      ).rejects.toMatchObject({ code: CHECK, constraint });
    await computer(u, {
      label: "x".repeat(80),
      platform: "darwin",
      access_choice: "allow",
    });
    await computer(u, { platform: "win32", access_choice: "off" });
    await computer(u, { platform: "linux" });
  });

  test("a_grant_between_two_members_cannot_be_stored", async () => {
    const [u1, u2] = [await user(), await user()];
    const [target, source] = [await computer(u1), await computer(u2)];
    await expect(grant(u1, target, source)).rejects.toMatchObject({
      code: FOREIGN_KEY,
      constraint: "computer_grants_source_fkey",
    });
    await expect(grant(u2, target, source)).rejects.toMatchObject({
      code: FOREIGN_KEY,
      constraint: "computer_grants_target_fkey",
    });
  });

  test("a_grant_to_itself_cannot_be_stored", async () => {
    const u = await user();
    const id = await computer(u);
    await expect(grant(u, id, id)).rejects.toMatchObject({
      code: CHECK,
      constraint: "computer_grants_self_check",
    });
  });

  test("one_grant_per_target_and_source", async () => {
    const u = await user();
    const [target, source] = [await computer(u), await computer(u)];
    await grant(u, target, source);
    await expect(grant(u, target, source)).rejects.toMatchObject({
      code: UNIQUE,
      constraint: "computer_grants_pkey",
    });
    await grant(u, source, target);
  });

  test("a_command_between_two_members_cannot_be_stored", async () => {
    const [u1, u2] = [await user(), await user()];
    const [target, source] = [await computer(u1), await computer(u2)];
    await expect(command(u1, target, source)).rejects.toMatchObject({
      code: FOREIGN_KEY,
      constraint: "computer_commands_source_fkey",
    });
    await expect(command(u2, target, source)).rejects.toMatchObject({
      code: FOREIGN_KEY,
      constraint: "computer_commands_target_fkey",
    });
  });

  test("a_command_status_and_tool_are_checked", async () => {
    const u = await user();
    const [target, source] = [await computer(u), await computer(u)];
    await expect(
      command(u, target, source, { status: "lost", call_json: null }),
    ).rejects.toMatchObject({
      code: CHECK,
      constraint: "computer_commands_status_check",
    });
    await expect(
      command(u, target, source, { tool: "list" }),
    ).rejects.toMatchObject({
      code: CHECK,
      constraint: "computer_commands_tool_check",
    });
    for (const tool of ["shell", "read", "write", "edit", "glob", "grep"])
      await command(u, target, source, { tool });
  });

  test("call_text_exists_only_while_pending", async () => {
    const u = await user();
    const [target, source] = [await computer(u), await computer(u)];
    const refused = { code: CHECK, constraint: "computer_commands_call_check" };
    await expect(
      command(u, target, source, { call_json: null }),
    ).rejects.toMatchObject(refused);
    for (const status of ["claimed", "done", "failed", "refused", "expired"]) {
      await expect(
        command(u, target, source, { status }),
        status,
      ).rejects.toMatchObject(refused);
      await command(u, target, source, { status, call_json: null });
    }
    const id = await command(u, target, source);
    const claim = (set: object) =>
      db.kysely
        .updateTable("app.computer_commands")
        .set({ status: "claimed", ...set })
        .where("id", "=", id)
        .execute();
    await expect(claim({})).rejects.toMatchObject(refused);
    await claim({ call_json: null });
  });

  test("output_with_a_nul_or_a_lone_surrogate_round_trips", async () => {
    const u = await user();
    const [target, source] = [await computer(u), await computer(u)];
    const result = { status: "done", output: "a\u0000b\ud800c" };
    const id = await command(u, target, source, {
      status: "done",
      call_json: null,
      result_json: JSON.stringify(result),
    });
    const row = await db.kysely
      .selectFrom("app.computer_commands")
      .select("result_json")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.result_json ?? "")).toEqual(result);
  });

  // The service sets every time from its own clock, so a forgotten one must fail.
  test("no_time_has_a_default", async () => {
    const defaults = await sql`
      select table_name, column_name from information_schema.columns
      where table_schema = 'app' and data_type = 'timestamp with time zone' and column_default is not null
        and table_name in ('computers', 'computer_grants', 'computer_commands')`.execute(
      db.kysely,
    );
    expect(defaults.rows).toEqual([]);
    await expect(
      computer(await user(), { created_at: null }),
    ).rejects.toMatchObject({ code: NOT_NULL, column: "created_at" });
  });

  test("deleting_a_member_deletes_their_computers_grants_and_commands", async () => {
    const [u, other] = [await user(), await user()];
    for (const member of [u, other]) {
      const [target, source] = [await computer(member), await computer(member)];
      // Both ways, so whichever computer goes first needs both cascades.
      await grant(member, target, source);
      await grant(member, source, target);
      await command(member, target, source);
      await command(member, source, target);
    }
    await sql`delete from app.users where id = ${u}`.execute(db.kysely);
    for (const [table, kept] of [
      ["app.computers", 2],
      ["app.computer_grants", 2],
      ["app.computer_commands", 2],
    ] as const) {
      expect(await countWhere(db, table, "user_id", u), table).toBe(0);
      expect(await countWhere(db, table, "user_id", other), table).toBe(kept);
    }
  });
});
