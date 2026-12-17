type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const permissionOf = (config: object) =>
  (config as { permission?: unknown }).permission;

/** OpenCode's permission key for a tool on the org's `tools` server (`mcpAction` in the server's `automations/render.ts`), or for all of a backend's tools. */
export const askKey = (backend: string, tool: string | null): string => {
  const name = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");
  return tool === null
    ? `tools_${name(backend)}_*`
    : `tools_${name(`${backend}_${tool}`)}`;
};

/** The org tool keys set to `"ask"`. */
export function askKeysOf(config: object): string[] {
  const permission = permissionOf(config);
  return isObj(permission)
    ? Object.keys(permission).filter(
        (k) => k.startsWith("tools_") && permission[k] === "ask",
      )
    : [];
}

/** OpenCode's wildcards (its `util/wildcard.ts`): `*` is any text, `?` is one character, a trailing ` *` is optional. Case is ignored, as OpenCode does on Windows. */
const matches = (pattern: string, text: string) =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*+/g, ".*")
      .replaceAll("?", ".")
      .replace(/ \.\*$/, "( .*)?")}$`,
    "si",
  ).test(text);

/** Whether a rule denies an MCP call, whose only resource is `*`. */
const denies = (rule: unknown) =>
  rule === "deny" ||
  (isObj(rule) &&
    Object.entries(rule).some(([p, a]) => a === "deny" && matches(p, "*")));

/** Whether an ask on `key` would come after the deny on `pattern`, and so undo it. */
function undoes(key: string, pattern: string): boolean {
  if (!key.endsWith("*")) return matches(pattern, key);
  const [k, p] = [key.toLowerCase(), pattern.toLowerCase()];
  const wildcard = p.search(/[*?]/);
  return (
    // Under this backend but no longer than its wildcard, so it can sort first.
    (p.length <= k.length && p.startsWith(k.slice(0, -1))) ||
    (wildcard >= 0 &&
      wildcard < k.length - 1 &&
      k.startsWith(p.slice(0, wildcard)))
  );
}

/**
 * `config` with `key` set to ask: null when `permission` is one rule for every
 * tool, and `config` itself when a deny already covers `key`. OpenCode lets the
 * last matching rule win, and the database stores shorter keys first, so an ask
 * would undo a broader deny wherever it is written.
 */
export function withAsk(config: object, key: string): object | null {
  const permission = permissionOf(config) ?? {};
  if (!isObj(permission)) return null;
  const covered = Object.entries(permission).some(([pattern, rule]) =>
    pattern === key
      ? denies(rule) || (isObj(rule) && Object.values(rule).includes("deny"))
      : denies(rule) && undoes(key, pattern),
  );
  return covered
    ? config
    : { ...config, permission: { ...permission, [key]: "ask" } };
}

/** `config` without the ask on `key`; a deny there stays, and an emptied `permission` goes. */
export function withoutAsk(config: object, key: string): object {
  const { permission, ...others } = config as { permission?: unknown };
  if (!isObj(permission) || permission[key] !== "ask") return config;
  const { [key]: _, ...rest } = permission;
  return Object.keys(rest).length === 0
    ? others
    : { ...config, permission: rest };
}
