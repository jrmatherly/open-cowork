import { createHash, randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import type { Config, Db } from "@open-cowork/core";
import { beforeEach, expect, test, vi } from "vitest";
import { helperRpc } from "../mcp/helper-rpc.js";
import { type ClientKind, canaryToken, mintMcpToken } from "../mcp/tokens.js";
import { seedModelKey, seedUser, U1, U2 } from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
} from "../testing/kit.js";
import { capabilityOf, type SkillCatalog, skillUrl } from "./catalog.js";
import { catalogFor, helperCaller } from "./private.js";

const digest = (s: string) =>
  `sha256:${createHash("sha256").update(s).digest("hex")}`;

const orgText = "---\nname: tdd\n---\nORG-BODY";
const ORG: SkillCatalog = {
  revision: "r1",
  pluginName: "Org skills",
  skills: [
    {
      name: "tdd",
      capability: capabilityOf("tdd"),
      url: skillUrl("tdd"),
      description: "The org's.",
      markdown: orgText,
      digest: digest(orgText),
      size: orgText.length,
      files: [],
    },
  ],
  agents: [],
  skippedAgents: [],
};

const withFlag = (config: Config, memberSkills: boolean): Config => ({
  ...config,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "i" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    exchangeClientSecret: "x",
    internalPort: 0,
    memberSkills,
  },
});

/** A query that takes any clause and never settles, as behind a lock. */
const stalled: object = new Proxy(
  {},
  {
    get: (_, key) =>
      String(key).startsWith("execute")
        ? () => new Promise(() => {})
        : () => stalled,
  },
);
const throws = (): never => {
  throw new Error("secret detail");
};

