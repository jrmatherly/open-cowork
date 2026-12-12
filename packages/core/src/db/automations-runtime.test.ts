import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { columnTypes, forEachEngine, insert } from "../testing/index.js";
import { latestMigration, migrations } from "./migrate.js";

test("0011_automations_runtime is registered between 0010 and 0012, and 0013 stays latest", () => {
  const names = migrations.map(([name]) => name);
  const i = names.indexOf("0011_automations_runtime");
  expect(names[i - 1]).toBe("0010_workspace_tokens");
  expect(names[i + 1]).toBe("0012_provider_scope_override");
  expect(latestMigration).toBe("0013_upstream_requested_scopes");
});

forEachEngine("schema 0011 automations runtime", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const org = async () => {
    const id = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id, slug: id, name: "Org" });
    return id;
  };
  const row = (u: string, o: string, extra: Record<string, unknown> = {}) => ({
    user_id: u,
    org_id: o,
    name: `a-${randomUUID().slice(0, 8)}`,
    cron: "0 7 * * *",
    prompt: "Summarise my day",
    model: "claude-sonnet-5-5",
    cronjob_name: `auto-${randomUUID()}`,
    ...extra,
  });

  test("0011 adds the runtime columns; status defaults to ok", async () => {
    expect(await columnTypes(db, "app", "automations")).toMatchObject({
      org_id: "text",
      status: "text",
      status_reason: "text",
      mcp_token_id: "uuid",
      rendered_hash: "text",
      created_by: "text",
    });
    const r = await db.kysely
      .insertInto("app.automations")
      .values(row(await user(), await org()))
      .returning("status")
      .executeTakeFirstOrThrow();
    expect(r.status).toBe("ok");
  });

  test("automations.status rejects a value outside the check", async () => {
    for (const status of [
      "ok",
      "suspended_no_key",
      "suspended_access",
      "invalid_model",
    ])
      await insert(
        db,
        "app.automations",
        row(await user(), await org(), { status }),
      );
    await expect(
      insert(
        db,
        "app.automations",
        row(await user(), await org(), { status: "no_key" }),
      ),
    ).rejects.toThrow(/automations_status_check/);
  });

  test("a second automation with the same (org_id, name) fails", async () => {
    const o = await org();
    await insert(
      db,
      "app.automations",
      row(await user(), o, { name: "digest" }),
    );
    await expect(
      insert(db, "app.automations", row(await user(), o, { name: "digest" })),
    ).rejects.toThrow(/automations_org_id_name_key/);
    await insert(
      db,
      "app.automations",
      row(await user(), await org(), { name: "digest" }),
    );
  });

  test("org_id is not null and references app.orgs", async () => {
    const u = await user();
    await expect(
      insert(db, "app.automations", row(u, "org-missing")),
    ).rejects.toThrow(/automations_org_id_fkey/);
    await expect(
      insert(db, "app.automations", row(u, null as unknown as string)),
    ).rejects.toThrow(/null value/);
  });

  test("deleting the mcp_tokens row sets mcp_token_id null", async () => {
    const u = await user();
    const id = randomUUID();
    const token = await db.kysely
      .insertInto("app.mcp_tokens")
      .values({
        sha256: randomBytes(32),
        user_id: u,
        client_kind: "automation",
        client_id: `automation:${id}`,
        subject_ref: id,
        expires_at: new Date(Date.now() + 3_600_000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await insert(
      db,
      "app.automations",
      row(u, await org(), { id, mcp_token_id: token.id }),
    );
    await sql`delete from app.mcp_tokens where id = ${token.id}`.execute(
      db.kysely,
    );
    const r = await db.kysely
      .selectFrom("app.automations")
      .select("mcp_token_id")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(r.mcp_token_id).toBeNull();
  });
});
