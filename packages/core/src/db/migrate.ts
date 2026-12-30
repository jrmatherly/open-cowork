// Copied from AI-OS-MultiUser packages/core/src/db/migrate.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { type Kysely, sql, type Transaction } from "kysely";
import type { Db } from "./connect.js";
import * as identity from "./migrations/0001_identity.js";
import * as desktopAuth from "./migrations/0002_desktop_auth.js";
import * as models from "./migrations/0003_models.js";
import * as mcp from "./migrations/0004_mcp.js";
import * as workloads from "./migrations/0005_workloads.js";
import * as orgConfigAudit from "./migrations/0006_org_config_audit.js";
import * as upstreamOauth from "./migrations/0008_upstream_oauth.js";
import * as modelsBudgets from "./migrations/0009_models_budgets.js";
import * as workspaceTokens from "./migrations/0010_workspace_tokens.js";
import * as automationsRuntime from "./migrations/0011_automations_runtime.js";
import * as providerScopeOverride from "./migrations/0012_provider_scope_override.js";
import * as upstreamRequestedScopes from "./migrations/0013_upstream_requested_scopes.js";
import * as workspaceSessions from "./migrations/0014_workspace_sessions.js";
import * as auditCleanup from "./migrations/0015_audit_cleanup.js";
import * as automationsMember from "./migrations/0016_automations_member.js";
import * as personalAgents from "./migrations/0017_personal_agents.js";
import * as remoteSessions from "./migrations/0018_remote_sessions.js";
import * as agentSpend from "./migrations/0019_agent_spend.js";
import * as cloudChats from "./migrations/0020_cloud_chats.js";
import * as memberRequests from "./migrations/0021_member_requests.js";
import * as agentMemory from "./migrations/0022_agent_memory.js";
import * as notifications from "./migrations/0023_notifications.js";
import * as artifacts from "./migrations/0024_artifacts.js";
import * as agentShares from "./migrations/0025_agent_shares.js";
import * as cloudChatRuns from "./migrations/0027_cloud_chat_runs.js";
import * as agentSkillsImages from "./migrations/0028_agent_skills_images.js";
import * as memberSkills from "./migrations/0030_member_skills.js";
import * as desktopRunners from "./migrations/0032_desktop_runners.js";
import * as desktopAutomationRuns from "./migrations/0033_desktop_automation_runs.js";
import * as computers from "./migrations/0034_computers.js";
import * as liveArtifacts from "./migrations/0036_live_artifacts.js";
import * as appHostTokens from "./migrations/0037_app_host_tokens.js";
import * as computerMachineKey from "./migrations/0038_computer_machine_key.js";
import type { Database } from "./schema.js";

type Migration = [
  name: string,
  up: (trx: Transaction<unknown>) => Promise<void>,
];

