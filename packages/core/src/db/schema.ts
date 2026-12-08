import type { ColumnType, Generated, GeneratedAlways } from "kysely";

type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type Timestamp = ColumnType<Date, Date | string, Date | string>;
type DefaultedTimestamp = ColumnType<
  Date,
  Date | string | undefined,
  Date | string
>;
type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;

/** pg reads bigint as a string and PGlite as a number, so callers convert with `Number()`. */
type Int8 = string | number;
type DefaultedInt8 = ColumnType<
  Int8,
  number | bigint | string | undefined,
  number | bigint | string
>;
/** Both drivers read numeric as a string, so no precision is lost. */
type Numeric = ColumnType<string, number | string, number | string>;
type DefaultedNumeric = ColumnType<
  string,
  number | string | undefined,
  number | string
>;
type DateColumn = ColumnType<Date, Date | string, Date | string>;
type Json = ColumnType<unknown, string, string>;
type DefaultedJson = ColumnType<unknown, string | undefined, string>;

/** `id` is the Pocket ID `sub`. */
export type UsersTable = {
  id: string;
  /** Null until linked; `auth."user".id`. */
  ba_user_id: string | null;
  email: string;
  name: string | null;
  is_admin: Generated<boolean>;
  status: Generated<"active" | "disabled" | "removed">;
  last_login_at: NullableTimestamp;
  synced_at: DefaultedTimestamp;
  created_at: CreatedAt;
};

export type GroupsTable = {
  name: string;
  /** Null until the first sync. */
  pocket_id: string | null;
  friendly_name: string;
  synced_at: DefaultedTimestamp;
};

export type UserGroupsTable = {
  user_id: string;
  group_name: string;
};

export type OrgsTable = {
  id: string;
  slug: string;
  name: string;
  created_at: CreatedAt;
};

export type MembershipsTable = {
  user_id: string;
  org_id: string;
  role: "owner" | "admin" | "member";
  created_at: CreatedAt;
};

/** `sha256` is the 32-byte hash of the `ocw_s_` token. */
export type SessionsDesktopTable = {
  id: Generated<string>;
  sha256: Buffer;
  user_id: string;
  org_id: string | null;
  via: "handoff" | "device";
  created_at: CreatedAt;
  last_used_at: DefaultedTimestamp;
  expires_at: Timestamp;
  revoked_at: NullableTimestamp;
  user_agent: string | null;
};

/** `sha256` is the 32-byte hash of the `ocw_g_` grant. */
export type HandoffGrantsTable = {
  sha256: Buffer;
  user_id: string;
  org_id: string;
  desktop_scheme: "openwork" | "openwork-dev";
  created_at: CreatedAt;
  expires_at: Timestamp;
  used_at: NullableTimestamp;
};

export type DeviceCodesTable = {
  id: Generated<string>;
  device_sha256: Buffer;
  /** Eight characters of `[A-Z0-9]`. */
  user_code: string;
  client_id: string;
  status: Generated<"pending" | "approved" | "denied" | "consumed">;
  user_id: string | null;
  org_id: string | null;
  interval_seconds: Generated<number>;
  last_polled_at: NullableTimestamp;
  created_at: CreatedAt;
  expires_at: Timestamp;
};

/** One CPA client key per user; `ciphertext` is sealed with `key_id` from the keyring. */
export type LlmKeysTable = {
  id: Generated<string>;
  user_id: string;
  /** The first 10 characters, e.g. `ocw_k_AbCd`. */
  prefix: string;
  sha256: Buffer;
  ciphertext: Buffer;
  nonce: Buffer;
  key_id: string;
  status: Generated<"active" | "disabled" | "revoked">;
  created_at: CreatedAt;
  pushed_at: NullableTimestamp;
  revoked_at: NullableTimestamp;
};

export type ModelPricesTable = {
  model: string;
  effective_from: Timestamp;
  input_per_mtok: Numeric;
  output_per_mtok: Numeric;
  cache_read_per_mtok: DefaultedNumeric;
  cache_write_per_mtok: DefaultedNumeric;
};

export type UsageEventsTable = {
  id: GeneratedAlways<Int8>;
  ts: Timestamp;
  user_id: string | null;
  key_id: string | null;
  model: string;
  provider: string;
  in_tok: DefaultedInt8;
  out_tok: DefaultedInt8;
  cache_read_tok: DefaultedInt8;
  cache_write_tok: DefaultedInt8;
  cost_usd: DefaultedNumeric;
  request_id: string | null;
};

export type UsageDailyTable = {
  day: DateColumn;
  user_id: string;
  model: string;
  requests: Generated<number>;
  in_tok: DefaultedInt8;
  out_tok: DefaultedInt8;
  cache_tok: DefaultedInt8;
  cost_usd: DefaultedNumeric;
};

export type BudgetsTable = {
  id: Generated<string>;
  scope: "user" | "group" | "org";
  subject: string;
  period: "day" | "week";
  limit_usd: Numeric;
  concurrency: number | null;
  action: Generated<"warn" | "disable">;
  created_at: CreatedAt;
  updated_at: DefaultedTimestamp;
};

