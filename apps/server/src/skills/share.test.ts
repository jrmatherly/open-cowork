import { createHash } from "node:crypto";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { beforeAll, beforeEach, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { recordLogin } from "../identity/login.js";
import { ADMIN, lastAuditOf, PUBLIC, U1, U2, U3 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { archiveCommit, tarGz } from "../testing/skill-archive.js";
import {
  EMPTY_CATALOG,
  parseSkillArchive,
  type SkillCatalog,
} from "./catalog.js";
import { activeSkills } from "./private.js";
import { archiveSkill, createSkill, saveSkill } from "./service.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const text = (name: string, body = "Do it.") =>
  `---\nname: ${name}\ndescription: What it does.\n---\n\n${body}\n`;
const NOBODY = "00000000-0000-4000-8000-0000000000ff";
const WAITING = "Waiting for an administrator";
const APPROVED = "Approved, waiting to be published";
const API = "/api/admin/skill-requests";
/** Loaded, with no skill in it yet. */
const LOADED: SkillCatalog = { ...EMPTY_CATALOG, revision: archiveCommit };
const skillsRepo = { repo: "o/r", commit: archiveCommit, path: "org/skills" };

forEachServerEngine(
  "sharing a member skill",
  ({ db, deps: kit, idp, clock }) => {
    let deps: ServerDeps;
    let app: Hono<AppEnv>;
    let catalog: SkillCatalog;
    let logs: string[];
    const cookies = { alice: "", bob: "", admin: "", aliceOnAdmin: "" };

    const build = (opts: { memberSkills?: boolean; repo?: boolean } = {}) => {
      const { memberSkills = true, repo = true } = opts;
      deps = makeTestDeps(
        {
          db,
          config: {
            ...kit.config,
            workspaces: {
              ...testWorkspacesConfig,
              ...(repo && { skills: skillsRepo }),
            },
            mcp: {
              introspection: { clientId: "vmcp-tools", clientSecret: "i" },
              namespace: "mcp",
              policyName: "mcp-policy",
              vmcpName: "tools",
              exchangeClientSecret: "x",
              internalPort: 0,
              memberSkills,
            },
          },
        },
        {
          now: clock.now,
          log: (l) => logs.push(l),
          skills: { current: () => catalog },
        },
        { onLogin: (c) => recordLogin(deps, c) },
      );
      app = createApp(deps);
    };

    beforeAll(async () => {
      logs = [];
      build();
      const login = async (host: string, sub: string) =>
        (await runLogin(app, idp, { host, sub })).cookie ?? "";
      cookies.alice = await login(PUBLIC, U1);
      cookies.bob = await login(PUBLIC, U2);
      cookies.admin = await login(ADMIN, U3);
      cookies.aliceOnAdmin = await login(ADMIN, U1);
    });

    beforeEach(async () => {
      await db.kysely.deleteFrom("app.member_skills").execute();
      catalog = LOADED;
      logs = [];
      build();
    });

    const create = (name: string, markdown = text(name), title = "My skill") =>
      createSkill(
        deps,
        { userId: U1, ip: undefined },
        { title, name, markdown },
      );
    const edit = async (id: string, markdown: string) => {
      const s = (await activeSkills(db, U1)).find((x) => x.id === id);
      if (s === undefined) throw new Error("no skill");
      await saveSkill(deps, { userId: U1, ip: undefined }, s.object_id, {
        name: s.name,
        markdown,
      });
    };
    const page = async (cookie = cookies.alice) => {
      const r = await request(app, "GET", "/skills", { cookie });
      expect(r.status).toBe(200);
      return r.text();
    };
    const post = (
      id: string,
      what: "ask" | "withdraw",
      form: Record<string, string> = {},
      cookie = cookies.alice,
    ) => request(app, "POST", `/skills/${id}/${what}`, { cookie, form });
    const ask = async (id: string, reason = "") => {
      const r = await post(id, "ask", { reason });
      expect([r.status, r.headers.get("location")]).toEqual([303, "/skills"]);
    };
    const admin = async (
      method: string,
      path = "",
      cookie = cookies.admin,
      // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    ): Promise<{ status: number; body: any }> => {
      const r = await request(app, method, `${API}${path}`, {
        host: ADMIN,
        cookie,
      });
      const raw = await r.text();
      return { status: r.status, body: raw === "" ? null : JSON.parse(raw) };
    };
    const orgHas = (name: string, body: string) =>
      parseSkillArchive(
        tarGz([
          { path: `org/skills/${name}/SKILL.md`, data: text(name, body) },
        ]),
        { commit: archiveCommit, path: skillsRepo.path },
      );
    const list = async () => (await admin("GET")).body.requests;
    const onlyId = async (): Promise<string> => {
      const all = await list();
      expect(all).toHaveLength(1);
      return all[0].id;
    };
    const review = async (id: string, what: "approve" | "decline") =>
      expect((await admin("POST", `/${id}/${what}`)).status).toBe(204);

    test("the_page_follows_the_connections_page", async () => {
      const out = await request(app, "GET", "/skills");
      expect([out.status, out.headers.get("location")]).toEqual([
        302,
        "/auth/sign-in?next=%2Fskills",
      ]);
      const head = await request(app, "HEAD", "/skills", {
        cookie: cookies.alice,
      });
      expect([head.status, head.headers.get("allow")]).toEqual([405, "GET"]);
      const r = await request(app, "GET", "/skills", { cookie: cookies.alice });
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("referrer-policy")).toBe("same-origin");
      const id = await create("notes");
      for (const what of ["ask", "withdraw"]) {
        const path = `/skills/${id}/${what}`;
        expect((await request(app, "POST", path, { form: {} })).status).toBe(
          401,
        );
        const crossSite = await request(app, "POST", path, {
          cookie: cookies.alice,
          form: {},
          headers: { origin: "https://evil.test" },
        });
        expect(crossSite.status).toBe(403);
      }
      expect(await list()).toEqual([]);
    });

    test("someone_who_is_not_a_member_gets_the_no_access_page", async () => {
      await db.kysely
        .deleteFrom("app.user_groups")
        .where("user_id", "=", U2)
        .execute();
      try {
        const r = await request(app, "GET", "/skills", { cookie: cookies.bob });
        expect(r.status).toBe(403);
        expect(await r.text()).toContain("cowork_users");
      } finally {
        await db.kysely
          .insertInto("app.user_groups")
          .values({ user_id: U2, group_name: "cowork_users" })
          .execute();
      }
    });

    test("home_links_to_the_page_only_with_the_flag_on", async () => {
      const home = async () =>
        (await request(app, "GET", "/home", { cookie: cookies.alice })).text();
      expect(await home()).toContain('href="/skills"');
      build({ memberSkills: false });
      expect(await home()).not.toContain("/skills");
    });

    test("a_request_goes_from_private_to_published", async () => {
      // A BOM, CRLF and a trailing newline are part of the approved bytes.
      // PGlite's reader drops a leading BOM; PostgreSQL, the only production engine, keeps it.
      const bom = db.engine === "postgres" ? "\uFEFF" : "";
      const raw = `${bom}${text("notes", "Déjà vu.")}`.replaceAll("\n", "\r\n");
      const id = await create("notes", raw);
      expect(await page()).toContain("Private");
      await ask(id, "  Useful to all  ");
      const waiting = await page();
      expect(waiting).toContain(WAITING);
      expect(waiting).toContain("Useful to all");
      expect(waiting).not.toContain(`/skills/${id}/ask`);

      const [row] = await list();
      expect(row).toEqual({
        id: expect.any(String),
        userId: U1,
        email: `${U1}@x.test`,
        name: "notes",
        title: "My skill",
        reason: "Useful to all",
        status: "pending",
        inOrg: "absent",
        sha256: sha(raw),
        size: Buffer.byteLength(raw),
        createdAt: new Date(clock.now()).toISOString(),
        reviewedBy: null,
        reviewedAt: null,
      });
      expect((await admin("GET", `/${row.id}`)).body).toEqual({
        ...row,
        text: raw,
        current: null,
        path: "org/skills/notes/SKILL.md",
      });

      await review(row.id, "approve");
      expect(await page()).toContain(APPROVED);
      const approved = (await admin("GET", `/${row.id}`)).body;
      expect(approved).toMatchObject({
        status: "approved",
        inOrg: "absent",
        reviewedBy: `${U3}@x.test`,
        reviewedAt: new Date(clock.now()).toISOString(),
      });

      catalog = parseSkillArchive(
        tarGz([
          { path: approved.path, data: Buffer.from(approved.text, "utf8") },
        ]),
        { commit: archiveCommit, path: skillsRepo.path },
      );
      expect((await list())[0].inOrg).toBe("same");
      expect((await admin("GET", `/${row.id}`)).body).toMatchObject({
        inOrg: "same",
        current: { text: raw, sha256: sha(raw) },
      });
      const published = await page();
      expect(published).toContain("Published");
      expect(published).not.toContain(APPROVED);
      // Nothing is left to ask for.
      expect(published).not.toContain(`/skills/${id}/ask`);
      await ask(id);
      expect(await list()).toHaveLength(1);

      // The organization edits it in the repository: committing the approved file would now undo that.
      catalog = orgHas("notes", "Org edit");
      expect((await list())[0].inOrg).toBe("different");
      const edited = await page();
      expect(edited).toContain("has different text");
      expect(edited).not.toContain(APPROVED);
      expect(edited).not.toContain(`/skills/${id}/ask`);
    });

    test("until_the_organizations_skills_load_nothing_can_be_asked", async () => {
      const id = await create("notes");
      catalog = EMPTY_CATALOG;
      const loading = await page();
      expect(loading).toContain("still loading");
      expect(loading).not.toContain(`/skills/${id}/ask`);
      // The page it goes back to says why nothing was asked.
      await ask(id);
      expect(await list()).toEqual([]);
      catalog = LOADED;
      await ask(id);
      expect(await list()).toHaveLength(1);
    });

    test("while_the_organizations_skills_load_nothing_is_called_published_or_waiting", async () => {
      const id = await create("notes");
      await create("other");
      await ask(id);
      const requestId = await onlyId();
      await review(requestId, "approve");
      catalog = EMPTY_CATALOG;
      expect((await list())[0].inOrg).toBe("unknown");
      expect((await admin("GET", `/${requestId}`)).body.inOrg).toBe("unknown");
      const loading = await page();
      expect(loading).toContain("Approved by an administrator");
      expect(loading).not.toContain("waiting to be published");
      expect(loading).not.toContain("Only you can use it");
    });

    test("an_edit_after_an_ask_leaves_the_asked_bytes_served", async () => {
      const id = await create("notes", text("notes", "One"));
      await ask(id);
      const requestId = await onlyId();
      await edit(id, text("notes", "Two"));
      await edit(id, text("notes", "Three"));
      expect((await admin("GET", `/${requestId}`)).body.text).toBe(
        text("notes", "One"),
      );
      const waiting = await page();
      expect(waiting).toContain("Private");
      expect(waiting).toContain("asked to share an earlier version");
      // One request at a time: the newer text has to wait for a withdrawal.
      await ask(id);
      expect(await onlyId()).toBe(requestId);

      await review(requestId, "approve");
      const approved = await page();
      expect(approved).toContain("approved an earlier version");
      expect(approved).toContain(`/skills/${id}/ask`);
      await ask(id);
      const [newest] = await list();
      expect(newest).toMatchObject({
        status: "pending",
        sha256: sha(text("notes", "Three")),
      });
      expect(await page()).toContain(WAITING);
      clock.advance(1_000);
      await review(newest.id, "approve");
      const both = await page();
      expect(both).toContain("Approved, waiting to be published");
      expect(both).not.toContain("earlier version");

      // A newer text waits, then the approved one is restored: nothing is left to ask for.
      await edit(id, text("notes", "Four"));
      await ask(id);
      await edit(id, text("notes", "Three"));
      const restored = await page();
      expect(restored).toContain("That request is still waiting.");
      expect(restored).not.toContain("ask again");
    });

    test("a_declined_skill_can_be_asked_for_again", async () => {
      const id = await create("notes");
      await ask(id);
      const first = await onlyId();
      await review(first, "decline");
      expect(await page()).toContain("Declined");
      expect((await admin("GET", `/${first}`)).status).toBe(404);
      await ask(id);
      expect(await page()).toContain(WAITING);
      expect((await list()).map((r: { status: string }) => r.status)).toEqual([
        "pending",
        "denied",
      ]);
    });

    test("going_back_to_a_text_a_later_approval_replaced_needs_a_new_request", async () => {
      const id = await create("notes", text("notes", "One."));
      const approve = async () => {
        await ask(id);
        await review((await list())[0].id, "approve");
        clock.advance(1_000);
      };
      await approve();
      await edit(id, text("notes", "Two."));
      await approve();
      catalog = orgHas("notes", "Two.");
      await edit(id, text("notes", "One."));
      expect(await page()).toContain(`/skills/${id}/ask`);
      await ask(id);
      expect((await list())[0].status).toBe("pending");
      expect(await page()).toContain(WAITING);
    });

    test("another_members_later_approval_for_the_name_frees_the_owner_to_ask_again", async () => {
      const id = await create("notes", text("notes", "One."));
      await ask(id);
      await review(await onlyId(), "decline");
      clock.advance(1_000);
      await ask(id);
      await review((await list())[0].id, "approve");
      expect(await page()).toContain(APPROVED);
      clock.advance(1_000);
      const theirs = await createSkill(
        deps,
        { userId: U2, ip: undefined },
        { title: "Theirs", name: "notes", markdown: text("notes", "Two.") },
      );
      await post(theirs, "ask", {}, cookies.bob);
      // Bob's request alone changes nothing for the owner.
      expect(await page()).toContain(APPROVED);
      await review((await list())[0].id, "approve");
      expect(await page(cookies.bob)).toContain(APPROVED);
      const mine = await page();
      expect(mine).toContain(`/skills/${id}/ask`);
      expect(mine).not.toContain("Theirs");
      // The decline came before the approval, so it is not the last word on this text.
      expect(mine).not.toContain("Declined");
      await ask(id);
      expect((await list())[0]).toMatchObject({
        userId: U1,
        status: "pending",
      });
    });

    test("asking_twice_at_once_creates_one_request", async () => {
      const id = await create("notes");
      await Promise.all([ask(id), ask(id)]);
      await ask(id);
      expect(await list()).toHaveLength(1);
    });

    test("withdrawing_deletes_the_request", async () => {
      const id = await create("notes");
      await ask(id);
      const requestId = await onlyId();
      const twice = [post(id, "withdraw"), post(id, "withdraw")];
      for (const r of [
        ...(await Promise.all(twice)),
        await post(id, "withdraw"),
      ])
        expect([r.status, r.headers.get("location")]).toEqual([303, "/skills"]);
      expect(await list()).toEqual([]);
      expect(await page()).toContain("Private");
      expect((await admin("GET", `/${requestId}`)).status).toBe(404);
      expect((await admin("POST", `/${requestId}/approve`)).status).toBe(404);
    });

    test("archiving_withdraws_a_pending_request_and_keeps_an_approved_one", async () => {
      const by = { userId: U1, ip: undefined };
      const waiting = await create("waiting");
      await ask(waiting);
      await archiveSkill(deps, by, waiting);
      expect(await list()).toEqual([]);
      await ask(waiting);
      expect(await list()).toEqual([]);

      const done = await create("done");
      await ask(done);
      const requestId = await onlyId();
      await review(requestId, "approve");
      await archiveSkill(deps, by, done);
      expect((await admin("GET", `/${requestId}`)).body.text).toBe(
        text("done"),
      );
    });

    test("an_archive_and_an_approval_at_once_leave_one_outcome", async () => {
      for (let i = 0; i < 8; i++) {
        const name = `race-${i}`;
        const id = await create(name);
        await ask(id);
        const requestId = await onlyId();
        const [reviewed] = await Promise.all([
          admin("POST", `/${requestId}/approve`),
          archiveSkill(deps, { userId: U1, ip: undefined }, id),
        ]);
        const left = await list();
        if (reviewed.status === 204)
          expect(left).toMatchObject([{ id: requestId, status: "approved" }]);
        else expect([reviewed.status, left]).toEqual([404, []]);
        await db.kysely
          .deleteFrom("app.member_skills")
          .where("id", "=", id)
          .execute();
      }
    });

    test("another_member_gets_nothing", async () => {
      const id = await create("notes", undefined, "Secret title");
      // Before the owner asks: a waiting request would hide a missing owner check.
      await post(id, "ask", {}, cookies.bob);
      expect(await list()).toEqual([]);
      await ask(id, "Secret reason");
      const theirs = await page(cookies.bob);
      for (const s of [id, "notes", "Secret"]) expect(theirs).not.toContain(s);
      const unknown = `plg_${"0".repeat(32)}`;
      for (const what of ["ask", "withdraw"] as const) {
        // Back to their own page, also for a skill they deleted while it was open.
        for (const skill of [id, unknown]) {
          const r = await post(skill, what, {}, cookies.bob);
          expect([r.status, r.headers.get("location")]).toEqual([
            303,
            "/skills",
          ]);
        }
      }
      await onlyId();
      expect(await page()).toContain(WAITING);
    });

    test("a_reason_we_could_not_store_is_refused", async () => {
      const id = await create("notes");
      for (const reason of ["x".repeat(2_001), "a\u0000b"]) {
        const r = await post(id, "ask", { reason });
        expect(r.status).toBe(400);
        expect(await r.json()).toMatchObject({ error: "invalid_request" });
      }
      expect(await list()).toEqual([]);
      await ask(id, "x".repeat(2_000));
      expect((await list())[0].reason).toHaveLength(2_000);
    });

    test("markup_is_escaped", async () => {
      const id = await create("notes", undefined, "<b>title</b>");
      await ask(id, "<i>reason</i>");
      const html = await page();
      expect(html).toContain("&lt;b&gt;title&lt;/b&gt;");
      expect(html).toContain("&lt;i&gt;reason&lt;/i&gt;");
      expect(html).not.toMatch(/<[bi]>/);
      // Each skill's controls are named after it.
      expect(html).toContain(`<h2 id="title-${id}">`);
      expect(html).toContain(`aria-describedby="title-${id}"`);
    });

    test("without_a_repository_nothing_can_be_asked", async () => {
      const id = await create("notes");
      build({ repo: false });
      const html = await page();
      expect(html).toContain("Private");
      expect(html).not.toContain(`/skills/${id}/ask`);
      const r = await post(id, "ask");
      expect([r.status, await r.json()]).toEqual([
        409,
        { error: "sharing_unavailable", message: expect.any(String) },
      ]);
      expect(await list()).toEqual([]);
    });

    test("an_admin_reviews_a_request_once", async () => {
      const id = await create("notes");
      await ask(id);
      const requestId = await onlyId();
      const both = await Promise.all([
        admin("POST", `/${requestId}/approve`),
        admin("POST", `/${requestId}/approve`),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([204, 409]);
      expect(await admin("POST", `/${requestId}/decline`)).toMatchObject({
        status: 409,
        body: { error: "request_not_pending" },
      });
      expect((await list())[0].status).toBe("approved");
    });

    test("the_current_organization_skill_is_shown_beside_the_request", async () => {
      const org = orgHas("notes", "Org");
      catalog = LOADED;
      await ask(await create("notes"));
      catalog = org;
      const { body } = await admin("GET", `/${await onlyId()}`);
      expect(body).toMatchObject({
        inOrg: "different",
        current: {
          text: text("notes", "Org"),
          sha256: sha(text("notes", "Org")),
        },
      });
      build({ repo: false });
      expect((await admin("GET", `/${body.id}`)).body.path).toBeNull();
    });

    test("the_list_is_pending_oldest_first_then_the_newest_others", async () => {
      const names = ["a", "b", "c", "d"];
      for (const name of names) {
        await ask(await create(name));
        clock.advance(1_000);
      }
      const ids = Object.fromEntries(
        (await list()).map((r: { id: string; name: string }) => [r.name, r.id]),
      );
      // By the review, not the ask: the list is cut, and a fresh approval must be on it.
      await review(ids.b, "decline");
      clock.advance(1_000);
      await review(ids.a, "approve");
      expect((await list()).map((r: { name: string }) => r.name)).toEqual([
        "c",
        "d",
        "a",
        "b",
      ]);
    });

    test("an_admin_reaches_no_skill_without_a_request", async () => {
      const id = await create("notes");
      const { version_id } = (await activeSkills(db, U1))[0] ?? {
        version_id: "",
      };
      for (const at of [id, version_id, NOBODY, "x"]) {
        expect((await admin("GET", `/${at}`)).status, at).toBe(404);
        for (const what of ["approve", "decline"])
          expect((await admin("POST", `/${at}/${what}`)).status, at).toBe(404);
      }
    });

    test("a_former_members_request_is_neither_listed_nor_reviewable", async () => {
      await ask(await create("notes"));
      const requestId = await onlyId();
      const gone = async () => {
        expect(await list()).toEqual([]);
        expect((await admin("GET", `/${requestId}`)).status).toBe(404);
        expect((await admin("POST", `/${requestId}/approve`)).status).toBe(404);
      };
      const status = (value: "active" | "disabled") =>
        db.kysely
          .updateTable("app.users")
          .set({ status: value })
          .where("id", "=", U1)
          .execute();
      await status("disabled");
      await gone();
      await status("active");
      await db.kysely
        .deleteFrom("app.user_groups")
        .where("user_id", "=", U1)
        .execute();
      try {
        await gone();
      } finally {
        await db.kysely
          .insertInto("app.user_groups")
          .values({ user_id: U1, group_name: "cowork_users" })
          .execute();
      }
      expect(await onlyId()).toBe(requestId);
    });

    test("a_member_who_is_not_an_admin_is_refused", async () => {
      await ask(await create("notes"));
      const requestId = await onlyId();
      for (const [method, path] of [
        ["GET", ""],
        ["GET", `/${requestId}`],
        ["POST", `/${requestId}/approve`],
        ["POST", `/${requestId}/decline`],
      ] as const)
        expect(await admin(method, path, cookies.aliceOnAdmin)).toEqual({
          status: 403,
          body: { error: "forbidden" },
        });
      expect((await list())[0].status).toBe("pending");
    });

    test("with_the_flag_off_the_routes_are_unknown", async () => {
      const id = await create("notes");
      await ask(id);
      const requestId = await onlyId();
      build({ memberSkills: false });
      const unknown = { status: 404, body: { error: "not_found" } };
      expect(await admin("GET")).toEqual({
        status: 200,
        body: { enabled: false, requests: [] },
      });
      expect(await admin("GET", `/${requestId}`)).toEqual(unknown);
      expect(await admin("POST", `/${requestId}/approve`)).toEqual(unknown);
      expect(await admin("POST", `/${requestId}/decline`)).toEqual(unknown);
      for (const cookie of [cookies.alice, undefined]) {
        const r = await request(app, "GET", "/skills", { cookie });
        expect([r.status, await r.json()]).toEqual([404, unknown.body]);
      }
      const head = await request(app, "HEAD", "/skills");
      expect(head.status).toBe(404);
      for (const what of ["ask", "withdraw"] as const) {
        const r = await post(id, what);
        expect([r.status, await r.json()]).toEqual([404, unknown.body]);
      }
    });

    test("audit_rows_and_logs_carry_ids_size_and_digest_only", async () => {
      const raw = text("sesame-name", "sesame-text");
      const id = await create("sesame-name", raw, "sesame-title");
      await ask(id, "sesame-reason");
      const first = await onlyId();
      const row = (action: string) => lastAuditOf(db, `member_skill.${action}`);
      const version = { size: raw.length, sha256: sha(raw) };
      expect(await row("ask")).toMatchObject({
        actorSub: U1,
        targetType: "member_skill",
        targetId: id,
        result: "ok",
        after: { requestId: first, ...version },
      });
      await post(id, "withdraw");
      expect(await row("withdraw")).toMatchObject({
        actorSub: U1,
        targetId: id,
        after: { requestId: first },
      });
      await ask(id, "sesame-reason");
      const second = await onlyId();
      await review(second, "decline");
      expect(await row("decline")).toMatchObject({
        actorSub: U3,
        targetId: id,
        after: { requestId: second, ...version },
      });
      await ask(id, "sesame-reason");
      const third = (await list())[0].id;
      await review(third, "approve");
      expect(await row("approve")).toMatchObject({
        actorSub: U3,
        targetId: id,
        after: { requestId: third, ...version },
      });
      await admin("GET", `/${third}`);
      await page();
      const rows = await Promise.all(
        ["ask", "withdraw", "decline", "approve"].map(row),
      );
      expect(JSON.stringify(rows)).not.toContain("sesame");
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.join("\n")).not.toContain("sesame");
    });
  },
  {
    idp: [
      { sub: U1, email: `${U1}@x.test`, name: U1, groups: ["cowork_users"] },
      { sub: U2, email: `${U2}@x.test`, name: U2, groups: ["cowork_users"] },
      {
        sub: U3,
        email: `${U3}@x.test`,
        name: U3,
        groups: ["cowork_users", "cowork_admins"],
      },
    ],
  },
);
