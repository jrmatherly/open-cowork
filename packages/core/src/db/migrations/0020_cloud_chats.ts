import { sql, type Transaction } from "kysely";

// new code: Wave 2 cloud chats. A cloud chat is a remote session the desktop created; a queued turn
// keeps its agent and model beside its prompt until the pod gets them, and never without one.
const statements = [
  sql`alter table app.remote_sessions
    add column cloud_chat boolean not null default false,
    add column queued_agent text null check (queued_agent in ('build', 'plan')),
    add column queued_model text null check (char_length(queued_model) between 1 and 240),
    add constraint remote_sessions_queued_turn_check
      check (queued_text is not null or (queued_agent is null and queued_model is null))`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
