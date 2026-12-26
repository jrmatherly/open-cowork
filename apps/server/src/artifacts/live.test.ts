import { createHash, randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { listAudit, publish, saveDraft, sql, withTx } from "@open-cowork/core";
import type { Hono } from "hono";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { mintMcpToken } from "../mcp/tokens.js";
import { memberToolsRpc } from "../member-tools/mcp.js";
import {
  type FakeVmcp,
  refuses,
  seedBackends,
  seedPolicy,
  startFakeVmcp,
  structured,
} from "../testing/fake-vmcp.js";
import {
  ADMIN,
  createDesktopSessionRow,
  lastAuditOf,
  PUBLIC,
  seedModelKey,
  seedUser,
  U1,
} from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";

const PAGE = "<p>the author's page</p>";
const QUERY = {
  calls: [{ tool: "mail_read", arguments: { q: "SECRET-ARG" } }],
};
const STORED =
  '{"timeZone":"UTC","calls":[{"tool":"mail_read","arguments":{"q":"SECRET-ARG"}}]}';
const DESKTOP_ONLY = "Open this artifact in the desktop app.";
const NOT_READY =
  "Live artifacts are not ready yet. An administrator must publish the tool policy first.";

forEachServerEngine(
  "live artifacts",
  (ctx) => {
    const { db } = ctx;
    const clock = fakeClock();
    let vmcp: FakeVmcp;
    let deps: ServerDeps;
    let app: Hono<AppEnv>;
    let owner: string;
    /** U1's, on the public host. */
    let cookie: string;

    beforeAll(async () => {
      vmcp = await startFakeVmcp();
      await seedBackends(db, "mail");
      const login = { host: PUBLIC, sub: U1 };
      cookie = (await runLogin(ctx.app, ctx.idp, login)).cookie ?? "";
    });
    afterAll(() => vmcp.close());
    beforeEach(async () => {
      // As main.ts does: one deps for the public app and the member tools.
      deps = makeTestDeps(
        { db, config: ctx.deps.config },
        { now: clock.now, fetch: vmcp.fetch },
      );
      app = createApp(deps);
      vmcp.calls.length = 0;
      vmcp.tools.clear();
      vmcp.tools.set("mail_read", structured({ n: "SECRET-RESULT" }));
      for (const t of [
        "app.artifacts",
        "app.mcp_policy_versions",
        "app.org_config_versions",
      ] as const)
        await db.kysely.deleteFrom(t).execute();
      await seedPolicy(db);
      owner = randomUUID();
      await seedUser(db, owner);
    });

    type Kind = "desktop" | "cli" | "workspace" | "automation";
    const tool = async (
      name: string,
      args: unknown,
      { user = owner, kind = "desktop" as Kind } = {},
    ) => {
      const { token } = await mintMcpToken(db, {
        userId: user,
        clientKind: kind,
        subjectRef: kind === "desktop" ? null : "s",
        scopes: ["mcp:read", "mcp:write"],
      });
      const reply = await memberToolsRpc(deps, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
      const { result } = reply.body as any;
      return {
        failed: result.isError === true,
        text: result.content[0].text as string,
      };
    };
    const save = (extra: object = { query: QUERY }, by = {}) =>
      tool("publish_artifact", { title: "Board", html: PAGE, ...extra }, by);
    const rowOf = () =>
      db.kysely
        .selectFrom("app.artifacts")
        .selectAll()
        .where("owner_id", "=", owner)
        .executeTakeFirst();
    const pin = () =>
      db.kysely
        .updateTable("app.artifacts")
        .set({ on_dashboard: true })
        .where("owner_id", "=", owner)
        .execute();
    const get = async (
      user = owner,
      via: "handoff" | "workspace" = "handoff",
    ) => {
      const r = await request(app, "GET", `/v1/apps/${(await rowOf())?.id}`, {
        host: PUBLIC,
        bearer: await createDesktopSessionRow(db, user, via),
        ...(via === "workspace" && { env: { wsOwner: user } }),
      });
      expect(r.status).toBe(200);
      // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
      return (await r.json()) as any;
    };
    /** What the page's scripts find in `window.openworkLive`. */
    const liveIn = (html: string) =>
      JSON.parse(
        JSON.parse(/openworkLive=JSON\.parse\((".*")\);/.exec(html)?.[1] ?? ""),
      );

    test("a_query_is_stored_and_a_publish_without_one_makes_a_snapshot", async () => {
      expect(await save()).toEqual({
        failed: false,
        text: 'Saved "Board". Open Artifacts in OpenWork to view it. Its query ran once and every tool answered.',
      });
      expect((await rowOf())?.query).toBe(STORED);
      expect((await save({})).text).toBe(
        'Replaced "Board". Open Artifacts in OpenWork to view it. It was live and is now a snapshot, because no `query` was passed.',
      );
      expect((await rowOf())?.query).toBeNull();
      expect((await save({})).text).toBe(
        'Replaced "Board". Open Artifacts in OpenWork to view it.',
      );
      vmcp.calls.length = 0;
      const body = await get();
      expect(body.html).not.toContain("openworkLive");
      expect(vmcp.calls).toEqual([]);
    });

    test("only_a_desktop_publishes_a_query", async () => {
      await seedModelKey(db, owner);
      for (const kind of ["cli", "workspace", "automation"] as const) {
        expect([kind, await save(undefined, { kind })]).toEqual([
          kind,
          {
            failed: true,
            text: "Live artifacts can only be published from the OpenWork desktop app.",
          },
        ]);
        expect(await rowOf()).toBeUndefined();
      }
      expect((await save({}, { kind: "workspace" })).failed).toBe(false);
      expect(vmcp.calls).toEqual([]);
    });

    test("a_refused_call_names_the_tool_and_saves_nothing", async () => {
      await withTx(db, async (t) => {
        const org = deps.config.org.id;
        const { version } = await saveDraft(
          t,
          org,
          { permission: { tools_mail_ask: "ask" } },
          owner,
        );
        await publish(t, org, version, owner);
      });
      for (const name of ["execute_capability", "crm_read", "mail_ask"]) {
        const r = await save({
          query: { calls: [...QUERY.calls, { tool: name }] },
        });
        expect(r.failed).toBe(true);
        expect(r.text).toContain(name);
        expect(await rowOf()).toBeUndefined();
      }
      expect(vmcp.calls).toEqual([]);
    });

    test("the_answer_names_the_entries_that_failed_and_holds_no_result", async () => {
      const r = await save({
        query: { calls: [...QUERY.calls, { tool: "mail_send" }] },
      });
      expect(r).toEqual({
        failed: false,
        text: 'Saved "Board". Open Artifacts in OpenWork to view it. Its query ran once and 1 of 2 calls failed: mail_send is not available here. It may not be marked read-only, or your organization has not granted it, or its service is not answering.',
      });
      expect(await rowOf()).toBeDefined();
    });

    test("the_answer_says_when_live_artifacts_are_not_ready", async () => {
      await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
      expect(await save()).toEqual({
        failed: false,
        text: `Saved "Board". Open Artifacts in OpenWork to view it. Its query did not run: ${NOT_READY}`,
      });
      expect(await rowOf()).toBeDefined();
    });

    test("replacing_a_pinned_live_artifact_unpins_it_for_admins_too", async () => {
      owner = randomUUID();
      await seedUser(db, owner, { groups: ["cowork_users", "cowork_admins"] });
      const pinned = async () => (await rowOf())?.on_dashboard;
      const live = { query: QUERY };
      for (const [before, after, stays] of [
        [{}, {}, true],
        [live, live, false],
        [live, {}, false],
        [{}, live, false],
      ] as const) {
        await save(before);
        await pin();
        const r = await save(after);
        const name = JSON.stringify([before, after]);
        expect(await pinned(), name).toBe(stays);
        expect(r.text.includes("no longer pinned"), name).toBe(!stays);
        expect(
          (await lastAuditOf(db, "artifact.publish"))?.after,
          name,
        ).toEqual(
          stays
            ? expect.not.objectContaining({ unpinned: true })
            : expect.objectContaining({ unpinned: true }),
        );
      }
    });

    test("the_audit_row_names_the_tools_and_not_the_arguments", async () => {
      await save();
      const after = (await lastAuditOf(db, "artifact.publish"))?.after;
      expect(after).toMatchObject({
        live: true,
        tools: ["mail_read"],
        querySha256: createHash("sha256").update(STORED).digest("hex"),
      });
      expect(JSON.stringify(after)).not.toContain("SECRET");
    });

    test("the_owner_gets_the_page_with_the_results", async () => {
      await save();
      const body = await get();
      expect(accepts.savedAppDetail(body)).toBe(true);
      expect(body.html).toContain(PAGE);
      expect(liveIn(body.html)).toEqual({
        results: [
          { tool: "mail_read", ok: true, data: { n: "SECRET-RESULT" } },
        ],
      });
      expect(body.previewNotice).toBeNull();
      expect(body.view.dataMode).toBe("snapshot");
    });

    test("a_run_that_cannot_start_leaves_the_page_saved_and_a_notice", async () => {
      await sql`create function app.no_token() returns trigger language plpgsql as $$ begin raise exception 'SECRET-DB'; end $$`.execute(
        db.kysely,
      );
      await sql`create trigger no_token before insert on app.mcp_tokens for each row when (new.client_kind = 'artifact') execute function app.no_token()`.execute(
        db.kysely,
      );
      try {
        const notice =
          "This live artifact could not load now. Open it again in a moment.";
        const said = await save();
        expect(said).toEqual({
          failed: false,
          text: `Saved "Board". Open Artifacts in OpenWork to view it. Its query did not run: ${notice}`,
        });
        expect((await get()).previewNotice).toBe(notice);
      } finally {
        await sql`drop function app.no_token() cascade`.execute(db.kysely);
      }
    });

    test("the_publish_and_the_next_open_share_one_run", async () => {
      await save();
      expect(vmcp.calls).toHaveLength(1);
      await get();
      expect(vmcp.calls).toHaveLength(1);
    });

    test("a_notice_stands_in_for_the_page", async () => {
      await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
      await save();
      const body = await get();
      expect(accepts.savedAppDetail(body)).toBe(true);
      expect(body).toMatchObject({
        html: null,
        payload: null,
        previewNotice: NOT_READY,
        view: { dataMode: "snapshot" },
      });
      expect(vmcp.calls).toEqual([]);
    });

    test("the_same_results_are_the_same_page_and_others_have_another_nonce", async () => {
      await save();
      const first = (await get()).html as string;
      expect((await get()).html).toBe(first);
      clock.advance(60_001);
      expect((await get()).html).toBe(first);
      expect(vmcp.calls).toHaveLength(2);
      clock.advance(60_001);
      vmcp.tools.set("mail_read", structured({ n: "other" }));
      const other = (await get()).html as string;
      const nonce = (html: string) => /'nonce-([0-9a-f]{64})'/.exec(html)?.[1];
      expect(nonce(other)).toBeDefined();
      expect(nonce(other)).not.toBe(nonce(first));
    });

    test("a_failed_entry_does_not_hide_the_page", async () => {
      vmcp.tools.set("mail_read", refuses(403));
      await save();
      const { html } = await get();
      expect(html).toContain(PAGE);
      expect(liveIn(html).results).toMatchObject([
        { tool: "mail_read", ok: false },
      ]);
    });

    test("another_viewer_is_told_which_tools_run_and_nothing_does", async () => {
      await save({
        query: {
          calls: [...QUERY.calls, ...QUERY.calls, { tool: "mail_list" }],
        },
      });
      await pin();
      vmcp.calls.length = 0;
      const body = await get(U1);
      expect(accepts.savedAppDetail(body)).toBe(true);
      expect(body).toMatchObject({
        html: null,
        payload: null,
        previewNotice: `This artifact reads your own data through: mail_read, mail_list. To allow it, open ${deps.config.publicUrl}/artifacts in your browser.`,
      });
      expect(JSON.stringify(body)).not.toContain(PAGE);
      expect(vmcp.calls).toEqual([]);
      expect((await get(U1, "workspace")).previewNotice).toBe(DESKTOP_ONLY);
    });

    describe("the /artifacts page", () => {
      /** U1 looks at what `owner` pinned. */
      const page = async () => {
        const r = await request(app, "GET", "/artifacts", { cookie });
        expect(r.status).toBe(200);
        return r.text();
      };
      const post = async (
        what: "allow" | "stop",
        id: string,
        revision = "",
      ) => {
        const r = await request(app, "POST", `/artifacts/${id}/${what}`, {
          cookie,
          form: { revision },
        });
        expect(r.status).toBe(303);
        expect(r.headers.get("location")).toMatch(/^\/artifacts(\?changed)?$/);
      };
      const pinned = async (extra?: object) => {
        await save(extra);
        await pin();
        vmcp.calls.length = 0;
        const row = await rowOf();
        if (row === undefined) throw new Error("not saved");
        return row;
      };
      const allows = () =>
        db.kysely.selectFrom("app.artifact_allows").selectAll().execute();
      const audits = async () =>
        (await listAudit(db, { limit: 50 }))
          .map((a) => a.action)
          .filter((a) => /^artifact\.(dis)?allow$/.test(a)).length;
      const mayOpen = async () => (await get(U1)).html !== null;

      test("follows_the_skills_page", async () => {
        const out = await request(app, "GET", "/artifacts");
        expect([out.status, out.headers.get("location")]).toEqual([
          302,
          "/auth/sign-in?next=%2Fartifacts",
        ]);
        const head = await request(app, "HEAD", "/artifacts", { cookie });
        expect([head.status, head.headers.get("allow")]).toEqual([405, "GET"]);
        const admin = await request(app, "GET", "/artifacts", { host: ADMIN });
        expect(admin.status).toBe(404);
        const r = await request(app, "GET", "/artifacts", { cookie });
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(r.headers.get("referrer-policy")).toBe("same-origin");
        expect(await r.text()).toContain(
          "Allow an artifact only if you trust its author. It shows your data only to you, but its author could have built it to send that data elsewhere.",
        );
      });

      test("someone_who_is_not_a_member_gets_the_no_access_page", async () => {
        const user = db.kysely.updateTable("app.users").where("id", "=", U1);
        await user.set({ status: "disabled" }).execute();
        try {
          const r = await request(app, "GET", "/artifacts", { cookie });
          expect(r.status).toBe(403);
          expect(await r.text()).toContain("cowork_users");
        } finally {
          await user.set({ status: "active" }).execute();
        }
      });

      test("a_post_needs_a_session_and_our_origin", async () => {
        const { id, revision_id } = await pinned();
        const form = { revision: revision_id };
        for (const what of ["allow", "stop"]) {
          const path = `/artifacts/${id}/${what}`;
          const out = await request(app, "POST", path, { form });
          expect(out.status).toBe(401);
          const crossSite = await request(app, "POST", path, {
            cookie,
            form,
            headers: { origin: "https://evil.test" },
          });
          expect(crossSite.status).toBe(403);
        }
        expect(await allows()).toEqual([]);
      });

      test("home_links_to_it_when_members_have_the_publish_tool", async () => {
        const home = async (on: Hono<AppEnv>) =>
          (await request(on, "GET", "/home", { cookie })).text();
        expect(await home(app)).not.toContain('href="/artifacts"');
        const mcp = {
          introspection: { clientId: "vmcp-tools", clientSecret: "i" },
          namespace: "mcp",
          policyName: "mcp-policy",
          vmcpName: "tools",
          internalPort: 0,
          memberSkills: false,
        };
        const on = (extra: object) =>
          createApp(
            makeTestDeps({
              db,
              config: { ...ctx.deps.config, mcp: { ...mcp, ...extra } },
            }),
          );
        expect(await home(on({}))).not.toContain('href="/artifacts"');
        expect(await home(on({ exchangeClientSecret: "x" }))).toContain(
          'href="/artifacts"',
        );
      });

      test("lists_what_others_pinned_as_text", async () => {
        const { id } = await pinned({
          title: "<b>Board</b>",
          query: {
            calls: [
              { tool: "mail_read", arguments: { q: "<script>x</script>" } },
              { tool: "mail_list", arguments: { days: 7 } },
            ],
          },
        });
        const html = await page();
        expect(html).toContain("&lt;b&gt;Board&lt;/b&gt;");
        expect(html).toContain(`${owner}@x.test`);
        for (const shown of ["mail_read", "mail_list", "&quot;days&quot;:7"])
          expect(html).toContain(shown);
        expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
        expect(html).not.toMatch(/<b>|<script/);
        expect(html).toContain(`/artifacts/${id}/allow`);
        expect(html).not.toContain(`/artifacts/${id}/stop`);
      });

      test("long_arguments_neither_hide_a_tool_nor_grow_the_page", async () => {
        const deep = JSON.parse(`${"[".repeat(2000)}${"]".repeat(2000)}`);
        await pinned({
          query: {
            calls: [
              ...["a", "b", "c", "d"].map((t) => ({
                tool: `mail_${t}`,
                arguments: { deep },
              })),
              { tool: "mail_last", arguments: {} },
            ],
          },
        });
        const html = await page();
        expect(html.length).toBeLessThan(40_000);
        expect(html.indexOf("mail_last")).toBeLessThan(html.indexOf("<pre>"));
      });

      test("names_characters_that_would_hide_or_reorder_text", async () => {
        await pinned({
          title: "Bo\u200bard",
          query: {
            calls: [
              {
                tool: "mail_read",
                arguments: { q: "to:\u202emoc.live\u{e0041}" },
              },
            ],
          },
        });
        const html = await page();
        expect(html).toContain("Bo[U+200B]ard");
        expect(html).toContain("to:[U+202E]moc.live[U+E0041]");
        expect(html).not.toMatch(/[\u200b\u202e\u{e0041}]/u);
      });

      test("leaves_out_snapshots_unpinned_retired_and_own_artifacts", async () => {
        const { id } = await pinned();
        const listed = async () => (await page()).includes(id);
        const set = (v: object) =>
          db.kysely
            .updateTable("app.artifacts")
            .set(v)
            .where("id", "=", id)
            .execute();
        expect(await listed()).toBe(true);
        for (const [hide, show] of [
          [{ query: null }, { query: STORED }],
          [{ on_dashboard: false }, { on_dashboard: true }],
          [
            { on_dashboard: false, retired_at: new Date(clock.now()) },
            { on_dashboard: true, retired_at: null },
          ],
          [{ owner_id: U1 }, { owner_id: owner }],
        ]) {
          const { revision_id } = (await rowOf()) ?? { revision_id: "" };
          await set(hide as object);
          expect([hide, await listed()]).toEqual([hide, false]);
          await post("allow", id, revision_id);
          expect([hide, await allows()]).toEqual([hide, []]);
          await set(show as object);
        }
        expect(await listed()).toBe(true);
      });

      test("after_allow_the_query_runs_as_the_viewer", async () => {
        const { id, revision_id } = await pinned();
        await post("allow", id, revision_id);
        const body = await get(U1);
        expect(body.previewNotice).toBeNull();
        expect(liveIn(body.html).results).toMatchObject([{ ok: true }]);
        expect(vmcp.calls).toHaveLength(1);
        const minted = await db.kysely
          .selectFrom("app.mcp_tokens")
          .select("client_id")
          .where("client_kind", "=", "artifact")
          .where("user_id", "=", U1)
          .execute();
        expect(minted).toContainEqual({ client_id: `artifact:${U1}` });
        // One person's yes is not another's.
        const other = randomUUID();
        await seedUser(db, other);
        expect((await get(other)).html).toBeNull();
        expect(vmcp.calls).toHaveLength(1);
        const html = await page();
        expect(html).toContain(`/artifacts/${id}/stop`);
        expect(html).not.toContain(`/artifacts/${id}/allow`);
      });

      test("one_persons_yes_and_stop_are_theirs_alone", async () => {
        const { id, revision_id } = await pinned();
        const other = randomUUID();
        await seedUser(db, other);
        await db.kysely
          .insertInto("app.artifact_allows")
          .values({
            artifact_id: id,
            user_id: other,
            revision_id,
            allowed_at: new Date(clock.now()),
          })
          .execute();
        expect(await page()).toContain(`/artifacts/${id}/allow`);
        await post("allow", id, revision_id);
        await post("stop", id);
        expect((await allows()).map((a) => a.user_id)).toEqual([other]);
      });

      test("stop_holds_before_the_kept_results", async () => {
        const { id, revision_id } = await pinned();
        await post("allow", id, revision_id);
        expect(await mayOpen()).toBe(true);
        await post("stop", id);
        expect(await mayOpen()).toBe(false);
        expect(await page()).toContain(`/artifacts/${id}/allow`);
      });

      test("a_republish_and_new_pin_asks_again", async () => {
        const { id, revision_id } = await pinned();
        await post("allow", id, revision_id);
        await pinned();
        expect(await mayOpen()).toBe(false);
        expect(vmcp.calls).toEqual([]);
        expect(await page()).toContain(`/artifacts/${id}/allow`);
      });

      test("an_allowed_artifact_that_is_unpinned_or_retired_is_not_found", async () => {
        const { id, revision_id } = await pinned();
        await post("allow", id, revision_id);
        const bearer = await createDesktopSessionRow(db, U1);
        for (const gone of [
          { on_dashboard: false },
          { retired_at: new Date(clock.now()) },
        ]) {
          await db.kysely
            .updateTable("app.artifacts")
            .set(gone)
            .where("id", "=", id)
            .execute();
          const r = await request(app, "GET", `/v1/apps/${id}`, { bearer });
          expect(r.status).toBe(404);
        }
        expect(vmcp.calls).toEqual([]);
      });

      test("a_stale_or_invalid_allow_stores_nothing", async () => {
        const old = await pinned();
        const { id, revision_id } = await pinned();
        const before = await audits();
        await post("allow", id, old.revision_id);
        await post("allow", id, "x");
        await post("allow", id);
        await post("allow", "x", revision_id);
        await post("allow", randomUUID(), revision_id);
        await post("stop", "x");
        expect(await allows()).toEqual([]);
        expect(await audits()).toBe(before);
        expect(await page()).toContain(`value="${revision_id}"`);
        const said = "That artifact changed or is no longer pinned";
        expect(await page()).not.toContain(said);
        const stale = await request(app, "POST", `/artifacts/${id}/allow`, {
          cookie,
          form: { revision: old.revision_id },
        });
        const next = stale.headers.get("location") ?? "";
        const shown = await request(app, "GET", next, { cookie });
        expect(await shown.text()).toContain(said);
      });

      test("allow_and_stop_are_audited_once_without_the_arguments", async () => {
        const { id, revision_id } = await pinned();
        const before = await audits();
        await post("allow", id, revision_id);
        await post("allow", id, revision_id);
        expect(await allows()).toEqual([
          {
            artifact_id: id,
            user_id: U1,
            revision_id,
            allowed_at: new Date(clock.now()),
          },
        ]);
        expect(await audits()).toBe(before + 1);
        await post("stop", id);
        await post("stop", id);
        expect(await allows()).toEqual([]);
        expect(await audits()).toBe(before + 2);
        for (const action of ["artifact.allow", "artifact.disallow"])
          expect(await lastAuditOf(db, action)).toMatchObject({
            actorSub: U1,
            targetType: "artifact",
            targetId: id,
            after: { title: "Board", revisionId: revision_id },
            result: "ok",
          });
      });
    });

    test("a_workspace_or_a_cookie_session_runs_nothing", async () => {
      await save();
      vmcp.calls.length = 0;
      clock.advance(60_001);
      const notice = {
        html: null,
        payload: null,
        previewNotice: DESKTOP_ONLY,
      };
      expect(await get(owner, "workspace")).toMatchObject(notice);
      const id = (await rowOf())?.id ?? "";
      await db.kysely
        .updateTable("app.artifacts")
        .set({ owner_id: U1 })
        .where("id", "=", id)
        .execute();
      const r = await request(app, "GET", `/v1/apps/${id}`, {
        host: PUBLIC,
        cookie,
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject(notice);
      expect(vmcp.calls).toEqual([]);
    });

    test("read_artifact_shows_the_query_and_no_results", async () => {
      await save();
      const { text } = await tool("read_artifact", { title: "Board" });
      expect(text).toBe(
        `Title: Board\nDescription: none\nHTML:\n${PAGE}\nData (JSON):\nnone\nQuery (JSON):\n${STORED}`,
      );
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: "u1@example.test",
        name: "U1",
        groups: ["cowork_users"],
      },
    ],
  },
);
