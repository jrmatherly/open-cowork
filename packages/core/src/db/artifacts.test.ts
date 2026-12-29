import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { countWhere, forEachEngine, insert } from "../testing/index.js";
import { latestMigration } from "./migrate.js";

test("latest_migration_is_0038_computer_machine_key", () => {
  expect(latestMigration).toBe("0038_computer_machine_key");
});

forEachEngine("schema 0024 and 0036 artifacts", ({ db }) => {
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

  const allow = (artifact_id: string, user_id: string) =>
    insert(db, "app.artifact_allows", {
      artifact_id,
      user_id,
      revision_id: randomUUID(),
      allowed_at: new Date(),
    });

  test("a_query_keeps_an_escaped_nul", async () => {
    const query = JSON.stringify({ a: "\0" });
    const id = await artifact(await user(), { query });
    const row = await db.kysely
      .selectFrom("app.artifacts")
      .select("query")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.query).toBe(query);
  });

  test("a_viewer_has_one_allow_per_artifact", async () => {
    const id = await artifact(await user());
    const viewer = await user();
    await allow(id, viewer);
    await expect(allow(id, viewer)).rejects.toMatchObject({ code: "23505" });
    await allow(id, await user());
  });

  test("an_allow_goes_with_its_artifact_or_its_viewer", async () => {
    const [a, b] = [await artifact(await user()), await artifact(await user())];
    const viewer = await user();
    await allow(a, viewer);
    await allow(b, viewer);
    await sql`delete from app.artifacts where id = ${a}`.execute(db.kysely);
    expect(await countWhere(db, "app.artifact_allows", "user_id", viewer)).toBe(
      1,
    );
    await sql`delete from app.users where id = ${viewer}`.execute(db.kysely);
    expect(await countWhere(db, "app.artifact_allows", "artifact_id", b)).toBe(
      0,
    );
  });

  test("only_a_token_may_have_the_artifact_or_app_host_kind", async () => {
    const u = await user();
    const token = (client_kind: string) =>
      insert(db, "app.mcp_tokens", {
        sha256: randomBytes(32),
        user_id: u,
        client_kind,
        client_id: `${client_kind}:${u}`,
        expires_at: new Date(Date.now() + 15_000),
      });
    for (const kind of ["desktop", "cli", "workspace", "automation"])
      await token(kind);
    for (const kind of ["artifact", "app-host"]) await token(kind);
    await expect(token("other")).rejects.toThrow(
      /mcp_tokens_client_kind_check/,
    );
    for (const client_kind of ["artifact", "app-host"])
      await expect(
        insert(db, "app.notifications", {
          user_id: u,
          title: "T",
          message: "M",
          dedupe: "k",
          source: "tool",
          client_kind,
          created_at: new Date(),
        }),
      ).rejects.toThrow(/notifications_client_kind_check/);
  });
});
