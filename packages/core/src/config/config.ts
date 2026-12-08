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
  authSecrets: AuthSecret[];
  keyring: Keyring;
  pocketId: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    apiKey: string;
    usersGroup: string;
    adminsGroup: string;
    syncSeconds: number;
  };
  org: { id: string; slug: string; name: string };
  port: number;
  clientIpHeader: string;
  clientIpTrustedProxies: string[];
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
const ipOrCidr = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);

const schema = z
  .object({
    PUBLIC_URL: secureOrigin,
    ADMIN_URL: secureOrigin,
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//),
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
  })
  .superRefine((v, ctx) => {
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

/** Reads and validates the whole environment. Errors name variables, never values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const v = parse(schema, env);
  return {
    publicUrl: v.PUBLIC_URL,
    adminUrl: v.ADMIN_URL,
    databaseUrl: v.DATABASE_URL,
    authSecrets: v.AUTH_SECRETS,
    keyring: v.KEY_ENCRYPTION_KEYS,
    pocketId: {
      issuer: v.POCKET_ID_ISSUER,
      clientId: v.POCKET_ID_CLIENT_ID,
      clientSecret: v.POCKET_ID_CLIENT_SECRET,
      apiKey: v.POCKET_ID_API_KEY,
      usersGroup: v.POCKET_ID_USERS_GROUP,
      adminsGroup: v.POCKET_ID_ADMINS_GROUP,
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
  };
}
