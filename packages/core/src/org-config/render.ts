import { isObj, OCW_PROVIDER_ID, OCW_TOOLS_MCP_ID } from "./validate.js";

type Obj = Record<string, unknown>;

const own = (o: Obj, k: string) => (Object.hasOwn(o, k) ? o[k] : undefined);

/** `over` deep-merged onto `base`: objects merge, anything else replaces. Keys stay own data, `__proto__` included. */
function merge(base: unknown, over: unknown): unknown {
  if (!isObj(base) || !isObj(over)) return over;
  const keys = new Set([...Object.keys(base), ...Object.keys(over)]);
  return Object.fromEntries(
    [...keys].map((k) => [
      k,
      Object.hasOwn(over, k) ? merge(own(base, k), over[k]) : base[k],
    ]),
  );
}

/** Keys of a model entry that could send its calls somewhere else. */
const MODEL_OWNED = new Set([
  "provider",
  "api",
  "npm",
  "options",
  "headers",
  "id",
]);

const withoutOwned = (m: unknown) =>
  isObj(m)
    ? Object.fromEntries(Object.entries(m).filter(([k]) => !MODEL_OWNED.has(k)))
    : m;

/**
 * The OpenCode config open-cowork serves: the `ocw-llms` provider with the
 * published org config deep-merged over it, then the server-owned values set
 * last. `npm` and `options` (`baseURL`, the given `apiKey` reference) replace whatever was
 * published, each `ocw-llms` model loses the keys that could reroute it, and
 * the `tools` MCP entry replaces any published one, so no published value can
 * redirect model calls or MCP access, validated or not. `enabled_providers` is
 * always `ocw-llms`: OpenCode's built-in provider offers free hosted models
 * outside the org's budgets. `models` null omits the model list; `tools` null
 * adds no MCP entry. `ocw_desktop` is for the desktop, never OpenCode.
 */
export function renderRemoteConfig(input: {
  baseURL: string;
  apiKey: string;
  models: string[] | null;
  published: object | null;
  tools: { url: string; token: string } | null;
}): Obj {
  const base = {
    provider: {
      [OCW_PROVIDER_ID]: {
        name: "Open CoWork",
        ...(input.models !== null && {
          models: Object.fromEntries(input.models.map((id) => [id, {}])),
        }),
      },
    },
  };
  const out = merge(base, input.published ?? {}) as Obj;
  delete out.ocw_desktop;
  const providers = isObj(out.provider) ? out.provider : {};
  const merged = own(providers, OCW_PROVIDER_ID);
  const ocw = isObj(merged) ? merged : {};
  out.provider = {
    ...providers,
    [OCW_PROVIDER_ID]: {
      ...ocw,
      ...(isObj(ocw.models) && {
        models: Object.fromEntries(
          Object.entries(ocw.models).map(([id, m]) => [id, withoutOwned(m)]),
        ),
      }),
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: input.baseURL, apiKey: input.apiKey },
    },
  };
  out.enabled_providers = [OCW_PROVIDER_ID];
  if (input.tools !== null) {
    out.mcp = {
      ...(isObj(out.mcp) ? out.mcp : {}),
      [OCW_TOOLS_MCP_ID]: {
        type: "remote",
        enabled: true,
        url: input.tools.url,
        headers: { Authorization: `Bearer ${input.tools.token}` },
        oauth: false,
      },
    };
  }
  return out;
}
