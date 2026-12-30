import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { migrate } from "./migrate.js";

const hex = () => randomUUID().replaceAll("-", "");
const REFUSED = { code: "23514" };

forEachEngine("schema 0032 desktop runners", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const runner = async (user_id: string, extra: object = {}) => {
    const id = randomUUID();
    await insert(db, "app.desktop_runners", {
      id,
      user_id,
      runner_ref: "desktop-1",
      capabilities: ["remote_session_v1"],
      platform: "darwin",
      app_version: "0.18.82",
      ...extra,
    });
    return id;
  };
  const token = (runner_id: string, extra: object = {}) =>
    insert(db, "app.runner_tokens", {
      sha256: randomBytes(32),
      runner_id,
      expires_at: new Date(),
      ...extra,
    });
  const session = async (user_id: string, extra: object = {}) => {
    const id = `ses_${hex()}`;
    await insert(db, "app.remote_sessions", {
      id,
      user_id,
      title: "T",
      state: "starting",
      ...extra,
    });
    return id;
  };
  const request = async (session_id: string, extra: object = {}) => {
    const id = `req_${hex()}`;
    await insert(db, "app.remote_session_requests", {
      id,
      session_id,
      action: "read",
      status: "queued",
      created_at: new Date(),
      expires_at: new Date(),
      ...extra,
    });
    return id;
  };

  // 0032 landed after 0036, so a database already at 0036 gets it out of name order.
  test("a_database_at_0036_still_gets_0032", async () => {
    for (const statement of [
      // 0033 builds on 0032's tables, so both go and both come back.
      sql`drop table app.desktop_automation_runs`,
      sql`alter table app.automations drop column execution_target, drop column runner_ref, drop column workspace_id,
        drop column model_provider, drop column model_variant, drop column next_due_at`,
      sql`drop table app.remote_session_requests, app.runner_tokens`,
      sql`alter table app.remote_sessions drop column target, drop column runner_id, drop column runner_label,
        drop column claimed_at, drop column desktop_session_id, drop column desktop_workspace_id`,
      sql`drop table app.desktop_runners`,
      sql`delete from public.cowork_migrations where name in ('0032_desktop_runners', '0033_desktop_automation_runs')`,
    ])
      await statement.execute(db.kysely);
    const u = await user();
    const id = `ses_${hex()}`;
    await sql`insert into app.remote_sessions (id, user_id, title, state) values (${id}, ${u}, 'T', 'idle')`.execute(
      db.kysely,
    );

    await migrate(db);

    const recorded = await sql`
      select 1 from public.cowork_migrations where name = '0032_desktop_runners'`.execute(
      db.kysely,
    );
    expect(recorded.rows).toHaveLength(1);
    const row = await db.kysely
      .selectFrom("app.remote_sessions")
      .select(["target", "runner_id"])
      .where("id", "=", id)
      .executeTakeFirst();
    expect(row).toEqual({ target: "cloud", runner_id: null });
    await token(await runner(u));
  });

  test("one_live_runner_per_member_and_ref", async () => {
    const u = await user();
    const first = await runner(u);
    await expect(runner(u)).rejects.toMatchObject({ code: "23505" });
    await runner(await user());
    await runner(u, { runner_ref: "desktop-2" });
    await db.kysely
      .updateTable("app.desktop_runners")
      .set({ revoked_at: new Date() })
      .where("id", "=", first)
      .execute();
    await runner(u);
  });

  test("a_runner_row_is_bounded", async () => {
    const u = await user();
    for (const extra of [
      { runner_ref: "short" },
      { runner_ref: "x".repeat(81) },
      { platform: "ios" },
      { app_version: "" },
      { app_version: "x".repeat(81) },
      // `all` is never offered (D90).
      { access: "all" },
    ])
      await expect(
        runner(u, extra),
        JSON.stringify(extra),
      ).rejects.toMatchObject(REFUSED);
    await runner(u, { runner_ref: "x".repeat(80), access: "off" });
  });

  test("a_token_row_holds_a_32_byte_hash_only", async () => {
    const r = await runner(await user());
    for (const size of [31, 33])
      await expect(
        token(r, { sha256: randomBytes(size) }),
      ).rejects.toMatchObject(REFUSED);
    await token(r);
  });

  test("a_desktop_row_needs_a_runner_and_a_cloud_row_has_none", async () => {
    const u = await user();
    const runner_id = await runner(u);
    await expect(session(u, { target: "desktop" })).rejects.toMatchObject(
      REFUSED,
    );
    await expect(session(u, { runner_id })).rejects.toMatchObject(REFUSED);
    await expect(session(u, { target: "phone" })).rejects.toMatchObject({
      ...REFUSED,
      constraint: "remote_sessions_target_check",
    });
    await session(u, { target: "desktop", runner_id });
  });

  test("a_cloud_row_cannot_carry_desktop_columns", async () => {
    const u = await user();
    const columns = {
      runner_label: "Mac",
      claimed_at: new Date(),
      desktop_session_id: "ses_local",
      desktop_workspace_id: "ws_1",
    };
    for (const [name, value] of Object.entries(columns))
      await expect(session(u, { [name]: value }), name).rejects.toMatchObject(
        REFUSED,
      );
    await session(u, {
      ...columns,
      target: "desktop",
      runner_id: await runner(u),
    });
  });

  test("a_desktop_row_names_a_runner_of_the_same_member", async () => {
    const other = await runner(await user());
    await expect(
      session(await user(), { target: "desktop", runner_id: other }),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("what_a_computer_reports_is_bounded", async () => {
    const u = await user();
    const desktop = { target: "desktop", runner_id: await runner(u) };
    const max = {
      runner_label: 120,
      desktop_session_id: 240,
      desktop_workspace_id: 240,
    };
    for (const [name, length] of Object.entries(max)) {
      for (const bad of ["", "x".repeat(length + 1)])
        await expect(
          session(u, { ...desktop, [name]: bad }),
          `${name} ${bad.length}`,
        ).rejects.toMatchObject(REFUSED);
      await session(u, { ...desktop, [name]: "x".repeat(length) });
    }
  });

  test("a_runner_outlives_the_desktop_session_that_registered_it", async () => {
    const u = await user();
    const session_id = randomUUID();
    await insert(db, "app.sessions_desktop", {
      id: session_id,
      user_id: u,
      sha256: randomBytes(32),
      via: "handoff",
      expires_at: new Date(),
    });
    const id = await runner(u, { session_id });
    await sql`delete from app.sessions_desktop where id = ${session_id}`.execute(
      db.kysely,
    );
    const row = await db.kysely
      .selectFrom("app.desktop_runners")
      .select("session_id")
      .where("id", "=", id)
      .executeTakeFirst();
    expect(row).toEqual({ session_id: null });
  });

  test("a_cloud_chat_is_never_a_desktop_row", async () => {
    const u = await user();
    await expect(
      session(u, {
        target: "desktop",
        runner_id: await runner(u),
        cloud_chat: true,
      }),
    ).rejects.toMatchObject(REFUSED);
  });

  test("deleting_a_member_removes_runners_tokens_sessions_and_requests", async () => {
    const u = await user();
    const runner_id = await runner(u);
    await token(runner_id);
    const s = await session(u, { target: "desktop", runner_id });
    const r = await request(s);
    await sql`delete from app.users where id = ${u}`.execute(db.kysely);
    const left = await sql`
      select 'runner' from app.desktop_runners where id = ${runner_id}
      union all select 'token' from app.runner_tokens where runner_id = ${runner_id}
      union all select 'session' from app.remote_sessions where id = ${s}
      union all select 'request' from app.remote_session_requests where id = ${r}`.execute(
      db.kysely,
    );
    expect(left.rows).toEqual([]);
  });

  test("a_request_id_action_and_status_are_checked", async () => {
    const u = await user();
    const s = await session(u, {
      target: "desktop",
      runner_id: await runner(u),
    });
    for (const extra of [
      { id: "req_short" },
      { action: "attach" },
      { status: "lost" },
    ])
      await expect(
        request(s, extra),
        JSON.stringify(extra),
      ).rejects.toMatchObject(REFUSED);
    await request(s, { input: JSON.stringify({ limit: 20 }) });
  });
});
