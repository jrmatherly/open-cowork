import { createHash } from "node:crypto";
import {
  accepts,
  parseDenLibraryAccessGrants,
  parseDenLibraryItems,
  parseDenLibraryPluginFiles,
  parseDenPluginListAccess,
} from "@open-cowork/contract";
import { sql } from "@open-cowork/core";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { createDesktopSession } from "../desktop/sessions.js";
import { createApp } from "../http/app.js";
import { helperRpc } from "../mcp/helper-rpc.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import {
  lastAuditOf,
  PUBLIC,
  seedDesktopSession,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { capabilityOf, type SkillCatalog, skillUrl } from "./catalog.js";
import { catalogFor } from "./private.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const TODAY =
  "Connectors are managed in the admin portal. Organization skills come from a repository your administrator configures. Org plugins can't be created on this server.";

/** What the client's Create page writes (v0.18.82 settings/library.ts, skillMarkdown). */
const text = (name: string, description = "What it does.", body = "Do it.") =>
  [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "---",
    "",
    body,
    "",
  ].join("\n");
const component = (name: string, raw = text(name), type = "skill") => ({
  type,
  input: { rawSourceText: raw, metadata: { name, description: "d" } },
});
const createBody = (name: string, raw?: string, title = "My notes") => ({
  name: title,
  description: null,
  components: [component(name, raw)],
  orgWide: false,
});

const orgCatalog = (...names: string[]): SkillCatalog => ({
  revision: "r1",
  pluginName: "Org skills",
  skills: names.map((name) => ({
    name,
    capability: capabilityOf(name),
    url: skillUrl(name),
    description: "The org's.",
    markdown: "ORG",
    digest: `sha256:${sha("ORG")}`,
    size: 3,
    files: [],
  })),
  agents: [],
  skippedAgents: [],
});

