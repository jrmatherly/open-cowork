import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { migrate } from "./migrate.js";

const REFUSED = { code: "23514" };
const DUPLICATE = { code: "23505" };

forEachEngine("schema 0033 desktop automation runs", ({ db }) => {
  const automation = async (extra: object = {}) => {
    const user_id = randomUUID();
    await insert(db, "app.users", {
      id: user_id,
      email: `${user_id}@x.test`,
      name: user_id,
    });
    const id = randomUUID();
    const org_id = `org_${id}`;
    await insert(db, "app.orgs", { id: org_id, slug: org_id, name: "Org" });
    await insert(db, "app.automations", {
      id,
      org_id,
      user_id,
      name: `a-${id.slice(0, 8)}`,
      cron: "0 9 * * *",
      prompt: "P",
      model: "m",
      cronjob_name: `aut-${id}`,
      ...extra,
    });
    return id;
  };
  const desktop = { execution_target: "desktop", runner_ref: "desktop-1" };
  const run = async (automation_id: string, extra: object = {}) => {
    const id = `drun_${randomBytes(16).toString("hex")}`;
    await insert(db, "app.desktop_automation_runs", {
      id,
      automation_id,
      trigger: "manual",
      status: "queued",
      revision_id: "rev_1",
      model: "m",
      created_at: new Date(),
      expires_at: new Date(),
      ...extra,
    });
    return id;
  };

  // 0033 landed after 0038, so a database already at 0038 gets it out of name order.
  test("a_database_at_0038_still_gets_0033", async () => {
    for (const statement of [
      sql`drop table app.desktop_automation_runs`,
      sql`alter table app.automations drop column execution_target, drop column runner_ref, drop column workspace_id,
        drop column model_provider, drop column model_variant, drop column next_due_at`,
      sql`alter table app.runner_tokens drop column held_until`,
      sql`delete from public.cowork_migrations where name = '0033_desktop_automation_runs'`,
    ])
      await statement.execute(db.kysely);
    const id = await automation();

    await migrate(db);

    const row = await db.kysely
      .selectFrom("app.automations")
      .select(["execution_target", "runner_ref"])
      .where("id", "=", id)
      .executeTakeFirst();
    expect(row).toEqual({ execution_target: "cloud", runner_ref: null });
    await run(await automation(desktop));
  });

  test("a_desktop_row_names_a_computer_and_a_cloud_row_has_no_desktop_column", async () => {
    await expect(
      automation({ execution_target: "phone" }),
    ).rejects.toMatchObject(REFUSED);
    await expect(
      automation({ execution_target: "desktop" }),
    ).rejects.toMatchObject(REFUSED);
    for (const extra of [
      { runner_ref: "desktop-1" },
      { workspace_id: "ws_1" },
      { model_provider: "opencode" },
      { model_variant: "high" },
      { next_due_at: new Date() },
    ])
      await expect(
        automation(extra),
        JSON.stringify(extra),
      ).rejects.toMatchObject(REFUSED);
    await automation({
      ...desktop,
      workspace_id: "ws_1",
      model_provider: "opencode",
      model_variant: "high",
      next_due_at: new Date(),
    });
  });

  test("an_agents_routine_is_never_a_desktop_row", async () => {
    await expect(
      automation({ ...desktop, agent_id: randomUUID() }),
    ).rejects.toMatchObject(REFUSED);
  });

  test("what_the_desktop_names_is_bounded", async () => {
    const max = { workspace_id: 240, model_provider: 160, model_variant: 60 };
    for (const [name, length] of Object.entries(max)) {
      for (const bad of ["", "x".repeat(length + 1)])
        await expect(
          automation({ ...desktop, [name]: bad }),
          `${name} ${bad.length}`,
        ).rejects.toMatchObject(REFUSED);
      await automation({ ...desktop, [name]: "x".repeat(length) });
    }
  });

  test("a_run_id_trigger_and_status_are_checked", async () => {
    const a = await automation(desktop);
    for (const extra of [
      { id: "drun_short" },
      { trigger: "recovery" },
      { status: "claimed" },
    ])
      await expect(run(a, extra), JSON.stringify(extra)).rejects.toMatchObject(
        REFUSED,
      );
  });

  test("an_automation_has_one_open_run_and_one_run_per_occurrence", async () => {
    const a = await automation(desktop);
    const at = { trigger: "scheduled", scheduled_for: new Date(0) };
    await run(a, { ...at, status: "skipped" });
    await expect(run(a, at)).rejects.toMatchObject(DUPLICATE);
    await run(a, { status: "running" });
    await expect(run(a)).rejects.toMatchObject(DUPLICATE);
    // Finished runs have no limit here, and another automation has its own.
    await run(a, { status: "failed" });
    await run(a, { status: "failed" });
    await run(await automation(desktop));
  });

  test("deleting_an_automation_deletes_its_runs", async () => {
    const a = await automation(desktop);
    await run(a);
    await sql`delete from app.automations where id = ${a}`.execute(db.kysely);
    const left = await db.kysely
      .selectFrom("app.desktop_automation_runs")
      .select("id")
      .where("automation_id", "=", a)
      .execute();
    expect(left).toEqual([]);
  });
});
