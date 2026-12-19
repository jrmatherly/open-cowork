import { sql, type Transaction } from "kysely";

// new code: Wave 2 agent memory. One row per agent, made on the first write; the version check lives in the server.
export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`create table app.agent_memory (
    agent_id uuid primary key references app.personal_agents(id) on delete cascade,
    notes text not null constraint agent_memory_notes_check check (char_length(notes) <= 20000),
    version integer not null constraint agent_memory_version_check check (version >= 1),
    updated_by text null references app.users(id) on delete set null,
    updated_at timestamptz not null
  )`.execute(trx);
}
