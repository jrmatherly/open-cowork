import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  ConfigError,
  loadConfig,
  parseAuthSecrets,
  REFUSED_ANALYTICS_KEY_SHA256,
} from "./config.js";

const base = {
  PUBLIC_URL: "https://cowork.example.test",
  ADMIN_URL: "https://cowork-admin.example.test",
  DATABASE_URL: "postgres://u:p@db/cowork",
  AUTH_SECRETS: `1:${"s".repeat(32)}`,
  KEY_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 7).toString("base64")}`,
  POCKET_ID_ISSUER: "https://auth.example.test",
  POCKET_ID_CLIENT_SECRET: "cs",
  POCKET_ID_API_KEY: "ak",
};

function secretFile(content: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "cowork-config-")), "secret");
  writeFileSync(path, content);
  return path;
}

test("defaults", () => {
  const c = loadConfig(base);
  expect(c.pocketId).toMatchObject({
    clientId: "open-cowork",
    usersGroup: "cowork_users",
    adminsGroup: "cowork_admins",
    groupPrefix: "cowork_",
    syncSeconds: 300,
  });
  expect(c.org).toEqual({ id: "org_cowork", slug: "cowork", name: "CoWork" });
  expect(c.port).toBe(8080);
  expect(c.clientIpHeader).toBe("x-forwarded-for");
  expect(c.clientIpTrustedProxies).toEqual([]);
});

test("normalises URLs to their origin", () => {
  const c = loadConfig({
    ...base,
    PUBLIC_URL: "https://cowork.example.test/some/path/",
  });
  expect(c.publicUrl).toBe("https://cowork.example.test");
  expect(c.adminUrl).toBe("https://cowork-admin.example.test");
});

test("reads _FILE and trims", () => {
  const { POCKET_ID_API_KEY: _, ...rest } = base;
  const c = loadConfig({ ...rest, POCKET_ID_API_KEY_FILE: secretFile("ak\n") });
  expect(c.pocketId.apiKey).toBe("ak");
});

test("refuses both forms without echoing the value", () => {
  const value = "direct-secret-value-9f3c";
  const f = secretFile("file-secret-value-7b1e\n");
  const load = () =>
    loadConfig({
      ...base,
      POCKET_ID_API_KEY: value,
      POCKET_ID_API_KEY_FILE: f,
    });
  expect(load).toThrow(/POCKET_ID_API_KEY/);
  expect(load).not.toThrow(new RegExp(`${value}|file-secret-value`));
});

test("KEK must be 32 bytes", () => {
  expect(() => loadConfig({ ...base, KEY_ENCRYPTION_KEYS: "k1:AAAA" })).toThrow(
    /KEY_ENCRYPTION_KEYS/,
  );
});

test("KEK id must match k<digits>", () => {
  expect(() =>
    loadConfig({
      ...base,
      KEY_ENCRYPTION_KEYS: `key1:${Buffer.alloc(32, 7).toString("base64")}`,
    }),
  ).toThrow(/KEY_ENCRYPTION_KEYS/);
});

test("keyring: first entry is current, ids unique", () => {
  const k2 = `k2:${Buffer.alloc(32, 9).toString("base64")}`;
  const keyring = loadConfig({
    ...base,
    KEY_ENCRYPTION_KEYS: `${k2},${base.KEY_ENCRYPTION_KEYS}`,
  }).keyring;
  expect(keyring.current).toBe("k2");
  expect([...keyring.keys.keys()]).toEqual(["k2", "k1"]);
  expect(keyring.keys.get("k1")).toEqual(Buffer.alloc(32, 7));
  expect(() =>
    loadConfig({
      ...base,
      KEY_ENCRYPTION_KEYS: `${base.KEY_ENCRYPTION_KEYS},${base.KEY_ENCRYPTION_KEYS}`,
    }),
  ).toThrow(/KEY_ENCRYPTION_KEYS/);
});

test("admin host must differ", () => {
  expect(() => loadConfig({ ...base, ADMIN_URL: base.PUBLIC_URL })).toThrow(
    /ADMIN_URL/,
  );
});

test("http only on localhost", () => {
  expect(() =>
    loadConfig({ ...base, PUBLIC_URL: "http://cowork.example.test" }),
  ).toThrow(/PUBLIC_URL/);
  expect(
    loadConfig({
      ...base,
      PUBLIC_URL: "http://localhost:8080",
      ADMIN_URL: "http://127.0.0.1:8081",
    }).publicUrl,
  ).toBe("http://localhost:8080");
});

test.each(["PUBLIC_URL", "ADMIN_URL"])(
  "invalid %s is a ConfigError naming it, never the value",
  (name) => {
    expect.assertions(3);
    try {
      loadConfig({ ...base, [name]: "nope-not-a-url" });
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect(String(e)).toMatch(new RegExp(name));
      expect(String(e)).not.toMatch(/nope-not-a-url/);
    }
  },
);

test("database URL must be postgres", () => {
  expect(() =>
    loadConfig({ ...base, DATABASE_URL: "mysql://u:p@db/cowork" }),
  ).toThrow(/DATABASE_URL/);
  expect(
    loadConfig({ ...base, DATABASE_URL: "postgresql://u:p@db/cowork" })
      .databaseUrl,
  ).toBe("postgresql://u:p@db/cowork");
});

test("sync seconds bounded 60-3600", () => {
  expect(() => loadConfig({ ...base, POCKET_ID_SYNC_SECONDS: "59" })).toThrow(
    /POCKET_ID_SYNC_SECONDS/,
  );
  expect(
    loadConfig({ ...base, POCKET_ID_SYNC_SECONDS: "3600" }).pocketId
      .syncSeconds,
  ).toBe(3600);
});

test("pool max defaults to 20", () => {
  expect(loadConfig(base).databasePoolMax).toBe(20);
});

test("pool max bounded 2-100", () => {
  for (const n of ["1", "101"]) {
    expect(() => loadConfig({ ...base, DATABASE_POOL_MAX: n })).toThrow(
      /DATABASE_POOL_MAX/,
    );
  }
  for (const n of [2, 100]) {
    expect(
      loadConfig({ ...base, DATABASE_POOL_MAX: String(n) }).databasePoolMax,
    ).toBe(n);
  }
});

test("trusted proxies parse as a list", () => {
  expect(
    loadConfig({
      ...base,
      CLIENT_IP_TRUSTED_PROXIES: "10.0.0.0/8, ::1",
    }).clientIpTrustedProxies,
  ).toEqual(["10.0.0.0/8", "::1"]);
  expect(() =>
    loadConfig({ ...base, CLIENT_IP_TRUSTED_PROXIES: "not-an-ip" }),
  ).toThrow(/CLIENT_IP_TRUSTED_PROXIES/);
});

test("missing required variable is named", () => {
  const { DATABASE_URL: _, ...rest } = base;
  expect(() => loadConfig(rest)).toThrow(/DATABASE_URL/);
});

test("auth secrets parse in order, each at least 32 chars", () => {
  expect(parseAuthSecrets(`2:${"b".repeat(32)},1:${"a".repeat(32)}`)).toEqual([
    { version: 2, value: "b".repeat(32) },
    { version: 1, value: "a".repeat(32) },
  ]);
  expect(() => parseAuthSecrets("1:short")).toThrow(ConfigError);
  expect(() => parseAuthSecrets("x".repeat(40))).toThrow(ConfigError);
});

test("error names variables, never values", () => {
  expect.assertions(4);
  try {
    loadConfig({
      ...base,
      POCKET_ID_CLIENT_SECRET: "",
      AUTH_SECRETS: "1:short-secret-value",
    });
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    expect(String(e)).not.toMatch(/short-secret-value/);
    expect(String(e)).toMatch(/AUTH_SECRETS/);
    expect(String(e)).toMatch(/POCKET_ID_CLIENT_SECRET/);
  }
});

test("mcp_config_absent_without_introspection_secret", () => {
  expect(loadConfig(base).mcp).toBeUndefined();
  expect(loadConfig({ ...base, MCP_NAMESPACE: "x" }).mcp).toBeUndefined();
});

test("mcp_config_defaults_and_file_variants", () => {
  const c = loadConfig({
    ...base,
    MCP_INTROSPECTION_CLIENT_SECRET_FILE: secretFile("intro-secret\n"),
  });
  expect(c.mcp).toEqual({
    introspection: { clientId: "vmcp-tools", clientSecret: "intro-secret" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    exchangeClientSecret: undefined,
    internalPort: 8081,
    appResources: [],
    memberSkills: false,
  });
  const d = loadConfig({
    ...base,
    MCP_INTROSPECTION_CLIENT_SECRET: "s",
    MCP_EXCHANGE_CLIENT_SECRET: "x",
    INTERNAL_PORT: "9091",
  });
  expect(d.mcp?.exchangeClientSecret).toBe("x");
  expect(d.mcp?.internalPort).toBe(9091);
});

test("mcp_app_resources_parse", () => {
  const env = { ...base, MCP_INTROSPECTION_CLIENT_SECRET: "s" };
  expect(
    loadConfig({
      ...env,
      MCP_APP_RESOURCES:
        "apps-stub=ui://apps-stub/view.html, apps-stub=ui://apps-stub/b.html",
    }).mcp?.appResources,
  ).toEqual([
    { backend: "apps-stub", uri: "ui://apps-stub/view.html" },
    { backend: "apps-stub", uri: "ui://apps-stub/b.html" },
  ]);
  expect(loadConfig(env).mcp?.appResources).toEqual([]);
});

test.each([
  "x=ui://*",
  "x=ui://a/*",
  "x=https://a/v.html",
  "bad name=ui://a/v.html",
  "ui://a/v.html",
  'x=ui://a/v"x',
  "Apps-Stub=ui://apps-stub/v.html",
  "apps_stub=ui://apps-stub/v.html",
  "-apps=ui://apps-stub/v.html",
])("mcp_app_resources_rejects_wildcards_and_other_schemes: %s", (raw) => {
  expect(() =>
    loadConfig({
      ...base,
      MCP_INTROSPECTION_CLIENT_SECRET: "s",
      MCP_APP_RESOURCES: raw,
    }),
  ).toThrow(/MCP_APP_RESOURCES/);
});

test("upstream_config_per_provider_and_tenant_uuid", () => {
  expect(loadConfig(base).upstream).toBeUndefined();
  const c = loadConfig({
    ...base,
    UPSTREAM_GITHUB_CLIENT_ID: "gh-id",
    UPSTREAM_GITHUB_CLIENT_SECRET: "gh-secret",
    UPSTREAM_SLACK_CLIENT_ID: "only-id",
  });
  expect(c.upstream).toEqual({
    github: { clientId: "gh-id", clientSecret: "gh-secret" },
  });
  const tenantId = "0b6f3c1e-2a4d-4c8e-9f10-1234567890ab";
  const m = loadConfig({
    ...base,
    UPSTREAM_MICROSOFT_TENANT_ID: tenantId,
    UPSTREAM_MICROSOFT_CLIENT_ID: "ms-id",
    UPSTREAM_MICROSOFT_CLIENT_SECRET: "ms-secret",
  });
  expect(m.upstream?.microsoft).toEqual({
    tenantId,
    clientId: "ms-id",
    clientSecret: "ms-secret",
  });
  expect(() =>
    loadConfig({ ...base, UPSTREAM_MICROSOFT_TENANT_ID: "not-a-uuid" }),
  ).toThrow(ConfigError);
});

test.each(["canva", "hubspot", "asana", "box", "zoom", "dropbox"] as const)(
  "static_client_vars_pair_up %s",
  (id) => {
    const key = `UPSTREAM_${id.toUpperCase()}_CLIENT`;
    const clientId = { [`${key}_ID`]: "an-id" };
    const secret = { [`${key}_SECRET`]: "a-secret" };
    expect(
      loadConfig({ ...base, ...clientId, ...secret }).upstream?.[id],
    ).toEqual({ clientId: "an-id", clientSecret: "a-secret" });
    for (const half of [clientId, secret])
      expect(loadConfig({ ...base, ...half }).upstream?.[id]).toBeUndefined();
  },
);

test("cpa is absent without CPA_MANAGEMENT_KEY", () => {
  expect(loadConfig(base).cpa).toBeUndefined();
});

test("cpa reads defaults", () => {
  // P3's env plus CPA_MANAGEMENT_KEY only: loads, so an early image never crash-loops.
  expect(loadConfig({ ...base, CPA_MANAGEMENT_KEY: "m" }).cpa).toEqual({
    baseUrl: "http://cliproxyapi.llms.svc.cluster.local:8317",
    managementKey: "m",
    d7Decision: null,
    userKeyRoute: null,
    serviceKeyRoute: null,
  });
});

test("CPA_BASE_URL accepts http:", () => {
  expect(
    loadConfig({
      ...base,
      CPA_MANAGEMENT_KEY: "m",
      CPA_BASE_URL: "http://cpa.test:8317",
    }).cpa?.baseUrl,
  ).toBe("http://cpa.test:8317");
  expect(() =>
    loadConfig({ ...base, CPA_MANAGEMENT_KEY: "m", CPA_BASE_URL: "ftp://x" }),
  ).toThrow(ConfigError);
});

test("empty OCW_D7_DECISION is null; a value is kept", () => {
  expect(
    loadConfig({ ...base, CPA_MANAGEMENT_KEY: "m", OCW_D7_DECISION: "" }).cpa
      ?.d7Decision,
  ).toBeNull();
  expect(
    loadConfig({
      ...base,
      CPA_MANAGEMENT_KEY: "m",
      OCW_D7_DECISION: "decisions/x.md",
    }).cpa?.d7Decision,
  ).toBe("decisions/x.md");
});

test("empty CPA_USER_KEY_ROUTE is null; a value is kept", () => {
  expect(
    loadConfig({ ...base, CPA_MANAGEMENT_KEY: "m", CPA_USER_KEY_ROUTE: " " })
      .cpa?.userKeyRoute,
  ).toBeNull();
  expect(
    loadConfig({ ...base, CPA_MANAGEMENT_KEY: "m", CPA_USER_KEY_ROUTE: "r1" })
      .cpa?.userKeyRoute,
  ).toBe("r1");
  expect(() =>
    loadConfig({
      ...base,
      CPA_MANAGEMENT_KEY: "m",
      CPA_USER_KEY_ROUTE: "r".repeat(513),
    }),
  ).toThrow(/CPA_USER_KEY_ROUTE/);
});

test("empty CPA_SERVICE_KEY_ROUTE is null; a value is kept", () => {
  const cpa = (v: string) =>
    loadConfig({ ...base, CPA_MANAGEMENT_KEY: "m", CPA_SERVICE_KEY_ROUTE: v })
      .cpa?.serviceKeyRoute;
  expect(cpa(" ")).toBeNull();
  expect(cpa(" r-deny ")).toBe("r-deny");
});

test("the user and service key routes must differ", () => {
  expect(() =>
    loadConfig({
      ...base,
      CPA_MANAGEMENT_KEY: "m",
      CPA_USER_KEY_ROUTE: "r1",
      CPA_SERVICE_KEY_ROUTE: " r1",
    }),
  ).toThrow(/CPA_SERVICE_KEY_ROUTE/);
});

const ws = {
  WORKSPACES_ENABLED: "true",
  WORKSPACE_IMAGE: "ghcr.io/o/open-cowork-workspace:1@sha256:abc",
  WORKSPACE_OIDC_CLIENT_ID: "ws-client",
};

test("workspaces absent unless WORKSPACES_ENABLED=true", () => {
  expect(loadConfig(base).workspaces).toBeUndefined();
  expect(
    loadConfig({ ...base, ...ws, WORKSPACES_ENABLED: "false" }).workspaces,
  ).toBeUndefined();
  expect(loadConfig({ ...base, ...ws }).workspaces).toBeDefined();
});

test("workspaces reads _FILE variants and defaults idleMinutes 30, maxRunning 3, storage 10Gi", () => {
  const { WORKSPACE_OIDC_CLIENT_ID: _, ...rest } = ws;
  expect(
    loadConfig({
      ...base,
      ...rest,
      WORKSPACE_OIDC_CLIENT_ID_FILE: secretFile("ws-from-file\n"),
    }).workspaces,
  ).toEqual({
    namespace: "workspaces",
    image: ws.WORKSPACE_IMAGE,
    oidcClientId: "ws-from-file",
    idleMinutes: 30,
    maxRunning: 3,
    storage: "10Gi",
    connectFence: false,
    tools: false,
  });
});

test("workspaces ignores PROMETHEUS_URL", () => {
  const cfg = loadConfig({
    ...base,
    ...ws,
    WORKSPACE_NAMESPACE: "ws",
    WORKSPACE_IDLE_MINUTES: "10",
    WORKSPACE_MAX_RUNNING: "5",
    WORKSPACE_STORAGE: "20Gi",
    PROMETHEUS_URL: "http://prom.observability.svc:9090",
  });
  expect(cfg.workspaces).toEqual({
    namespace: "ws",
    image: ws.WORKSPACE_IMAGE,
    oidcClientId: ws.WORKSPACE_OIDC_CLIENT_ID,
    idleMinutes: 10,
    maxRunning: 5,
    storage: "20Gi",
    connectFence: false,
    tools: false,
  });
});

test("workspaces refuses idle minutes outside 5..1440 and a storage size without a binary unit", () => {
  for (const bad of [
    { WORKSPACE_IDLE_MINUTES: "4" },
    { WORKSPACE_IDLE_MINUTES: "1441" },
    { WORKSPACE_STORAGE: "10G" },
    { WORKSPACE_STORAGE: "0Gi" },
  ]) {
    expect(() => loadConfig({ ...base, ...ws, ...bad })).toThrow(ConfigError);
  }
});

test("workspaces needs an image and an OIDC client id", () => {
  const { WORKSPACE_IMAGE: _i, ...noImage } = ws;
  expect(() => loadConfig({ ...base, ...noImage })).toThrow(/WORKSPACE_IMAGE/);
  const { WORKSPACE_OIDC_CLIENT_ID: _c, ...noClient } = ws;
  expect(() => loadConfig({ ...base, ...noClient })).toThrow(
    /WORKSPACE_OIDC_CLIENT_ID/,
  );
});

test("WORKSPACES_ENABLED with a dotless PUBLIC_URL host is a ConfigError", () => {
  expect(() =>
    loadConfig({
      ...base,
      ...ws,
      PUBLIC_URL: "http://localhost:8080",
      ADMIN_URL: "http://localhost:8081",
    }),
  ).toThrow(ConfigError);
  expect(
    loadConfig({
      ...base,
      PUBLIC_URL: "http://localhost:8080",
      ADMIN_URL: "http://localhost:8081",
    }).workspaces,
  ).toBeUndefined();
});

const automationImage = `ghcr.io/anomalyco/opencode:1.18.33@sha256:${"a".repeat(64)}`;

test("automations is absent without OCW_AUTOMATION_IMAGE", () => {
  expect(loadConfig(base).automations).toBeUndefined();
  expect(
    loadConfig({ ...base, OCW_AUTOMATION_IMAGE: "" }).automations,
  ).toBeUndefined();
  expect(
    loadConfig({ ...base, OCW_AUTOMATION_NAMESPACE: "auto" }).automations,
  ).toBeUndefined();
});

test("an image without @sha256: fails loadConfig, naming OCW_AUTOMATION_IMAGE", () => {
  for (const image of [
    "ghcr.io/anomalyco/opencode:1.18.33",
    "ghcr.io/anomalyco/opencode:1.18.33@sha256:abc",
    `${automationImage}x`,
  ]) {
    const load = () => loadConfig({ ...base, OCW_AUTOMATION_IMAGE: image });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/OCW_AUTOMATION_IMAGE/);
  }
});

test("namespace defaults to automations", () => {
  const on = { ...base, OCW_AUTOMATION_IMAGE: automationImage };
  expect(loadConfig(on).automations).toEqual({
    image: automationImage,
    namespace: "automations",
    limitPerUser: 10,
    agentLimitPerUser: 5,
  });
  expect(
    loadConfig({ ...on, OCW_AUTOMATION_NAMESPACE: "auto" }).automations
      ?.namespace,
  ).toBe("auto");
});

test("OCW_AUTOMATION_LIMIT_PER_USER defaults to 10 and reads a whole number from 0 to 1000", () => {
  const on = { ...base, OCW_AUTOMATION_IMAGE: automationImage };
  expect(loadConfig(on).automations?.limitPerUser).toBe(10);
  expect(
    loadConfig({ ...on, OCW_AUTOMATION_LIMIT_PER_USER: "3" }).automations
      ?.limitPerUser,
  ).toBe(3);
  for (const limit of ["-1", "x", "1001", "2.5"]) {
    const load = () =>
      loadConfig({ ...on, OCW_AUTOMATION_LIMIT_PER_USER: limit });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/OCW_AUTOMATION_LIMIT_PER_USER/);
  }
});

test("OCW_AGENT_LIMIT_PER_USER defaults to 5 and reads a whole number from 0 to 1000", () => {
  const on = { ...base, OCW_AUTOMATION_IMAGE: automationImage };
  expect(loadConfig(on).automations?.agentLimitPerUser).toBe(5);
  expect(
    loadConfig({ ...on, OCW_AGENT_LIMIT_PER_USER: "2" }).automations
      ?.agentLimitPerUser,
  ).toBe(2);
  for (const limit of ["-1", "x"]) {
    const load = () => loadConfig({ ...on, OCW_AGENT_LIMIT_PER_USER: limit });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/OCW_AGENT_LIMIT_PER_USER/);
  }
  expect(
    loadConfig({ ...base, OCW_AGENT_LIMIT_PER_USER: "2" }).automations,
  ).toBeUndefined();
});

test("the limit alone does not turn automations on", () => {
  expect(
    loadConfig({ ...base, OCW_AUTOMATION_LIMIT_PER_USER: "3" }).automations,
  ).toBeUndefined();
});

const KEY = `phc_${"Ab".repeat(21)}C`;
const PH_HOST = "https://ph.example.com";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

test("workspace analytics is off unless both variables are set", () => {
  expect(loadConfig({ ...base, ...ws }).workspaces?.analytics).toBeUndefined();
  expect(() =>
    loadConfig({ ...base, ...ws, WORKSPACE_ANALYTICS_POSTHOG_KEY: KEY }),
  ).toThrow(/WORKSPACE_ANALYTICS_POSTHOG_HOST/);
  expect(() =>
    loadConfig({ ...base, ...ws, WORKSPACE_ANALYTICS_POSTHOG_HOST: PH_HOST }),
  ).toThrow(/WORKSPACE_ANALYTICS_POSTHOG_KEY/);
});

test("workspace analytics keeps the key and the host's path", () => {
  const analyticsOf = (host: string) =>
    loadConfig({
      ...base,
      ...ws,
      WORKSPACE_ANALYTICS_POSTHOG_KEY: KEY,
      WORKSPACE_ANALYTICS_POSTHOG_HOST: host,
    }).workspaces?.analytics;
  expect(analyticsOf(`${PH_HOST}/ingest/`)).toEqual({
    posthogKey: KEY,
    posthogHost: `${PH_HOST}/ingest`,
  });
  expect(analyticsOf(PH_HOST)).toEqual({
    posthogKey: KEY,
    posthogHost: PH_HOST,
  });
  expect(analyticsOf(`${PH_HOST}/`)?.posthogHost).toBe(PH_HOST);
});

test("workspace analytics refuses a malformed key and a bad host", () => {
  const cases = [
    ["WORKSPACE_ANALYTICS_POSTHOG_KEY", "not-a-key", PH_HOST],
    ["WORKSPACE_ANALYTICS_POSTHOG_HOST", KEY, "http://ph.example.com"],
    ["WORKSPACE_ANALYTICS_POSTHOG_HOST", KEY, "https://u:pw@ph.example.com"],
    ["WORKSPACE_ANALYTICS_POSTHOG_HOST", KEY, `${PH_HOST}/?q=1`],
    ["WORKSPACE_ANALYTICS_POSTHOG_HOST", KEY, `${PH_HOST}/#frag`],
  ] as const;
  for (const [name, key, host] of cases) {
    let err: unknown;
    try {
      loadConfig({
        ...base,
        ...ws,
        WORKSPACE_ANALYTICS_POSTHOG_KEY: key,
        WORKSPACE_ANALYTICS_POSTHOG_HOST: host,
      });
    } catch (e) {
      err = e;
    }
    expect(err, host).toBeInstanceOf(ConfigError);
    const message = (err as Error).message;
    expect(message).toContain(name);
    expect(message).not.toContain(name.endsWith("KEY") ? key : host);
  }
});

