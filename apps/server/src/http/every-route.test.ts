import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Hono } from "hono";
import { beforeAll, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { fullFeatureApp } from "../testing/full-app.js";
import { ADMIN, PUBLIC, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { DIRECT_TRANSFER_PATHS } from "./routes/direct-transfers.js";
import { QUIET_POSTS } from "./routes/quiet.js";

// /v1 routes that answer without a session by design. Every other /v1 route must answer 401.
const PUBLIC_V1 = new Set([
  // The desktop app's capability probe, read before sign-in.
  "GET /v1/features",
  // The desktop's update check, which names only the tested desktop version.
  "GET /v1/app-version",
  // The organization's logo, which the desktop loads with no session.
  "GET /v1/brand/logo",
  // The handoff grant in the body is the credential.
  "POST /v1/auth/desktop-handoff/exchange",
  // The desktop's built-in transfers send an MCP token, not a session; the refusal is fixed and reads no data.
  ...DIRECT_TRANSFER_PATHS,
  // The desktop's reporting calls; the answer is fixed and reads no data (D77).
  ...QUIET_POSTS.map((p) => `POST ${p}`),
  "GET /v1/inference/analytics/settings",
  // One fixed 404 that reads nothing, whoever asks.
  "GET /v1/computer-terminals/*",
  "POST /v1/computer-terminals/*",
]);

const SRC = fileURLToPath(new URL("..", import.meta.url));

// A NUL for every query parameter the server reads, so a new one gets hostile input with no list to keep.
const NUL_QUERY = [
  ...new Set(
    readdirSync(SRC, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .flatMap((f) => [
        ...readFileSync(`${SRC}/${f}`, "utf8").matchAll(
          /req\.query\("([A-Za-z_]+)"\)/g,
        ),
      ])
      .map((m) => `${m[1]}=%00`),
  ),
].join("&");

const NUL = "\u0000";
// Wrong for a string, a number, an array and an object field alike, in turn.
const WRONG = [NUL, 1e308, [NUL], { [NUL]: NUL }, true, null];
// Past bodyLimit's 8 MiB once sent as a JSON string.
const OVERSIZE = "x".repeat(8 * 1024 * 1024);

type Route = { method: string; path: string };

/** The app's routes, one per method and path; ALL is sent as GET and POST. */
function routesOf(app: Hono<AppEnv>): Route[] {
  const seen = new Map<string, Route>();
  for (const r of app.routes) {
    for (const method of r.method === "ALL" ? ["GET", "POST"] : [r.method]) {
      seen.set(`${method} ${r.path}`, { method, path: r.path });
    }
  }
  return [...seen.values()];
}

/** `path` with each param set to `value` (already URL-encoded) and a trailing wildcard to `x`. */
const fill = (path: string, value: string) =>
  path.replace(/:\w+(\{[^}]*\})?/g, value).replace(/\*$/, "x");

/** Field names a 400 invalid_request names for `{}`. */
async function fieldsOf(r: Response): Promise<string[]> {
  if (r.status !== 400 || !r.headers.get("content-type")?.includes("json")) {
    return [];
  }
  const { message } = (await r.json()) as { message?: string };
  const listed = /^The input is not valid: (.*)$/.exec(message ?? "")?.[1];
  return listed?.split(", ").filter((f) => f !== "body") ?? [];
}

forEachServerEngine(
  "every registered route",
  (ctx) => {
    const { clock } = ctx;
    let app: Hono<AppEnv>;
    let routes: Route[];
    let adminCookie: string;
    let memberCookie: string;
    let publicCookie: string;
    let bearer: string;
    beforeAll(async () => {
      const full = await fullFeatureApp(ctx);
      ({ app, bearer } = full);
      routes = routesOf(app);
      adminCookie = await full.login(ADMIN, U1);
      memberCookie = await full.login(ADMIN, U2);
      publicCookie = await full.login(PUBLIC, U1);
    });

    test("every admin route is 401 without a session and 403 for a member", async () => {
      const wrong: string[] = [];
      for (const { method, path } of routes) {
        if (!/^\/api\/admin(\/|$)/.test(path)) continue;
        const url = fill(path, U2);
        const none = await request(app, method, url, { host: ADMIN });
        if (none.status !== 401)
          wrong.push(`${method} ${path} none ${none.status}`);
        const member = await request(app, method, url, {
          host: ADMIN,
          cookie: memberCookie,
        });
        const body = await member.text();
        // forbidden pins requireAdmin as the gate, not some other 403.
        if (member.status !== 403 || body !== '{"error":"forbidden"}') {
          wrong.push(`${method} ${path} member ${member.status} ${body}`);
        }
      }
      expect(wrong).toEqual([]);
    });

    test("every /v1 route is 401 without a session unless public by design", async () => {
      const registered = new Set(routes.map((r) => `${r.method} ${r.path}`));
      expect([...PUBLIC_V1].filter((r) => !registered.has(r))).toEqual([]);
      const wrong: string[] = [];
      for (const { method, path } of routes) {
        if (!path.startsWith("/v1/") || PUBLIC_V1.has(`${method} ${path}`)) {
          continue;
        }
        // The host's own Origin, so a write reaches the session check.
        const r = await request(app, method, fill(path, U2), { host: PUBLIC });
        if (r.status !== 401) wrong.push(`${method} ${path} ${r.status}`);
      }
      expect(wrong).toEqual([]);
    });

    test("no route answers 500 to hostile input", async () => {
      // The probes below can go quiet without failing; these keep them honest.
      expect(NUL_QUERY).not.toBe("");
      let harvested = 0;
      const failed: string[] = [];
      for (const { method, path } of routes) {
        for (const host of [PUBLIC, ADMIN]) {
          // A known action, so the input reaches its handler and not the 404 before it.
          const known = path.replace(
            "/remote-sessions/:action",
            "/remote-sessions/read",
          );
          const url = fill(known, U2);
          const send = async (what: string, at: string, body?: unknown) => {
            // Under the tightest limit (10 a minute), so a 429 never stands in for the handler.
            clock.advance(6_100);
            // Signed in on each host, so the input reaches the handler; /v1 takes the bearer, the rest the cookie.
            const r = await request(app, method, at, {
              host,
              body,
              // Signing out would end the session every later request rides on.
              ...(!path.endsWith("/sign-out") &&
                (host === ADMIN
                  ? { cookie: adminCookie }
                  : {
                      cookie: publicCookie,
                      headers: { authorization: `Bearer ${bearer}` },
                    })),
            });
            if (r.status === 500 || r.status === 429) {
              failed.push(`${method} ${path} on ${host}, ${what}: ${r.status}`);
            }
            return r;
          };
          await send("NUL in path params", fill(path, "%00"));
          await send("non-uuid path params", fill(path, "x"));
          if (method === "GET") {
            await send("NUL in the query", `${url}?${NUL_QUERY}`);
            continue;
          }
          await send("oversize body", url, OVERSIZE);
          for (const top of WRONG)
            await send(`body ${JSON.stringify(top)}`, url, top);
          const fields = await fieldsOf(await send("empty body", url, {}));
          if (fields.length > 0) harvested += 1;
          for (const value of WRONG) {
            const body = Object.fromEntries(fields.map((f) => [f, value]));
            await send(
              `fields ${fields} = ${JSON.stringify(value)}`,
              url,
              body,
            );
          }
        }
      }
      expect(failed).toEqual([]);
      expect(harvested).toBeGreaterThan(10);
      // Every session held to the end, so each request above reached past sign-in.
      const held = [
        await request(app, "GET", "/api/admin/me", {
          host: ADMIN,
          cookie: adminCookie,
        }),
        await request(app, "GET", "/v1/me", { host: PUBLIC, bearer }),
        await request(app, "GET", "/v1/me", {
          host: PUBLIC,
          cookie: publicCookie,
        }),
      ].map((r) => r.status);
      expect(held).toEqual([200, 200, 200]);
    }, 300_000);
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: U1,
        groups: ["cowork_users", "cowork_admins"],
      },
      { sub: U2, email: `${U2}@x.test`, name: U2, groups: ["cowork_users"] },
    ],
  },
);
