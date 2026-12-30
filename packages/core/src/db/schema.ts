import type { ColumnType, Generated, GeneratedAlways } from "kysely";

type NullableCost = ColumnType<
  string | null,
  number | string | null | undefined,
  number | string | null
>;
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
  via: "handoff" | "device" | "workspace";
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
  desktop_scheme: "openwork" | "openwork-dev" | "web";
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
  status: Generated<"active" | "revoked">;
  created_at: CreatedAt;
  pushed_at: NullableTimestamp;
  revoked_at: NullableTimestamp;
  caller_scope: string | null;
};

export type ModelPricesTable = {
  model: string;
  effective_from: Timestamp;
  input_per_mtok: Numeric;
  output_per_mtok: Numeric;
  cache_read_per_mtok: DefaultedNumeric;
  cache_write_per_mtok: DefaultedNumeric;
  source: string | null;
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
  reasoning_tok: DefaultedInt8;
  /** Null for an unpriced model. */
  cost_usd: NullableCost;
  request_id: string | null;
  execution_id: string | null;
  failed: Generated<boolean>;
  /** Set only when the key's owner owns the agent named in the request's User-Agent. */
  agent_id: string | null;
};

export type UsageDailyTable = {
  day: DateColumn;
  user_id: string;
  model: string;
  requests: Generated<number>;
  in_tok: DefaultedInt8;
  out_tok: DefaultedInt8;
  cache_tok: DefaultedInt8;
  /** Cost of the day's priced requests; `unpriced_requests` counts the rest. Null only on rows from before that rule. */
  cost_usd: NullableCost;
  unpriced_requests: Generated<number>;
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
  kb_plan_id: string | null;
  /** `Wed 13:00`, UTC; set on every `week` row. */
  weekly_reset: string | null;
};

export type McpTokensTable = {
  id: Generated<string>;
  sha256: Buffer;
  user_id: string;
  client_kind:
    | "desktop"
    | "cli"
    | "workspace"
    | "automation"
    | "artifact"
    | "app-host";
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
  // 0008: tokens sealed with `key_id`; each `_enc` is null exactly when its `_nonce` is.
  external_account_id: string | null;
  external_account_label: string | null;
  granted_scopes: Generated<string[]>;
  requested_scopes: string[] | null;
  access_token_enc: Buffer | null;
  access_token_nonce: Buffer | null;
  access_expires_at: NullableTimestamp;
  refresh_token_enc: Buffer | null;
  refresh_token_nonce: Buffer | null;
  refresh_expires_at: NullableTimestamp;
  key_id: string;
  allow_automations: Generated<boolean>;
  connected_at: Timestamp;
  last_refreshed_at: NullableTimestamp;
  last_used_at: NullableTimestamp;
  last_error: string | null;
  version: Generated<number>;
};

export type UpstreamProvidersTable = {
  id: string;
  display_name: string;
  kind: "static" | "mcp_dcr";
  mcp_resource_url: string | null;
  display_url: string;
  vmcp_backends: string[];
  authorize_url: string | null;
  token_url: string | null;
  revoke_url: string | null;
  issuer: string | null;
  dcr_client_id: string | null;
  dcr_client_secret_enc: Buffer | null;
  dcr_client_secret_nonce: Buffer | null;
  dcr_client_secret_key_id: string | null;
  dcr_registered_at: NullableTimestamp;
  scopes: string[];
  scopes_override: string[] | null;
  scopes_override_base: string[] | null;
  extra_auth_params: DefaultedJson;
  token_auth_method: string;
  pkce: Generated<boolean>;
  refresh_window_days: number | null;
  refresh_max_days: number | null;
  allow_automations_default: Generated<boolean>;
  enabled: Generated<boolean>;
  updated_at: DefaultedTimestamp;
};