test("the refused list is the pinned upstream hash, and loadConfig checks it", () => {
  expect(REFUSED_ANALYTICS_KEY_SHA256).toEqual([
    "39e3249059a1bf0f38d203ab3d7ffb2cb2e4a7da35587f5cafad95e61745cd28",
  ]);
  const env = {
    ...base,
    ...ws,
    WORKSPACE_ANALYTICS_POSTHOG_KEY: KEY,
    WORKSPACE_ANALYTICS_POSTHOG_HOST: PH_HOST,
  };
  expect(() =>
    loadConfig(env, { refusedAnalyticsKeys: [sha256(KEY)] }),
  ).toThrow(/WORKSPACE_ANALYTICS_POSTHOG_KEY/);
  expect(loadConfig(env).workspaces?.analytics?.posthogKey).toBe(KEY);
});

test("WORKSPACE_ANALYTICS_POSTHOG_KEY_FILE is read", () => {
  expect(
    loadConfig({
      ...base,
      ...ws,
      WORKSPACE_ANALYTICS_POSTHOG_KEY_FILE: secretFile(`${KEY}\n`),
      WORKSPACE_ANALYTICS_POSTHOG_HOST: PH_HOST,
    }).workspaces?.analytics,
  ).toEqual({ posthogKey: KEY, posthogHost: PH_HOST });
});

