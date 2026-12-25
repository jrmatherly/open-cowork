export type OrgConfigError = { path: string; message: string };
export type OrgConfigCheck =
  | { ok: true }
  | { ok: false; errors: OrgConfigError[] };

/** The provider key in config open-cowork writes itself (CLI org config, workspaces, automations). */
export const OCW_PROVIDER_ID = "ocw-llms";
/** The MCP entry name of the org's tools server in a rendered config. */
export const OCW_TOOLS_MCP_ID = "tools";
/** The MCP server name the desktop gives the org's tools server (D58). */
export const OCW_DESKTOP_MCP_ID = "openwork-cloud";

const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 64;
const SCHEMA = "https://opencode.ai/config.json";
const NOT = "not allowed in org config";
/** `orgOnly` rules apply to org config but not to catalogue text. */
const STRING_RULES: [{ test(s: string): boolean }, string, orgOnly?: true][] = [
  [
    /\{\s*env\s*:/i,
    "{env:…} is not allowed; the server adds {env:TOKEN} itself",
  ],
  [
    /\{\s*file\s*:/i,
    "{file:…} reads the user's disk; not allowed in org config",
  ],
  [
    /\$\{/,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: OpenCode's ${VAR} syntax, not a template.
    "${…} expands the user's environment; not allowed in org config",
    true,
  ],
  [
    /ocw_[kmsgr]_[A-Za-z0-9_-]{43}|\bsk-[A-Za-z0-9_-]{20,}/,
    "looks like a secret; not allowed in org config",
  ],
  [{ test: (s) => s.includes("\u0000") }, "contains a NUL character"],
];

/** Why text served from the skill catalogue can't go out: a substitution OpenCode would expand, or a secret. */
export const catalogTextProblem = (s: string): string | undefined =>
  STRING_RULES.find(([rule, , orgOnly]) => !orgOnly && rule.test(s))?.[1];

type Obj = Record<string, unknown>;
type Fail = (path: string, message: string) => void;
/** Checks the value at `path`, reporting through `fail`. */
type Check = (v: unknown, path: string, fail: Fail) => void;

const rootError = (message: string): OrgConfigCheck => ({
  ok: false,
  errors: [{ path: "$", message }],
});
export const isObj = (v: unknown): v is Obj =>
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

const any: Check = () => {};
const is =
  (ok: (v: unknown) => boolean, message: string): Check =>
  (v, path, fail) => {
    if (!ok(v)) fail(path, message);
  };
const refuse =
  (message: string): Check =>
  (_, path, fail) =>
    fail(path, message);
const str = is((v) => typeof v === "string", "must be a string");
const strs = is(
  (v) => Array.isArray(v) && v.every((x) => typeof x === "string"),
  "must be an array of strings",
);
const bool = is((v) => typeof v === "boolean", "must be true or false");
const num = is(
  (v) => typeof v === "number" && Number.isFinite(v),
  "must be a number",
);
/** Like `check`, and each of `keys` must be present (OpenCode refuses the config otherwise). */
const required =
  (keys: string[], check: Check): Check =>
  (v, path, fail) => {
    check(v, path, fail);
    if (!isObj(v)) return;
    for (const k of keys) {
      if (!Object.hasOwn(v, k)) fail(`${path}.${k}`, "is required");
    }
  };
const ocwModel = is(
  (v) => typeof v === "string" && v.startsWith(`${OCW_PROVIDER_ID}/`),
  "must be an ocw-llms/ model",
);

/** An object whose keys are all in `allowed`; any other key fails with `other`. */
const fields =
  (allowed: Record<string, Check>, other = NOT): Check =>
  (v, path, fail) => {
    if (!isObj(v)) return fail(path, "must be an object");
    for (const [k, x] of Object.entries(v)) {
      const check = Object.hasOwn(allowed, k) ? allowed[k] : refuse(other);
      check?.(x, `${path}.${k}`, fail);
    }
  };
/** An object whose every value passes `check` (named agents, commands, models). */
const each =
  (check: Check): Check =>
  (v, path, fail) => {
    if (!isObj(v)) return fail(path, "must be an object");
    for (const [k, x] of Object.entries(v)) check(x, `${path}.${k}`, fail);
  };

const TIGHTEN = "org config may only tighten permissions";
const tightens = (v: unknown) => v === "ask" || v === "deny";
// OpenCode v1's permission schema: these tools take one action, never a pattern map.
const ACTION_ONLY = new Set([
  "todowrite",
  "question",
  "webfetch",
  "websearch",
  "doom_loop",
]);
/** An action, or tools mapped to an action or to `{pattern: action}` (OpenCode v1's shape). */
const permission: Check = (v, path, fail) => {
  if (!isObj(v)) {
    if (!tightens(v)) fail(path, TIGHTEN);
    return;
  }
  for (const [tool, rule] of Object.entries(v)) {
    if (isObj(rule) && !ACTION_ONLY.has(tool)) {
      for (const [pattern, action] of Object.entries(rule)) {
        if (!tightens(action)) fail(`${path}.${tool}.${pattern}`, TIGHTEN);
      }
    } else if (!tightens(rule)) {
      fail(`${path}.${tool}`, TIGHTEN);
    }
  }
};

// OpenCode v1.18.33's FILE_REGEX (config/markdown.ts): a match with a name is attached as a file.
const FILE_REF = /(?<![\w`])@(\.?[^\s`,.]*(?:\.[^\s`,.]+)*)/g;

const template: Check = (v, path, fail) => {
  if (typeof v !== "string") return fail(path, "must be a string");
  if (v.includes("!`")) {
    fail(path, "shell in a command template runs without a permission check");
  }
  if ([...v.matchAll(FILE_REF)].some((m) => m[1])) {
    fail(path, "@ in a command template attaches a file from the user's disk");
  }
};

const urlsOn =
  (origin: string): Check =>
  (v, path, fail) => {
    if (!Array.isArray(v)) return fail(path, "must be an array of URLs");
    for (const [i, s] of v.entries()) {
      const u = typeof s === "string" ? URL.parse(s) : null;
      if (u?.protocol !== "https:" || u.origin !== origin) {
        fail(`${path}[${i}]`, `must be an https URL on ${origin}`);
      }
    }
  };

const THEME_COLORS = [
  "primary",
  "secondary",
  "accent",
  "success",
  "warning",
  "error",
  "info",
];

/** The desktop's onboarding lists: 2 or 3 strings, each `min` to `max` characters after trimming. */
const twoOrThree = (min: number, max: number): Check =>
  is(
    (v) =>
      Array.isArray(v) &&
      v.length >= 2 &&
      v.length <= 3 &&
      v.every(
        (s) =>
          typeof s === "string" &&
          s.trim().length >= min &&
          s.trim().length <= max,
      ),
    min === 0
      ? `must be 2 or 3 strings of at most ${max} characters`
      : `must be 2 or 3 strings of ${min} to ${max} characters`,
  );

const PLUGIN = refuse("plugins run code on the user's machine");
const LOCAL_COMMAND = refuse("runs a local command on the user's machine");
const PROMPT_SOURCE = refuse(
  "loads local files or remote content into prompts",
);

const rootRules = (origin: string): Check =>
  fields({
    $schema: is((v) => v === SCHEMA, "unexpected $schema"),
    provider: fields(
      {
        [OCW_PROVIDER_ID]: fields({
          name: str,
          models: each(
            fields({
              name: str,
              limit: required(
                ["context", "output"],
                fields({ context: num, input: num, output: num }),
              ),
              // shortcut: modalities, status, cost.context_over_200k and the benign keys below are not type-checked; mirror OpenCode's schema if admins hit load errors.
              modalities: any,
              reasoning: bool,
              temperature: bool,
              tool_call: bool,
              attachment: bool,
              cost: required(
                ["input", "output"],
                fields({
                  input: num,
                  output: num,
                  cache_read: num,
                  cache_write: num,
                  context_over_200k: any,
                }),
              ),
              status: any,
            }),
          ),
        }),
      },
      "only the ocw-llms provider is allowed",
    ),
    model: ocwModel,
    small_model: ocwModel,
    enabled_providers: strs,
    disabled_providers: (v, path, fail) => {
      strs(v, path, fail);
      if (Array.isArray(v) && v.includes(OCW_PROVIDER_ID))
        fail(path, "must not include ocw-llms, the org's only provider");
    },
    agent: each(
      fields({
        description: str,
        prompt: str,
        model: ocwModel,
        temperature: num,
        top_p: num,
        mode: is(
          (v) => v === "subagent" || v === "primary" || v === "all",
          'must be "subagent", "primary" or "all"',
        ),
        disable: bool,
        color: is(
          (v) =>
            typeof v === "string" &&
            (/^#[0-9a-fA-F]{6}$/.test(v) || THEME_COLORS.includes(v)),
          "must be a #rrggbb colour or a theme colour",
        ),
        permission,
      }),
    ),
    command: each(
      required(
        ["template"],
        fields({
          template,
          description: str,
          agent: str,
          model: ocwModel,
          subtask: bool,
        }),
      ),
    ),
    instructions: urlsOn(origin),
    permission,
    share: is(
      (v) => v === "disabled" || v === "manual",
      'must be "disabled" or "manual"',
    ),
    autoupdate: is(
      (v) => v === false || v === "notify",
      'must be false or "notify"',
    ),
    default_agent: str,
    snapshot: bool,
    compaction: any,
    tool_output: any,
    attachment: any,
    watcher: any,
    subagent_depth: is(
      (v) => Number.isInteger(v) && (v as number) >= 0,
      "must be a whole number, 0 or more",
    ),
    logLevel: any,
    mcp: refuse(
      "MCP reaches users only through vMCP's tools entry, which the server adds (D12)",
    ),
    plugin: PLUGIN,
    plugins: PLUGIN,
    formatter: LOCAL_COMMAND,
    lsp: LOCAL_COMMAND,
    shell: LOCAL_COMMAND,
    enterprise: refuse("enterprise.url can send every session to another host"),
    server: refuse("changes the user's local OpenCode server"),
    skills: PROMPT_SOURCE,
    references: PROMPT_SOURCE,
    tools: refuse("use permission with ask or deny"),
    experimental: refuse("experimental options are not allowed in org config"),
    autoshare: refuse("shares every session; use share"),
    permissions: refuse("breaks config load for every v1 user"),
    providers: refuse("OpenCode v2 key; use provider"),
    policies: refuse("OpenCode v2 org policies are not supported"),
    agents: refuse("OpenCode v2 key; use agent"),
    mode: refuse("the old name of agent; use agent"),
    // Read by the server for the desktop (D33); renderRemoteConfig strips it.
    ocw_desktop: (v, path, fail) => {
      fields({
        prompt: is(
          (v) => typeof v === "string" && v.length <= 20_000 && v.trim() !== "",
          "must be a string of 1 to 20,000 characters, not all blank",
        ),
        onboardingPrompts: twoOrThree(1, 500),
        onboardingPromptDescriptions: twoOrThree(0, 120),
      })(v, path, fail);
      if (!isObj(v) || !Object.hasOwn(v, "onboardingPromptDescriptions"))
        return;
      const at = `${path}.onboardingPromptDescriptions`;
      const prompts = v.onboardingPrompts;
      const descriptions = v.onboardingPromptDescriptions;
      if (!Array.isArray(prompts)) fail(at, "needs onboardingPrompts");
      // The client drops descriptions whose count differs from the prompts'.
      else if (
        Array.isArray(descriptions) &&
        descriptions.length !== prompts.length
      )
        fail(at, "must have one description per onboarding prompt");
    },
  });

/**
 * Checks an org config before it is saved or published (spec D23). OpenCode
 * merges the published config into every CLI user's and workspace's config
 * with no trust step, so this is an allow-list: only the paths in `rootRules`
 * pass, and no string or key may match `STRING_RULES`. `origin` is the server's
 * public origin, the only host `instructions` may load from. The server adds the
 * model key reference and the MCP tools entry after this check.
 */
export function validateOrgConfig(
  json: unknown,
  { origin }: { origin: string },
): OrgConfigCheck {
  if (!isObj(json)) return rootError("config must be an object under 256 KiB");
  // Checked before JSON.stringify, which throws RangeError on deep nesting.
  if (tooDeep(json, 0)) return rootError("config is nested too deeply");
  if (Buffer.byteLength(JSON.stringify(json)) > MAX_BYTES) {
    return rootError("config must be an object under 256 KiB");
  }
  const errors: OrgConfigError[] = [];
  const fail: Fail = (path, message) => errors.push({ path, message });

  for (const [path, s] of strings(json, "$")) {
    for (const [rule, m] of STRING_RULES) if (rule.test(s)) fail(path, m);
  }
  rootRules(origin)(json, "$", fail);
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
