import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { agentBlockScopes } from "./tool-scopes.js";

const BACKENDS = ["context7", "GitHub"];

forEachServerEngine("agent block scopes", ({ db, config }) => {
  beforeAll(async () => {
    await seedUser(db, U1);
    await db.kysely
      .insertInto("app.orgs")
      .values({ id: config.org.id, slug: config.org.slug, name: "Org" })
      .onConflict((oc) => oc.doNothing())
      .execute();
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.automations").execute();
    await db.kysely.deleteFrom("app.personal_agents").execute();
  });

  const agent = async (toolPolicy: unknown, brief = "B") => {
    const id = randomUUID();
    await db.kysely
      .insertInto("app.personal_agents")
      .values({
        id,
        org_id: config.org.id,
        user_id: U1,
        name: "A",
        brief,
        tool_policy: JSON.stringify(toolPolicy),
      })
      .execute();
    return id;
  };

  const routine = async (agentId: string | null) => {
    const id = randomUUID();
    await db.kysely
      .insertInto("app.automations")
      .values({
        id,
        user_id: U1,
        org_id: config.org.id,
        name: `r-${id.slice(0, 8)}`,
        cron: "0 9 * * *",
        prompt: "p",
        model: "m",
        cronjob_name: `auto-${id.slice(0, 8)}-r`,
        agent_id: agentId,
      })
      .execute();
    return id;
  };

  const scopes = (id: string) =>
    agentBlockScopes(db, `automation:${id}`, BACKENDS);

  test("agent_turn_token_carries_blocks", async () => {
    const id = await agent({
      connections: { GitHub: "block" },
      tools: { context7: { "query-docs": "block" } },
    });
    expect(await scopes(id)).toEqual([
      "block-backend:GitHub",
      "context7_query-docs",
    ]);
  });

  test("routine_token_carries_agent_blocks", async () => {
    const id = await agent({
      connections: {},
      tools: { context7: { "query-docs": "block" } },
    });
    expect(await scopes(await routine(id))).toEqual(["context7_query-docs"]);
    expect(await scopes(await routine(null))).toEqual([]);
  });

  test("ask_is_block", async () => {
    const id = await agent({
      connections: { GitHub: "ask" },
      tools: { context7: { "resolve-library-id": "ask" } },
    });
    expect(await scopes(id)).toEqual([
      "block-backend:GitHub",
      "context7_resolve-library-id",
    ]);
  });

  test("allow_adds_nothing", async () => {
    const id = await agent({
      connections: { GitHub: "allow" },
      tools: { context7: { "query-docs": "allow" } },
    });
    expect(await scopes(id)).toEqual([]);
  });

  test("unknown_policy_keys_are_ignored", async () => {
    const id = await agent({
      connections: { slack: "block", github: "block" },
      tools: { slack: { post: "block" }, CONTEXT7: { "query-docs": "block" } },
    });
    expect(await scopes(id)).toEqual([]);
    expect(await agentBlockScopes(db, "opencode-cli", BACKENDS)).toEqual([]);
    expect(await agentBlockScopes(db, "automation:a1", BACKENDS)).toEqual([]);
    expect(await scopes(randomUUID())).toEqual([]);
  });

  test("policy_key_with_space_adds_no_scope", async () => {
    const id = await agent({
      connections: {},
      tools: {
        context7: {
          "x mcp:write": "block",
          "x\tmcp:write": "block",
          "a:b": "block",
          [`${"a".repeat(129)}`]: "block",
          [`${"a".repeat(128)}`]: "block",
        },
      },
    });
    expect(await scopes(id)).toEqual([`context7_${"a".repeat(128)}`]);
    // A backend the caller lists still needs the name rule.
    const bad = await agent({
      connections: { "x mcp:write": "block" },
      tools: { "x mcp:write": { t: "block" } },
    });
    expect(
      await agentBlockScopes(db, `automation:${bad}`, ["x mcp:write"]),
    ).toEqual([]);
  });

  test("never_matching_backend_blocks_it", async () => {
    const id = await agent(
      { connections: {}, tools: {} },
      "Do the digest.\nNever: github delete repos; Slack; context7x",
    );
    expect(await scopes(id)).toEqual(["block-backend:GitHub"]);
    const prose = await agent(
      { connections: {}, tools: {} },
      "Never use GitHub. Never: be rude",
    );
    expect(await scopes(prose)).toEqual([]);
  });
});