export type UpstreamConnectStatesTable = {
  id: string;
  start_ticket_sha256: Buffer;
  state_sha256: Buffer | null;
  user_id: string;
  provider: string;
  pkce_verifier_enc: Buffer | null;
  pkce_verifier_nonce: Buffer | null;
  pkce_verifier_key_id: string | null;
  redirect_uri: string;
  requested_scopes: string[] | null;
  created_at: CreatedAt;
  expires_at: Timestamp;
  ticket_used_at: NullableTimestamp;
  consumed_at: NullableTimestamp;
};

export type WorkspacesTable = {
  user_id: string;
  slug: string;
  sandbox_name: string;
  mode: "creating" | "running" | "suspended" | "deleting";
  idle_minutes: Generated<number>;
  last_active_at: NullableTimestamp;
  created_at: CreatedAt;
  mcp_token_id: string | null;
  token_expires_at: NullableTimestamp;
  openwork_token_enc: Buffer | null;
  openwork_token_nonce: Buffer | null;
  host_token_enc: Buffer | null;
  host_token_nonce: Buffer | null;
  token_key_id: string | null;
};

export type AutomationStatus =
  | "ok"
  | "suspended_no_key"
  | "suspended_access"
  | "invalid_model"
  | "suspended_over_budget";

export type AutomationsTable = {
  id: Generated<string>;
  user_id: string;
  name: string;
  cron: string;
  tz: Generated<string>;
  prompt: string;
  model: string;
  enabled: Generated<boolean>;
  cronjob_name: string;
  active_deadline_seconds: Generated<number>;
  created_at: CreatedAt;
  updated_at: DefaultedTimestamp;
  org_id: string;
  status: Generated<AutomationStatus>;
  status_reason: string | null;
  mcp_token_id: string | null;
  rendered_hash: string | null;
  created_by: string | null;
  title: string | null;
  archived_at: Date | null;
  agent_id: string | null;
  /** `desktop` rows run on the member's own computer and never reach the cluster (D93). */
  execution_target: Generated<"cloud" | "desktop">;
  /** The computer a desktop row belongs to: the id the desktop chose, without an org suffix. */
  runner_ref: string | null;
  workspace_id: string | null;
  /** Null means the organization's models. */
  model_provider: string | null;
  model_variant: string | null;
  next_due_at: NullableTimestamp;
};

/** One run of a desktop automation. Its owner and computer are read from the automation. */
export type DesktopAutomationRunsTable = {
  id: string;
  automation_id: string;
  /** The computer that claimed it. */
  runner_id: string | null;
  trigger: "scheduled" | "manual";
  scheduled_for: NullableTimestamp;
  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "skipped";
  revision_id: string;
  model_provider: string | null;
  model: string;
  model_variant: string | null;
  created_at: Timestamp;
  expires_at: Timestamp;
  started_at: NullableTimestamp;
  deadline_at: NullableTimestamp;
  last_beat_at: NullableTimestamp;
  cancel_requested_at: NullableTimestamp;
  finished_at: NullableTimestamp;
  session_id: string | null;
  workspace_id: string | null;
  result_summary: string | null;
  error_code: string | null;
  error_message: string | null;
  connection: ColumnType<unknown, string | null | undefined, string | null>;
  input_tokens: number | null;
  output_tokens: number | null;
};

export type PersonalAgentsTable = {
  id: Generated<string>;
  org_id: string;
  user_id: string;
  name: string;
  brief: string;
  tool_policy: DefaultedJson;
  skills_off: Generated<string[]>;
  /** PostgreSQL returns `bigint` as a string; read it with `Number()`. */
  monthly_budget_micros: ColumnType<
    string | number | null,
    number | null | undefined,
    number | null
  >;
  idempotency_key: string | null;
  archived_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: DefaultedTimestamp;
};

/** One row per person and agent, kept after a removal with `removed_at` set. Its id is the person's thread id. */
export type AgentSharesTable = {
  id: Generated<string>;
  agent_id: string;
  user_id: string;
  role: "manager" | "collaborator";
  created_at: CreatedAt;
  removed_at: NullableTimestamp;
};

