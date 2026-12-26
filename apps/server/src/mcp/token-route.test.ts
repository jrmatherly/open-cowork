import { accepts } from "@open-cowork/contract";
import { sql } from "@open-cowork/core";
import { testConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import {
  createDesktopSessionRow,
  lastAuditOf,
  PUBLIC,
  seedUser,
  sessionRow,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { findActiveMcpToken } from "./tokens.js";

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

forEachServerEngine(
  "MCP tokens of an ended session",
  ({ db, config, app, idp }) => {
    test("a_token_ends_with_its_session_though_nothing_revokes_it", async () => {
      const live = async (o: { bearer?: string; cookie?: string }) => {
        const { token } = await json(
          await request(app, "POST", "/v1/mcp/token", {
            ...o,
            headers: { origin: config.publicUrl },
            body: {},
          }),
        );
        return async (at?: Date) =>
          (await findActiveMcpToken(db, token, at)) !== null;
      };
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (cookie === null) throw new Error("no sign-in");
      const browser = await live({ cookie });
      const bearer = await createDesktopSessionRow(db, U1);
      const desktop = await live({ bearer });
      expect([await browser(), await desktop()]).toEqual([true, true]);
      const soon = new Date(Date.now() + 3_600_000);
      const after = new Date(soon.getTime() + 1);
      await sql`update auth.session set "expiresAt" = ${soon}`.execute(
        db.kysely,
      );
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set({ expires_at: soon })
        .execute();
      expect([await browser(after), await desktop(after)]).toEqual([
        false,
        false,
      ]);
      expect([await browser(), await desktop()]).toEqual([true, true]);
      await sql`delete from auth.session`.execute(db.kysely);
      expect([await browser(), await desktop()]).toEqual([false, true]);
      const out = await request(app, "POST", "/api/auth/sign-out", {
        bearer,
        body: {},
      });
      expect(out.status).toBe(200);
      expect(await desktop()).toBe(false);
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
