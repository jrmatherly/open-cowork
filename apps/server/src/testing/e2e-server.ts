import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { secureMcpAppHtml } from "@open-cowork/contract";
import { type Db, loadConfig, openDatabase, sql } from "@open-cowork/core";
import {
  testConfig,
  testWorkspacesConfig,
} from "@open-cowork/core/testing/config";
import type { Hono } from "hono";
import { servedHtml } from "../artifacts/shim.js";
import { createAuth } from "../auth/auth.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import type { PocketClaims } from "../identity/claims.js";
import { ensureOrg, recordLogin } from "../identity/login.js";
import {
  type PocketIdAdmin,
  PocketIdError,
  type PocketUser,
} from "../identity/pocket-id.js";
import type { PolicyCluster } from "../mcp/policy/k8s.js";
import { migrateAll } from "../migrate-all.js";
import { buildModels } from "../models/wiring.js";
import { EMPTY_CATALOG } from "../skills/catalog.js";
import { type MockIdp, type MockUser, startMockIdp } from "./mock-idp.js";
import { fakeBilling, fakeCpa } from "./models.js";

// Everything this file imports is Vitest-free: Playwright's global set-up loads it.

export const E2E_ADMIN = {
  sub: "00000000-0000-4000-8000-0000000000a1",
  email: "admin@example.test",
  name: "Ada Admin",
  groups: ["cowork_users", "cowork_admins"],
} satisfies MockUser;

export const E2E_MEMBER = {
  sub: "00000000-0000-4000-8000-0000000000b2",
  email: "member@example.test",
  name: "Max Member",
  groups: ["cowork_users"],
} satisfies MockUser;

/** A group `cowork_` prefixes, so the portal can add a user to it. */
export const E2E_EXTRA_GROUP = "cowork_engineering";

export type E2eServer = {
  /** `http://localhost:<port>`, the public host. */
  publicUrl: string;
  /** `http://127.0.0.1:<port>`, the admin host on the same listener. */
  adminUrl: string;
  idp: MockIdp;
  stop(): Promise<void>;
};

/** An artifact's page as the desktop puts it in its sandboxed frame. */
export const artifactPage = (
  html: string,
  data: unknown,
  live?: unknown,
): string =>
  secureMcpAppHtml({
    html: servedHtml(
      html,
      JSON.stringify(data),
      live === undefined ? undefined : JSON.stringify(live),
    ),
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    },
  });

const group = (name: string) => ({ id: `g-${name}`, name, friendlyName: name });

/** Pocket ID's admin API in memory, starting with the mock IdP's users. */
export function fakePocketIdAdmin(users: MockUser[]): PocketIdAdmin {
  const groups = ["cowork_users", "cowork_admins", E2E_EXTRA_GROUP].map(group);
  const people: PocketUser[] = users.map((u) => ({
    id: u.sub,
    email: u.email,
    username: u.email?.split("@")[0] ?? u.sub,
    name: u.name,
    disabled: false,
    groups: u.groups.map(group),
  }));
  const find = (id: string) => {
    const u = people.find((p) => p.id === id);
    if (u === undefined) throw new PocketIdError(404);
    return u;
  };
  const pick = (ids: string[]) => groups.filter((g) => ids.includes(g.id));
  return {
    listUsers: async () => structuredClone(people),
    listGroups: async () => structuredClone(groups),
    createUser: async (u) => {
      // Pocket ID checks the email before the username.
      for (const property of ["email", "username"] as const) {
        if (people.some((p) => p[property] === u[property])) {
          throw new PocketIdError(409, "already_in_use", property);
        }
      }
      const id = randomUUID();
      people.push({
        id,
        email: u.email,
        username: u.username,
        name: `${u.firstName} ${u.lastName}`.trim(),
        disabled: false,
        groups: pick(u.userGroupIds),
      });
      return { id };
    },
    getUser: async (id) => structuredClone(find(id)),
    setUserGroups: async (id, ids) => {
      find(id).groups = pick(ids);
    },
  };
}

/** ToolHive with one backend, whose every apply has rolled out by the first status read. */
export function fakePolicyCluster(): PolicyCluster {
  let generation = 0;
  return {
    apply: async () => ({ generation: ++generation }),
    readStatus: async () => ({
      generation,
      observedGeneration: generation,
      valid: true,
      configHash: `h${generation}`,
      vmcpAuthzConfigHash: `h${generation}`,
      rolloutComplete: true,
    }),
    listBackends: async () => [
      { id: "docs", kind: "MCPServerEntry", crName: "docs", title: "Docs" },
    ],
  };
}

