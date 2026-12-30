import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { ConfigError, isSecureUrl, parse } from "./env.js";

export { ConfigError };

/** Key-encryption keys. `seal` uses `current`; `open` looks rows up by their stored key id. */
export type Keyring = {
  current: string;
  keys: ReadonlyMap<string, Buffer>;
};

export type AuthSecret = { version: number; value: string };

export type Config = {
  publicUrl: string;
  adminUrl: string;
  databaseUrl: string;
  databasePoolMax: number;
  authSecrets: AuthSecret[];
  keyring: Keyring;
  pocketId: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    apiKey: string;
    usersGroup: string;
    adminsGroup: string;
    /** The admin portal edits only this prefix's groups plus the two above. */
    groupPrefix: string;
    syncSeconds: number;
  };
  org: { id: string; slug: string; name: string };
  port: number;
  clientIpHeader: string;
  clientIpTrustedProxies: string[];
  /** Whether a member's desktop may register as a runner (D90). */
  desktopRunners: boolean;
  /** Whether a member may run tools on their other computers (D94). Needs `desktopRunners` too. */
  computers: boolean;
  /** Whether a member may schedule automations on their own computer (D93). Needs `desktopRunners` and automations too. */
  desktopAutomations: boolean;
  /** Present only when MCP_INTROSPECTION_CLIENT_SECRET is set; absent turns the MCP control plane off. */
  mcp?: {
    introspection: { clientId: string; clientSecret: string };
    namespace: string;
    policyName: string;
    vmcpName: string;
    exchangeClientSecret?: string;
    internalPort: number;
    /** The MCP App pages desktops and workspaces may load, each from one vetted backend. `loadConfig` always sets it. */
    appResources?: { backend: string; uri: string }[];
    /** MEMBER_SKILLS: members' private skills (D84). `loadConfig` always sets it, to true only with `exchangeClientSecret`. */
    memberSkills?: boolean;
  };
  /** One block per provider whose client id and secret are both set. */
  upstream?: UpstreamClients;
  /** Present only when CPA_MANAGEMENT_KEY is set; absent turns models and budgets off. */
  cpa?: {
    baseUrl: string;
    managementKey: string;
    d7Decision: string | null;
    /** The cpa-key-billing route every model key is bound to; null binds none. */
    userKeyRoute: string | null;
    /** The cpa-key-billing route every other CPA access key is bound to; null binds none. */
    serviceKeyRoute: string | null;
  };
  /** Present only when WORKSPACES_ENABLED=true; absent turns per-user workspaces off. */
  workspaces?: {
    namespace: string;
    image: string;
    oidcClientId: string;
    /** The default for a new workspace row; the row's own value rules after that. */
    idleMinutes: number;
    maxRunning: number;
    /** The request of a new workspace claim. */
    storage: string;
    /** Our own PostHog for the workspace web UI; absent turns analytics off. */
    analytics?: { posthogKey: string; posthogHost: string };
    /** WORKSPACE_CONNECT_FENCE: the workspace page's route adds a connect-src policy. */
    connectFence: boolean;
    /** WORKSPACE_TOOLS: the five pod tools on `member-tools` (D82). */
    tools: boolean;
    /** One pinned commit of the org's skill repo, fetched at each workspace start; absent turns org skills off. */
    skills?: { repo: string; commit: string; path: string };
  };
  /** Present only when OCW_AUTOMATION_IMAGE is set; absent turns automations off. */
  automations?: {
    image: string;
    namespace: string;
    limitPerUser: number;
    agentLimitPerUser: number;
  };
  /** Present only when DESKTOP_BRAND_ACCENT or DESKTOP_BRAND_LOGO_FILE is set. */
  desktop?: { brandAccent?: string; brandLogoFile?: string };
};

/** The desktop client's brandAccentColorValues; a server test checks the client accepts each. */
export const BRAND_ACCENTS = [
  "blue",
  "crimson",
  "cyan",
  "gold",
  "grass",
  "green",
  "indigo",
  "iris",
  "jade",
  "lime",
  "mint",
  "orange",
  "pink",
  "plum",
  "purple",
  "red",
  "ruby",
  "sky",
  "teal",
  "tomato",
  "violet",
  "yellow",
] as const;

export type UpstreamClient = { clientId: string; clientSecret: string };
export type UpstreamClients = {
  github?: UpstreamClient;
  google?: UpstreamClient;
  microsoft?: UpstreamClient & { tenantId: string };
  slack?: UpstreamClient;
  canva?: UpstreamClient;
  hubspot?: UpstreamClient;
  asana?: UpstreamClient;
  box?: UpstreamClient;
  zoom?: UpstreamClient;
  dropbox?: UpstreamClient;
};

