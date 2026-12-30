import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import {
  columnTypes,
  countWhere,
  forEachEngine,
  insert,
  tablesIn,
} from "../testing/index.js";
import { latestMigration } from "./migrate.js";
import { sql } from "./tx.js";

const hour = () => new Date(Date.now() + 3_600_000);
let codes = 0;
const userCode = () => `CODE${String(++codes).padStart(4, "0")}`;

forEachEngine("schema 0001-0002", ({ db }) => {
  // forEachEngine has already migrated the database.
  const user = async () => {
    const id = `sub-${randomUUID()}`;
    await insert(db, "app.users", { id, email: `${id}@cowork.test` });
    return id;
  };
  const org = async () => {
    const id = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id, slug: id, name: "Org" });
    return id;
  };
  const session = (u: string) => ({
    sha256: randomBytes(32),
    user_id: u,
    via: "handoff",
    expires_at: hour(),
  });
  const grant = (u: string, o: string) => ({
    sha256: randomBytes(32),
    user_id: u,
    org_id: o,
    desktop_scheme: "openwork",
    expires_at: hour(),
  });
  const deviceCode = () => ({
    device_sha256: randomBytes(32),
    user_code: userCode(),
    client_id: "openwork-desktop",
    expires_at: hour(),
  });

  test("tables and pinned types", async () => {
    expect(await tablesIn(db, "app")).toEqual([
      "agent_images",
      "agent_memory",
      "agent_requests",
      "agent_shares",
      "agent_turns",
      "artifact_allows",
      "artifacts",
      "audit_log",
      "automations",
      "budgets",
      "cloud_chat_files",
      "cloud_chat_runs",
      "computer_commands",
      "computer_grants",
      "computers",
      "desktop_automation_runs",
      "desktop_runners",
      "device_codes",
      "groups",
      "handoff_grants",
      "llm_keys",
      "mcp_backends",
      "mcp_grants",
      "mcp_policy_versions",
      "mcp_tokens",
      "member_requests",
      "member_skill_versions",
      "member_skills",
      "memberships",
      "model_prices",
      "notifications",
      "org_config_versions",
      "orgs",
      "personal_agents",
      "remote_session_requests",
      "remote_sessions",
      "runner_tokens",
      "sessions_desktop",
      "skill_share_requests",
      "upstream_connect_states",
      "upstream_connections",
      "upstream_providers",
      "usage_daily",
      "usage_events",
      "user_groups",
      "users",
      "workspaces",
    ]);
    expect(await columnTypes(db, "app", "users")).toMatchObject({
      id: "text",
      is_admin: "boolean",
      synced_at: "timestamp with time zone",
    });
    expect(await columnTypes(db, "app", "sessions_desktop")).toMatchObject({
      id: "uuid",
      sha256: "bytea",
      expires_at: "timestamp with time zone",
      via: "text",
    });
    expect(await columnTypes(db, "app", "handoff_grants")).toMatchObject({
      sha256: "bytea",
      used_at: "timestamp with time zone",
    });
    expect(await columnTypes(db, "app", "device_codes")).toMatchObject({
      id: "uuid",
      user_code: "text",
      interval_seconds: "integer",
    });
  });

  test("otherwise-valid rows insert, and uuid ids default", async () => {
    const u = await user();
    const o = await org();
    await insert(db, "app.memberships", {
      user_id: u,
      org_id: o,
      role: "member",
    });
    await insert(db, "app.sessions_desktop", session(u));
    await insert(db, "app.handoff_grants", grant(u, o));
    await insert(db, "app.device_codes", deviceCode());
    expect(await countWhere(db, "app.sessions_desktop", "user_id", u)).toBe(1);
    expect(await countWhere(db, "app.handoff_grants", "user_id", u)).toBe(1);
  });

  test("checks hold", async () => {
    const u = await user();
    const o = await org();
    await expect(
      insert(db, "app.users", {
        id: `sub-${randomUUID()}`,
        email: "x@cowork.test",
        status: "gone",
      }),
    ).rejects.toThrow(/users_status_check/);
    await expect(
      insert(db, "app.memberships", { user_id: u, org_id: o, role: "guest" }),
    ).rejects.toThrow(/memberships_role_check/);
    await expect(
      insert(db, "app.sessions_desktop", {
        ...session(u),
        sha256: Buffer.alloc(31),
      }),
    ).rejects.toThrow(/sessions_desktop_sha256_check/);
    await insert(db, "app.sessions_desktop", {
      ...session(u),
      via: "workspace",
    });
    await insert(db, "app.handoff_grants", {
      ...grant(u, o),
      desktop_scheme: "web",
    });
    await expect(
      insert(db, "app.sessions_desktop", { ...session(u), via: "password" }),
    ).rejects.toThrow(/sessions_desktop_via_check/);
    await expect(
      insert(db, "app.handoff_grants", {
        ...grant(u, o),
        sha256: Buffer.alloc(33),
      }),
    ).rejects.toThrow(/handoff_grants_sha256_check/);
    await expect(
      insert(db, "app.handoff_grants", {
        ...grant(u, o),
        desktop_scheme: "http",
      }),
    ).rejects.toThrow(/handoff_grants_desktop_scheme_check/);
    await expect(
      insert(db, "app.device_codes", {
        ...deviceCode(),
        device_sha256: Buffer.alloc(31),
      }),
    ).rejects.toThrow(/device_codes_device_sha256_check/);
    await expect(
      insert(db, "app.device_codes", { ...deviceCode(), user_code: "abc" }),
    ).rejects.toThrow(/device_codes_user_code_check/);
    await expect(
      insert(db, "app.device_codes", { ...deviceCode(), status: "expired" }),
    ).rejects.toThrow(/device_codes_status_check/);
  });

  test("deleting a user cascades to sessions, grants, groups", async () => {
    const u = await user();
    const o = await org();
    const group = `grp-${randomUUID()}`;
    await insert(db, "app.groups", { name: group, friendly_name: "Group" });
    await insert(db, "app.user_groups", { user_id: u, group_name: group });
    await insert(db, "app.memberships", {
      user_id: u,
      org_id: o,
      role: "owner",
    });
    await insert(db, "app.sessions_desktop", session(u));
    await insert(db, "app.handoff_grants", grant(u, o));
    await insert(db, "app.device_codes", { ...deviceCode(), user_id: u });
    const tables = [
      "app.user_groups",
      "app.memberships",
      "app.sessions_desktop",
      "app.handoff_grants",
      "app.device_codes",
    ];
    for (const t of tables)
      expect(await countWhere(db, t, "user_id", u)).toBe(1);

    await sql`delete from app.users where id = ${u}`.execute(db.kysely);

    for (const t of tables)
      expect(await countWhere(db, t, "user_id", u)).toBe(0);
    expect(await countWhere(db, "app.users", "id", u)).toBe(0);
    // The group itself stays; only the link goes.
    expect(await countWhere(db, "app.groups", "name", group)).toBe(1);
  });
});