const SKILLS_REPO = "https://git.example.com/org/skills.git";
const SKILLS_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const skills = {
  WORKSPACE_SKILLS_REPO: SKILLS_REPO,
  WORKSPACE_SKILLS_COMMIT: SKILLS_COMMIT,
};

test("workspace skills are off unless repo and commit are set", () => {
  expect(loadConfig({ ...base, ...ws }).workspaces?.skills).toBeUndefined();
  expect(() =>
    loadConfig({ ...base, ...ws, WORKSPACE_SKILLS_REPO: SKILLS_REPO }),
  ).toThrow(/WORKSPACE_SKILLS_COMMIT/);
  expect(() =>
    loadConfig({ ...base, ...ws, WORKSPACE_SKILLS_COMMIT: SKILLS_COMMIT }),
  ).toThrow(/WORKSPACE_SKILLS_REPO/);
});

test("workspace skills default the path to skills", () => {
  expect(loadConfig({ ...base, ...ws, ...skills }).workspaces?.skills).toEqual({
    repo: SKILLS_REPO,
    commit: SKILLS_COMMIT,
    path: "skills",
  });
  expect(
    loadConfig({
      ...base,
      ...ws,
      ...skills,
      WORKSPACE_SKILLS_PATH: "org/skills-v1",
    }).workspaces?.skills?.path,
  ).toBe("org/skills-v1");
});

