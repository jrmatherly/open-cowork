import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine } from "../testing/index.js";

forEachEngine("schema 0013 upstream requested scopes", ({ db }) => {
  test("0013_adds_nullable_requested_scopes_to_states_and_connections", async () => {
    const r = await sql<{
      table_name: string;
      data_type: string;
      is_nullable: string;
    }>`
      select table_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'app' and column_name = 'requested_scopes'
      order by table_name`.execute(db.kysely);
    expect(r.rows).toEqual([
      {
        table_name: "upstream_connect_states",
        data_type: "ARRAY",
        is_nullable: "YES",
      },
      {
        table_name: "upstream_connections",
        data_type: "ARRAY",
        is_nullable: "YES",
      },
    ]);
  });
});
