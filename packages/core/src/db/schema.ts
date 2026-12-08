import type { ColumnType, Generated } from "kysely";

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
};