test("workspace skills refuse a branch name, a short commit, an http URL, a URL with credentials, a repo that starts with a dash and a path with ..", () => {
  const cases = [
    ["WORKSPACE_SKILLS_COMMIT", "main"],
    ["WORKSPACE_SKILLS_COMMIT", SKILLS_COMMIT.slice(0, 12)],
    ["WORKSPACE_SKILLS_COMMIT", SKILLS_COMMIT.toUpperCase()],
    ["WORKSPACE_SKILLS_REPO", "http://git.example.com/org/skills.git"],
    ["WORKSPACE_SKILLS_REPO", "https://u:pw@git.example.com/org/skills.git"],
    ["WORKSPACE_SKILLS_REPO", "https://git.example.com/org/skills.git?x=1"],
    ["WORKSPACE_SKILLS_REPO", "https://git.example.com/org/skills.git#f"],
    ["WORKSPACE_SKILLS_REPO", "--upload-pack=touch /tmp/x"],
    ["WORKSPACE_SKILLS_REPO", "-https://git.example.com/org/skills.git"],
    ["WORKSPACE_SKILLS_PATH", "../etc"],
    ["WORKSPACE_SKILLS_PATH", "skills/../../etc"],
    ["WORKSPACE_SKILLS_PATH", "/skills"],
  ] as const;
  for (const [name, value] of cases) {
    let err: unknown;
    try {
      loadConfig({ ...base, ...ws, ...skills, [name]: value });
    } catch (e) {
      err = e;
    }
    expect(err, value).toBeInstanceOf(ConfigError);
    const message = (err as Error).message;
    expect(message).toContain(name);
    expect(message).not.toContain(value);
  }
});

