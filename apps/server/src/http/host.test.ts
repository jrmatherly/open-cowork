import { once } from "node:events";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import {
  testConfig as config,
  testWorkspacesConfig,
} from "@open-cowork/core/testing";
import { type Context, Hono } from "hono";
import { expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { syncDirectory } from "../identity/sync.js";
import {
  ADMIN,
  auditCount,
  fakePocket,
  lastAudit,
  PUBLIC,
  pocketUser,
  U1,
  U2,
  WS,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import {
  allowedOrigins,
  hostGate,
  isWorkspaceHost,
  workspaceDomain,
} from "./host.js";

// Gate decisions against a stub app: "passed" means the gate called next().
// http:// URLs, as @hono/node-server builds behind the plain-HTTP gateway: WHATWG URL drops :443 from https:// before hostOf sees it.
const gated = (cfg = config) => {
  const t = new Hono<AppEnv>();
  t.use(hostGate(cfg));
  t.all("*", (c) => c.text("passed"));
  return t;
};

test.each([
  [PUBLIC, "/api/admin/me", 404],
  [PUBLIC, "/admin/", 404],
  [PUBLIC, "/admin", 404],
  [PUBLIC, "/oauth/introspect", 404],
  [PUBLIC, "/oauth/jwks", 404],
  [PUBLIC, "/v1/me", 200],
  [PUBLIC, "/administrator", 200],
  [`${ADMIN}:443`, "/api/admin/me", 200],
  [`${ADMIN}:80`, "/api/admin/me", 200],
  [`${ADMIN}:8443`, "/api/admin/me", 404],
  [ADMIN, "/admin", 200],
  [ADMIN, "/api/auth/get-session", 200],
  [ADMIN, "/auth/sign-in", 200],
  [ADMIN, "/auth/error", 200],
  [ADMIN, "/v1/me", 404],
  [ADMIN, "/api/runtime-config", 404],
  [ADMIN, "/_cowork/pages.css", 200],
  [ADMIN, "/_cowork/wait.js", 404],
  ["10.0.0.5:8080", "/healthz", 200],
  ["10.0.0.5:8080", "/readyz", 200],
  ["10.0.0.5:8080", "/startupz", 200],
  ["10.0.0.5:8080", "/v1/features", 404],
  ["evil.test", "/api/auth/get-session", 404],
  ["open-cowork.open-cowork.svc.cluster.local:8080", "/oauth/introspect", 200],
  ["open-cowork.open-cowork.svc:8080", "/oauth/jwks", 200],
  ["open-cowork.open-cowork.svc:8080", "/v1/me", 404],
  [WS, "/v1/me", 404],
  [WS, "/device", 404],
  [WS, "/healthz", 200],
])("host gate %s %s -> %i", async (host, path, status) => {
  const r = await gated().request(`http://${host}${path}`);
  expect(r.status).toBe(status);
  if (status === 404) expect(await r.json()).toEqual({ error: "not_found" });
});

const withWorkspaces = {
  ...config,
  workspaces: testWorkspacesConfig,
};

test("a ws host passes the gate", async () => {
  for (const path of [
    "/",
    "/api/auth/get-session",
    "/v1/me",
    "/_cowork/status",
  ]) {
    const r = await gated(withWorkspaces).request(`http://${WS}${path}`);
    expect(r.status).toBe(200);
  }
});

test("a ws host is 404 on every path without config.workspaces", async () => {
  for (const path of ["/", "/api/auth/get-session", "/_cowork/status"]) {
    expect((await gated().request(`http://${WS}${path}`)).status).toBe(404);
  }
});

test("/workspace is 404 on the admin host with workspaces set", async () => {
  const r = await gated(withWorkspaces).request(`http://${ADMIN}/workspace`);
  expect(r.status).toBe(404);
});

test("a ws host for another parent domain is 404", async () => {
  const r = await gated(withWorkspaces).request(
    "http://ws-0123456789.evil.test/",
  );
  expect(r.status).toBe(404);
});

test("admin host admits exact / only", async () => {
  expect((await gated().request(`http://${ADMIN}/`)).status).toBe(200);
  for (const path of ["/x", "/index.html", "/device"]) {
    expect((await gated().request(`http://${ADMIN}${path}`)).status).toBe(404);
  }
});

test("localhost:8080 and localhost:8081 are distinct hosts", async () => {
  const cfg = {
    ...config,
    publicUrl: "http://localhost:8080",
    adminUrl: "http://localhost:8081",
  };
  expect(
    (await gated(cfg).request("http://localhost:8081/api/admin/me")).status,
  ).toBe(200);
  expect(
    (await gated(cfg).request("http://localhost:8080/api/admin/me")).status,
  ).toBe(404);
  expect((await gated(cfg).request("http://localhost:8080/v1/me")).status).toBe(
    200,
  );
});

test("allowedOrigins is the host's own origin, and both elsewhere", async () => {
  const origins = (url: string) => {
    let got: string[] = [];
    const t = new Hono<AppEnv>();
    t.get("*", (c) => {
      got = allowedOrigins(c, config);
      return c.text("");
    });
    return Promise.resolve(t.request(url)).then(() => got);
  };
  const pub = new URL(config.publicUrl).origin;
  const admin = new URL(config.adminUrl).origin;
  expect(await origins(`http://${ADMIN}/`)).toEqual([admin]);
  expect(await origins(`http://${PUBLIC}/`)).toEqual([pub]);
  expect(await origins(`http://${WS}/`)).toEqual([pub, admin]);
});

test("isWorkspaceHost returns the slug of a ws host only", async () => {
  const slug = (url: string) => {
    let got: string | null | undefined;
    const t = new Hono<AppEnv>();
    t.get("*", (c) => {
      got = isWorkspaceHost(c, config);
      return c.text("");
    });
    return Promise.resolve(t.request(url)).then(() => got);
  };
  expect(await slug(`http://${WS}/`)).toBe("0123456789");
  expect(await slug(`http://WS-0123456789.TEST:443/`)).toBe("0123456789");
  expect(await slug("http://ws-012345678.test/")).toBeNull();
  expect(await slug("http://ws-0123456789.evil.test/")).toBeNull();
  expect(await slug(`http://${PUBLIC}/`)).toBeNull();
});

test("workspaceDomain is the public host's parent", () => {
  expect(
    workspaceDomain({ ...config, publicUrl: "https://cowork.example.com" }),
  ).toBe("example.com");
  expect(
    workspaceDomain({ ...config, publicUrl: "http://localhost:8080" }),
  ).toBeNull();
});

// Paths Envoy passes on the public host undecoded and un-normalised.
const SMUGGLED = [
  "/%61dmin",
  "/%61dmin/",
  "/api/%61dmin/me",
  "/api/%2561dmin/me",
  "//admin",
  "/admin/../admin",
  "/./api/admin/x",
  "/api//admin/me",
  "/ADMIN",
  "/Admin/",
];

/**
 * GETs `path` byte for byte through @hono/node-server, as the gateway hands
 * it on: `app.request` would build a URL and normalise it first.
 */
async function rawGet(
  app: { fetch: (r: Request) => Response | Promise<Response> },
  host: string,
  path: string,
): Promise<{ status: number; body: string }> {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path, headers: { host } },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("on the public host, encoded and unnormalised admin paths never reach an admin route", async () => {
  const reached: string[] = [];
  const t = new Hono<AppEnv>();
  t.notFound((c) => c.json({ error: "not_found" }, 404));
  t.use(hostGate(config));
  const admin = (c: Context) => {
    reached.push(c.req.path);
    return c.text("admin");
  };
  t.all("/admin", admin);
  t.all("/admin/*", admin);
  t.all("/api/admin/*", admin);
  for (const path of SMUGGLED) {
    const r = await rawGet(t, PUBLIC, path);
    expect([path, r.status, r.body]).toEqual([
      path,
      404,
      '{"error":"not_found"}',
    ]);
  }
  expect(reached).toEqual([]);
  // The stand-in routes do answer the admin host, so the refusals above are the gate's.
  expect((await rawGet(t, ADMIN, "/%61dmin")).body).toBe("admin");
  expect((await rawGet(t, ADMIN, "/api/admin/../admin/me")).body).toBe("admin");
});

forEachServerEngine(
  "admin host",
  ({ app, db, deps, idp }) => {
    test("the real app answers smuggled admin paths on the public host with 404", async () => {
      for (const path of SMUGGLED) {
        const r = await rawGet(app, PUBLIC, path);
        expect([path, r.status, r.body]).toEqual([
          path,
          404,
          '{"error":"not_found"}',
        ]);
      }
    });

    test("X-Forwarded-Host cannot open the admin host", async () => {
      const r = await request(app, "GET", "/api/admin/me", {
        host: PUBLIC,
        headers: { "x-forwarded-host": ADMIN },
      });
      expect(r.status).toBe(404);
      // The gate sits inside the header and log wrappers, so its 404 carries them.
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cache-control")).toBe("no-store");
    });

    test("admin host with no session is 401 and writes no audit", async () => {
      const before = await auditCount(db);
      // kit request() builds https://, which drops :443.
      const r = await app.request(`http://${ADMIN}:443/api/admin/me`);
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({
        error: "unauthorized",
        message: "Sign in first",
      });
      expect(await auditCount(db)).toBe(before);
    });

    test("admin cookie on admin host: 200 for admin (also with :443), 403 for member with audit, 404 on public", async () => {
      const admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      const memberCookie = (await runLogin(app, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
      const ok = await request(app, "GET", "/api/admin/me", {
        host: ADMIN,
        cookie: admin,
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        user: { id: U1, email: `${U1}@x.test`, name: U1 },
        isAdmin: true,
        groups: ["cowork_admins", "cowork_users"],
      });
      expect(
        (
          await app.request(`http://${ADMIN}:443/api/admin/me`, {
            headers: { cookie: admin },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app, "GET", "/api/admin/me", {
            host: PUBLIC,
            cookie: admin,
          })
        ).status,
      ).toBe(404);
      const r = await request(app, "GET", "/api/admin/me", {
        host: ADMIN,
        cookie: memberCookie,
        headers: { "x-forwarded-for": "9.9.9.9, 1.2.3.4" },
      });
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: "forbidden" });
      expect(await lastAudit(db)).toMatchObject({
        action: "admin.denied",
        actorSub: U2,
        actorKind: "user",
        targetType: "route",
        targetId: "/api/admin/me",
        ip: "1.2.3.4",
        result: "denied",
      });
    });

    test("admin rights drop after sync without re-login", async () => {
      const admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      deps.pocketId = fakePocket([
        pocketUser(U1, { groups: ["cowork_users"] }),
        pocketUser(U2, { groups: ["cowork_users"] }),
      ]);
      await syncDirectory(deps);
      const r = await request(app, "GET", "/api/admin/me", {
        host: ADMIN,
        cookie: admin,
      });
      expect(r.status).toBe(403);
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
      { sub: U2, email: `${U2}@x.test`, name: U2, groups: ["cowork_users"] },
    ],
  },
);