/** A database whose reads of `table` answer with `read`. */
const failing = (db: Db, table: string, read: () => object = throws): Db => ({
  ...db,
  kysely: new Proxy(db.kysely, {
    get(target, key) {
      if (key === "selectFrom")
        return (from: string) => {
          if (from.startsWith(table)) return read();
          return target.selectFrom(from as "app.users");
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }),
});

forEachServerEngine("private skills", ({ db, config }) => {
  const clock = fakeClock();
  const logs: string[] = [];
  const deps = (over: { db?: Db; on?: boolean } = {}) =>
    makeTestDeps(
      { db: over.db ?? db, config: withFlag(config, over.on ?? true) },
      {
        now: clock.now,
        log: (l) => logs.push(l),
        skills: { current: () => ORG },
      },
    );
  const token = async (userId: string, clientKind: ClientKind = "desktop") =>
    (
      await mintMcpToken(db, {
        userId,
        clientKind,
        subjectRef: clientKind === "cli" ? null : "s",
        scopes: ["mcp:read"],
        now: new Date(clock.now()),
      })
    ).token;
  const hex = () => randomUUID().replaceAll("-", "");
  /** A saved skill, `ageMs` old, with one version per text. */
  const save = async (
    ownerId: string,
    name: string,
    texts: string[],
    ageMs = 60_000,
    archived = false,
  ) => {
    const at = new Date(clock.now() - ageMs);
    const id = `plg_${hex()}`;
    const objectId = `cob_${hex()}`;
    await db.kysely
      .insertInto("app.member_skills")
      .values({
        id,
        object_id: objectId,
        owner_id: ownerId,
        name,
        title: `Title of ${name}`,
        created_at: at,
        listed_at: at,
        archived_at: archived ? at : null,
      })
      .execute();
    for (const markdown of texts)
      await db.kysely
        .insertInto("app.member_skill_versions")
        .values({
          id: randomUUID(),
          skill_id: id,
          markdown,
          description: `About ${name}`,
          sha256: digest(markdown).slice("sha256:".length),
          size: Buffer.byteLength(markdown),
          created_at: at,
        })
        .execute();
    return {
      capability: `plugin:${id}:${objectId}`,
      url: `skill://private-${id}/SKILL.md`,
    };
  };

  // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
  const rpc = (catalog: SkillCatalog, method: string, params: object): any =>
    helperRpc({ jsonrpc: "2.0", id: 1, method, params }, catalog).body;
  const indexOf = (catalog: SkillCatalog) => {
    const { result } = rpc(catalog, "resources/read", {
      uri: "skill://index.json",
    });
    const body = JSON.parse(result.contents[0].text);
    expect(accepts.skillIndex(body)).toBe(true);
    return body.skills as {
      name: string;
      url: string;
      pluginName: string;
      digest: string;
    }[];
  };
  const listed = (catalog: SkillCatalog) =>
    rpc(catalog, "resources/list", {}).result.resources as {
      uri: string;
      name: string;
    }[];
  const getSkill = (catalog: SkillCatalog, name: string): string =>
    rpc(catalog, "tools/call", { name: "get_skill", arguments: { name } })
      .result.content[0].text;

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    logs.length = 0;
  });

  test("the_owner_gets_the_org_list_and_their_own", async () => {
    const mine = await save(U1, "notes", ["old text", "new téxt\n"]);
    await save(U1, "gone", ["archived"], 60_000, true);
    const cat = await catalogFor(deps(), await token(U1));
    expect(indexOf(cat)).toEqual([
      expect.objectContaining({ name: "tdd", pluginName: "Org skills" }),
      expect.objectContaining({
        name: "notes",
        pluginName: "Title of notes",
        url: mine.url,
        capability: mine.capability,
        digest: digest("new téxt\n"),
      }),
    ]);
    expect(
      rpc(cat, "resources/read", { uri: mine.url }).result.contents[0].text,
    ).toBe("new téxt\n");
    for (const name of ["notes", "skill:notes", mine.capability])
      expect(getSkill(cat, name)).toBe("new téxt\n");
    expect(
      rpc(cat, "tools/call", {
        name: "execute_capability",
        arguments: { name: mine.capability },
      }).result.content[0].text,
    ).toBe("new téxt\n");
    // vMCP shows this list to the member's automations too, for up to 30 s.
    expect(JSON.stringify(listed(cat))).not.toMatch(/notes/);
    expect(cat.agents).toBe(ORG.agents);
  });

  test("another_member_gets_the_org_list_alone", async () => {
    const mine = await save(U1, "notes", ["secret text"]);
    const cat = await catalogFor(deps(), await token(U2));
    expect(cat).toEqual(ORG);
    expect(rpc(cat, "resources/read", { uri: mine.url }).error.code).toBe(
      -32002,
    );
    expect(getSkill(cat, mine.capability)).not.toMatch(/secret text/);
  });

  test("cli_and_workspace_tokens_see_them_and_automations_do_not", async () => {
    await save(U1, "notes", ["text"]);
    await seedModelKey(db, U1);
    const names = async (kind: ClientKind) =>
      (await catalogFor(deps(), await token(U1, kind))).skills.map(
        (s) => s.name,
      );
    expect(await names("cli")).toEqual(["tdd", "notes"]);
    expect(await names("workspace")).toEqual(["tdd", "notes"]);
    expect(await names("automation")).toEqual(["tdd"]);
  });

  test("a_bearer_that_is_no_live_member_gets_the_org_list", async () => {
    await save(U1, "notes", ["text"]);
    const expired = await token(U1);
    clock.advance(73 * 3_600_000);
    const left = await token(U2);
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U2)
      .execute();
    for (const bearer of [
      undefined,
      "ocw-probe",
      canaryToken(config.keyring, clock.now()),
      expired,
      left,
    ]) {
      expect(await helperCaller(deps(), bearer)).toBeNull();
      expect(await catalogFor(deps(), bearer)).toEqual(ORG);
    }
    expect(logs).toEqual([]);
  });

  test("a_database_error_gives_the_org_list_and_one_log_line", async () => {
    await save(U1, "notes", ["text"]);
    const bearer = await token(U1);
    for (const table of ["app.mcp_tokens", "app.member_skills"]) {
      logs.length = 0;
      expect(
        await catalogFor(deps({ db: failing(db, table) }), bearer),
      ).toEqual(ORG);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/^error: /);
      expect(logs[0]).not.toMatch(/secret detail/);
    }
  });

  test("a_stalled_database_gives_the_org_list_after_two_seconds", async () => {
    await save(U1, "notes", ["text"]);
    const bearer = await token(U1);
    for (const table of ["app.mcp_tokens", "app.member_skills"]) {
      logs.length = 0;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const answer = catalogFor(
          deps({ db: failing(db, table, () => stalled) }),
          bearer,
        );
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await answer).toEqual(ORG);
      } finally {
        vi.useRealTimers();
      }
      expect(logs).toEqual(["error: helper private skills timeout"]);
    }
  });

  test("an_org_skill_wins_a_name_and_the_copy_stays_readable", async () => {
    const mine = await save(U1, "tdd", ["MY-BODY"]);
    const cat = await catalogFor(deps(), await token(U1));
    expect(indexOf(cat).map((s) => s.url)).toEqual([skillUrl("tdd")]);
    expect(getSkill(cat, "tdd")).toBe(orgText);
    expect(getSkill(cat, "skill:tdd")).toBe(orgText);
    expect(getSkill(cat, mine.capability)).toBe("MY-BODY");
  });

  test("a_new_skill_enters_the_index_after_vmcps_view_has_expired", async () => {
    const mine = await save(U1, "notes", ["text"], 10_000);
    const bearer = await token(U1);
    const young = await catalogFor(deps(), bearer);
    expect(listed(young).map((r) => r.uri)).toContain(mine.url);
    expect(indexOf(young).map((s) => s.name)).toEqual(["tdd"]);
    expect(getSkill(young, "notes")).toBe("text");
    clock.advance(26_000);
    const later = await catalogFor(deps(), bearer);
    expect(listed(later).map((r) => r.uri)).toContain(mine.url);
    expect(indexOf(later).map((s) => s.name)).toEqual(["tdd", "notes"]);
  });

  test("with_the_flag_off_the_caller_is_known_and_the_list_is_the_orgs", async () => {
    await save(U1, "notes", ["text"]);
    const bearer = await token(U1);
    expect(await catalogFor(deps({ on: false }), bearer)).toEqual(ORG);
    expect(await helperCaller(deps({ on: false }), bearer)).toEqual({
      userId: U1,
      groups: ["cowork_users"],
      kind: "desktop",
    });
  });
});