const fenceOf = (value: string | undefined) =>
  loadConfig({ ...base, ...ws, WORKSPACE_CONNECT_FENCE: value }).workspaces
    ?.connectFence;

test("the connect fence is off by default and for 0, false and empty", () => {
  for (const value of [undefined, "0", "false", ""])
    expect(fenceOf(value), String(value)).toBe(false);
});

test("the connect fence is on for 1 and true", () => {
  expect(fenceOf("1")).toBe(true);
  expect(fenceOf("true")).toBe(true);
});

test("the connect fence refuses any other value", () => {
  for (const value of ["yes", "on", "TRUE"]) {
    let err: unknown;
    try {
      fenceOf(value);
    } catch (e) {
      err = e;
    }
    expect(err, value).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toMatch(/WORKSPACE_CONNECT_FENCE/);
    expect((err as Error).message).not.toContain(value);
  }
});

const toolsOf = (value: string | undefined) =>
  loadConfig({ ...base, ...ws, WORKSPACE_TOOLS: value }).workspaces?.tools;

test("workspace_tools_is_off_by_default", () => {
  for (const value of [undefined, ""])
    expect(toolsOf(value), String(value)).toBe(false);
});

test("workspace_tools_reads_1_and_true", () => {
  expect(toolsOf("1")).toBe(true);
  expect(toolsOf("true")).toBe(true);
  expect(toolsOf("0")).toBe(false);
  expect(toolsOf("false")).toBe(false);
});

