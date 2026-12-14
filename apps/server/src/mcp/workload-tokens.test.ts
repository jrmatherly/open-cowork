import type { Config } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { introspectionResponse } from "./introspect-route.js";
import {
  MCP_TOOLS_URL,
  mintWorkloadToken,
  revokeWorkloadTokens,
  workloadTokensDueForRotation,
} from "./tokens.js";

const T0 = new Date("2026-12-08T12:00:00Z");
const H = 3600_000;
const at = (ms: number) => new Date(T0.getTime() + ms);

const withMcp = (config: Config): Config => ({
  ...config,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "s" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    internalPort: 8081,
  },
});

forEachServerEngine("workload tokens", ({ db, config }) => {
  const cfg = () => withMcp(config);
  const active = async (token: string, when: Date) =>
    (await introspectionResponse(db, cfg(), token, when)).active;

  /** The workspace row records `tokenId` as the token its pod runs on. */
  const podRunsOn = (userId: string, tokenId: string) =>
    db.kysely
      .insertInto("app.workspaces")
      .values({
        user_id: userId,
        slug: `s-${userId}`,
        sandbox_name: `ws-${userId}`,
        mode: "running",
        mcp_token_id: tokenId,
      })
      .execute();

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.workspaces").execute();
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
  });

  test("workspace_token_introspects_as_workspace_client_id", async () => {
    const { token } = await mintWorkloadToken(
      db,
      { kind: "workspace", userId: U1 },
      T0,
    );
    const body = await introspectionResponse(db, cfg(), token, T0);
    expect(body).toMatchObject({
      active: true,
      sub: U1,
      client_id: `workspace:${U1}`,
      scope: "mcp:read mcp:write",
    });
    if (body.active) expect(body.aud).toBe(MCP_TOOLS_URL(config.publicUrl));
  });

  test("automation_token_introspects_as_automation_client_id", async () => {
    const { token } = await mintWorkloadToken(
      db,
      { kind: "automation", userId: U1, automationId: "auto-7" },
      T0,
    );
    expect(await introspectionResponse(db, cfg(), token, T0)).toMatchObject({
      active: true,
      sub: U1,
      client_id: "automation:auto-7",
    });
  });

  test("remint_leaves_old_token_untouched", async () => {
    const first = await mintWorkloadToken(
      db,
      { kind: "workspace", userId: U1 },
      T0,
    );
    await mintWorkloadToken(db, { kind: "workspace", userId: U1 }, at(1000));
    expect(await active(first.token, at(11 * 60_000))).toBe(true);
    expect(await active(first.token, at(71 * H))).toBe(true);
    expect(await active(first.token, at(73 * H))).toBe(false);
    const rows = await db.kysely
      .selectFrom("app.mcp_tokens")
      .select("revoked_at")
      .execute();
    expect(rows.every((r) => r.revoked_at === null)).toBe(true);
  });

  test("first_use_of_a_newer_workspace_token_bounds_the_older_ones", async () => {
    const ws = { kind: "workspace", userId: U1 } as const;
    const t1 = await mintWorkloadToken(db, ws, T0);
    const t2 = await mintWorkloadToken(db, ws, at(1000));
    const t3 = await mintWorkloadToken(db, ws, at(2000));
    const other = await mintWorkloadToken(
      db,
      { kind: "workspace", userId: U2 },
      T0,
    );
    await podRunsOn(U1, t3.tokenId);
    expect(await active(t3.token, at(3000))).toBe(true);
    expect(await active(t1.token, at(3000 + 14 * 60_000))).toBe(true);
    expect(await active(t2.token, at(3000 + 14 * 60_000))).toBe(true);
    expect(await active(t1.token, at(3000 + 16 * 60_000))).toBe(false);
    expect(await active(t2.token, at(3000 + 16 * 60_000))).toBe(false);
    expect(await active(other.token, at(3000 + 16 * 60_000))).toBe(true);
    expect(await active(t3.token, at(71 * H))).toBe(true);
  });

  test("a newer token that is never used bounds nothing", async () => {
    const ws = { kind: "workspace", userId: U1 } as const;
    const first = await mintWorkloadToken(db, ws, T0);
    const second = await mintWorkloadToken(db, ws, at(1000));
    await podRunsOn(U1, first.tokenId);
    expect(await active(first.token, at(2000))).toBe(true);
    expect(await active(first.token, at(71 * H))).toBe(true);
    expect(await active(second.token, at(71 * H))).toBe(true);
  });

  test("a workspace token used before the row records it bounds the older ones at a later use", async () => {
    const ws = { kind: "workspace", userId: U1 } as const;
    const first = await mintWorkloadToken(db, ws, T0);
    const second = await mintWorkloadToken(db, ws, at(1000));
    await podRunsOn(U1, first.tokenId);
    expect(await active(second.token, at(2000))).toBe(true);
    await db.kysely
      .updateTable("app.workspaces")
      .set({ mcp_token_id: second.tokenId })
      .where("user_id", "=", U1)
      .execute();
    const later = 2000 + 60_000;
    expect(await active(second.token, at(later))).toBe(true);
    // A later use never pushes the bound out.
    expect(await active(second.token, at(later + 2 * 60_000))).toBe(true);
    expect(await active(first.token, at(later + 14 * 60_000))).toBe(true);
    expect(await active(first.token, at(later + 16 * 60_000))).toBe(false);
  });

  test("first_use_of_a_newer_automation_token_bounds_older_ones_to_two_hours", async () => {
    const a1 = { kind: "automation", userId: U1, automationId: "a1" } as const;
    const t1 = await mintWorkloadToken(db, a1, T0);
    const t2 = await mintWorkloadToken(db, a1, at(1000));
    const t3 = await mintWorkloadToken(db, a1, at(2000));
    const other = await mintWorkloadToken(
      db,
      { kind: "automation", userId: U1, automationId: "a2" },
      T0,
    );
    expect(await active(t3.token, at(3000))).toBe(true);
    expect(await active(t1.token, at(3000 + 119 * 60_000))).toBe(true);
    expect(await active(t2.token, at(3000 + 119 * 60_000))).toBe(true);
    expect(await active(t1.token, at(3000 + 121 * 60_000))).toBe(false);
    expect(await active(t2.token, at(3000 + 121 * 60_000))).toBe(false);
    expect(await active(other.token, at(3000 + 121 * 60_000))).toBe(true);
    expect(await active(t3.token, at(71 * H))).toBe(true);
  });

  test("revoke_by_subject_makes_all_inactive_now", async () => {
    const a = await mintWorkloadToken(
      db,
      { kind: "automation", userId: U1, automationId: "a1" },
      T0,
    );
    const b = await mintWorkloadToken(
      db,
      { kind: "automation", userId: U1, automationId: "a1" },
      T0,
    );
    const other = await mintWorkloadToken(
      db,
      { kind: "automation", userId: U1, automationId: "a2" },
      T0,
    );
    const ws = await mintWorkloadToken(
      db,
      { kind: "workspace", userId: U1 },
      T0,
    );
    expect(
      await revokeWorkloadTokens(
        db,
        { kind: "automation", subjectRef: "a1" },
        at(1000),
      ),
    ).toBe(2);
    expect(await active(a.token, at(2000))).toBe(false);
    expect(await active(b.token, at(2000))).toBe(false);
    expect(await active(other.token, at(2000))).toBe(true);
    expect(await active(ws.token, at(2000))).toBe(true);
    expect(
      await revokeWorkloadTokens(
        db,
        { kind: "workspace", subjectRef: U1 },
        at(3000),
      ),
    ).toBe(1);
    expect(await active(ws.token, at(4000))).toBe(false);
  });

  test("due_for_rotation_lists_only_subjects_within_margin", async () => {
    await mintWorkloadToken(db, { kind: "workspace", userId: U1 }, T0);
    await mintWorkloadToken(db, { kind: "workspace", userId: U2 }, at(40 * H));
    await mintWorkloadToken(
      db,
      { kind: "automation", userId: U1, automationId: "a1" },
      T0,
    );
    await mintWorkloadToken(
      db,
      { kind: "automation", userId: U1, automationId: "a1" },
      at(30 * H),
    );
    await mintWorkloadToken(
      db,
      { kind: "automation", userId: U2, automationId: "a2" },
      T0,
    );
    await revokeWorkloadTokens(
      db,
      { kind: "automation", subjectRef: "a2" },
      at(1000),
    );
    // At T0+50 h: U1's workspace token ends at 72 h (within 24 h), U2's at 112 h, a1's newest at 102 h; a2 has none live.
    expect(await workloadTokensDueForRotation(db, at(50 * H))).toEqual([
      { kind: "workspace", userId: U1 },
    ]);
    const wide = await workloadTokensDueForRotation(db, at(50 * H), 70 * H);
    expect(wide).toEqual(
      expect.arrayContaining([
        { kind: "workspace", userId: U1 },
        { kind: "workspace", userId: U2 },
        { kind: "automation", userId: U1, automationId: "a1" },
      ]),
    );
    expect(wide).toHaveLength(3);
  });

  test("mcp_tools_url_has_no_double_slash", () => {
    expect(MCP_TOOLS_URL("https://cowork.example.test")).toBe(
      "https://cowork.example.test/mcp/agent/connections/tools",
    );
    expect(MCP_TOOLS_URL("https://cowork.example.test/")).toBe(
      "https://cowork.example.test/mcp/agent/connections/tools",
    );
    expect(MCP_TOOLS_URL("https://cowork.example.test:10444")).toBe(
      "https://cowork.example.test:10444/mcp/agent/connections/tools",
    );
  });
});
