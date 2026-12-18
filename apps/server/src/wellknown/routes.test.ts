import { Script } from "node:vm";
import {
  type Config,
  type Db,
  openDatabase,
  publish,
  saveDraft,
  sql,
  type Tx,
  withTx,
} from "@open-cowork/core";
import { beforeAll, beforeEach, expect, type TestContext, test } from "vitest";
import { toErrorBody } from "../http/errors.js";
import { introspectionResponse } from "../mcp/introspect-route.js";
import { MCP_TOOLS_URL, revokeCliTokens } from "../mcp/tokens.js";
import { UpstreamUnavailable } from "../models/errors.js";
import { setDefaultBudget } from "../models/plans.js";
import { buildModels } from "../models/wiring.js";
import { agentObjectId, type SkillCatalog } from "../skills/catalog.js";
import {
  ADMIN,
  lastAuditOf,
  PUBLIC,
  seedUser,
  U1,
  U2,
  U3,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { fakeBilling, fakeCpa } from "../testing/models.js";
import { KEY_FILE } from "./cli-page.js";
import { wellknownRoutes } from "./routes.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();
const HOUR = 3_600_000;
const CONFIG = "/api/opencode/config";
const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};

/** Waits (bounded) until at least `n` sessions of this database wait on a lock; false if they never do. */
async function lockWaits(db: Db, n: number): Promise<boolean> {
  for (let i = 0; i < 300; i++) {
    const r = await sql<{ n: number }>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`.execute(
      db.kysely,
    );
    if ((r.rows[0]?.n ?? 0) >= n) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

/** A transaction on `db` that runs `fn`, then stays open until `release()`. */
function heldTx(db: Db, fn: (t: Tx) => Promise<unknown>) {
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  let ready = () => {};
  const started = new Promise<void>((r) => {
    ready = r;
  });
  const done = withTx(db, async (t) => {
    await fn(t);
    ready();
    await held;
  });
  return { started, release, done };
}

const withMcp = (config: Config): Config => ({
  ...config,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "intro-secret" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    internalPort: 8081,
  },
});

forEachServerEngine(
  "OpenCode well-known origin and remote config",
  ({ db, config, deps, app, idp, clock }) => {
    let cookie = "";
    let key = "";
    let cpa = fakeCpa();
    const models = () => {
      if (deps.models === undefined) throw new Error("no models");
      return deps.models;
    };
    const fetchConfig = (bearer = key) =>
      request(app, "GET", CONFIG, { bearer });
    const cliTokens = () =>
      db.kysely
        .selectFrom("app.mcp_tokens")
        .selectAll()
        .where("client_kind", "=", "cli")
        .execute();
    const publishConfig = (cfg: object) =>
      withTx(db, async (t) => {
        const { version } = await saveDraft(t, config.org.id, cfg, U1);
        await publish(t, config.org.id, version, U1);
        return version;
      });
    const baseURL = "https://cowork.test/llm/v1";
    const reveal = (init: Parameters<typeof request>[3] = {}) =>
      request(app, "POST", "/cli/reveal", { cookie, body: {}, ...init });

    beforeAll(async () => {
      cookie =
        (await runLogin(app, idp, { host: PUBLIC, sub: U1 })).cookie ?? "";
      await seedUser(db, U3);
    });

    beforeEach(async () => {
      for (const t of [
        "app.mcp_tokens",
        "app.llm_keys",
        "app.budgets",
        "app.org_config_versions",
      ] as const)
        await db.kysely.deleteFrom(t).execute();
      deps.config = withMcp(config);
      deps.log = () => {};
      deps.skills = undefined;
      cpa = fakeCpa();
      const billing = fakeBilling();
      billing.prices = cpa.models.map((model_id) => ({
        model_id,
        input_per_1m: 1,
        output_per_1m: 2,
        source: "reference",
        in_models: true,
      }));
      deps.models = buildModels(deps, { cpa, billing });
      await setDefaultBudget({ ...deps, models: models() }, DEF, {
        kind: "system",
      });
      await models().keys.ensureKey(U3);
      key = (await models().keys.getActiveKeyPlaintext(U3)) ?? "";
    });

    test("well-known body is exact", async () => {
      const res = await request(app, "GET", "/.well-known/opencode");
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("max-age=300");
      expect(await json(res)).toEqual({
        auth: {
          command: [
            "sh",
            "-c",
            // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template.
            'cat "${XDG_CONFIG_HOME:-$HOME/.config}/open-cowork/key"',
          ],
          env: "TOKEN",
        },
        remote_config: {
          url: "https://cowork.test/api/opencode/config",
          headers: { authorization: "Bearer {env:TOKEN}" },
        },
      });
    });

    test("well-known is 404 on admin host", async () => {
      for (const path of [
        "/.well-known/opencode",
        CONFIG,
        "/cli",
        "/cli/reveal.js",
      ]) {
        const res = await request(app, "GET", path, { host: ADMIN });
        expect(res.status).toBe(404);
        expect(await json(res)).toEqual({ error: "not_found" });
      }
    });

    test("remote config returns published json with {env:TOKEN} and an mcp.tools entry", async () => {
      await publishConfig({ small_model: "ocw-llms/claude-haiku-5-5" });
      const body = await json(await fetchConfig());
      expect(body.small_model).toBe("ocw-llms/claude-haiku-5-5");
      expect(body.provider["ocw-llms"].options.apiKey).toBe("{env:TOKEN}");
      expect(body.mcp.tools).toEqual({
        type: "remote",
        enabled: true,
        url: MCP_TOOLS_URL(config.publicUrl),
        headers: {
          Authorization: expect.stringMatching(
            /^Bearer ocw_m_[A-Za-z0-9_-]{43}$/,
          ),
        },
        oauth: false,
      });
    });

    test("GET /api/opencode/config serves the org agents", async () => {
      const catalog: SkillCatalog = {
        revision: "r1",
        pluginName: "Org skills",
        skills: [],
        agents: [
          {
            name: "code-review",
            configObjectId: agentObjectId("code-review"),
            description: "d",
            instructions: "i",
            mode: "all",
          },
        ],
        skippedAgents: [],
      };
      deps.skills = { current: () => catalog };
      const body = await json(await fetchConfig());
      expect(body.agent["code-review"]).toEqual({
        description: "d",
        mode: "all",
        prompt: "i",
      });
      // M10: the CLI keeps OpenCode's cross-session tools.
      expect(JSON.stringify(body)).not.toContain("cross-session");
    });

    test("without a catalogue the body has no agent key", async () => {
      const before = await json(await fetchConfig());
      expect(before).not.toHaveProperty("agent");
      deps.skills = {
        current: () => ({
          revision: "r1",
          pluginName: "Org skills",
          skills: [],
          agents: [],
          skippedAgents: [],
        }),
      };
      const empty = await json(await fetchConfig());
      // The cli token differs per call; everything else matches.
      delete before.mcp.tools.headers;
      delete empty.mcp.tools.headers;
      expect(empty).toEqual(before);
    });

    test("remote config mints an opencode-cli token that introspects active", async () => {
      const body = await json(await fetchConfig());
      const token = body.mcp.tools.headers.Authorization.slice(
        "Bearer ".length,
      );
      const r = await introspectionResponse(
        db,
        deps.config,
        token,
        new Date(clock.now()),
      );
      expect(r).toMatchObject({
        active: true,
        sub: U3,
        client_id: "opencode-cli",
      });
    });

    test("rotating or revoking the model key ends the cli tokens minted with it", async () => {
      const keys = deps.models?.keys;
      if (keys === undefined) throw new Error("models not wired");
      const cliToken = async () =>
        (await json(await fetchConfig())).mcp.tools.headers.Authorization.slice(
          "Bearer ".length,
        );
      const active = async (token: string) =>
        (
          await introspectionResponse(
            db,
            deps.config,
            token,
            new Date(clock.now()),
          )
        ).active;
      const first = await cliToken();
      await keys.rotate(U3, { kind: "user", userId: U1, isAdmin: true });
      expect(await active(first), "ended in the rotate's own commit").toBe(
        false,
      );
      const rotated = await keys.getActiveKeyPlaintext(U3);
      const body = await json(await fetchConfig(rotated ?? ""));
      const second = body.mcp.tools.headers.Authorization.slice(
        "Bearer ".length,
      );
      expect(await active(second)).toBe(true);
      await keys.revoke(U3, { kind: "system" });
      expect(await active(second), "ended in the revoke's own commit").toBe(
        false,
      );
    });

    test("a cli token stops working once its owner has no active model key, even with no event", async () => {
      const token = (
        await json(await fetchConfig())
      ).mcp.tools.headers.Authorization.slice("Bearer ".length);
      await db.kysely
        .updateTable("app.llm_keys")
        .set({ status: "revoked", revoked_at: new Date(clock.now()) })
        .where("user_id", "=", U3)
        .execute();
      expect(
        (
          await introspectionResponse(
            db,
            deps.config,
            token,
            new Date(clock.now()),
          )
        ).active,
      ).toBe(false);
    });

    test("a key revoked while the config is being built gets 401 and keeps no cli token", async () => {
      cpa.hang = true;
      const slow = wellknownRoutes(deps, { budgetMs: 200 });
      slow.onError((e, c) => {
        const [status, body] = toErrorBody(e);
        return c.json(body, status);
      });
      const pending = request(slow, "GET", CONFIG, { bearer: key });
      // Past the key check, inside the catalog wait.
      await new Promise((r) => setTimeout(r, 50));
      await db.kysely
        .updateTable("app.llm_keys")
        .set({ status: "revoked", revoked_at: new Date(clock.now()) })
        .where("user_id", "=", U3)
        .execute();
      expect((await pending).status).toBe(401);
      expect(await cliTokens()).toEqual([]);
    });

    // Lock tests need separate connections: PGlite has one (database.md).
    const secondPool = async (ctx: TestContext): Promise<Db> => {
      if (db.engine !== "postgres") ctx.skip();
      return openDatabase({ url: config.databaseUrl });
    };

    test("a key revoke committing while the config request waits on the key gets 401 and mints nothing", async (ctx) => {
      const b = await secondPool(ctx);
      const now = new Date(clock.now());
      // What rotate and revoke do in their transaction: end the key, then its cli tokens.
      const revoke = heldTx(b, async (t) => {
        await t
          .updateTable("app.llm_keys")
          .set({ status: "revoked", revoked_at: now })
          .where("user_id", "=", U3)
          .execute();
        await revokeCliTokens(t, U3, now);
      });
      try {
        await revoke.started;
        const pending = fetchConfig();
        const waited = await lockWaits(b, 1);
        revoke.release();
        await revoke.done;
        expect((await pending).status).toBe(401);
        expect(waited, "the request waited on the key row").toBe(true);
        expect(await cliTokens()).toEqual([]);
      } finally {
        revoke.release();
        await revoke.done.catch(() => {});
        await b.close();
      }
    });

    test("a key revoke that waits on a config request ends the token that request minted", async (ctx) => {
      const b = await secondPool(ctx);
      const c = await openDatabase({ url: config.databaseUrl });
      const now = new Date(clock.now());
      // Stalls the request's mint after it has read the key.
      const stall = heldTx(b, (t) =>
        sql`lock table app.mcp_tokens in share mode`.execute(t),
      );
      let revoke: Promise<unknown> = Promise.resolve();
      try {
        await stall.started;
        const pending = fetchConfig();
        expect(await lockWaits(b, 1), "the mint waits on the stall").toBe(true);
        revoke = withTx(c, async (t) => {
          await t
            .updateTable("app.llm_keys")
            .set({ status: "revoked", revoked_at: now })
            .where("user_id", "=", U3)
            .execute();
          await revokeCliTokens(t, U3, now);
        });
        expect(await lockWaits(b, 2), "the revoke waits on the request").toBe(
          true,
        );
        stall.release();
        const res = await pending;
        await revoke;
        expect(res.status).toBe(200);
        const rows = await cliTokens();
        expect(rows).toHaveLength(1);
        expect(rows[0]?.revoked_at).not.toBeNull();
      } finally {
        stall.release();
        await stall.done.catch(() => {});
        await revoke.catch(() => {});
        await b.close();
        await c.close();
      }
    });

    test("two remote-config fetches leave both cli tokens active for 72 h", async () => {
      const tokens: string[] = [];
      for (let i = 0; i < 2; i++) {
        const body = await json(await fetchConfig());
        tokens.push(
          body.mcp.tools.headers.Authorization.slice("Bearer ".length),
        );
      }
      expect(new Set(tokens).size).toBe(2);
      const later = new Date(clock.now() + 71 * HOUR);
      for (const t of tokens) {
        expect(
          await introspectionResponse(db, deps.config, t, later),
        ).toMatchObject({
          active: true,
        });
      }
      const rows = await cliTokens();
      expect(rows).toHaveLength(2);
      for (const r of rows) expect(r.revoked_at).toBeNull();
    });

    test("remote config never sets ETag and is no-store", async () => {
      const res = await fetchConfig();
      expect(res.status).toBe(200);
      expect(res.headers.get("etag")).toBeNull();
      expect(res.headers.get("cache-control")).toBe("no-store");
    });

    test("remote config rejects a revoked key", async () => {
      await models().keys.revoke(U3, {
        kind: "user",
        userId: U2,
        isAdmin: true,
      });
      for (const bearer of [key, "nonsense", `ocw_k_${"a".repeat(43)}`]) {
        const res = await fetchConfig(bearer);
        expect(res.status).toBe(401);
        expect(await json(res)).toEqual({ error: "invalid_token" });
      }
      expect((await request(app, "GET", CONFIG)).status).toBe(401);
      expect(await cliTokens()).toEqual([]);
    });

    test("remote config rejects a key whose owner left cowork_users", async () => {
      await db.kysely
        .deleteFrom("app.user_groups")
        .where("user_id", "=", U3)
        .execute();
      try {
        const res = await fetchConfig();
        expect(res.status).toBe(401);
        expect(await json(res)).toEqual({ error: "invalid_token" });
        expect(await cliTokens()).toEqual([]);
      } finally {
        await db.kysely
          .insertInto("app.user_groups")
          .values({ user_id: U3, group_name: "cowork_users" })
          .execute();
      }
    });

    test("remote config with no published version is {provider:{ocw-llms…}, enabled_providers, mcp:{tools:…}}", async () => {
      expect(await json(await fetchConfig())).toEqual({
        enabled_providers: ["ocw-llms"],
        provider: {
          "ocw-llms": {
            npm: "@ai-sdk/openai-compatible",
            name: "Open CoWork",
            options: { baseURL, apiKey: "{env:TOKEN}" },
            models: { "claude-haiku-5-5": {}, "claude-sonnet-5-5": {} },
          },
        },
        mcp: {
          tools: {
            type: "remote",
            enabled: true,
            url: "https://cowork.test/mcp/agent/connections/tools",
            headers: { Authorization: expect.stringMatching(/^Bearer ocw_m_/) },
            oauth: false,
          },
        },
      });
    });

    test("remote config keeps a published ocw-llms model list and adds the public baseURL", async () => {
      await publishConfig({
        provider: {
          "ocw-llms": { name: "Org models", models: { m9: { name: "Nine" } } },
        },
      });
      const p = (await json(await fetchConfig())).provider["ocw-llms"];
      expect(p.name).toBe("Org models");
      expect(p.models.m9).toEqual({ name: "Nine" });
      expect(p.npm).toBe("@ai-sdk/openai-compatible");
      expect(p.options).toEqual({ baseURL, apiKey: "{env:TOKEN}" });
    });

    test("remote config with no published version lists the offered models", async () => {
      const p = (await json(await fetchConfig())).provider["ocw-llms"];
      expect(Object.keys(p.models).sort()).toEqual([...cpa.models].sort());
    });

    test("remote config omits models when the catalog is unavailable", async () => {
      cpa.fail = new UpstreamUnavailable();
      const res = await fetchConfig();
      expect(res.status).toBe(200);
      const p = (await json(res)).provider["ocw-llms"];
      expect(p.models).toBeUndefined();
      expect(p.options.apiKey).toBe("{env:TOKEN}");
    });

    test("remote config without config.mcp has no mcp.tools and mints nothing", async () => {
      deps.config = config;
      const body = await json(await fetchConfig());
      expect(body.mcp).toBeUndefined();
      expect(await cliTokens()).toEqual([]);
    });

    test("remote config serves the base layer and logs once when the published row no longer validates", async () => {
      const lines: string[] = [];
      deps.log = (l) => lines.push(l);
      const version = await publishConfig({
        model: "ocw-llms/m1",
        plugin: ["evil"],
      });
      for (let i = 0; i < 2; i++) {
        const body = await json(await fetchConfig());
        expect(body.model).toBeUndefined();
        expect(body.plugin).toBeUndefined();
        expect(body.mcp.tools).toBeDefined();
      }
      const warned = lines.filter((l) => l.includes("org_config"));
      expect(warned).toEqual([`org_config_invalid version=${version}`]);
    });

    test("cli page signed out redirects to sign-in with next=/cli", async () => {
      const res = await request(app, "GET", "/cli");
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/auth/sign-in?next=%2Fcli");
    });

    test("cli page asks for OpenCode 2.x and sets OPENCODE_DB before the login line", async () => {
      const page = await (await request(app, "GET", "/cli", { cookie })).text();
      expect(page).toContain(
        "tested with OpenCode 2.6.4 and needs OpenCode 2.x",
      );
      expect(page).not.toMatch(/OpenCode 1\.|1\.19/);
      expect(page).toContain("https://opencode.ai/install");
      expect(page).toContain("then open a new terminal window");
      expect(page).toContain("opencode service restart");
      expect(page.indexOf("OPENCODE_DB")).toBeGreaterThan(-1);
      expect(page.indexOf("OPENCODE_DB")).toBeLessThan(
        page.indexOf("opencode auth login"),
      );
    });

    test("cli page has no inline script and loads /cli/reveal.js", async () => {
      const res = await request(app, "GET", "/cli", { cookie });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const page = await res.text();
      expect(page).toContain('<script src="/cli/reveal.js" defer></script>');
      expect(page).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
      expect(page).not.toMatch(/\son[a-z]+\s*=/i);
      expect(page).toContain('id="reveal"');
      expect(page).toContain('<code id="key"></code>');
      expect(page).toContain("opencode auth login https://cowork.test");
      // umask makes a new key file owner-only from the start; chmod fixes an existing one.
      expect(page).toContain("(umask 077 &amp;&amp; mkdir -p");
      expect(page).toContain(`chmod 600 "${KEY_FILE}")`);
      expect(page).toContain("opencode models");
      expect(page).toContain("<code>xclip -o</code>");
    });

    test("cli reveal with the public origin returns the key, no-store, and audits prefix only", async () => {
      const res = await reveal();
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const { key: revealed } = await json(res);
      expect(revealed).toBe(await models().keys.getActiveKeyPlaintext(U1));
      const row = await lastAuditOf(db, "model_key.revealed");
      expect(row).toMatchObject({
        actorSub: U1,
        targetType: "llm_key",
        after: { prefix: revealed.slice(0, 10) },
        result: "ok",
      });
      expect(JSON.stringify(row)).not.toContain(revealed);
    });

    test("cli reveal before a default budget is 503 budget_not_configured", async () => {
      await db.kysely.deleteFrom("app.budgets").execute();
      const res = await reveal();
      expect(res.status).toBe(503);
      expect(await json(res)).toEqual({ error: "budget_not_configured" });
    });

    test("cli reveal times out after its budget (6 s in production) with 503 upstream_unavailable", async () => {
      cpa.hang = true;
      const quick = wellknownRoutes(deps, { budgetMs: 50 });
      quick.onError((e, c) => {
        const [status, body] = toErrorBody(e);
        return c.json(body, status);
      });
      const started = Date.now();
      const res = await request(quick, "POST", "/cli/reveal", {
        cookie,
        body: {},
      });
      expect(res.status).toBe(503);
      expect(await json(res)).toEqual({ error: "upstream_unavailable" });
      expect(Date.now() - started).toBeLessThan(2_000);
      // Let the hung push give up before the next test clears its row.
      await new Promise((r) => setTimeout(r, 400));
    });

    test("cli reveal from another origin is 403 bad_origin", async () => {
      const res = await reveal({ headers: { origin: "https://evil.test" } });
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ error: "bad_origin" });
    });

    test("cli reveal without a session is 401", async () => {
      const res = await reveal({ cookie: undefined });
      expect(res.status).toBe(401);
    });

    test("cli reveal.js shows the key or a message, as text only", async () => {
      const js = await request(app, "GET", "/cli/reveal.js");
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(js.headers.get("cache-control")).toBe("no-cache");
      const script = new Script(await js.text());
      /** Runs the served script against `answer`, clicks Reveal, and returns what `#key` shows. */
      const shown = async (answer: () => Promise<Response>) => {
        let onClick: (() => Promise<void>) | undefined;
        const key = {
          textContent: "",
          set innerHTML(_: string) {
            throw new Error("innerHTML set");
          },
        };
        const reveal = {
          addEventListener: (type: string, fn: () => Promise<void>) => {
            if (type === "click") onClick = fn;
          },
        };
        const document = {
          getElementById: (id: string) =>
            ({ key, reveal })[id as "key" | "reveal"],
        };
        script.runInNewContext({ document, fetch: answer });
        await onClick?.();
        return key.textContent;
      };
      const reply = (status: number, body: unknown) => async () =>
        new Response(JSON.stringify(body), { status });
      const FAILED = "The key could not be shown. Try again.";
      expect(await shown(reply(200, { key: "ocw_k_abc" }))).toBe("ocw_k_abc");
      expect(await shown(reply(200, { key: 7 }))).toBe(FAILED);
      expect(await shown(reply(401, {}))).toContain("Sign in again");
      expect(
        await shown(reply(409, { error: "budget_not_configured" })),
      ).toContain("Models are not turned on yet");
      expect(
        await shown(reply(409, { error: "models_not_configured" })),
      ).toContain("Models are not turned on yet");
      expect(await shown(reply(500, { error: "internal" }))).toBe(FAILED);
      expect(
        await shown(async () => {
          throw new TypeError("network");
        }),
      ).toBe(FAILED);
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: "alice",
        groups: ["cowork_users"],
      },
    ],
  },
);