test("workspace_tools_refuses_other_values", () => {
  let err: unknown;
  try {
    toolsOf("yes");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as Error).message).toMatch(/WORKSPACE_TOOLS/);
});

const desktopRunnersOf = (value: string | undefined) =>
  loadConfig({ ...base, DESKTOP_RUNNERS: value }).desktopRunners;

test("desktop_runners_is_off_by_default", () => {
  for (const value of [undefined, "", "0", "false"])
    expect(desktopRunnersOf(value), String(value)).toBe(false);
});

test("desktop_runners_does_not_need_workspaces", () => {
  for (const value of ["1", "true"]) {
    const c = loadConfig({ ...base, DESKTOP_RUNNERS: value });
    expect(c.desktopRunners, value).toBe(true);
    expect(c.workspaces).toBeUndefined();
  }
});

test("desktop_runners_refuses_other_values", () => {
  let err: unknown;
  try {
    desktopRunnersOf("yes");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as Error).message).toMatch(/DESKTOP_RUNNERS/);
});

const computersOf = (value: string | undefined) =>
  loadConfig({ ...base, COMPUTERS: value }).computers;

test("computers_is_off_by_default", () => {
  for (const value of [undefined, "", "0", "false"])
    expect(computersOf(value), String(value)).toBe(false);
});

