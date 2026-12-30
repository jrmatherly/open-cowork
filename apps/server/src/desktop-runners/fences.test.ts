import { mintToken } from "@open-cowork/core";
import type { Hono } from "hono";
import { beforeAll, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { COWORK_FILES_AUDIENCE } from "../direct/files-backend.js";
import { internalApp } from "../mcp/internal-app.js";
import {
  type ClientKind,
  canaryToken,
  mintAppHostToken,
  mintCliToken,
  mintDesktopToken,
  mintMcpToken,
} from "../mcp/tokens.js";
import { MEMBER_TOOLS_AUDIENCE } from "../member-tools/mcp.js";
import { REMOTE_SESSION_AUDIENCE } from "../remote-sessions/mcp.js";
import { helperCaller } from "../skills/private.js";
import { fakeRunner, inventory } from "../testing/fake-runner.js";
import { fullFeatureApp } from "../testing/full-app.js";
import {
  ADMIN,
  createDesktopSessionRow,
  insertGrant,
  PUBLIC,
  sessionRow,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { WORKSPACE_ROUTES } from "../workspaces/api-routes.js";
import { slugFor } from "../workspaces/render.js";

/** Every route that takes a runner token, and the only ones. */
const RUNNER_ROUTES = [
  "GET /v1/automation-runner/work",
  "GET /v1/automation-runners/events",
  "PUT /v1/automation-runner/inventory",
  "PUT /v1/session-runners/sessions",
  "POST /v1/remote-session-commands/:id/claim",
  "POST /v1/remote-session-commands/:id/complete",
  "POST /v1/remote-session-commands/:id/session",
  "GET /v1/remote-session-requests/pending",
  "POST /v1/remote-session-requests/:id/claim",
  "POST /v1/remote-session-requests/:id/complete",
];
/** The same for a member's computers. With a switch off they answer 404, so a computer pauses and keeps its token. */
const COMPUTER_ROUTES = [
  "PUT /v1/computer-runners/access",
  "GET /v1/computer-runners/access",
  "GET /v1/computer-sources/computers",
  "POST /v1/computer-sources/computers/:id/commands",
  "GET /v1/computer-sources/commands/:id",
  "GET /v1/computer-runners/commands",
  "POST /v1/computer-commands/:id/claim",
  "POST /v1/computer-commands/:id/complete",
];
/** The same for a computer's automations; 404 with their switch off (desktop-automations/routes.test.ts). */
const RUN_ROUTES = [
  "POST /v1/automation-runs/:id/claim",
  "POST /v1/automation-runs/:id/heartbeat",
  "POST /v1/automation-runs/:id/events",
  "POST /v1/automation-runs/:id/complete",
];
const TOKEN_ROUTES = [...RUNNER_ROUTES, ...COMPUTER_ROUTES, ...RUN_ROUTES];
/** Where vMCP asks about a token. */
const CLUSTER = "open-cowork.open-cowork.svc.cluster.local:8080";

/** These answer 200 whoever calls, so each is asked for something only a member gets. */
const TOOL_CALLS: Record<string, { name: string; arguments: object }> = {
  "/mcp/helper": { name: "list_skills", arguments: {} },
  "/mcp/cowork-files": {
    name: "gmail_draft_with_drive_files",
    arguments: {
      fileIds: ["1".repeat(33)],
      to: "a@x.test",
      subject: "s",
      body: "b",
    },
  },
  "/mcp/member-tools": { name: "notify", arguments: {} },
  "/mcp/remote-session": { name: "status", arguments: {} },
};

const routesOf = (app: Hono<AppEnv>) => [
  ...new Set(
    app.routes.flatMap((r) =>
      (r.method === "ALL" ? ["GET", "POST"] : [r.method]).map(
        (method) => `${method} ${r.path}`,
      ),
    ),
  ),
];
const split = (route: string) => route.split(" ") as [string, string];
const fill = (path: string) =>
  path
    // One that exists, or the route answers 404 before it looks at the token.
    .replace("/connections/:backend", "/connections/linear")
    .replace("/remote-sessions/:action", "/remote-sessions/read")
    .replace(/:\w+(\{[^}]*\})?/g, "x")
    .replace(/\*$/, "x");
const originOf = (host: string) => ({ origin: `https://${host}` });

forEachServerEngine(
  "runner token fences",
  (ctx) => {
    const { db, clock } = ctx;
    let app: Hono<AppEnv>;
    let internal: Hono<AppEnv>;
    let deps: ServerDeps;
    let bearer: string;
    let desktop: string;
    let cookie: string;
    let runner: ReturnType<typeof fakeRunner>;

    beforeAll(async () => {
      const full = await fullFeatureApp(ctx);
      ({ app, deps, bearer } = full);
      cookie = await full.login(PUBLIC, U1);
      internal = internalApp(deps);
      runner = fakeRunner(app, bearer);
      await runner.mint();
      const { id } = await sessionRow(db, bearer);
      desktop = (await mintDesktopToken(db, U1, id, ["mcp:read"])).token;
    });

    const works = async () =>
      (await runner.call("GET", "/v1/automation-runner/work")).status;
    /** What the caller got. A 401's code only says what was wrong with the token, and a redirect's query is random. */
    const answerOf = async (r: Response) => {
      const body = await r.text();
      if (r.status === 401) return "401";
      const to = r.headers.get("location")?.split("?")[0];
      return `${r.status} ${to === undefined ? body : `to ${to}`}`;
    };

    test("a_runner_token_is_refused_on_every_other_route", async () => {
      const registered = routesOf(app);
      expect(TOKEN_ROUTES.filter((r) => !registered.includes(r))).toEqual([]);
      const different: string[] = [];
      let refused = 0;
      for (const route of registered) {
        if (TOKEN_ROUTES.includes(route)) continue;
        const [method, path] = split(route);
        for (const host of [PUBLIC, ADMIN, CLUSTER]) {
          // Under the tightest rate limit, and the whole sweep within the token's hour.
          clock.advance(2_100);
          const ask = async (token?: string) =>
            answerOf(
              await request(app, method, fill(path), {
                host,
                bearer: token,
                // As a browser sends it, with the bearer too.
                headers: originOf(host),
              }),
            );
          const none = await ask();
          const as = await ask(runner.token);
          if (none === "401") refused++;
          // Without a bearer it is the browser's sign-out, which needs nobody signed in.
          const signOut =
            route === "POST /api/auth/sign-out" && as.startsWith("404 ");
          if (as !== none && as !== "401" && !signOut)
            different.push(`${route} on ${host}: ${as}`);
        }
      }
      expect(different).toEqual([]);
      expect(refused).toBeGreaterThan(100);
      expect(await works()).toBe(200);
    });

    test("a_runner_token_is_refused_on_the_owners_workspace_host", async () => {
      const slug = slugFor(U1);
      await db.kysely
        .insertInto("app.workspaces")
        .values({
          user_id: U1,
          slug,
          sandbox_name: `ws-${slug}`,
          mode: "running",
        })
        .execute();
      const host = `ws-${slug}.test`;
      const owner = await createDesktopSessionRow(db, U1, "workspace");
      const different: string[] = [];
      let checked = 0;
      for (const { method, path } of WORKSPACE_ROUTES) {
        clock.advance(2_100);
        const ask = async (token?: string) =>
          answerOf(
            await request(app, method, `/api/den${fill(path)}`, {
              host,
              bearer: token,
              headers: originOf(host),
            }),
          );
        const none = await ask();
        const as = await ask(runner.token);
        if (as !== none && as !== "401")
          different.push(`${method} ${path}: ${as}`);
        // The page's own session gets past the check that refuses the others.
        if (none === "401" && (await ask(owner)) !== "401") checked++;
      }
      expect(different).toEqual([]);
      expect(checked).toBeGreaterThan(40);
      expect(await works()).toBe(200);
    });

    test("a_runner_token_is_refused_on_every_internal_route", async () => {
      const ask = async (route: string, token?: string) => {
        const [method, path] = split(route);
        const params = TOOL_CALLS[path];
        return answerOf(
          await request(internal, method, path, {
            host: "internal:8081",
            bearer: token,
            ...(method === "POST" &&
              params !== undefined && {
                body: { jsonrpc: "2.0", id: 1, method: "tools/call", params },
              }),
          }),
        );
      };
      const posts: string[] = [];
      for (const route of routesOf(internal)) {
        if (route.startsWith("POST /mcp/")) posts.push(split(route)[1]);
        expect(await ask(route, runner.token), route).toBe(await ask(route));
      }
      expect(posts.sort()).toEqual(Object.keys(TOOL_CALLS).sort());
      // The calls above do reach the check: the member's own token gets another answer.
      for (const path of posts.filter((p) => p !== "/mcp/helper"))
        expect(await ask(`POST ${path}`, desktop), path).not.toBe(
          await ask(`POST ${path}`),
        );
      // The helper answers everyone; what it adds for a member hangs on this.
      expect(await helperCaller(deps, runner.token)).toBeNull();
      expect(await helperCaller(deps, desktop)).toMatchObject({ userId: U1 });
      expect(await works()).toBe(200);
    });

    test("a_runner_token_is_not_exchanged_or_introspected_as_active", async () => {
      const basic = (secret: string) => ({
        authorization: `Basic ${Buffer.from(`vmcp-tools:${secret}`).toString("base64")}`,
      });
      const exchange = (token: string, audience: string) =>
        request(internal, "POST", "/oauth/token", {
          host: "internal:8081",
          headers: basic("exchange-secret"),
          form: {
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: token,
            subject_token_type: "access_token",
            audience,
          },
        });
      // The helper's audience is left out: it gives back any string, and the helper itself refuses.
      const ours = [
        REMOTE_SESSION_AUDIENCE,
        COWORK_FILES_AUDIENCE,
        MEMBER_TOOLS_AUDIENCE,
      ];
      // The token is checked first, so a member's own gets as far as the unknown service.
      const none = "urn:open-cowork:upstream:none";
      expect(await answerOf(await exchange(desktop, none))).toBe(
        '400 {"error":"invalid_target"}',
      );
      for (const audience of [...ours, none]) {
        const r = await exchange(runner.token, audience);
        expect(await answerOf(r), audience).toBe(
          '400 {"error":"invalid_grant"}',
        );
      }
      for (const audience of ours)
        expect((await exchange(desktop, audience)).status, audience).toBe(200);
      const active = async (token: string) => {
        const r = await request(app, "POST", "/oauth/introspect", {
          host: CLUSTER,
          headers: basic("intro-secret"),
          form: { token },
        });
        expect(r.status).toBe(200);
        return ((await r.json()) as { active: boolean }).active;
      };
      expect(await active(runner.token)).toBe(false);
      expect(await active(desktop)).toBe(true);
      expect(await works()).toBe(200);
    });

    test("no_other_token_opens_a_runner_route", async () => {
      const { id: session, expires_at } = await sessionRow(db, bearer);
      const mcp = async (clientKind: ClientKind, subjectRef: string) =>
        (
          await mintMcpToken(db, {
            userId: U1,
            clientKind,
            subjectRef,
            scopes: ["mcp:read"],
          })
        ).token;
      const key = mintToken("key");
      await db.kysely
        .insertInto("app.llm_keys")
        .values({
          user_id: U1,
          prefix: key.token.slice(0, 10),
          sha256: key.sha256,
          ciphertext: Buffer.alloc(16),
          nonce: Buffer.alloc(12),
          key_id: "k1",
        })
        .execute();
      // An artifact and an app-host token are live here, though introspection says no until their policy is published.
      const ofKind = {
        desktop,
        cli: (await mintCliToken(db, U1)).token,
        workspace: await mcp("workspace", U1),
        automation: await mcp("automation", "a"),
        artifact: await mcp("artifact", "a"),
        "app-host": (await mintAppHostToken(db, U1, session, expires_at)).token,
      } satisfies Record<ClientKind, string>;
      const tokens = {
        ...ofKind,
        "desktop session": bearer,
        "workspace session": await createDesktopSessionRow(db, U1, "workspace"),
        "handoff grant": await insertGrant(db, U1),
        "model key": key.token,
        "skill canary": canaryToken(deps.config.keyring, clock.now()),
      };
      const opened: string[] = [];
      const callers = [
        ...Object.entries(tokens).map(([kind, bearer]) => ({ kind, bearer })),
        { kind: "browser cookie", cookie, headers: originOf(PUBLIC) },
      ];
      for (const { kind, ...credential } of callers)
        for (const route of TOKEN_ROUTES) {
          const [method, path] = split(route);
          const r = await request(app, method, fill(path), {
            host: PUBLIC,
            ...credential,
          });
          if (r.status !== 401) opened.push(`${kind} ${route} ${r.status}`);
          await r.body?.cancel();
        }
      expect(opened).toEqual([]);
    });

    test("no_answer_to_a_runner_names_an_engine_policy", async () => {
      // The fakes hold no key to list models with; this is the one the inventory names.
      if (deps.models !== undefined)
        deps.models.offeredModels = async () => ["m1"];
      const answers = new Map<string, unknown>();
      const say = async (route: string, id = "", body?: object) => {
        const [method, path] = split(route);
        const r = await runner.call(method, path.replace(":id", id), body);
        expect(r.status, route).toBe(200);
        const json = await r.json();
        answers.set(route, json);
        // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
        return json as any;
      };
      const minted = await runner.mint();
      expect(minted.status).toBe(200);
      await say("PUT /v1/session-runners/sessions", "", {
        access: "created",
        chosen: true,
      });
      await say("PUT /v1/automation-runner/inventory", "", inventory());
      const svc = deps.remoteSessions;
      if (svc === undefined) throw new Error("no remote sessions");
      const by = { source: "app", desktopSessionId: null } as const;
      const [computer] = await svc.computers(U1, by);
      const task = await svc.create(
        U1,
        { prompt: "go", computerId: computer?.computerId },
        by,
      );
      if ("error" in task) throw new Error(task.error);
      const work = await say("GET /v1/automation-runner/work");
      expect(work.items).toHaveLength(1);
      await say("POST /v1/remote-session-commands/:id/claim", task.id);
      await say("POST /v1/remote-session-commands/:id/complete", task.id, {
        status: "delivered",
        sessionId: "native_1",
        workspaceId: "ws_1",
      });
      await say("POST /v1/remote-session-commands/:id/session", task.id, {
        status: "running",
        observedAt: clock.now(),
      });
      const row = await svc.owned(U1, task.id);
      if (row === null) throw new Error("no task");
      const stop = svc.stop(row, undefined, by);
      const pending = "GET /v1/remote-session-requests/pending";
      await expect.poll(async () => (await say(pending)).items.length).toBe(1);
      const id = (await say(pending)).items[0].requestId;
      await say("POST /v1/remote-session-requests/:id/claim", id);
      await say("POST /v1/remote-session-requests/:id/complete", id, {
        status: "done",
        outcome: { action: "stop", result: { stopped: true, reason: null } },
      });
      expect(await stop).toEqual({ stopped: true, reason: null });

      // The event stream carries no JSON answer.
      expect([...answers.keys()].sort()).toEqual(
        RUNNER_ROUTES.filter((r) => !r.endsWith("/events")).sort(),
      );
      expect(JSON.stringify([minted.body, ...answers.values()])).not.toMatch(
        /enginePolicy|sandbox_opt_out|host_execution/,
      );
    });

    test("with_the_switch_off_every_runner_route_is_401_and_the_token_route_404", async () => {
      expect(await works()).toBe(200);
      deps.config.desktopRunners = false;
      try {
        for (const route of RUNNER_ROUTES) {
          const [method, path] = split(route);
          const r = await runner.call(method, fill(path));
          expect(r.status, route).toBe(401);
          await r.body?.cancel();
        }
        const mint = await runner.mint();
        expect([mint.status, mint.body.error]).toEqual([
          404,
          "feature_disabled",
        ]);
      } finally {
        deps.config.desktopRunners = true;
      }
      expect(await works()).toBe(200);
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: U1,
        groups: ["cowork_users", "cowork_admins"],
      },
    ],
  },
);
