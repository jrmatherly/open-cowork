import { accepts } from "@open-cowork/contract";
import { beforeEach, expect, test, vi } from "vitest";
import { withMemberSkills } from "../testing/deps.js";
import { answerWhenStalled, failing } from "../testing/failing-db.js";
import { seedModelKey, seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import {
  PROVIDER_CATALOGUE,
  PROVIDER_IDS,
  seedProviders,
} from "../upstream/providers.js";
import { saveConnection, storeDepsOf } from "../upstream/store.js";
import { internalApp } from "./internal-app.js";
import { type ClientKind, mintMcpToken } from "./tokens.js";

type Result = {
  content: { type: string; text: string }[];
  structuredContent?: { text: string; connectionStatus: object };
};

forEachServerEngine("connect card", ({ db, config }) => {
  const token = async (clientKind: ClientKind, userId = U1) =>
    (
      await mintMcpToken(db, {
        userId,
        clientKind,
        subjectRef: clientKind === "desktop" ? null : "s",
        scopes: ["mcp:read"],
      })
    ).token;
  const search = async (
    args: unknown,
    bearer?: string,
    deps = makeTestDeps({ db, config }),
    app = internalApp(deps),
  ): Promise<Result> => {
    const res = await request(app, "POST", "/mcp/helper", {
      host: "internal.test:8081",
      ...(bearer !== undefined && { bearer }),
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_capabilities", arguments: args },
      },
    });
    return ((await res.json()) as { result: Result }).result;
  };
  const ask = (query: string) => ({ query, intent: "connect" });
  const linear = (userId: string, requested: string[]) =>
    saveConnection(
      storeDepsOf(makeTestDeps({ db, config })),
      userId,
      "linear",
      {
        accessToken: "a",
        accessExpiresAt: null,
        refreshToken: null,
        refreshExpiresAt: null,
        scopes: ["read"],
        account: { id: "acct", label: "Acme" },
      },
      requested,
    );

  let desktop: string;
  beforeEach(async () => {
    for (const t of [
      "app.upstream_connections",
      "app.mcp_grants",
      "app.users",
      "app.upstream_providers",
    ] as const)
      await db.kysely.deleteFrom(t).execute();
    await seedProviders(db, config);
    await seedUser(db, U1);
    await seedUser(db, U2);
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: true })
      .where("id", "in", ["github", "google", "linear", "slack", "notion"])
      .execute();
    // notion is enabled and granted to nobody; canva is granted and not enabled.
    await db.kysely
      .insertInto("app.mcp_grants")
      .values(
        ["github", "google-gmail", "linear", "slack", "canva"].map(
          (backend) => ({
            subject_type: "group" as const,
            subject: "cowork_users",
            backend,
            effect: "permit" as const,
            actions: ["call"],
            created_by: "admin",
          }),
        ),
      )
      .execute();
    desktop = await token("desktop");
  });

  test("a_service_not_connected_yet_gets_the_card_beside_todays_text", async () => {
    const today = (await search({ query: "github" })).content[0]?.text;
    const r = await search(ask("github"), desktop);
    expect(r.structuredContent).toEqual({
      text: today,
      connectionStatus: {
        schemaVersion: "1",
        connectionId: "github",
        connectionName: "GitHub",
        state: "needs_connection",
        actor: "member",
        message: "Connect your GitHub account to use its tools.",
        action: {
          type: "connect",
          label: "Connect",
          surface: "openwork_your_connections",
        },
      },
    });
    expect(
      accepts.connectionStatus(r.structuredContent?.connectionStatus),
    ).toBe(true);
    // A composite passes on only the structured object, and older clients read only the text.
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual(r.structuredContent);
  });

  test("a_service_is_found_by_its_id_as_a_whole_word", async () => {
    for (const [query, id] of [
      ["connect my github account", "github"],
      ["Please connect GitHub.", "github"],
      ["google", "google"],
      ["my Google Workspace, please", "google"],
    ] as const)
      expect(
        (await search(ask(query), desktop)).structuredContent?.connectionStatus,
        query,
      ).toMatchObject({ connectionId: id });
    // vMCP's composite step passes the arguments as a JSON string.
    expect(
      (await search(JSON.stringify(ask("github")), desktop)).structuredContent,
    ).toBeDefined();
  });

  test("a_connection_that_lacks_scopes_or_broke_asks_to_reconnect", async () => {
    await linear(U1, []);
    const card = async () =>
      (await search(ask("linear"), desktop)).structuredContent
        ?.connectionStatus;
    const reconnect = {
      connectionId: "linear",
      state: "reauth_required",
      message: "Reconnect your Linear account to use its tools.",
      action: { type: "reconnect", label: "Reconnect" },
    };
    const first = await card();
    expect(first).toMatchObject(reconnect);
    expect(accepts.connectionStatus(first)).toBe(true);
    await linear(U1, ["read", "write"]);
    expect(await card()).toBeUndefined();
    await db.kysely
      .updateTable("app.upstream_connections")
      .set({ status: "reconnect_required" })
      .execute();
    expect(await card()).toMatchObject(reconnect);
  });

  test("every_other_search_keeps_todays_answer", async () => {
    await linear(U1, ["read", "write"]);
    // A CLI token is dead without a model key.
    await seedModelKey(db, U1);
    const today = await search({});
    const cases: [string, unknown, string | undefined][] = [
      ["connected", ask("linear"), desktop],
      ["not allowed", ask("notion"), desktop],
      ["not enabled", ask("canva"), desktop],
      ["two matches", ask("github and slack"), desktop],
      ["two matches, one connected", ask("github and linear"), desktop],
      ["part of a word", ask("githubs"), desktop],
      ["part of a name", ask("workspace"), desktop],
      ["no match", ask("fax machine"), desktop],
      ["no query", { intent: "connect" }, desktop],
      ["no intent", { query: "github" }, desktop],
      ["another intent", { query: "github", intent: "search" }, desktop],
      ["template blank", { query: "github", intent: "<no value>" }, desktop],
      ["no bearer", ask("github"), undefined],
      ["dead token", ask("github"), "ocw-probe"],
      ["cli", ask("github"), await token("cli")],
      ["workspace", ask("github"), await token("workspace")],
      ["automation", ask("github"), await token("automation")],
    ];
    for (const [name, args, bearer] of cases)
      expect(await search(args, bearer), name).toEqual(today);
  });

  test("another_members_connection_changes_nothing", async () => {
    await linear(U2, ["read", "write"]);
    expect(
      (await search(ask("linear"), desktop)).structuredContent
        ?.connectionStatus,
    ).toMatchObject({ state: "needs_connection" });
  });

  test("every_service_has_its_id_in_its_name", () => {
    // Matching reads the id alone, so a name without it would never get a card.
    for (const id of PROVIDER_IDS)
      expect(
        PROVIDER_CATALOGUE[id].displayName.toLowerCase().split(/[^a-z0-9]+/),
      ).toContain(id);
  });

  test("a_connect_request_without_a_token_is_logged_with_member_skills_off", async () => {
    const logs: string[] = [];
    const deps = makeTestDeps(
      { db, config: withMemberSkills(config, false) },
      { log: (l) => logs.push(l) },
    );
    const app = internalApp(deps);
    await search({ query: "github" }, undefined, deps, app);
    expect(logs).toEqual([]);
    await search(ask("github"), undefined, deps, app);
    await search(ask("github"), undefined, deps, app);
    expect(logs).toEqual([
      expect.stringMatching(/^warn: helper called without a member token/),
    ]);
  });

  test("a_quick_answer_leaves_no_timeout_behind", async () => {
    const logs: string[] = [];
    const deps = makeTestDeps({ db, config }, { log: (l) => logs.push(l) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const r = await search(ask("github"), desktop, deps);
      expect(r.structuredContent).toBeDefined();
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    expect(logs).toEqual([]);
  });

  test("a_failed_lookup_gives_todays_answer_and_is_logged", async () => {
    const logs: string[] = [];
    const deps = makeTestDeps(
      { db: failing(db, "app.upstream_providers"), config },
      { log: (l) => logs.push(l) },
    );
    expect(await search(ask("github"), desktop, deps)).toEqual(
      await search({}),
    );
    expect(logs).toEqual(["error: helper connect card Error"]);
  });

  test("a_stalled_database_gives_todays_answer_after_two_seconds", async () => {
    const today = await search({});
    const card = "error: helper connect card timeout";
    // With members' skills on, both lookups stall on the token and must share the two seconds.
    // Off in the second case: a healthy skills lookup would race the clock's jump.
    for (const [table, skillsOn, expected] of [
      ["app.mcp_tokens", true, ["error: helper private skills timeout", card]],
      ["app.upstream_providers", false, [card]],
    ] as const) {
      const logs: string[] = [];
      const answer = await answerWhenStalled(db, table, (broken) =>
        search(
          ask("github"),
          desktop,
          makeTestDeps(
            { db: broken, config: withMemberSkills(config, skillsOn) },
            { log: (l) => logs.push(l) },
          ),
        ),
      );
      expect(answer, table).toEqual(today);
      expect(logs).toEqual(expected);
    }
  });
});