test("computers_reads_1_and_true", () => {
  for (const value of ["1", "true"])
    expect(computersOf(value), value).toBe(true);
});

test("computers_refuses_other_values", () => {
  let err: unknown;
  try {
    computersOf("yes");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as Error).message).toMatch(/COMPUTERS/);
});

test("computers_does_not_need_workspaces", () => {
  const c = loadConfig({ ...base, COMPUTERS: "1" });
  expect(c.computers).toBe(true);
  expect(c.workspaces).toBeUndefined();
});

const desktopAutomationsOf = (value: string | undefined) =>
  loadConfig({ ...base, DESKTOP_AUTOMATIONS: value }).desktopAutomations;

test("desktop_automations_is_off_by_default", () => {
  for (const value of [undefined, "", "0", "false"])
    expect(desktopAutomationsOf(value), String(value)).toBe(false);
});

test("desktop_automations_reads_1_and_true", () => {
  for (const value of ["1", "true"])
    expect(desktopAutomationsOf(value), value).toBe(true);
});

test("desktop_automations_refuses_other_values", () => {
  expect(() => desktopAutomationsOf("yes")).toThrow(/DESKTOP_AUTOMATIONS/);
});

const memberSkillsOf = (env: Record<string, string | undefined>) =>
  loadConfig({
    ...base,
    MCP_INTROSPECTION_CLIENT_SECRET: "i",
    MCP_EXCHANGE_CLIENT_SECRET: "x",
    ...env,
  }).mcp?.memberSkills;

