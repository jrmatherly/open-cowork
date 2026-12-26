import { accepts } from "@open-cowork/contract";
import { sql, withTx } from "@open-cowork/core";
import { testConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import { buildDeps } from "../main.js";
import { seedPolicy } from "../testing/fake-vmcp.js";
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
import { compilePolicy } from "./cedar/compile.js";
import { findActiveMcpToken } from "./tokens.js";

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
      // A sign-in links the account to a user only when it creates it.
      await sql`delete from auth."user"`.execute(db.kysely);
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

    test("the_log_says_when_the_policy_is_not_ready_for_pages", async () => {
      const logs: string[] = [];
      const deps = makeTestDeps(
        { db, config: { ...config, mcp: { ...MCP, appResources: [BOARD] } } },
        { log: (l) => logs.push(l) },
      );
      const warned = async () => {
        logs.length = 0;
        const on = createApp(deps);
        await request(on, "POST", "/v1/mcp/token", { bearer, body: {} });
        return logs.includes(
          "warn: app pages not_ready: publish the tool policy",
        );
      };
      expect(await warned()).toBe(true);
      await seedPolicy(db, compilePolicy([], [], [BOARD]).text);
      expect(await warned()).toBe(false);
      await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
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

    const signOut = (auth: { bearer?: string; cookie?: string }) =>
      request(app, "POST", "/api/auth/sign-out", {
        host: PUBLIC,
        ...auth,
        body: {},
      });
    const signInCookie = async () => {
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (cookie === null) throw new Error("U1 did not sign in");
      return cookie;
    };

    test("a_sign_out_during_a_mint_leaves_no_token", async () => {
      const cookie = await signInCookie();
      for (const [auth, header, error] of [
        [{ bearer }, { authorization: `Bearer ${bearer}` }, "session_revoked"],
        [{ cookie }, { cookie }, "unauthorized"],
      ] as const) {
        // The route reads the body after its session check, so the sign-out lands between the check and the mint.
        const body = new ReadableStream(
          {
            async pull(ctl) {
              expect((await signOut(auth)).status).toBe(200);
              ctl.enqueue(new TextEncoder().encode("{}"));
              ctl.close();
            },
          },
          { highWaterMark: 0 },
        );
        const res = await paged(BOARD).request(
          `${config.publicUrl}/v1/mcp/token`,
          {
            method: "POST",
            headers: {
              ...header,
              host: PUBLIC,
              origin: config.publicUrl,
              "content-type": "application/json",
              "content-length": "2",
            },
            body,
            duplex: "half",
          } as RequestInit,
        );
        expect(res.status, error).toBe(401);
        expect((await json(res)).error).toBe(error);
      }
      expect(
        await db.kysely.selectFrom("app.mcp_tokens").select("id").execute(),
      ).toEqual([]);
    });

    test("a_sign_out_waits_for_a_mint_and_ends_its_tokens", async (ctx) => {
      // PGlite has one connection, so nothing there can wait.
      if (db.engine !== "postgres") return ctx.skip();
      const waiting = async () =>
        (
          await sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
            db.kysely,
          )
        ).rows.length;
      const until = (ok: () => Promise<boolean>) =>
        expect.poll(ok, { timeout: 10_000 }).toBe(true);
      const page = paged(BOARD);
      for (const auth of [{ bearer }, { cookie: await signInCookie() }]) {
        let minted: Promise<Response> | undefined;
        let left: Promise<Response> | undefined;
        let done = false;
        await withTx(db, async (t) => {
          // The audit lock stops the mint after it has written its tokens, before it commits.
          await sql`select pg_advisory_xact_lock(7301003)`.execute(t);
          minted = request(page, "POST", "/v1/mcp/token", {
            ...auth,
            body: {},
          });
          await until(async () => (await waiting()) === 1);
          left = signOut(auth).finally(() => {
            done = true;
          });
          await until(async () => done || (await waiting()) === 2);
        });
        const res = await (minted as Promise<Response>);
        expect(res.status).toBe(200);
        const body = await json(res);
        expect((await (left as Promise<Response>)).status).toBe(200);
        for (const t of [body.token, body.appHostToken].filter(Boolean))
          expect(await findActiveMcpToken(db, t)).toBeNull();
      }
    });

    test("a_browser_sign_out_ends_that_sessions_tokens_and_no_others", async () => {
      const here = await signInCookie();
      const elsewhere = await signInCookie();
      const mintBy = async (cookie: string) => {
        const res = await request(app, "POST", "/v1/mcp/token", {
          cookie,
          headers: { origin: config.publicUrl },
          body: {},
        });
        expect(res.status).toBe(200);
        return (await json(res)).token as string;
      };
      const [a, b, c] = [
        await mintBy(here),
        await mintBy(elsewhere),
        (await json(await mint())).token,
      ];
      expect((await signOut({ cookie: here })).status).toBe(200);
      const live = async (t: string) =>
        (await findActiveMcpToken(db, t)) !== null;
      expect([await live(a), await live(b), await live(c)]).toEqual([
        false,
        true,
        true,
      ]);
    });

    // The revocation at a sign-out is a second write, so it can fail alone.
    test("a_token_whose_session_ended_is_dead_though_nothing_revoked_it", async () => {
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
      const browser = await live({ cookie: await signInCookie() });
      const desktop = await live({ bearer });
      expect([await browser(), await desktop()]).toEqual([true, true]);
      // An expiry revokes nothing either. Both sessions now end before their tokens do.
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
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set({ revoked_at: new Date() })
        .execute();
      expect(await desktop()).toBe(false);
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
