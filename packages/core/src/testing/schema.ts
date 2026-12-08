import { sql } from "kysely";
import type { Db } from "../db/connect.js";

/** The tables in `schema`, sorted by name. */
export async function tablesIn(db: Db, schema: string): Promise<string[]> {
  const r = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = ${schema} and table_type = 'BASE TABLE'
    order by table_name`.execute(db.kysely);
  return r.rows.map((row) => row.table_name);
}

/** Each column of `schema.table` mapped to its `information_schema` data type. */
export async function columnTypes(
  db: Db,
  schema: string,
  table: string,
): Promise<Record<string, string>> {
  const r = await sql<{ column_name: string; data_type: string }>`
    select column_name, data_type from information_schema.columns
    where table_schema = ${schema} and table_name = ${table}`.execute(
    db.kysely,
  );
  return Object.fromEntries(r.rows.map((c) => [c.column_name, c.data_type]));
}

/** Inserts one row into `table` (`"schema.table"`), outside Kysely's typed table map. */
export async function insert(
  db: Db,
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const cols = Object.keys(row);
  await sql`insert into ${sql.table(table)} (${sql.join(cols.map((c) => sql.ref(c)))})
    values (${sql.join(cols.map((c) => row[c]))})`.execute(db.kysely);
}

/** How many rows of `table` (`"schema.table"`) match `column = value`. */
export async function countWhere(
  db: Db,
  table: string,
  column: string,
  value: unknown,
): Promise<number> {
  const r = await sql<{ n: number }>`
    select count(*)::int as n from ${sql.table(table)}
    where ${sql.ref(column)} = ${value}`.execute(db.kysely);
  return r.rows[0]?.n ?? 0;
}