/** A fresh database: PGlite in memory, or one made on the TEST_PG_URL server and dropped on stop. */
async function database(
  superUrl: string | undefined,
): Promise<{ db: Db; url: string; drop(): Promise<void> }> {
  if (!superUrl) {
    const db = await openDatabase({ pglite: `memory://${randomUUID()}` });
    // Only a postgres URL passes loadConfig; nothing reads it with PGlite.
    return { db, url: "postgres://pglite.invalid/e2e", drop: async () => {} };
  }
  const name = `cowork_e2e_${randomUUID().replaceAll("-", "")}`;
  const asSuper = async (statement: string) => {
    const admin = await openDatabase({ url: superUrl });
    try {
      await sql.raw(statement).execute(admin.kysely);
    } finally {
      await admin.close();
    }
  };
  await asSuper(`create database "${name}"`);
  const url = new URL(superUrl);
  url.pathname = `/${name}`;
  return {
    db: await openDatabase({ url: url.href }),
    url: url.href,
    drop: () => asSuper(`drop database if exists "${name}" with (force)`),
  };
}

/**
 * The org server for Playwright, in this process: one listener answering
 * `localhost` as the public host and `127.0.0.1` as the admin host, a mock
 * Pocket ID signing in E2E_ADMIN or E2E_MEMBER (by `login_hint`, else the
 * admin), and fakes for Pocket ID's admin API, CPA, cpa-key-billing and
 * ToolHive. MCP, models and member skills are on; workspaces, automations and
 * upstream providers are not. No default budget is set.
 */
export async function startE2eServer(): Promise<E2eServer> {
  const users = [E2E_ADMIN, E2E_MEMBER];
  const idp = await startMockIdp({ users });
  let opened: Awaited<ReturnType<typeof database>> | undefined;
  let app: Hono<AppEnv> | undefined;
  let server: Server | undefined;
  const stop = async () => {
    // A browser's keep-alive connections would hold close() open.
    server?.closeAllConnections();
    const closed = await Promise.allSettled([
      new Promise((resolve) => (server ? server.close(resolve) : resolve(0))),
      idp.close(),
    ]);
    try {
      await opened?.db.close();
    } finally {
      await opened?.drop();
    }
    const failed = closed.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  };
  // Playwright runs no teardown when global set-up throws, so a failed start cleans up here.
  try {
    opened = await database(process.env.TEST_PG_URL);
    const { db, url } = opened;
    // The listener starts first, on a free port, so the URLs in config are known before the app is built.
    const port = await new Promise<number>((resolve) => {
      server = serve(
        {
          fetch: (req) =>
            app?.fetch(req) ?? new Response("starting", { status: 503 }),
          port: 0,
        },
        (info: AddressInfo) => resolve(info.port),
      ) as Server;
    });
    const loaded = loadConfig({
      PUBLIC_URL: `http://localhost:${port}`,
      ADMIN_URL: `http://127.0.0.1:${port}`,
      DATABASE_URL: url,
      AUTH_SECRETS: `1:${testConfig.authSecrets[0]?.value}`,
      KEY_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
      POCKET_ID_ISSUER: idp.issuer,
      POCKET_ID_CLIENT_SECRET: testConfig.pocketId.clientSecret,
      POCKET_ID_API_KEY: "e2e-api-key",
      MCP_INTROSPECTION_CLIENT_SECRET: "e2e-introspection-secret",
      MCP_EXCHANGE_CLIENT_SECRET: "e2e-exchange-secret",
      MEMBER_SKILLS: "true",
      CPA_MANAGEMENT_KEY: "e2e-mgmt",
      PORT: String(port),
    });
    // Names the skills repository, which sharing needs. Workspaces stay off: `deps` has no service for them.
    const config = {
      ...loaded,
      workspaces: {
        ...testWorkspacesConfig,
        skills: {
          repo: "https://git.example.test/org/skills",
          commit: "0".repeat(40),
          path: "skills",
        },
      },
    };
    await migrateAll(db, config);
    await ensureOrg(db, config.org);

    // Errors only: the request lines would bury Playwright's own output.
    const log = (line: string) => {
      if (line.startsWith("error")) console.error(line);
    };
    const onLogin = (c: PocketClaims) => recordLogin(deps, c);
    const deps: ServerDeps = {
      config,
      db,
      log,
      now: Date.now,
      auth: createAuth({ config, db, log, baseURL: config.publicUrl, onLogin }),
      adminAuth: createAuth({
        config,
        db,
        log,
        baseURL: config.adminUrl,
        cookiePrefix: "ocw-admin",
        onLogin,
      }),
      accessRevoked: [],
      pocketId: fakePocketIdAdmin(users),
      policyCluster: fakePolicyCluster(),
      // Loaded and empty.
      skills: {
        current: () => ({
          ...EMPTY_CATALOG,
          revision: config.workspaces.skills.commit,
        }),
      },
    };
    const cpa = fakeCpa();
    const billing = fakeBilling();
    billing.prices = cpa.models.map((model_id) => ({
      model_id,
      source: "custom",
      input_per_1m: 3,
      output_per_1m: 15,
      in_models: true,
    }));
    deps.models = buildModels(deps, { cpa, billing });
    app = createApp(deps);

    return {
      publicUrl: config.publicUrl,
      adminUrl: config.adminUrl,
      idp,
      stop,
    };
  } catch (e) {
    await stop().catch(() => {});
    throw e;
  }
}