export type McpTokensTable = {
  id: Generated<string>;
  sha256: Buffer;
  user_id: string;
  client_kind: "desktop" | "cli" | "workspace" | "automation";
  client_id: string;
  subject_ref: string | null;
  scopes: Generated<string[]>;
  created_at: CreatedAt;
  expires_at: Timestamp;
  revoked_at: NullableTimestamp;
  last_used_at: NullableTimestamp;
};

export type McpBackendsTable = {
  id: string;
  kind: "entry" | "server" | "remote";
  cr_name: string;
  title: string;
  description: Generated<string>;
  destructive_default: Generated<boolean>;
  synced_at: DefaultedTimestamp;
};

/** `subject` is null exactly when `subject_type` is `all`; a null `tool` means every tool. */
export type McpGrantsTable = {
  id: Generated<string>;
  subject_type: "user" | "group" | "all";
  subject: string | null;
  backend: string;
  tool: string | null;
  effect: "permit" | "forbid";
  actions: Generated<string[]>;
  conditions: DefaultedJson;
  created_by: string;
  created_at: CreatedAt;
};

export type McpPolicyVersionsTable = {
  version: GeneratedAlways<number>;
  cedar_text: string;
  sha256: Buffer;
  status:
    | "draft"
    | "pending"
    | "applied"
    | "invalid"
    | "unknown"
    | "rolled_back"
    | "superseded";
  error: string | null;
  created_by: string;
  created_at: CreatedAt;
  applied_at: NullableTimestamp;
};

export type UpstreamConnectionsTable = {
  id: Generated<string>;
  user_id: string;
  provider: string;
  status: "connected" | "reconnect_required" | "revoked";
  created_at: CreatedAt;
  updated_at: DefaultedTimestamp;
};

export type WorkspacesTable = {
  user_id: string;
  slug: string;
  sandbox_name: string;
  mode: "creating" | "running" | "suspended" | "deleting";
  idle_minutes: Generated<number>;
  last_active_at: NullableTimestamp;
  created_at: CreatedAt;
};

export type AutomationsTable = {
  id: Generated<string>;
  user_id: string;
  name: string;
  cron: string;
  tz: Generated<string>;
  prompt: string;
  model: string;
  mcp_scope: Generated<string[]>;
  enabled: Generated<boolean>;
  cronjob_name: string;
  active_deadline_seconds: Generated<number>;
  last_run_at: NullableTimestamp;
  last_status: string | null;
  created_at: CreatedAt;
  updated_at: DefaultedTimestamp;
};

/** At most one published version per org. */
export type OrgConfigVersionsTable = {
  version: GeneratedAlways<number>;
  org_id: string;
  config: Json;
  published: Generated<boolean>;
  published_by: string | null;
  published_at: NullableTimestamp;
  created_by: string;
  created_at: CreatedAt;
};

/** Append-only and hash-chained: a row's `seq` and `prev_hash` must follow `app.audit_head()`. */
export type AuditLogTable = {
  seq: ColumnType<Int8, number | bigint | string, never>;
  ts: ColumnType<Date, Date | string, never>;
  actor_sub: ColumnType<string | null, string | null | undefined, never>;
  actor_kind: ColumnType<
    "user" | "system" | "bot",
    "user" | "system" | "bot",
    never
  >;
  action: ColumnType<string, string, never>;
  target_type: ColumnType<string | null, string | null | undefined, never>;
  target_id: ColumnType<string | null, string | null | undefined, never>;
  before: ColumnType<unknown, string | null | undefined, never>;
  after: ColumnType<unknown, string | null | undefined, never>;
  ip: ColumnType<string | null, string | null | undefined, never>;
  result: ColumnType<
    "ok" | "denied" | "error",
    "ok" | "denied" | "error",
    never
  >;
  prev_hash: ColumnType<Buffer, Buffer, never>;
  hash: ColumnType<Buffer, Buffer, never>;
};

/** The application's tables for Kysely, keyed `"app.<table>"`. */
export type Database = {
  "app.users": UsersTable;
  "app.groups": GroupsTable;
  "app.user_groups": UserGroupsTable;
  "app.orgs": OrgsTable;
  "app.memberships": MembershipsTable;
  "app.sessions_desktop": SessionsDesktopTable;
  "app.handoff_grants": HandoffGrantsTable;
  "app.device_codes": DeviceCodesTable;
  "app.llm_keys": LlmKeysTable;
  "app.model_prices": ModelPricesTable;
  "app.usage_events": UsageEventsTable;
  "app.usage_daily": UsageDailyTable;
  "app.budgets": BudgetsTable;
  "app.mcp_tokens": McpTokensTable;
  "app.mcp_backends": McpBackendsTable;
  "app.mcp_grants": McpGrantsTable;
  "app.mcp_policy_versions": McpPolicyVersionsTable;
  "app.upstream_connections": UpstreamConnectionsTable;
  "app.workspaces": WorkspacesTable;
  "app.automations": AutomationsTable;
  "app.org_config_versions": OrgConfigVersionsTable;
  "app.audit_log": AuditLogTable;
};