test("member_skills_is_off_by_default", () => {
  for (const MEMBER_SKILLS of [undefined, "", "0", "false"])
    expect(memberSkillsOf({ MEMBER_SKILLS }), String(MEMBER_SKILLS)).toBe(
      false,
    );
  for (const MEMBER_SKILLS of ["1", "true"])
    expect(memberSkillsOf({ MEMBER_SKILLS })).toBe(true);
});

test("member_skills_refuses_to_start_without_the_exchange", () => {
  for (const name of [
    "MCP_INTROSPECTION_CLIENT_SECRET",
    "MCP_EXCHANGE_CLIENT_SECRET",
  ]) {
    expect(() =>
      memberSkillsOf({ MEMBER_SKILLS: "true", [name]: undefined }),
    ).toThrow(new RegExp(name));
    memberSkillsOf({ [name]: undefined });
  }
});

test("the connect fence refuses an analytics host it cannot admit", () => {
  const env = {
    ...base,
    ...ws,
    WORKSPACE_ANALYTICS_POSTHOG_KEY: KEY,
    WORKSPACE_ANALYTICS_POSTHOG_HOST: "https://[2001:db8::1]",
  };
  expect(() => loadConfig({ ...env, WORKSPACE_CONNECT_FENCE: "1" })).toThrow(
    /WORKSPACE_ANALYTICS_POSTHOG_HOST.*WORKSPACE_CONNECT_FENCE|WORKSPACE_CONNECT_FENCE.*WORKSPACE_ANALYTICS_POSTHOG_HOST/,
  );
  expect(loadConfig(env).workspaces?.analytics?.posthogHost).toBe(
    "https://[2001:db8::1]",
  );
});

test("desktop branding is off by default", () => {
  expect(loadConfig(base).desktop).toBeUndefined();
});

test("a desktop brand accent from the client's list loads", () => {
  expect(loadConfig({ ...base, DESKTOP_BRAND_ACCENT: "teal" }).desktop).toEqual(
    { brandAccent: "teal" },
  );
});

test("a desktop brand accent outside the client's list throws naming the variable", () => {
  expect(() => loadConfig({ ...base, DESKTOP_BRAND_ACCENT: "mauve" })).toThrow(
    /DESKTOP_BRAND_ACCENT/,
  );
});

test("a desktop logo is an absolute .png or .svg path", () => {
  expect(
    loadConfig({ ...base, DESKTOP_BRAND_LOGO_FILE: "/etc/brand/logo.svg" })
      .desktop,
  ).toEqual({ brandLogoFile: "/etc/brand/logo.svg" });
  for (const path of ["/etc/brand/logo.gif", "brand/logo.png"])
    expect(
      () => loadConfig({ ...base, DESKTOP_BRAND_LOGO_FILE: path }),
      path,
    ).toThrow(/DESKTOP_BRAND_LOGO_FILE/);
});
