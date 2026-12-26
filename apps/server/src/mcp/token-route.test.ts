import { accepts } from "@open-cowork/contract";
import { testConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import { buildDeps } from "../main.js";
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

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const MCP = {
  introspection: { clientId: "vmcp-tools", clientSecret: "s" },
  namespace: "mcp",
  policyName: "mcp-policy",
  vmcpName: "tools",
  internalPort: 8081,
};

forEachServerEngine(
  "POST /v1/mcp/token",
  ({ db, config, app, idp }) => {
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

    const paged = (...appResources: { backend: string; uri: string }[]) =>
      createApp(
        makeTestDeps({
          db,
          config: {
            ...config,
            mcp: { ...MCP, appResources },
          },
        }),
      );
    const BOARD = { backend: "board", uri: "ui://board/v.html" };

    test("the_token_answer_has_a_page_credential_while_a_page_is_vetted", async () => {
      const post = async (on: ReturnType<typeof createApp>) =>
        json(await request(on, "POST", "/v1/mcp/token", { bearer, body: {} }));
      for (const off of [
        app,
        paged(),
        paged({ backend: "a.b", uri: "ui://a/v.html" }),
      ]) {
        const body = await post(off);
        expect(
          Object.keys(body).filter((k) => k.startsWith("appHost")),
        ).toEqual([]);
      }
      const body = await post(paged(BOARD));
      expect(accepts.mcpToken(body)).toBe(true);
      expect(body.appHostToken).toMatch(/^ocw_m_/);
      expect(body.appHostToken).not.toBe(body.token);
      const session = await sessionRow(db, bearer);
      expect(body.appHostExpiresAt).toBe(session.expires_at.toISOString());
      const rows = await db.kysely
        .selectFrom("app.mcp_tokens")
        .selectAll()
        .where("client_kind", "=", "app-host")
        .execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        user_id: U1,
        client_id: `app-host:${U1}`,
        subject_ref: session.id,
        scopes: ["mcp:read"],
      });
      const audit = await lastAuditOf(db, "mcp.token.mint");
      expect(audit?.after).toMatchObject({ appHostTokenId: rows[0]?.id });
      expect(JSON.stringify(audit)).not.toContain(body.appHostToken);
    });

    test("a_workspace_session_gets_no_page_credential", async () => {
      const res = await request(paged(BOARD), "POST", "/v1/mcp/token", {
        bearer: await createDesktopSessionRow(db, U1, "workspace"),
        body: {},
        env: { wsOwner: U1 },
      });
      expect(res.status).toBe(200);
      expect((await json(res)).appHostToken).toBeUndefined();
    });

    test("a_browser_session_gets_no_page_credential", async () => {
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const res = await request(paged(BOARD), "POST", "/v1/mcp/token", {
        cookie: cookie as string,
        headers: { origin: config.publicUrl },
        body: {},
      });
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.token).toMatch(/^ocw_m_/);
      expect(body.appHostToken).toBeUndefined();
    });

    test("the_start_log_names_the_backends_whose_pages_no_desktop_opens", () => {
      const log = (...backends: string[]) => {
        const lines: string[] = [];
        const appResources = backends.map((backend) => ({
          backend,
          uri: "ui://x/v.html",
        }));
        buildDeps(
          { ...config, mcp: { ...MCP, appResources } },
          db,
          (l) => lines.push(l),
          undefined,
        );
        return lines.filter((l) => l.startsWith("app-pages:"));
      };
      expect(log("board")).toEqual([]);
      expect(log("board", "a.b", "a.b", "tools-x")).toEqual([
        expect.stringMatching(
          /^app-pages: no desktop can open a page of a\.b, tools-x;/,
        ),
      ]);
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
