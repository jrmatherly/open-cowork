import { randomUUID } from "node:crypto";
import type { Config } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import { introspectionResponse } from "../mcp/introspect-route.js";
import { IN_CLOUD } from "../testing/automation-row.js";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import type { AutomationRow } from "./schema.js";
import { mintAutomationToken } from "./tokens.js";

const T0 = new Date("2026-12-12T12:00:00Z");
const H = 3600_000;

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

forEachServerEngine("automation tokens", ({ db, config }) => {
  let a: AutomationRow;

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.automations").execute();
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await db.kysely
      .insertInto("app.orgs")
      .values({ id: config.org.id, slug: config.org.slug, name: "Org" })
      .onConflict((oc) => oc.doNothing())
      .execute();
    const id = randomUUID();
    a = {
      id,
      user_id: U1,
      name: "daily-digest",
      cron: "0 9 * * *",
      tz: "UTC",
      prompt: "p",
      model: "claude-sonnet-5-5",
      enabled: true,
      active_deadline_seconds: 1800,
      status: "ok",
      mcp_token_id: null,
      agent_id: null,
      ...IN_CLOUD,
    };
    await db.kysely
      .insertInto("app.automations")
      .values({
        id,
        user_id: U1,
        org_id: config.org.id,
        name: a.name,
        cron: a.cron,
        prompt: a.prompt,
        model: a.model,
        cronjob_name: `auto-${id.slice(0, 8)}-${a.name}`,
      })
      .execute();
  });

  const storedTokenId = async () =>
    (
      await db.kysely
        .selectFrom("app.automations")
        .select("mcp_token_id")
        .where("id", "=", a.id)
        .executeTakeFirstOrThrow()
    ).mcp_token_id;

  test("mintAutomationToken uses client_id automation:<id> and 72 h, and stores the token id", async () => {
    const t = await mintAutomationToken(db, a, T0);
    expect(
      await introspectionResponse(db, withMcp(config), t.token, T0),
    ).toMatchObject({ active: true, sub: U1, client_id: `automation:${a.id}` });
    expect(t.expiresAt.getTime() - T0.getTime()).toBe(72 * H);
    expect(await storedTokenId()).toBe(t.tokenId);
  });

  test("a second mint leaves the first token's expiry unchanged", async () => {
    const first = await mintAutomationToken(db, a, T0);
    const second = await mintAutomationToken(db, a, new Date(T0.getTime() + H));
    expect(await storedTokenId()).toBe(second.tokenId);
    const row = await db.kysely
      .selectFrom("app.mcp_tokens")
      .select(["expires_at", "revoked_at"])
      .where("id", "=", first.tokenId)
      .executeTakeFirstOrThrow();
    expect(row.revoked_at).toBeNull();
    expect(new Date(row.expires_at).getTime()).toBe(first.expiresAt.getTime());
    const late = new Date(T0.getTime() + 71 * H);
    expect(
      (await introspectionResponse(db, withMcp(config), first.token, late))
        .active,
    ).toBe(true);
  });
});
