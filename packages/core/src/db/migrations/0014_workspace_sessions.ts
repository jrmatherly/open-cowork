import { sql, type Transaction } from "kysely";

// A browser workspace's web UI signs in with a `web` grant and gets a `workspace` session bound to its owner's ws- host.
const statements = [
  sql`alter table app.sessions_desktop drop constraint sessions_desktop_via_check`,
  sql`alter table app.sessions_desktop add constraint sessions_desktop_via_check check (via in ('handoff','device','workspace'))`,
  sql`alter table app.handoff_grants drop constraint handoff_grants_desktop_scheme_check`,
  sql`alter table app.handoff_grants add constraint handoff_grants_desktop_scheme_check check (desktop_scheme in ('openwork','openwork-dev','web'))`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
