import { sql, type Transaction } from "kysely";

// new code: Wave 3 desktop automations (D93). A run's owner and computer are read from its automation, never copied.
const statements = [
  sql`alter table app.automations
    add column execution_target text not null default 'cloud' check (execution_target in ('cloud','desktop')),
    add column runner_ref text null, -- the id the desktop chose, without an org suffix
    add column workspace_id text null check (char_length(workspace_id) between 1 and 240),
    add column model_provider text null check (char_length(model_provider) between 1 and 160), -- null: the organization's
    add column model_variant text null check (char_length(model_variant) between 1 and 60),
    add column next_due_at timestamptz null,
    add constraint automations_runner_check check ((execution_target = 'desktop') = (runner_ref is not null)),
    add constraint automations_desktop_agent_check check (execution_target = 'cloud' or agent_id is null),
    add constraint automations_cloud_check check (execution_target = 'desktop' or
      (workspace_id is null and model_provider is null and model_variant is null and next_due_at is null))`,
  sql`create index automations_due on app.automations (next_due_at) where execution_target = 'desktop' and enabled`,
  sql`create table app.desktop_automation_runs (
    id text primary key check (id ~ '^drun_[a-f0-9]{32}$'),
    automation_id uuid not null references app.automations(id) on delete cascade,
    runner_id uuid null references app.desktop_runners(id) on delete set null, -- the computer that claimed it
    trigger text not null check (trigger in ('scheduled','manual')),
    scheduled_for timestamptz null,
    status text not null check (status in ('queued','running','succeeded','failed','cancelled','skipped')),
    revision_id text not null,
    model_provider text null,
    model text not null,
    model_variant text null,
    created_at timestamptz not null,
    expires_at timestamptz not null, -- when a queued run stops waiting for its computer
    started_at timestamptz null,
    deadline_at timestamptz null,
    last_beat_at timestamptz null,
    cancel_requested_at timestamptz null,
    finished_at timestamptz null,
    session_id text null,
    workspace_id text null,
    result_summary text null,
    error_code text null,
    error_message text null,
    connection jsonb null,
    input_tokens integer null,
    output_tokens integer null,
    unique (automation_id, scheduled_for)
  )`,
  sql`create unique index desktop_automation_runs_open on app.desktop_automation_runs (automation_id)
    where status in ('queued','running')`,
  // A run its token holds must reach its end, though the token expired or was superseded (D91 as amended).
  sql`alter table app.runner_tokens add column held_until timestamptz null`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