/** Inserted `running`; moves once to `succeeded` or `failed` with `finished_at` set. */
export type AgentTurnsTable = {
  id: Generated<string>;
  agent_id: string;
  /** Null in the owner's own thread. */
  share_id: string | null;
  /** Set for a Run now. */
  routine_id: string | null;
  client_message_id: string;
  message: string;
  status: Generated<"running" | "succeeded" | "failed">;
  reply: string | null;
  parts: ColumnType<unknown, string | null | undefined, string | null>;
  error: string | null;
  token_id: string | null;
  /** Outlives the images themselves. */
  image_count: Generated<number>;
  /** What the turn's model entry said. */
  text_only: Generated<boolean>;
  created_at: CreatedAt;
  finished_at: NullableTimestamp;
};

export type AgentImagesTable = {
  id: string;
  agent_id: string;
  /** Null in the owner's own thread. */
  share_id: string | null;
  /** Null, like `idx`, until the image is sent. */
  turn_id: string | null;
  idx: number | null;
  name: string;
  media_type: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  size: number;
  data: Buffer;
  created_at: CreatedAt;
};

/** Inserted `pending`; moves once to `approved` or `denied` with `decided_by` and `decided_at` set. */
export type AgentRequestsTable = {
  id: Generated<string>;
  agent_id: string;
  /** Null when a person asked instead of the agent; `requested_by` is then set. */
  turn_id: string | null;
  call_id: string | null;
  /** Null when the agent asked in the owner's own chat. */
  requested_by: string | null;
  /** True until the person whose chat it came from says yes; the owner never sees such a row. */
  awaiting_requester: Generated<boolean>;
  summary: string;
  change: Json;
  status: Generated<"pending" | "approved" | "denied">;
  decided_by: string | null;
  decided_at: NullableTimestamp;
  created_at: CreatedAt;
};

/** At most one row per agent; no row means empty notes at version 0. */
export type AgentMemoryTable = {
  agent_id: string;
  notes: string;
  version: number;
  updated_by: string | null;
  updated_at: Timestamp;
};

/** One remote session in a member's workspace. `pending` holds at most 5 engine requests. */
export type RemoteSessionsTable = {
  id: string;
  user_id: string;
  title: string;
  state: "starting" | "running" | "waiting" | "idle" | "error";
  version: Generated<number>;
  engine_created: Generated<boolean>;
  queued_text: string | null;
  queued_message_id: string | null;
  queued_at: NullableTimestamp;
  last_message_id: string | null;
  delivered_at: NullableTimestamp;
  waiting_for: "permission" | "question" | null;
  pending: ColumnType<unknown, string | null | undefined, string | null>;
  waiting_since: NullableTimestamp;
  message_count: number | null;
  preview: string | null;
  latest_step: string | null;
  error_code: string | null;
  error_message: string | null;
  observed_at: NullableTimestamp;
  cloud_chat: Generated<boolean>;
  queued_agent: "build" | "plan" | null;
  queued_model: string | null;
  target: Generated<"cloud" | "desktop">;
  runner_id: string | null;
  runner_label: string | null;
  claimed_at: NullableTimestamp;
  desktop_session_id: string | null;
  desktop_workspace_id: string | null;
  created_at: CreatedAt;
  updated_at: DefaultedTimestamp;
};

/** A member's desktop that may take tasks. `runner_ref` is the id the desktop chose; at most one live row per member and ref. */
export type DesktopRunnersTable = {
  id: Generated<string>;
  user_id: string;
  runner_ref: string;
  /** The desktop session that registered it. Deleting that session only nulls this; the server must end the runner (D92). */
  session_id: string | null;
  capabilities: string[];
  platform: "darwin" | "win32" | "linux";
  app_version: string;
  inventory: ColumnType<unknown, string | null | undefined, string | null>;
  /** What the computer's owner allows. Null until the computer reports it. */
  access: "off" | "created" | null;
  access_chosen: boolean | null;
  access_reported_at: NullableTimestamp;
  created_at: CreatedAt;
  last_seen_at: DefaultedTimestamp;
  revoked_at: NullableTimestamp;
};

