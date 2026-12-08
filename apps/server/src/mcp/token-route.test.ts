import { accepts } from "@open-cowork/contract";
import { testConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import {
  createDesktopSessionRow,
  lastAuditOf,
  seedUser,
  sessionRow,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

forEachServerEngine("POST /v1/mcp/token", ({ db, config, app }) => {
  let bearer: string;

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.sessions_desktop").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    bearer = await createDesktopSessionRow(db, U1);
  });

  const mint = (body: unknown = { scopes: ["mcp:read", "mcp:write"] }) =>
    request(app, "POST", "/v1/mcp/token", { bearer, body });

  test("post_token_returns_token_and_iso_expiresAt", async () => {
    const res = await mint();
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.token).toMatch(/^ocw_m_/);
    expect(typeof body.expiresAt).toBe("string");
    expect(Number.isFinite(Date.parse(body.expiresAt))).toBe(true);
    expect(body.organizationId).toBe(config.org.id);
    expect(body.resource).toBe(`${testConfig.publicUrl}/mcp`);
    expect(body.scopes).toEqual(["mcp:read", "mcp:write"]);
    expect(body.tokenType).toBe("Bearer");
    const audit = await lastAuditOf(db, "mcp.token.mint");
    expect(audit?.actorSub).toBe(U1);
    expect(JSON.stringify(audit)).not.toContain(body.token);
  });

  test("post_token_stores_principal_session_as_subject_ref", async () => {
    await mint();
    const session = await sessionRow(db, bearer);
    const row = await db.kysely
      .selectFrom("app.mcp_tokens")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(row.subject_ref).toBe(session.id);
    expect(row.client_kind).toBe("desktop");
  });

  test("post_token_body_accepted_by_desktop_parser", async () => {
    expect(accepts.mcpToken(await json(await mint()))).toBe(true);
    const slashed = { ...config, publicUrl: `${config.publicUrl}/` };
    const other = createApp(makeTestDeps({ db, config: slashed }));
    const res = await request(other, "POST", "/v1/mcp/token", {
      bearer,
      body: {},
    });
    const body = await json(res);
    expect(accepts.mcpToken(body)).toBe(true);
    expect(body.resource).toBe(`${testConfig.publicUrl}/mcp`);
  });

  test("post_token_defaults_scopes_and_rejects_unknown_scope", async () => {
    expect((await json(await mint({}))).scopes).toEqual([
      "mcp:read",
      "mcp:write",
    ]);
    const bad = await mint({ scopes: ["admin"] });
    expect(bad.status).toBe(400);
    expect(await json(bad)).toEqual({ error: "invalid_scope" });
  });

  test("post_token_without_session_is_401", async () => {
    const res = await request(app, "POST", "/v1/mcp/token", { body: {} });
    expect(res.status).toBe(401);
  });
});