const AUTH_SECRET_ENTRY = /^(\d+):(.{32,})$/;

/** Parses `<version>:<secret>[,…]`, newest first; each secret is at least 32 characters. */
export function parseAuthSecrets(raw: string): AuthSecret[] {
  return raw.split(",").map((entry) => {
    const m = AUTH_SECRET_ENTRY.exec(entry.trim());
    if (!m) {
      // Names the variable, never the value.
      throw new ConfigError(
        "AUTH_SECRETS entries must be <version>:<secret>, each secret at least 32 characters",
        ["AUTH_SECRETS"],
      );
    }
    return { version: Number(m[1]), value: m[2] ?? "" };
  });
}

const KEK_ID = /^k[0-9]{1,4}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Parses `<id>:<base64>[,…]`. The first entry is the current key. */
export function parseKeyring(raw: string): Keyring {
  const fail = () =>
    new ConfigError(
      "KEY_ENCRYPTION_KEYS entries must be unique k<n>:<base64 of 32 bytes>",
      ["KEY_ENCRYPTION_KEYS"],
    );
  const keys = new Map<string, Buffer>();
  for (const entry of raw.split(",")) {
    const colon = entry.indexOf(":");
    const id = entry.slice(0, colon).trim();
    const b64 = entry.slice(colon + 1).trim();
    if (colon < 0 || !KEK_ID.test(id) || !BASE64.test(b64) || keys.has(id)) {
      throw fail();
    }
    const key = Buffer.from(b64, "base64");
    if (key.length !== 32) throw fail();
    keys.set(id, key);
  }
  const current = keys.keys().next().value;
  if (current === undefined) throw fail();
  return { current, keys };
}

/** SHA-256 of PostHog keys that must never be configured: upstream OpenWork's own project key. */
export const REFUSED_ANALYTICS_KEY_SHA256: readonly string[] = [
  "39e3249059a1bf0f38d203ab3d7ffb2cb2e4a7da35587f5cafad95e61745cd28",
];

export function isRefusedAnalyticsKey(
  key: string,
  refused: readonly string[],
): boolean {
  return refused.includes(createHash("sha256").update(key).digest("hex"));
}