/** `sha256` is the 32-byte hash of the whole runner token, its base64url JSON head included. */
export type RunnerTokensTable = {
  sha256: Buffer;
  runner_id: string;
  created_at: CreatedAt;
  first_used_at: NullableTimestamp;
  expires_at: Timestamp;
  revoked_at: NullableTimestamp;
  /** Until then the token still finishes the automation it is running, though expired or superseded. */
  held_until: NullableTimestamp;
};

/** A follow-up on a desktop session, which its computer claims and completes. The result is never stored. */
export type RemoteSessionRequestsTable = {
  id: string;
  session_id: string;
  action: "read" | "send" | "stop" | "answer";
  input: ColumnType<unknown, string | null | undefined, string | null>;
  status: "queued" | "claimed" | "done" | "failed" | "expired";
  created_at: Timestamp;
  claimed_at: NullableTimestamp;
  completed_at: NullableTimestamp;
  expires_at: Timestamp;
};

/** One of a member's own computers. `runner_ref` is the id the desktop chose, without an org suffix; at most one live row per member and ref. */
export type ComputersTable = {
  id: Generated<string>;
  user_id: string;
  runner_ref: string;
  label: string;
  /** Once set, a report no longer overwrites `label`. */
  renamed_at: NullableTimestamp;
  platform: "darwin" | "win32" | "linux" | null;
  app_version: string | null;
  /** The desktop session that last reported. */
  session_id: string | null;
  /** Of the key the computer derives from its hardware. */
  machine_key_sha256: Buffer | null;
  /** What the computer's owner chose. Null until the computer reports it. */
  access_choice: "allow" | "off" | null;
  last_seen_at: NullableTimestamp;
  last_poll_at: NullableTimestamp;
  disconnected_at: NullableTimestamp;
  removed_at: NullableTimestamp;
  created_at: Timestamp;
};

/** The folders `target_id` shares with `source_id`, as the target last reported. Both belong to `user_id`. */
export type ComputerGrantsTable = {
  user_id: string;
  target_id: string;
  source_id: string;
  folders: string[];
  writable_folders: string[];
  reported_at: Timestamp;
};

