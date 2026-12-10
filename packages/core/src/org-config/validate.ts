export type OrgConfigError = { path: string; message: string };
export type OrgConfigCheck =
  | { ok: true }
  | { ok: false; errors: OrgConfigError[] };

const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 64;
const SCHEMA = "https://opencode.ai/config.json";
const SECRETS = [/ocw_[kmsg]_[A-Za-z0-9_-]{43}/, /\bsk-[A-Za-z0-9_-]{20,}/];
const PER_SURFACE =
  "set per surface by the server (the CLI and workspaces reach /llm/v1 on different ports)";

type Obj = Record<string, unknown>;
const rootError = (message: string): OrgConfigCheck => ({
  ok: false,
  errors: [{ path: "$", message }],
});
const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const tooDeep = (v: unknown, depth: number): boolean =>
  depth > MAX_DEPTH ||
  (typeof v === "object" &&
    v !== null &&
    Object.values(v).some((x) => tooDeep(x, depth + 1)));

/** Every string value and object key under `v`, with its `$.a.b[0]` path. */
function* strings(v: unknown, path: string): Generator<[string, string]> {
  if (typeof v === "string") yield [path, v];
  else if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) yield* strings(x, `${path}[${i}]`);
  } else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      yield [`${path}.${k}`, k];
      yield* strings(x, `${path}.${k}`);
    }
  }
}

/**
 * Checks an org config before it is saved or published. The published config
 * reaches every CLI user and workspace, so it may not use `{file:…}`, an env
 * ref other than `{env:TOKEN}`, or a literal secret, or override what the
 * server sets per user and per surface. It does not stop a local MCP command.
 */
export function validateOrgConfig(json: unknown): OrgConfigCheck {
  if (!isObj(json)) return rootError("config must be an object under 256 KiB");
  // Checked before JSON.stringify, which throws RangeError on deep nesting.
  if (tooDeep(json, 0)) return rootError("config is nested too deeply");
  if (Buffer.byteLength(JSON.stringify(json)) > MAX_BYTES) {
    return rootError("config must be an object under 256 KiB");
  }
  const errors: OrgConfigError[] = [];
  const fail = (path: string, message: string) =>
    errors.push({ path, message });

  for (const [path, s] of strings(json, "$")) {
    for (const m of s.matchAll(/\{\s*env\s*:/gi)) {
      if (!s.startsWith("{env:TOKEN}", m.index)) {
        fail(path, "only {env:TOKEN} is substituted for org users");
        break;
      }
    }
    if (/\{\s*file\s*:/i.test(s)) {
      fail(path, "{file:…} reads the user's disk; not allowed in org config");
    }
    if (SECRETS.some((re) => re.test(s))) {
      fail(path, "looks like a secret; use {env:TOKEN}");
    }
    if (s.includes("\u0000")) fail(path, "contains a NUL character");
  }

  for (const k of ["mcp", "provider"]) {
    if (k in json && !isObj(json[k])) fail(`$.${k}`, "must be an object");
  }

  if (isObj(json.mcp)) {
    for (const [name, entry] of Object.entries(json.mcp)) {
      if (!isObj(entry)) continue;
      for (const [path, s] of strings(entry.headers, `$.mcp.${name}.headers`)) {
        if (s.includes("{env:TOKEN}")) {
          fail(path, "TOKEN is the model key, not an MCP token");
        }
      }
    }
    if ("tools" in json.mcp) {
      fail("$.mcp.tools", "mcp.tools is added per user by the server");
    }
  }

  const ocw = isObj(json.provider) ? json.provider["ocw-llms"] : undefined;
  if (isObj(ocw)) {
    for (const k of ["baseURL", "apiKey"]) {
      if (isObj(ocw.options) && k in ocw.options) {
        fail(`$.provider.ocw-llms.options.${k}`, PER_SURFACE);
      }
    }
    if ("npm" in ocw) fail("$.provider.ocw-llms.npm", PER_SURFACE);
  }

  if ("$schema" in json && json.$schema !== SCHEMA) {
    fail("$.$schema", "unexpected $schema");
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