// Up to 0006: these rows predate 0008's provider foreign key and key_id.
forEachEngine(
  "schema 0003-0006",
  ({ db }) => {
    const user = async () => {
      const id = `sub-${randomUUID()}`;
      await insert(db, "app.users", { id, email: `${id}@cowork.test` });
      return id;
    };
    const llmKey = (u: string) => ({
      user_id: u,
      prefix: "ocw_k_AbCd",
      sha256: randomBytes(32),
      ciphertext: randomBytes(48),
      nonce: randomBytes(12),
      key_id: "k1",
    });
    const budget = () => ({
      scope: "user",
      subject: `sub-${randomUUID()}`,
      period: "week",
      limit_usd: 25,
    });
    const mcpToken = (u: string) => ({
      sha256: randomBytes(32),
      user_id: u,
      client_kind: "desktop",
      client_id: "openwork-desktop",
      expires_at: hour(),
    });
    const grant = () => ({
      subject_type: "group",
      subject: "cowork_users",
      backend: "github",
      effect: "permit",
      created_by: "sub-admin",
    });
    const policy = () => ({
      cedar_text: "forbid (principal, action, resource);",
      sha256: randomBytes(32),
      status: "draft",
      created_by: "sub-admin",
    });
    let slugs = 0;
    const workspace = (u: string) => {
      const n = ++slugs;
      return {
        user_id: u,
        slug: `ws-${n}`,
        sandbox_name: `ws-${n}-sandbox`,
        mode: "creating",
      };
    };
    const automation = (u: string) => ({
      user_id: u,
      name: "Daily digest",
      cron: "0 7 * * *",
      prompt: "Summarise my day",
      model: "claude-sonnet-5-5",
      cronjob_name: `auto-${randomUUID()}`,
    });
    const org = async () => {
      const id = `org-${randomUUID()}`;
      await insert(db, "app.orgs", { id, slug: id, name: "Org" });
      return id;
    };
    const genesis = Buffer.alloc(32);
    const auditRow = (seq: number, prev: Buffer) => ({
      seq,
      ts: new Date(),
      actor_kind: "user",
      action: "test.action",
      result: "ok",
      prev_hash: prev,
      hash: randomBytes(32),
    });

    test("pinned types", async () => {
      expect(await columnTypes(db, "app", "llm_keys")).toMatchObject({
        id: "uuid",
        sha256: "bytea",
        nonce: "bytea",
        key_id: "text",
        pushed_at: "timestamp with time zone",
      });
      expect(await columnTypes(db, "app", "usage_events")).toMatchObject({
        id: "bigint",
        ts: "timestamp with time zone",
        key_id: "uuid",
        in_tok: "bigint",
        cost_usd: "numeric",
      });
      expect(await columnTypes(db, "app", "usage_daily")).toMatchObject({
        day: "date",
        requests: "integer",
        cache_tok: "bigint",
      });
      expect(await columnTypes(db, "app", "mcp_tokens")).toMatchObject({
        scopes: "ARRAY",
        expires_at: "timestamp with time zone",
      });
      expect(await columnTypes(db, "app", "mcp_grants")).toMatchObject({
        actions: "ARRAY",
        conditions: "jsonb",
      });
      expect(await columnTypes(db, "app", "mcp_policy_versions")).toMatchObject(
        {
          version: "integer",
          sha256: "bytea",
        },
      );
      expect(await columnTypes(db, "app", "org_config_versions")).toMatchObject(
        {
          version: "integer",
          config: "jsonb",
        },
      );
      expect(await columnTypes(db, "app", "audit_log")).toMatchObject({
        seq: "bigint",
        ip: "inet",
        before: "jsonb",
        prev_hash: "bytea",
      });
    });

    test("otherwise-valid rows insert, and uuid ids default", async () => {
      const u = await user();
      await insert(db, "app.llm_keys", llmKey(u));
      await insert(db, "app.model_prices", {
        model: "claude-sonnet-5-5",
        effective_from: new Date("2026-12-01T00:00:00Z"),
        input_per_mtok: 3,
        output_per_mtok: 15,
      });
      await insert(db, "app.usage_events", {
        ts: new Date(),
        user_id: u,
        model: "claude-sonnet-5-5",
        provider: "cpa",
      });
      await insert(db, "app.usage_daily", {
        day: "2026-12-07",
        user_id: u,
        model: "claude-sonnet-5-5",
      });
      await insert(db, "app.budgets", budget());
      await insert(db, "app.mcp_tokens", mcpToken(u));
      await insert(db, "app.mcp_backends", {
        id: `backend-${randomUUID()}`,
        kind: "server",
        cr_name: "github",
        title: "GitHub",
      });
      await insert(db, "app.mcp_grants", grant());
      await insert(db, "app.mcp_policy_versions", policy());
      await insert(db, "app.upstream_connections", {
        user_id: u,
        provider: "ms365",
        status: "connected",
      });
      await insert(db, "app.workspaces", workspace(u));
      await insert(db, "app.automations", automation(u));
      expect(await countWhere(db, "app.llm_keys", "user_id", u)).toBe(1);
      expect(await countWhere(db, "app.mcp_tokens", "user_id", u)).toBe(1);
      expect(await countWhere(db, "app.automations", "user_id", u)).toBe(1);
      expect(await countWhere(db, "app.usage_events", "user_id", u)).toBe(1);
    });

    test("one live llm key per user", async () => {
      const u = await user();
      await insert(db, "app.llm_keys", llmKey(u));
      await expect(insert(db, "app.llm_keys", llmKey(u))).rejects.toThrow(
        /llm_keys_one_live/,
      );
      await expect(
        insert(db, "app.llm_keys", { ...llmKey(u), status: "disabled" }),
      ).rejects.toThrow(/llm_keys_one_live/);
      await sql`update app.llm_keys set status = 'revoked', revoked_at = now()
      where user_id = ${u}`.execute(db.kysely);
      await insert(db, "app.llm_keys", llmKey(u));
      expect(await countWhere(db, "app.llm_keys", "user_id", u)).toBe(2);
    });

    test("mcp_grants subject rule", async () => {
      await expect(
        insert(db, "app.mcp_grants", {
          ...grant(),
          subject_type: "all",
          subject: "x",
        }),
      ).rejects.toThrow(/mcp_grants_subject_check/);
      await expect(
        insert(db, "app.mcp_grants", { ...grant(), subject: null }),
      ).rejects.toThrow(/mcp_grants_subject_check/);
      await insert(db, "app.mcp_grants", {
        ...grant(),
        subject_type: "all",
        subject: null,
      });
      await insert(db, "app.mcp_grants", {
        ...grant(),
        subject_type: "user",
        subject: "sub-1",
        tool: "create_issue",
      });
    });

    test("one published org config", async () => {
      const o = await org();
      const config = JSON.stringify({ model: "x" });
      const row = { org_id: o, config, created_by: "sub-admin" };
      await insert(db, "app.org_config_versions", row);
      await insert(db, "app.org_config_versions", { ...row, published: true });
      await expect(
        insert(db, "app.org_config_versions", { ...row, published: true }),
      ).rejects.toThrow(/org_config_versions_one_published/);
      await insert(db, "app.org_config_versions", row);
      expect(await countWhere(db, "app.org_config_versions", "org_id", o)).toBe(
        3,
      );
    });

    test("checks hold", async () => {
      const u = await user();
      const v = await user();
      const cases: [string, Record<string, unknown>, RegExp][] = [
        [
          "app.llm_keys",
          { ...llmKey(u), nonce: randomBytes(11) },
          /llm_keys_nonce_check/,
        ],
        [
          "app.llm_keys",
          { ...llmKey(u), key_id: "key1" },
          /llm_keys_key_id_check/,
        ],
        [
          "app.llm_keys",
          { ...llmKey(u), status: "gone" },
          /llm_keys_status_check/,
        ],
        ["app.budgets", { ...budget(), scope: "team" }, /budgets_scope_check/],
        [
          "app.budgets",
          { ...budget(), period: "month" },
          /budgets_period_check/,
        ],
        [
          "app.budgets",
          { ...budget(), limit_usd: -1 },
          /budgets_limit_usd_check/,
        ],
        [
          "app.budgets",
          { ...budget(), concurrency: 0 },
          /budgets_concurrency_check/,
        ],
        [
          "app.budgets",
          { ...budget(), action: "block" },
          /budgets_action_check/,
        ],
        [
          "app.mcp_tokens",
          { ...mcpToken(u), client_kind: "browser" },
          /mcp_tokens_client_kind_check/,
        ],
        [
          "app.mcp_backends",
          { id: "b", kind: "local", cr_name: "b", title: "B" },
          /mcp_backends_kind_check/,
        ],
        [
          "app.mcp_grants",
          { ...grant(), subject_type: "org" },
          /mcp_grants_subject_type_check/,
        ],
        [
          "app.mcp_grants",
          { ...grant(), effect: "allow" },
          /mcp_grants_effect_check/,
        ],
        [
          "app.mcp_policy_versions",
          { ...policy(), status: "live" },
          /mcp_policy_versions_status_check/,
        ],
        [
          "app.upstream_connections",
          { user_id: u, provider: "ms365", status: "expired" },
          /upstream_connections_status_check/,
        ],
        [
          "app.workspaces",
          { ...workspace(v), slug: "Bad_Slug" },
          /workspaces_slug_check/,
        ],
        [
          "app.workspaces",
          { ...workspace(v), mode: "stopped" },
          /workspaces_mode_check/,
        ],
        [
          "app.workspaces",
          { ...workspace(v), idle_minutes: 4 },
          /workspaces_idle_minutes_check/,
        ],
        [
          "app.workspaces",
          { ...workspace(v), idle_minutes: 1441 },
          /workspaces_idle_minutes_check/,
        ],
        [
          "app.audit_log",
          { ...auditRow(1, genesis), actor_kind: "admin" },
          /audit_log_actor_kind_check/,
        ],
        [
          "app.audit_log",
          { ...auditRow(1, genesis), result: "maybe" },
          /audit_log_result_check/,
        ],
      ];
      expect.assertions(cases.length + 1);
      for (const [table, row, constraint] of cases)
        await expect(insert(db, table, row)).rejects.toThrow(constraint);
      expect(await countWhere(db, "app.audit_log", "seq", 1)).toBe(0);
    });

    test("every later-plan status value is accepted", async () => {
      const u = await user();
      for (const client_kind of ["desktop", "cli", "workspace", "automation"])
        await insert(db, "app.mcp_tokens", { ...mcpToken(u), client_kind });
      for (const status of [
        "draft",
        "pending",
        "applied",
        "invalid",
        "unknown",
        "rolled_back",
        "superseded",
      ])
        await insert(db, "app.mcp_policy_versions", { ...policy(), status });
      for (const status of ["connected", "reconnect_required", "revoked"])
        await insert(db, "app.upstream_connections", {
          user_id: u,
          provider: `p-${status}`,
          status,
        });
      expect(await countWhere(db, "app.mcp_tokens", "user_id", u)).toBe(4);
      expect(
        await countWhere(db, "app.upstream_connections", "user_id", u),
      ).toBe(3);
    });

    test("deleting a user cascades, and usage keeps its rows", async () => {
      const u = await user();
      await insert(db, "app.llm_keys", llmKey(u));
      const key = await sql<{ id: string }>`
      select id from app.llm_keys where user_id = ${u}`.execute(db.kysely);
      const keyId = key.rows[0]?.id;
      const requestId = `req-${randomUUID()}`;
      await insert(db, "app.usage_events", {
        ts: new Date(),
        user_id: u,
        key_id: keyId,
        model: "m",
        provider: "cpa",
        request_id: requestId,
      });
      await insert(db, "app.mcp_tokens", mcpToken(u));
      await insert(db, "app.upstream_connections", {
        user_id: u,
        provider: "ms365",
        status: "connected",
      });
      await insert(db, "app.workspaces", workspace(u));
      await insert(db, "app.automations", automation(u));
      const tables = [
        "app.llm_keys",
        "app.mcp_tokens",
        "app.upstream_connections",
        "app.workspaces",
        "app.automations",
      ];
      for (const t of tables)
        expect(await countWhere(db, t, "user_id", u)).toBe(1);

      await sql`delete from app.users where id = ${u}`.execute(db.kysely);

      for (const t of tables)
        expect(await countWhere(db, t, "user_id", u)).toBe(0);
      const usage = await sql<{
        user_id: string | null;
        key_id: string | null;
      }>`
      select user_id, key_id from app.usage_events
      where request_id = ${requestId}`.execute(db.kysely);
      expect(usage.rows).toEqual([{ user_id: null, key_id: null }]);
    });

    // F9: runs while the log is empty, so only a statement-level trigger can refuse these.
    test("audit_log refuses update, delete and truncate on an empty table", async () => {
      expect(await countWhere(db, "app.audit_log", "actor_kind", "user")).toBe(
        0,
      );
      await expect(
        sql`update app.audit_log set action = 'x'`.execute(db.kysely),
      ).rejects.toThrow(/audit_log is append-only/);
      await expect(
        sql`delete from app.audit_log`.execute(db.kysely),
      ).rejects.toThrow(/audit_log is append-only/);
      await expect(
        sql`truncate app.audit_log`.execute(db.kysely),
      ).rejects.toThrow(/audit_log is append-only/);
    });

    test("audit_log rows chain onto the head", async () => {
      const head = async () =>
        (
          await sql<{ seq: string | number; hash: Buffer }>`
          select seq, hash from app.audit_head()`.execute(db.kysely)
        ).rows;
      expect(await head()).toEqual([]);
      await expect(
        insert(db, "app.audit_log", auditRow(2, genesis)),
      ).rejects.toThrow(/chain onto the head/);
      await expect(
        insert(db, "app.audit_log", auditRow(1, randomBytes(32))),
      ).rejects.toThrow(/chain onto the head/);

      const first = auditRow(1, genesis);
      await insert(db, "app.audit_log", first);
      const second = auditRow(2, first.hash);
      await insert(db, "app.audit_log", second);
      const h = await head();
      expect(h.map((r) => [Number(r.seq), Buffer.from(r.hash)])).toEqual([
        [2, second.hash],
      ]);

      await expect(
        insert(db, "app.audit_log", auditRow(3, first.hash)),
      ).rejects.toThrow(/chain onto the head/);
      await expect(
        insert(db, "app.audit_log", auditRow(2, second.hash)),
      ).rejects.toThrow(/chain onto the head/);
      await expect(
        sql`update app.audit_log set action = 'x' where seq = 1`.execute(
          db.kysely,
        ),
      ).rejects.toThrow(/audit_log is append-only/);
      await expect(
        sql`delete from app.audit_log where seq = 2`.execute(db.kysely),
      ).rejects.toThrow(/audit_log is append-only/);
      expect(await countWhere(db, "app.audit_log", "actor_kind", "user")).toBe(
        2,
      );
    });
  },
  { until: "0006_org_config_audit" },
);

test("latest migration is the last in the list", () => {
  expect(latestMigration).toBe("0038_computer_machine_key");
});
