import { beforeEach, expect, test } from "vitest";
import { seedUser, U1, U2 } from "../../testing/identity.js";
import { forEachServerEngine } from "../../testing/kit.js";
import { compilePolicy, type Grant } from "../cedar/compile.js";
import { dryRunAsUser } from "./dry-run.js";

const grantRow = (g: Partial<Grant> & { backend: string }) => ({
  subject_type: g.subjectType ?? "group",
  subject: g.subjectType === "all" ? null : (g.subject ?? "eng"),
  backend: g.backend,
  tool: g.tool ?? null,
  effect: g.effect ?? "permit",
  actions: g.actions ?? ["call", "read"],
  conditions: JSON.stringify(g.conditions ?? {}),
  created_by: "admin",
});

forEachServerEngine("mcp policy dry run", ({ db }) => {
  const addGrant = (g: Partial<Grant> & { backend: string }) =>
    db.kysely.insertInto("app.mcp_grants").values(grantRow(g)).execute();

  /** Stores grants as an applied version, as a publish would. */
  async function applied(
    grants: (Partial<Grant> & { backend: string })[],
  ): Promise<number> {
    const compiled = compilePolicy(
      grants.map((g, i) => ({
        id: `g${i}`,
        subjectType: g.subjectType ?? "group",
        subject: g.subjectType === "all" ? null : (g.subject ?? "eng"),
        backend: g.backend,
        tool: g.tool ?? null,
        effect: g.effect ?? "permit",
        actions: g.actions ?? ["call", "read"],
        conditions: g.conditions ?? {},
      })),
      grants.map((g) => g.backend),
    );
    const r = await db.kysely
      .insertInto("app.mcp_policy_versions")
      .values({
        cedar_text: compiled.text,
        sha256: Buffer.from(compiled.sha256, "hex"),
        status: "applied",
        created_by: "admin",
        applied_at: new Date(),
      })
      .returning("version")
      .executeTakeFirstOrThrow();
    return r.version;
  }

  const run = (o: Partial<Parameters<typeof dryRunAsUser>[1]> = {}) =>
    dryRunAsUser(db, {
      userId: U1,
      clientKind: "desktop",
      backend: "context7",
      tool: "search",
      action: "call",
      ...o,
    });

  beforeEach(async () => {
    for (const t of [
      "app.mcp_policy_versions",
      "app.mcp_grants",
      "app.mcp_backends",
    ] as const)
      await db.kysely.deleteFrom(t).execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1, { groups: ["cowork_users", "eng"] });
    await seedUser(db, U2, { groups: ["cowork_users"] });
  });

  test("group_member_allowed_on_granted_backend", async () => {
    await applied([{ backend: "context7" }]);
    const r = await run();
    expect(r.decision).toBe("allow");
    expect(r.policyIds).toContain("grant-g0");
    expect(r.groups).toEqual(["cowork_users", "eng"]);
  });

  test("non_member_denied", async () => {
    await applied([{ backend: "context7" }]);
    expect((await run({ userId: U2 })).decision).toBe("deny");
  });

  test("user_grant_allows_only_that_user", async () => {
    await applied([{ backend: "context7", subjectType: "user", subject: U2 }]);
    expect((await run({ userId: U2 })).decision).toBe("allow");
    expect((await run({ userId: U1 })).decision).toBe("deny");
  });

  test("automation_forbid_beats_group_permit", async () => {
    await applied([{ backend: "context7" }]);
    const r = await run({ clientKind: "automation", automationId: "a1" });
    expect(r.decision).toBe("deny");
    expect(r.policyIds).toContain("automation-guardrail");
  });

  test("guardrail_covers_backend_with_no_grants_rows", async () => {
    await addGrant({ backend: "new" });
    const draft = { version: "draft" as const, backend: "new", tool: "write" };
    expect(
      (await run({ ...draft, clientKind: "automation", automationId: "a1" }))
        .decision,
    ).toBe("deny");
    expect((await run(draft)).decision).toBe("allow");
  });

  test("uses_live_groups_from_user_groups", async () => {
    await applied([{ backend: "context7" }]);
    expect((await run()).decision).toBe("allow");
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U1)
      .where("group_name", "=", "eng")
      .execute();
    const r = await run();
    expect(r.decision).toBe("deny");
    expect(r.groups).toEqual(["cowork_users"]);
  });

  test("draft_mode_evaluates_unpublished_grants", async () => {
    await applied([]);
    await addGrant({ backend: "context7" });
    expect((await run()).decision).toBe("deny");
    expect((await run({ version: "draft" })).decision).toBe("allow");
  });

  test("read_hidden_when_call_forbidden", async () => {
    await applied([
      { backend: "context7" },
      {
        backend: "context7",
        subjectType: "all",
        effect: "forbid",
        actions: ["call"],
        conditions: { clientKind: "cli" },
      },
    ]);
    expect((await run({ action: "read" })).decision).toBe("allow");
    expect((await run({ action: "read", clientKind: "cli" })).decision).toBe(
      "deny",
    );
  });

  test("unhinted_tool_is_destructive_on_call_only", async () => {
    // A forbid on destructive tools for desktops: an unhinted call counts as destructive; an unhinted list does not.
    const v = await applied([{ backend: "context7" }]);
    const row = await db.kysely
      .selectFrom("app.mcp_policy_versions")
      .select("cedar_text")
      .where("version", "=", v)
      .executeTakeFirstOrThrow();
    await db.kysely
      .updateTable("app.mcp_policy_versions")
      .set({
        cedar_text: `${row.cedar_text}\n@id("no-destructive") forbid(principal, action == Action::"call_tool", resource) when { resource has destructiveHint && resource.destructiveHint == true };`,
      })
      .where("version", "=", v)
      .execute();
    expect((await run()).decision).toBe("deny");
    expect((await run({ annotations: { readOnlyHint: true } })).decision).toBe(
      "allow",
    );
    expect((await run({ action: "read" })).decision).toBe("allow");
  });

  test("unhinted_tool_blocked_for_automation_on_call_and_hidden_on_list", async () => {
    await applied([{ backend: "context7" }]);
    const auto = { clientKind: "automation" as const, automationId: "a1" };
    expect((await run(auto)).decision).toBe("deny");
    expect((await run({ ...auto, action: "read" })).decision).toBe("deny");
    expect(
      (await run({ ...auto, annotations: { readOnlyHint: true } })).decision,
    ).toBe("allow");
    expect(
      (
        await run({
          ...auto,
          action: "read",
          annotations: { readOnlyHint: true },
        })
      ).decision,
    ).toBe("allow");
  });

  test("destructive_false_write_blocked_for_automation", async () => {
    const auto = {
      clientKind: "automation" as const,
      automationId: "a1",
      annotations: { destructiveHint: false },
    };
    await applied([{ backend: "context7" }]);
    expect((await run(auto)).decision).toBe("deny");
    expect((await run({ ...auto, action: "read" })).decision).toBe("deny");
    await applied([
      { backend: "context7" },
      {
        backend: "context7",
        tool: "search",
        subjectType: "all",
        actions: ["call"],
        conditions: { clientKind: "automation" },
      },
    ]);
    expect((await run(auto)).decision).toBe("allow");
  });

  test("allowlist_entry_alone_is_denied", async () => {
    await applied([
      {
        backend: "context7",
        tool: "search",
        subjectType: "all",
        actions: ["call"],
        conditions: { clientKind: "automation" },
      },
    ]);
    expect(
      (await run({ clientKind: "automation", automationId: "a1" })).decision,
    ).toBe("deny");
  });

  test("composite_tool_has_no_backend_parent", async () => {
    await applied([{ backend: "x" }]);
    for (const clientKind of [
      "desktop",
      "cli",
      "workspace",
      "automation",
    ] as const) {
      for (const action of ["call", "read"] as const) {
        const r = await run({
          userId: U2,
          clientKind,
          automationId: "a1",
          backend: null,
          tool: "search_capabilities",
          action,
        });
        expect(r.decision).toBe("allow");
      }
    }
    const v = await applied([{ backend: "x" }]);
    const row = await db.kysely
      .selectFrom("app.mcp_policy_versions")
      .select("cedar_text")
      .where("version", "=", v)
      .executeTakeFirstOrThrow();
    const without = row.cedar_text
      .split("\n")
      .filter((p) => !p.includes("composite-search_capabilities"))
      .join("\n");
    await db.kysely
      .updateTable("app.mcp_policy_versions")
      .set({ cedar_text: without })
      .where("version", "=", v)
      .execute();
    expect(
      (await run({ backend: null, tool: "search_capabilities" })).decision,
    ).toBe("deny");
    await expect(run({ backend: null, tool: "search" })).rejects.toMatchObject({
      status: 400,
      code: "invalid_input",
    });
  });

  test("unknown_version_is_404", async () => {
    await expect(run({ version: 999999 })).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
  });
});