/** A tool call from one of a member's computers to one of their Macs. `call_json` is set exactly while the row is pending. */
export type ComputerCommandsTable = {
  id: Generated<string>;
  user_id: string;
  source_id: string;
  target_id: string;
  status: "pending" | "claimed" | "done" | "failed" | "refused" | "expired";
  tool: "shell" | "read" | "write" | "edit" | "glob" | "grep";
  call_json: string | null;
  run_budget_ms: number;
  created_at: Timestamp;
  pickup_deadline: Timestamp;
  claimed_at: NullableTimestamp;
  run_deadline: NullableTimestamp;
  completed_at: NullableTimestamp;
  /** JSON text, because `jsonb` refuses `\u0000` and lone surrogates, which output may hold. */
  result_json: string | null;
  result_read_at: NullableTimestamp;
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

/** One notification for a member. `desktop_claimed_at` is set once a desktop client claims it. */
export type NotificationsTable = {
  id: Generated<string>;
  user_id: string;
  title: string;
  message: string;
  dedupe: string;
  source: "tool" | "api";
  client_kind: "desktop" | "cli" | "workspace" | "automation" | null;
  subject_ref: string | null;
  desktop_claimed_at: NullableTimestamp;
  created_at: Timestamp;
};

/** A member's request for an admin's decision. `subject` names what is asked for (for `usage_reset`, the bucket id). */
export type MemberRequestsTable = {
  id: string;
  kind: "usage_reset";
  user_id: string;
  status: "pending" | "approved" | "denied" | "expired";
  subject: string;
  reason: string;
  /** JSON text on write; the service owns its shape. */
  detail: Json;
  expires_at: NullableTimestamp;
  created_at: Timestamp;
  reviewed_by: string | null;
  reviewed_at: NullableTimestamp;
};

/** A viewer's yes to one revision of someone else's live artifact. */
export type ArtifactAllowsTable = {
  artifact_id: string;
  user_id: string;
  revision_id: string;
  allowed_at: Timestamp;
};

/** A saved HTML page owned by a member. Retiring a row frees its title for reuse. */
export type ArtifactsTable = {
  id: string;
  owner_id: string;
  title: string;
  description: string | null;
  html: string;
  /** JSON text. */
  data: string | null;
  /** JSON text; null for a snapshot. */
  query: string | null;
  revision_id: string;
  source: "manual" | "scheduled";
  on_dashboard: Generated<boolean>;
  retired_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: DefaultedTimestamp;
};

/** A member's private skill. Its text is in its versions; archiving frees the name. */
export type MemberSkillsTable = {
  id: string;
  object_id: string;
  owner_id: string;
  name: string;
  title: string;
  created_at: CreatedAt;
  updated_at: DefaultedTimestamp;
  /** The last create or restore. */
  listed_at: DefaultedTimestamp;
  archived_at: NullableTimestamp;
};

/** Never updated. The highest `seq` of a skill is its current text. */
export type MemberSkillVersionsTable = {
  id: string;
  seq: GeneratedAlways<number>;
  skill_id: string;
  markdown: string;
  description: string;
  /** Hex, over the bytes of `markdown`. */
  sha256: string;
  size: number;
  created_at: CreatedAt;
};

/** One version offered to the whole organization; at most one pending per skill. */
export type SkillShareRequestsTable = {
  id: string;
  skill_id: string;
  version_id: string;
  reason: string | null;
  /** The table also allows `withdrawn`, which nothing writes: a withdrawal deletes the row. */
  status: "pending" | "approved" | "denied";
  created_at: CreatedAt;
  reviewed_by: string | null;
  reviewed_at: NullableTimestamp;
};

/** One accepted cloud chat send. `status` is set only once a newer run exists; the newest run's status is read from its session row. */
export type CloudChatRunsTable = {
  id: string;
  session_id: string;
  message_id: string;
  user_id: string;
  model_id: string | null;
  status: "completed" | "failed" | "cancelled" | "unknown" | null;
  created_at: CreatedAt;
};

/** A file waiting with a queued cloud chat prompt, deleted once the pod takes the prompt. */
export type CloudChatFilesTable = {
  session_id: string;
  message_id: string;
  idx: number;
  name: string;
  mime: string;
  data: Buffer;
  created_at: CreatedAt;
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
  "app.upstream_providers": UpstreamProvidersTable;
  "app.upstream_connect_states": UpstreamConnectStatesTable;
  "app.workspaces": WorkspacesTable;
  "app.automations": AutomationsTable;
  "app.desktop_automation_runs": DesktopAutomationRunsTable;
  "app.personal_agents": PersonalAgentsTable;
  "app.agent_shares": AgentSharesTable;
  "app.agent_turns": AgentTurnsTable;
  "app.agent_images": AgentImagesTable;
  "app.agent_requests": AgentRequestsTable;
  "app.agent_memory": AgentMemoryTable;
  "app.remote_sessions": RemoteSessionsTable;
  "app.remote_session_requests": RemoteSessionRequestsTable;
  "app.desktop_runners": DesktopRunnersTable;
  "app.runner_tokens": RunnerTokensTable;
  "app.computers": ComputersTable;
  "app.computer_grants": ComputerGrantsTable;
  "app.computer_commands": ComputerCommandsTable;
  "app.cloud_chat_runs": CloudChatRunsTable;
  "app.cloud_chat_files": CloudChatFilesTable;
  "app.notifications": NotificationsTable;
  "app.member_requests": MemberRequestsTable;
  "app.artifact_allows": ArtifactAllowsTable;
  "app.artifacts": ArtifactsTable;
  "app.member_skills": MemberSkillsTable;
  "app.member_skill_versions": MemberSkillVersionsTable;
  "app.skill_share_requests": SkillShareRequestsTable;
  "app.org_config_versions": OrgConfigVersionsTable;
  "app.audit_log": AuditLogTable;
};