/** In order. The runner applies unrecorded names in this order. */
export const migrations: readonly Migration[] = [
  ["0001_identity", identity.up],
  ["0002_desktop_auth", desktopAuth.up],
  ["0003_models", models.up],
  ["0004_mcp", mcp.up],
  ["0005_workloads", workloads.up],
  ["0006_org_config_audit", orgConfigAudit.up],
  // new code: P4's upstream OAuth. 0007 is retired (roadmap ledger); P5's 0009 goes after it.
  ["0008_upstream_oauth", upstreamOauth.up],
  // new code: P5's model keys and budgets.
  ["0009_models_budgets", modelsBudgets.up],
  // new code: P7's workspace tokens.
  ["0010_workspace_tokens", workspaceTokens.up],
  // new code: P8's automation runtime state.
  ["0011_automations_runtime", automationsRuntime.up],
  // new code: P4 Task 22a.
  ["0012_provider_scope_override", providerScopeOverride.up],
  // new code: P4 follow-up, the scopes each connect requested (stale-scope check).
  ["0013_upstream_requested_scopes", upstreamRequestedScopes.up],
  // new code: P7 workspace sessions, and the audit-fix cleanup.
  ["0014_workspace_sessions", workspaceSessions.up],
  ["0015_audit_cleanup", auditCleanup.up],
  // new code: C1 member cloud automations.
  ["0016_automations_member", automationsMember.up],
  // new code: C2 personal agents.
  ["0017_personal_agents", personalAgents.up],
  // new code: C3 remote sessions.
  ["0018_remote_sessions", remoteSessions.up],
  // new code: per-agent budgets.
  ["0019_agent_spend", agentSpend.up],
  // new code: Wave 2 cloud chats.
  ["0020_cloud_chats", cloudChats.up],
  // new code: Wave 2 member requests.
  ["0021_member_requests", memberRequests.up],
  // new code: Wave 2 agent memory.
  ["0022_agent_memory", agentMemory.up],
  // new code: Wave 2 notifications.
  ["0023_notifications", notifications.up],
  // new code: Wave 2 saved artifacts.
  ["0024_artifacts", artifacts.up],
  // new code: agent sharing.
  ["0025_agent_shares", agentShares.up],
  // new code: Wave 2 cloud chat files and runs (D62).
  ["0027_cloud_chat_runs", cloudChatRuns.up],
  // new code: Wave 2 agent skills and images (D68).
  ["0028_agent_skills_images", agentSkillsImages.up],
  // new code: Wave 3 member skills (D84-D86).
  ["0030_member_skills", memberSkills.up],
  // new code: Wave 3 desktop runners (D90-D92).
  ["0032_desktop_runners", desktopRunners.up],
  // new code: Wave 3 desktop automations (D93).
  ["0033_desktop_automation_runs", desktopAutomationRuns.up],
  // new code: Wave 3 computers (D94, D95).
  ["0034_computers", computers.up],
  // new code: Wave 3 live artifacts (D106).
  ["0036_live_artifacts", liveArtifacts.up],
  // new code: Wave 3 app pages on the desktop (D108).
  ["0037_app_host_tokens", appHostTokens.up],
  // new code: Wave 3 computers, the check that tells one Mac from another.
  ["0038_computer_machine_key", computerMachineKey.up],
];

/** The last migration's name. `/readyz` answers 503 until the database records it. */
// new code: "0000_none" stands in if the list is ever empty.
export const latestMigration = migrations.at(-1)?.[0] ?? "0000_none";

const LOCK_KEY = 7_301_001;

export async function migrate(
  db: Db,
  opts: {
    /**
     * Returns DDL (Better Auth's) to run after the migrations table exists and before any migration, inside the lock.
     * It must reach the database only through `db.authDialect`, never `db.kysely`: under PGlite, migrate holds that handle's only connection, so a query on it hangs.
     */
    before?: (db: Db) => Promise<string[]>;
    /** Applies migrations up to and including this name only. Tests use it to make an older database. */
    until?: string;
  } = {},
): Promise<void> {
  const last =
    opts.until === undefined
      ? migrations.length
      : migrations.findIndex(([name]) => name === opts.until) + 1;
  // new code: an empty list is valid, so only a named `until` can be missing.
  if (opts.until !== undefined && last === 0)
    throw new Error(`No migration named ${opts.until}`);
  // new code: uses the caller's Db and one connection of it, instead of opening and closing its own.
  await db.kysely.connection().execute(async (conn) => {
    // A session lock, so a second migrate waits for the whole run, `before` included.
    await sql`select pg_advisory_lock(${LOCK_KEY})`.execute(conn);
    try {
      await sql`
        create table if not exists public.cowork_migrations (
          name text primary key,
          applied_at timestamptz not null default now()
        )`.execute(conn);
      if (opts.before !== undefined) {
        const statements = await opts.before(db);
        await conn.transaction().execute(async (trx) => {
          for (const s of statements) await sql.raw(s).execute(trx);
        });
      }
      for (const m of migrations.slice(0, last)) await apply(conn, m);
    } finally {
      await sql`select pg_advisory_unlock(${LOCK_KEY})`.execute(conn);
    }
  });
}

async function apply(conn: Kysely<Database>, [name, up]: Migration) {
  await conn.transaction().execute(async (trx) => {
    const done = await sql`
      select 1 from public.cowork_migrations where name = ${name}`.execute(trx);
    if (done.rows.length > 0) return;
    await sql`insert into public.cowork_migrations (name) values (${name})`.execute(
      trx,
    );
    // new code: Kysely is invariant in its table map, and a committed migration must not depend on today's.
    await up(trx as unknown as Transaction<unknown>);
  });
}