const isPosthogHost = (u: string) => {
  if (!URL.canParse(u) || /[?#]/.test(u)) return false;
  const url = new URL(u);
  return (
    url.protocol === "https:" && url.username === "" && url.password === ""
  );
};

// home-cluster's route admission admits only these origins in the fence's connect-src.
const FENCE_ORIGIN = /^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/;

const succeeds = (f: () => unknown) => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};

const secureOrigin = z
  .string()
  .refine(isSecureUrl)
  .transform((u) => new URL(u).origin);
const nonEmpty = z.string().min(1);
const list = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");
// Exact URIs only: a wildcard would open every backend's pages to desktops and workspaces. A backend is a Kubernetes name, so a typo stops the server.
const APP_RESOURCE =
  /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?=ui:\/\/[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/;
const ipOrCidr = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);

const schema = z
  .object({
    PUBLIC_URL: secureOrigin,
    ADMIN_URL: secureOrigin,
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//),
    DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(100).default(20),
    AUTH_SECRETS: z
      .string()
      .refine((s) => succeeds(() => parseAuthSecrets(s)))
      .transform(parseAuthSecrets),
    KEY_ENCRYPTION_KEYS: z
      .string()
      .refine((s) => succeeds(() => parseKeyring(s)))
      .transform(parseKeyring),
    POCKET_ID_ISSUER: z.string().refine(isSecureUrl),
    POCKET_ID_CLIENT_ID: nonEmpty.default("open-cowork"),
    POCKET_ID_CLIENT_SECRET: nonEmpty,
    POCKET_ID_API_KEY: nonEmpty,
    POCKET_ID_USERS_GROUP: nonEmpty.default("cowork_users"),
    POCKET_ID_ADMINS_GROUP: nonEmpty.default("cowork_admins"),
    POCKET_ID_GROUP_PREFIX: nonEmpty.default("cowork_"),
    POCKET_ID_SYNC_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(3600)
      .default(300),
    COWORK_ORG_ID: z
      .string()
      .regex(/^[a-z0-9_-]{1,64}$/)
      .default("org_cowork"),
    COWORK_ORG_SLUG: z
      .string()
      .regex(/^[a-z0-9-]{1,64}$/)
      .default("cowork"),
    COWORK_ORG_NAME: z.string().min(1).max(100).default("CoWork"),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    CLIENT_IP_HEADER: z
      .string()
      .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/)
      .transform((h) => h.toLowerCase())
      .default("x-forwarded-for"),
    CLIENT_IP_TRUSTED_PROXIES: z
      .string()
      .default("")
      .transform(list)
      .pipe(z.array(ipOrCidr)),
    MCP_INTROSPECTION_CLIENT_ID: nonEmpty.default("vmcp-tools"),
    MCP_INTROSPECTION_CLIENT_SECRET: nonEmpty.optional(),
    MCP_NAMESPACE: nonEmpty.default("mcp"),
    MCP_POLICY_NAME: nonEmpty.default("mcp-policy"),
    MCP_VMCP_NAME: nonEmpty.default("tools"),
    MCP_EXCHANGE_CLIENT_SECRET: nonEmpty.optional(),
    MCP_APP_RESOURCES: z
      .string()
      .default("")
      .transform(list)
      .pipe(z.array(z.string().regex(APP_RESOURCE)))
      .transform((pairs) =>
        pairs.map((p) => {
          const eq = p.indexOf("=");
          return { backend: p.slice(0, eq), uri: p.slice(eq + 1) };
        }),
      ),
    INTERNAL_PORT: z.coerce.number().int().min(1).max(65535).default(8081),
    UPSTREAM_GITHUB_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_GITHUB_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_GOOGLE_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_GOOGLE_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_MICROSOFT_TENANT_ID: z.uuid().optional(),
    UPSTREAM_MICROSOFT_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_MICROSOFT_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_SLACK_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_SLACK_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_CANVA_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_CANVA_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_HUBSPOT_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_HUBSPOT_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_ASANA_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_ASANA_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_BOX_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_BOX_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_ZOOM_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_ZOOM_CLIENT_SECRET: nonEmpty.optional(),
    UPSTREAM_DROPBOX_CLIENT_ID: nonEmpty.optional(),
    UPSTREAM_DROPBOX_CLIENT_SECRET: nonEmpty.optional(),
    // In-cluster, so plain http is allowed.
    CPA_BASE_URL: z
      .url({ protocol: /^https?$/ })
      .default("http://cliproxyapi.llms.svc.cluster.local:8317"),
    CPA_MANAGEMENT_KEY: nonEmpty.optional(),
    OCW_D7_DECISION: z.string().optional(),
    CPA_USER_KEY_ROUTE: z.string().trim().max(512).optional(),
    CPA_SERVICE_KEY_ROUTE: z.string().trim().max(512).optional(),
    WORKSPACES_ENABLED: z.string().optional(),
    WORKSPACE_NAMESPACE: nonEmpty.default("workspaces"),
    WORKSPACE_IMAGE: nonEmpty.optional(),
    WORKSPACE_OIDC_CLIENT_ID: nonEmpty.optional(),
    // The bounds of app.workspaces.idle_minutes.
    WORKSPACE_IDLE_MINUTES: z.coerce
      .number()
      .int()
      .min(5)
      .max(1440)
      .default(30),
    WORKSPACE_MAX_RUNNING: z.coerce.number().int().min(1).default(3),
    WORKSPACE_STORAGE: z
      .string()
      .regex(/^[1-9][0-9]*(Mi|Gi|Ti)$/)
      .default("10Gi"),
    WORKSPACE_ANALYTICS_POSTHOG_KEY: z
      .string()
      .regex(/^phc_[A-Za-z0-9]{20,}$/)
      .optional(),
    // PostHog's api_host is often a reverse proxy under a path, so the path is kept.
    WORKSPACE_ANALYTICS_POSTHOG_HOST: z
      .string()
      .refine(isPosthogHost)
      .transform((u) => {
        const url = new URL(u);
        return url.origin + url.pathname.replace(/\/+$/, "");
      })
      .optional(),
    WORKSPACE_CONNECT_FENCE: z
      .enum(["1", "true", "0", "false"])
      .optional()
      .transform((f) => f === "1" || f === "true"),
    WORKSPACE_TOOLS: z
      .enum(["1", "true", "0", "false"])
      .optional()
      .transform((f) => f === "1" || f === "true"),
    DESKTOP_RUNNERS: z
      .enum(["1", "true", "0", "false"])
      .optional()
      .transform((f) => f === "1" || f === "true"),
    COMPUTERS: z
      .enum(["1", "true", "0", "false"])
      .optional()
      .transform((f) => f === "1" || f === "true"),
    DESKTOP_AUTOMATIONS: z
      .enum(["1", "true", "0", "false"])
      .optional()
      .transform((f) => f === "1" || f === "true"),
    MEMBER_SKILLS: z
      .enum(["1", "true", "0", "false"])
      .optional()
      .transform((f) => f === "1" || f === "true"),
    // https only, with no credentials, port, query or fragment; it cannot start with a dash.
    WORKSPACE_SKILLS_REPO: z
      .string()
      .regex(/^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~-]+)+$/)
      .optional(),
    // A branch or tag would let the set change with no review.
    WORKSPACE_SKILLS_COMMIT: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional(),
    // Relative, and no segment starts with a dot, so no `..`.
    WORKSPACE_SKILLS_PATH: z
      .string()
      .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/)
      .default("skills"),
    // A tag alone can move; the digest pins what every CronJob runs.
    OCW_AUTOMATION_IMAGE: z
      .string()
      .regex(/@sha256:[0-9a-f]{64}$/)
      .optional(),
    OCW_AUTOMATION_NAMESPACE: nonEmpty.default("automations"),
    // 0 stops member creates; admin creates are never limited.
    OCW_AUTOMATION_LIMIT_PER_USER: z.coerce
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(10),
    // 0 stops agent creates.
    OCW_AGENT_LIMIT_PER_USER: z.coerce
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(5),
    DESKTOP_BRAND_ACCENT: z.enum(BRAND_ACCENTS).optional(),
    // The extension picks the logo route's content type.
    DESKTOP_BRAND_LOGO_FILE: z
      .string()
      .refine((p) => isAbsolute(p) && /\.(png|svg)$/.test(p))
      .optional(),
  })
  .superRefine((v, ctx) => {
    // The same id would bind model keys to the route that denies them the API key.
    if (
      v.CPA_USER_KEY_ROUTE &&
      v.CPA_USER_KEY_ROUTE === v.CPA_SERVICE_KEY_ROUTE
    )
      ctx.addIssue({
        code: "custom",
        path: ["CPA_SERVICE_KEY_ROUTE"],
        message: "must differ from CPA_USER_KEY_ROUTE",
      });
    const key = v.WORKSPACE_ANALYTICS_POSTHOG_KEY;
    const host = v.WORKSPACE_ANALYTICS_POSTHOG_HOST;
    if ((key === undefined) !== (host === undefined))
      ctx.addIssue({
        code: "custom",
        path: [
          key === undefined
            ? "WORKSPACE_ANALYTICS_POSTHOG_KEY"
            : "WORKSPACE_ANALYTICS_POSTHOG_HOST",
        ],
        message: "set both or neither",
      });
    // Refuse to start rather than have every fenced route refused at admission.
    if (
      v.WORKSPACE_CONNECT_FENCE &&
      host !== undefined &&
      !(URL.canParse(host) && FENCE_ORIGIN.test(new URL(host).origin))
    )
      for (const name of [
        "WORKSPACE_ANALYTICS_POSTHOG_HOST",
        "WORKSPACE_CONNECT_FENCE",
      ])
        ctx.addIssue({
          code: "custom",
          path: [name],
          message: "not admitted by the connect fence",
        });
    // Without the exchange the helper never learns who calls, so no member would see their own skills.
    if (v.MEMBER_SKILLS)
      for (const name of [
        "MCP_INTROSPECTION_CLIENT_SECRET",
        "MCP_EXCHANGE_CLIENT_SECRET",
      ] as const)
        if (v[name] === undefined)
          ctx.addIssue({
            code: "custom",
            path: [name],
            message: "required by MEMBER_SKILLS",
          });
    const repo = v.WORKSPACE_SKILLS_REPO;
    if ((repo === undefined) !== (v.WORKSPACE_SKILLS_COMMIT === undefined))
      ctx.addIssue({
        code: "custom",
        path: [
          repo === undefined
            ? "WORKSPACE_SKILLS_REPO"
            : "WORKSPACE_SKILLS_COMMIT",
        ],
        message: "set both or neither",
      });
    if (v.WORKSPACES_ENABLED === "true") {
      for (const name of [
        "WORKSPACE_IMAGE",
        "WORKSPACE_OIDC_CLIENT_ID",
      ] as const)
        if (v[name] === undefined)
          ctx.addIssue({ code: "custom", path: [name], message: "required" });
      // Workspace hosts are ws-<slug>.<parent of the public host>.
      if (
        URL.canParse(v.PUBLIC_URL) &&
        !new URL(v.PUBLIC_URL).hostname.includes(".")
      )
        ctx.addIssue({
          code: "custom",
          path: ["PUBLIC_URL"],
          message: "no parent domain",
        });
    }
    // A failed field refine doesn't stop this from running, so the raw value can still be unparsable.
    if (!URL.canParse(v.ADMIN_URL) || !URL.canParse(v.PUBLIC_URL)) return;
    if (new URL(v.ADMIN_URL).host === new URL(v.PUBLIC_URL).host) {
      ctx.addIssue({
        code: "custom",
        path: ["ADMIN_URL"],
        message: "same host",
      });
    }
  });

