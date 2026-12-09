import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { columnTypes, forEachEngine, insert } from "../testing/index.js";

forEachEngine("schema 0012 provider scope override", ({ db }) => {
  test("0012_adds_two_nullable_columns_and_existing_rows_read_null", async () => {
    expect(await columnTypes(db, "app", "upstream_providers")).toMatchObject({
      scopes: "ARRAY",
      scopes_override: "ARRAY",
      scopes_override_base: "ARRAY",
    });
    const id = `p-${randomUUID()}`;
    await insert(db, "app.upstream_providers", {
      id,
      display_name: "P",
      kind: "static",
      display_url: "https://mcp.example.test/mcp",
      vmcp_backends: ["p"],
      scopes: ["a"],
      token_auth_method: "client_secret_post",
    });
    const r = await db.kysely
      .selectFrom("app.upstream_providers")
      .select(["scopes_override", "scopes_override_base"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(r).toEqual({ scopes_override: null, scopes_override_base: null });
  });
});