forEachServerEngine("member skill routes", ({ db, config }) => {
  const setup = (
    memberSkills = true,
    catalog = orgCatalog(),
    workspaces?: typeof config.workspaces,
  ) => {
    const clock = fakeClock();
    let current = catalog;
    const deps = makeTestDeps(
      {
        db,
        config: {
          ...config,
          workspaces,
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
      { now: clock.now, skills: { current: () => current } },
    );
    const app = createApp(deps);
    const signIn = async (userId: string) => {
      const { token: bearer } = await createDesktopSession(deps, {
        userId,
        orgId: config.org.id,
        via: "handoff",
      });
      return async (
        method: string,
        path: string,
        body?: object,
        // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
      ): Promise<any> => {
        const r = await request(app, method, path, {
          host: PUBLIC,
          bearer,
          ...(body && { body }),
        });
        return { status: r.status, body: await r.json() };
      };
    };
    return {
      deps,
      clock,
      signIn,
      publish: (...names: string[]) => {
        current = orgCatalog(...names);
      },
    };
  };
  type Call = Awaited<ReturnType<ReturnType<typeof setup>["signIn"]>>;
  const create = async (
    call: Call,
    name: string,
    raw?: string,
  ): Promise<string> => {
    const r = await call("POST", "/v1/plugins", createBody(name, raw));
    expect(r, name).toMatchObject({ status: 200 });
    return r.body.item.id;
  };
  const fileOf = async (call: Call, id: string) => {
    const r = await call("GET", `/v1/plugins/${id}/config-objects`);
    const files = parseDenLibraryPluginFiles(r.body);
    expect(files).toHaveLength(1);
    return files[0] as (typeof files)[number];
  };
  const mine = async (call: Call) =>
    parseDenLibraryItems((await call("GET", "/v1/me/library")).body).filter(
      (i) => i.id !== "org-skills",
    );
  const save = (call: Call, objectId: string, name: string, raw = text(name)) =>
    call("POST", `/v1/config-objects/${objectId}/versions`, {
      input: { rawSourceText: raw, metadata: { name } },
    });

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    await sql`insert into app.orgs (id, slug, name) values (${config.org.id}, 'o', 'O') on conflict do nothing`.execute(
      db.kysely,
    );
  });

  test("a_created_skill_is_the_members_own_in_the_library", async () => {
    const { signIn } = setup(true, orgCatalog("tdd"));
    const call = await signIn(U1);
    const id = await create(call, "notes", text("notes", "Uses: colons"));
    expect(id).toMatch(/^plg_[a-f0-9]{32}$/);
    const library = await call("GET", "/v1/me/library");
    expect(accepts.meLibrary(library.body)).toBe(true);
    expect(await mine(call)).toEqual([
      {
        type: "plugin",
        id,
        name: "My notes",
        description: "Uses: colons",
        componentKinds: ["skill"],
        componentCount: 1,
        role: "owner",
        edges: [{ kind: "mine" }],
      },
    ]);
    const { body } = await call(
      "GET",
      `/v1/resolved-plugins?pluginIds=org-skills,${id}`,
    );
    expect(body.failures).toEqual({});
    expect(body.plugins["org-skills"].items).toHaveLength(1);
    expect(accepts.resolvedMemberSkill(body.plugins[id])).toBe(true);
    const file = await fileOf(call, id);
    expect(file).toMatchObject({
      objectType: "skill",
      title: "notes",
      rawSourceText: text("notes", "Uses: colons"),
    });
    expect(body.plugins[id].items[0]).toMatchObject({
      pluginId: id,
      configObjectId: file.configObjectId,
      configObject: { currentRelativePath: "skills/notes/SKILL.md" },
    });
    // Its own grant would read as shared.
    const listed = parseDenPluginListAccess(
      (
        await call(
          "GET",
          "/v1/plugins?status=active&limit=100&includeAccess=true",
        )
      ).body,
    );
    expect([...listed]).toEqual([[id, []]]);
    const access = await call("GET", `/v1/plugins/${id}/access?limit=100`);
    expect(access.status).toBe(200);
    expect(parseDenLibraryAccessGrants(access.body)).toEqual([]);
  });

  test("a_new_version_replaces_the_text_and_drops_the_old_one", async () => {
    const { deps, clock, signIn } = setup();
    const call = await signIn(U1);
    const id = await create(call, "notes");
    const { configObjectId } = await fileOf(call, id);
    const next = text("notes", "Better.", "Do it well.");
    expect((await save(call, configObjectId, "notes", next)).status).toBe(200);
    expect((await fileOf(call, id)).rawSourceText).toBe(next);
    expect((await mine(call))[0]).toMatchObject({ description: "Better." });
    const versions = () =>
      db.kysely
        .selectFrom("app.member_skill_versions")
        .select(["id", "sha256"])
        .where("skill_id", "=", id)
        .orderBy("seq")
        .execute();
    const kept = await versions();
    expect(kept.map((v) => v.sha256)).toEqual([sha(next)]);
    await db.kysely
      .insertInto("app.skill_share_requests")
      .values({
        id: U1,
        skill_id: id,
        version_id: kept[0]?.id ?? "",
        status: "pending",
      })
      .execute();
    await save(call, configObjectId, "notes");
    expect((await versions()).map((v) => v.sha256)).toEqual([
      sha(next),
      sha(text("notes")),
    ]);
    const { token } = await mintDesktopToken(
      db,
      U1,
      await seedDesktopSession(db, U1),
      ["mcp:read"],
      new Date(clock.now()),
    );
    const cat = await catalogFor(deps, token);
    expect(cat.skills.map((s) => [s.name, s.markdown])).toEqual([
      ["notes", text("notes")],
    ]);
  });

  test("a_version_cannot_rename_the_skill", async () => {
    const call = await setup().signIn(U1);
    const { configObjectId } = await fileOf(call, await create(call, "notes"));
    for (const [name, raw] of [
      ["other", text("other")],
      ["notes", text("other")],
    ] as const) {
      const r = await save(call, configObjectId, name, raw);
      expect(r).toMatchObject({
        status: 400,
        body: { error: "invalid_request" },
      });
    }
  });

  test("text_we_could_not_serve_is_refused", async () => {
    const call = await setup(true, orgCatalog("tdd")).signIn(U1);
    await create(call, "taken");
    const cases: [string, object, number, string][] = [
      ["an org name", createBody("tdd"), 409, "name_taken"],
      ["my own name", createBody("taken"), 409, "name_taken"],
      ["a bad name", createBody("Bad_Name"), 400, "invalid_request"],
      ["a long name", createBody("x".repeat(65)), 400, "invalid_request"],
      [
        "another name in the text",
        createBody("a", text("b")),
        400,
        "invalid_request",
      ],
      ["no frontmatter", createBody("a", "just text"), 400, "invalid_request"],
      [
        "a NUL",
        createBody("a", text("a", "d", "x\u0000")),
        400,
        "invalid_request",
      ],
      [
        "a lone surrogate",
        createBody("a", text("a", "d", "\ud800")),
        400,
        "invalid_request",
      ],
      [
        "a NUL in the title",
        createBody("a", undefined, "x\u0000"),
        400,
        "invalid_request",
      ],
      ["no title", createBody("a", undefined, " "), 400, "invalid_request"],
      [
        "over 64 KiB",
        createBody("a", text("a", "d", "é".repeat(32_768))),
        413,
        "skill_too_large",
      ],
    ];
    for (const [what, body, status, error] of cases) {
      const r = await call("POST", "/v1/plugins", body);
      expect({ what, status: r.status, error: r.body.error }).toEqual({
        what,
        status,
        error,
      });
      expect(r.body.message, what).toMatch(/\S/);
    }
    expect(await mine(call)).toHaveLength(1);
  });

  test("other_kinds_keep_todays_answer", async () => {
    const call = await setup().signIn(U1);
    const skill = component("a");
    for (const body of [
      ...["command", "agent", "mcp"].map((type) => ({
        name: "A",
        components: [component("a", undefined, type)],
      })),
      { name: "A", components: [skill, skill] },
      { name: "A", components: [] },
      { ...createBody("a"), orgWide: true },
      {},
    ])
      expect(await call("POST", "/v1/plugins", body)).toEqual({
        status: 404,
        body: { error: "feature_disabled", message: TODAY },
      });
  });

  test("every_stored_edge_case_passes_the_clients_index_parser", async () => {
    const { deps, clock, signIn } = setup();
    const call = await signIn(U1);
    await create(call, "x".repeat(64));
    await create(call, "long", text("long", "é".repeat(2_000)));
    // The cap falls inside a surrogate pair.
    await create(call, "emoji", text("emoji", `a${"😀".repeat(600)}`));
    await create(call, "none", "---\nname: none\n---\nBody");
    await create(call, "quotes", text("quotes", '"q": \\ \u2028'));
    const { token } = await mintDesktopToken(
      db,
      U1,
      await seedDesktopSession(db, U1),
      ["mcp:read"],
      new Date(clock.now()),
    );
    const reply = helperRpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "skill://index.json" },
      },
      await catalogFor(deps, token),
    ).body as { result: { contents: { text: string }[] } };
    const index = JSON.parse(reply.result.contents[0]?.text ?? "");
    expect(index.skills).toHaveLength(5);
    expect(accepts.skillIndex(index)).toBe(true);
    expect(
      index.skills.find((s: { name: string }) => s.name === "emoji")
        .description,
    ).toBe(`a${"😀".repeat(511)}`);
  });

  test("archive_and_restore", async () => {
    const { signIn, publish } = setup();
    const call = await signIn(U1);
    const id = await create(call, "notes");
    const { configObjectId } = await fileOf(call, id);
    for (let i = 0; i < 2; i++)
      expect((await call("POST", `/v1/plugins/${id}/archive`, {})).status).toBe(
        200,
      );
    expect(await mine(call)).toEqual([]);
    expect((await call("GET", `/v1/plugins/${id}/config-objects`)).status).toBe(
      404,
    );
    expect((await save(call, configObjectId, "notes")).status).toBe(404);
    const second = await create(call, "notes");
    expect(await call("POST", `/v1/plugins/${id}/restore`, {})).toMatchObject({
      status: 409,
      body: { error: "name_taken" },
    });
    await call("POST", `/v1/plugins/${second}/archive`, {});
    // The owner's copy outlives a published one (M5).
    publish("notes");
    for (let i = 0; i < 2; i++)
      expect((await call("POST", `/v1/plugins/${id}/restore`, {})).status).toBe(
        200,
      );
    expect((await mine(call)).map((s) => s.id)).toEqual([id]);
  });

  test("two_restores_at_once_both_succeed", async () => {
    const call = await setup().signIn(U1);
    const id = await create(call, "notes");
    for (let i = 0; i < 5; i++) {
      await call("POST", `/v1/plugins/${id}/archive`, {});
      const both = await Promise.all(
        [1, 2].map(() => call("POST", `/v1/plugins/${id}/restore`, {})),
      );
      expect(both.map((r) => r.status)).toEqual([200, 200]);
    }
  });

  test("only_the_newest_50_archived_skills_are_kept_and_an_approved_one_stays", async () => {
    const { clock, signIn } = setup();
    const call = await signIn(U1);
    const hex = (n: number) => n.toString(16).padStart(32, "0");
    const row = (n: number) => ({
      id: `plg_${hex(n)}`,
      object_id: `cob_${hex(n)}`,
      owner_id: U1,
      name: `old-${n}`,
      title: "Old",
      // The higher the number, the older.
      archived_at: new Date(clock.now() - n * 1_000),
    });
    const rows = Array.from({ length: 52 }, (_, i) => row(i + 1));
    const theirs = { ...row(99), owner_id: U2 };
    await db.kysely
      .insertInto("app.member_skills")
      .values([...rows, theirs])
      .execute();
    const approved = `plg_${hex(52)}`;
    for (const [id, skill_id, status] of [
      [U1, approved, "approved"],
      [U2, `plg_${hex(51)}`, "denied"],
    ] as const) {
      await db.kysely
        .insertInto("app.member_skill_versions")
        .values({
          id,
          skill_id,
          markdown: "x",
          description: "",
          sha256: sha("x"),
          size: 1,
        })
        .execute();
      await db.kysely
        .insertInto("app.skill_share_requests")
        .values({
          id,
          skill_id,
          version_id: id,
          status,
          reviewed_at: new Date(clock.now()),
        })
        .execute();
    }
    const id = await create(call, "notes");
    await call("POST", `/v1/plugins/${id}/archive`, {});
    const kept = await db.kysely
      .selectFrom("app.member_skills")
      .select("id")
      .execute();
    expect(new Set(kept.map((s) => s.id))).toEqual(
      new Set([id, approved, theirs.id, ...rows.slice(0, 49).map((s) => s.id)]),
    );
  });

  test("a_restored_skill_is_in_the_index_at_once", async () => {
    const { deps, clock, signIn } = setup();
    const call = await signIn(U1);
    const id = await create(call, "notes");
    await call("POST", `/v1/plugins/${id}/archive`, {});
    const { token } = await mintDesktopToken(
      db,
      U1,
      await seedDesktopSession(db, U1),
      ["mcp:read"],
      new Date(clock.now()),
    );
    expect((await catalogFor(deps, token)).skills).toEqual([]);
    await call("POST", `/v1/plugins/${id}/restore`, {});
    const [restored] = (await catalogFor(deps, token)).skills;
    expect(restored?.name).toBe("notes");
    expect(restored?.indexed).toBeUndefined();
  });

  test("a_member_has_at_most_50_skills_and_60_writes_an_hour", async () => {
    const { clock, signIn } = setup();
    const call = await signIn(U1);
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push(await create(call, `s${i}`));
    expect(
      await call("POST", "/v1/plugins", createBody("one-more")),
    ).toMatchObject({ status: 409, body: { error: "skill_limit" } });
    await call("POST", `/v1/plugins/${ids[0]}/archive`, {});
    await create(call, "one-more");
    expect(
      await call("POST", `/v1/plugins/${ids[0]}/restore`, {}),
    ).toMatchObject({ status: 409, body: { error: "skill_limit" } });
    for (let i = 0; i < 7; i++)
      await call("POST", `/v1/plugins/${ids[1]}/archive`, {});
    const limited = await call("POST", `/v1/plugins/${ids[2]}/archive`, {});
    expect(limited).toMatchObject({
      status: 429,
      body: { error: "rate_limited" },
    });
    expect(await mine(call)).toHaveLength(49);
    // The client's Undo shows no error, so a delete that worked can always be undone.
    expect(
      (await call("POST", `/v1/plugins/${ids[1]}/restore`, {})).status,
    ).toBe(200);
    // Another member has their own allowance.
    await create(await signIn(U2), "notes");
    clock.advance(3_600_001);
    expect(
      (await call("POST", `/v1/plugins/${ids[2]}/archive`, {})).status,
    ).toBe(200);
  });

  test("another_member_gets_404_on_every_route", async () => {
    const { signIn } = setup();
    const a = await signIn(U1);
    const b = await signIn(U2);
    const id = await create(a, "notes", text("notes", "Secret plan"));
    const { configObjectId } = await fileOf(a, id);
    const version = {
      input: { rawSourceText: text("notes"), metadata: { name: "notes" } },
    };
    for (const [method, path, body] of [
      ["GET", `/v1/plugins/${id}/access`, undefined],
      ["POST", `/v1/plugins/${id}/access`, { orgWide: true, role: "viewer" }],
      ["GET", `/v1/plugins/${id}/config-objects`, undefined],
      ["POST", `/v1/plugins/${id}/archive`, {}],
      ["POST", `/v1/plugins/${id}/restore`, {}],
      ["POST", `/v1/config-objects/${configObjectId}/versions`, version],
    ] as const) {
      const theirs = await b(method, path, body);
      expect(theirs.status, path).toBe(404);
      const unknown = path.replace(
        /(plg|cob)_[a-f0-9]{32}/,
        `$1_${"0".repeat(32)}`,
      );
      expect(await b(method, unknown, body), path).toEqual(theirs);
    }
    expect((await b("GET", "/v1/plugins")).body).toEqual({ items: [] });
    expect((await b("GET", "/v1/me/library")).body).toEqual({ items: [] });
    expect(
      (await b("GET", `/v1/resolved-plugins?pluginIds=${id}`)).body,
    ).toEqual({ plugins: { [id]: { items: [] } }, failures: {} });
    expect((await fileOf(a, id)).rawSourceText).toContain("Secret plan");
  });

  test("sharing_points_to_our_page_when_there_is_a_repository", async () => {
    const skills = { repo: "o/r", commit: "0".repeat(40), path: "skills" };
    const only = "Sharing with everyone needs an administrator's approval.";
    for (const [workspaces, message] of [
      [undefined, only],
      [testWorkspacesConfig, only],
      [
        { ...testWorkspacesConfig, skills },
        `${only} Ask at ${new URL("/skills", config.publicUrl)}.`,
      ],
    ] as const) {
      const call = await setup(true, orgCatalog(), workspaces).signIn(U1);
      const id = await create(call, "notes");
      expect(
        await call("POST", `/v1/plugins/${id}/access`, {
          orgWide: true,
          role: "viewer",
        }),
      ).toEqual({ status: 409, body: { error: "approval_required", message } });
      await call("POST", `/v1/plugins/${id}/archive`, {});
    }
  });

  test("writes_are_audited_without_the_text_or_name", async () => {
    const call = await setup().signIn(U1);
    const id = await create(call, "notes", text("notes", "Secret plan"));
    const row = await lastAuditOf(db, "member_skill.create");
    expect(row).toMatchObject({
      actorSub: U1,
      targetType: "member_skill",
      targetId: id,
      result: "ok",
    });
    expect(row?.after).toEqual({
      size: text("notes", "Secret plan").length,
      sha256: sha(text("notes", "Secret plan")),
    });
    const { configObjectId } = await fileOf(call, id);
    await save(call, configObjectId, "notes");
    await call("POST", `/v1/plugins/${id}/archive`, {});
    await call("POST", `/v1/plugins/${id}/restore`, {});
    for (const op of ["save", "archive", "restore"])
      expect(await lastAuditOf(db, `member_skill.${op}`), op).toMatchObject({
        targetId: id,
        result: "ok",
      });
  });

  test("with_the_flag_off_every_route_answers_as_today", async () => {
    const id = await create(await setup().signIn(U1), "notes");
    const call = await setup(false).signIn(U1);
    expect(await call("POST", "/v1/plugins", createBody("a"))).toEqual({
      status: 404,
      body: { error: "feature_disabled", message: TODAY },
    });
    for (const [method, path] of [
      ["GET", "/v1/plugins"],
      ["GET", `/v1/plugins/${id}/access`],
      ["POST", `/v1/plugins/${id}/access`],
      ["GET", `/v1/plugins/${id}/config-objects`],
      ["POST", `/v1/plugins/${id}/archive`],
      ["POST", `/v1/plugins/${id}/restore`],
      ["POST", "/v1/config-objects/x/versions"],
    ] as const)
      expect(await call(method, path), path).toEqual({
        status: 404,
        body: { error: "not_found" },
      });
    expect((await call("GET", "/v1/me/library")).body).toEqual({ items: [] });
    expect(
      (await call("GET", `/v1/resolved-plugins?pluginIds=${id}`)).body.plugins[
        id
      ],
    ).toEqual({ items: [] });
  });
});