function client(
  clientId: string | undefined,
  clientSecret: string | undefined,
): UpstreamClient | undefined {
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

type Env = z.output<typeof schema>;

/** Every variable in the config schema; repo-rules.test.ts compares them with docs/setup.md. */
export const ENV_NAMES = Object.keys(schema.shape);

function upstreamOf(v: Env): UpstreamClients | undefined {
  const ms = client(
    v.UPSTREAM_MICROSOFT_CLIENT_ID,
    v.UPSTREAM_MICROSOFT_CLIENT_SECRET,
  );
  const all: UpstreamClients = {
    github: client(
      v.UPSTREAM_GITHUB_CLIENT_ID,
      v.UPSTREAM_GITHUB_CLIENT_SECRET,
    ),
    google: client(
      v.UPSTREAM_GOOGLE_CLIENT_ID,
      v.UPSTREAM_GOOGLE_CLIENT_SECRET,
    ),
    microsoft:
      ms && v.UPSTREAM_MICROSOFT_TENANT_ID
        ? { ...ms, tenantId: v.UPSTREAM_MICROSOFT_TENANT_ID }
        : undefined,
    slack: client(v.UPSTREAM_SLACK_CLIENT_ID, v.UPSTREAM_SLACK_CLIENT_SECRET),
    canva: client(v.UPSTREAM_CANVA_CLIENT_ID, v.UPSTREAM_CANVA_CLIENT_SECRET),
    hubspot: client(
      v.UPSTREAM_HUBSPOT_CLIENT_ID,
      v.UPSTREAM_HUBSPOT_CLIENT_SECRET,
    ),
    asana: client(v.UPSTREAM_ASANA_CLIENT_ID, v.UPSTREAM_ASANA_CLIENT_SECRET),
    box: client(v.UPSTREAM_BOX_CLIENT_ID, v.UPSTREAM_BOX_CLIENT_SECRET),
    zoom: client(v.UPSTREAM_ZOOM_CLIENT_ID, v.UPSTREAM_ZOOM_CLIENT_SECRET),
    dropbox: client(
      v.UPSTREAM_DROPBOX_CLIENT_ID,
      v.UPSTREAM_DROPBOX_CLIENT_SECRET,
    ),
  };
  const set = Object.entries(all).filter(([, c]) => c !== undefined);
  return set.length > 0 ? Object.fromEntries(set) : undefined;
}

/** Reads and validates the whole environment. Errors name variables, never values. */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts: { refusedAnalyticsKeys?: readonly string[] } = {},
): Config {
  const v = parse(schema, env);
  const posthogKey = v.WORKSPACE_ANALYTICS_POSTHOG_KEY;
  if (
    posthogKey !== undefined &&
    isRefusedAnalyticsKey(
      posthogKey,
      opts.refusedAnalyticsKeys ?? REFUSED_ANALYTICS_KEY_SHA256,
    )
  ) {
    throw new ConfigError(
      "WORKSPACE_ANALYTICS_POSTHOG_KEY is a refused key; use your own PostHog project",
      ["WORKSPACE_ANALYTICS_POSTHOG_KEY"],
    );
  }
  return {
    publicUrl: v.PUBLIC_URL,
    adminUrl: v.ADMIN_URL,
    databaseUrl: v.DATABASE_URL,
    databasePoolMax: v.DATABASE_POOL_MAX,
    authSecrets: v.AUTH_SECRETS,
    keyring: v.KEY_ENCRYPTION_KEYS,
    pocketId: {
      issuer: v.POCKET_ID_ISSUER,
      clientId: v.POCKET_ID_CLIENT_ID,
      clientSecret: v.POCKET_ID_CLIENT_SECRET,
      apiKey: v.POCKET_ID_API_KEY,
      usersGroup: v.POCKET_ID_USERS_GROUP,
      adminsGroup: v.POCKET_ID_ADMINS_GROUP,
      groupPrefix: v.POCKET_ID_GROUP_PREFIX,
      syncSeconds: v.POCKET_ID_SYNC_SECONDS,
    },
    org: {
      id: v.COWORK_ORG_ID,
      slug: v.COWORK_ORG_SLUG,
      name: v.COWORK_ORG_NAME,
    },
    port: v.PORT,
    clientIpHeader: v.CLIENT_IP_HEADER,
    clientIpTrustedProxies: v.CLIENT_IP_TRUSTED_PROXIES,
    desktopRunners: v.DESKTOP_RUNNERS,
    computers: v.COMPUTERS,
    desktopAutomations: v.DESKTOP_AUTOMATIONS,
    mcp: v.MCP_INTROSPECTION_CLIENT_SECRET
      ? {
          introspection: {
            clientId: v.MCP_INTROSPECTION_CLIENT_ID,
            clientSecret: v.MCP_INTROSPECTION_CLIENT_SECRET,
          },
          namespace: v.MCP_NAMESPACE,
          policyName: v.MCP_POLICY_NAME,
          vmcpName: v.MCP_VMCP_NAME,
          exchangeClientSecret: v.MCP_EXCHANGE_CLIENT_SECRET,
          internalPort: v.INTERNAL_PORT,
          appResources: v.MCP_APP_RESOURCES,
          memberSkills: v.MEMBER_SKILLS,
        }
      : undefined,
    upstream: upstreamOf(v),
    cpa: v.CPA_MANAGEMENT_KEY
      ? {
          baseUrl: v.CPA_BASE_URL,
          managementKey: v.CPA_MANAGEMENT_KEY,
          d7Decision: v.OCW_D7_DECISION?.trim() || null,
          userKeyRoute: v.CPA_USER_KEY_ROUTE || null,
          serviceKeyRoute: v.CPA_SERVICE_KEY_ROUTE || null,
        }
      : undefined,
    workspaces:
      v.WORKSPACES_ENABLED === "true" &&
      v.WORKSPACE_IMAGE !== undefined &&
      v.WORKSPACE_OIDC_CLIENT_ID !== undefined
        ? {
            namespace: v.WORKSPACE_NAMESPACE,
            image: v.WORKSPACE_IMAGE,
            oidcClientId: v.WORKSPACE_OIDC_CLIENT_ID,
            idleMinutes: v.WORKSPACE_IDLE_MINUTES,
            maxRunning: v.WORKSPACE_MAX_RUNNING,
            storage: v.WORKSPACE_STORAGE,
            analytics:
              posthogKey !== undefined &&
              v.WORKSPACE_ANALYTICS_POSTHOG_HOST !== undefined
                ? {
                    posthogKey,
                    posthogHost: v.WORKSPACE_ANALYTICS_POSTHOG_HOST,
                  }
                : undefined,
            connectFence: v.WORKSPACE_CONNECT_FENCE,
            tools: v.WORKSPACE_TOOLS,
            skills:
              v.WORKSPACE_SKILLS_REPO !== undefined &&
              v.WORKSPACE_SKILLS_COMMIT !== undefined
                ? {
                    repo: v.WORKSPACE_SKILLS_REPO,
                    commit: v.WORKSPACE_SKILLS_COMMIT,
                    path: v.WORKSPACE_SKILLS_PATH,
                  }
                : undefined,
          }
        : undefined,
    automations: v.OCW_AUTOMATION_IMAGE
      ? {
          image: v.OCW_AUTOMATION_IMAGE,
          namespace: v.OCW_AUTOMATION_NAMESPACE,
          limitPerUser: v.OCW_AUTOMATION_LIMIT_PER_USER,
          agentLimitPerUser: v.OCW_AGENT_LIMIT_PER_USER,
        }
      : undefined,
    desktop:
      v.DESKTOP_BRAND_ACCENT || v.DESKTOP_BRAND_LOGO_FILE
        ? {
            ...(v.DESKTOP_BRAND_ACCENT && {
              brandAccent: v.DESKTOP_BRAND_ACCENT,
            }),
            ...(v.DESKTOP_BRAND_LOGO_FILE && {
              brandLogoFile: v.DESKTOP_BRAND_LOGO_FILE,
            }),
          }
        : undefined,
  };
}
