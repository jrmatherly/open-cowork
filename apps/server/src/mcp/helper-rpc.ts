// Type-only imports: the built file also runs alone in the ToolHive smoke test's stub.
import type { ConnectionActionPayload } from "@open-cowork/contract";
import type { OrgSkill, SkillCatalog } from "../skills/catalog.js";

/**
 * The stateless JSON-RPC behind vMCP's composite tools. The stock desktop's
 * health probe needs the names `search_capabilities` and `execute_capability`;
 * it never calls them. The org's real tools are already listed beside them, so
 * neither tool dispatches anything: each tells the model to call the listed tool.
 * `get_skill` and `list_skills` answer from the caller's catalog, the org's
 * skills plus their own private ones, which is also served as `skill://`
 * resources for the desktop's native skill sync.
 * `agent://index.json` gives the desktop the org's agents, and `PAGE_INDEX_URI` the
 * services whose app pages it may open.
 */

export const HELPER_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2025-11-25",
] as const;

export type Id = string | number | null;
export type Reply = { status: 200 | 202 | 400; body: object | null };
type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: object;
  isError?: true;
};

const READ_ONLY = { readOnlyHint: true };

const TOOLS = [
  {
    name: "search_capabilities",
    description:
      "Find tools your organization granted you. They are already listed on this server.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, intent: { type: "string" } },
    },
    annotations: READ_ONLY,
  },
  {
    name: "execute_capability",
    description:
      "Run one granted tool by `<backend>:<tool>`. Prefer calling the listed tool directly.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, arguments: { type: "object" } },
      required: ["name"],
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_skill",
    description:
      "Read one skill's full instructions by name or capability, your organization's or your own.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_skills",
    description:
      "List the skills you can use, your organization's and your own.",
    inputSchema: { type: "object", properties: {} },
    annotations: READ_ONLY,
  },
];

const EMPTY: SkillCatalog = {
  revision: null,
  pluginName: "",
  skills: [],
  agents: [],
  skippedAgents: [],
};
const SEARCH_HEAD =
  "Your organization's tools are already listed on this server. Call them by their listed names";
const SEARCH_TEXT = `${SEARCH_HEAD}; this search has nothing more to add.`;
const NO_SKILLS = "No organization skills are available on this server.";
// The client's system prompt has the model read `create-skill` here before it creates one. The text must hold with MEMBER_SKILLS off too.
const CREATORS = new Set(["create-skill", "skill-creator"]);
const CREATE_TEXT =
  "Skills can't be created through this server. If your organization lets members create skills, create one in the OpenWork desktop app, under Library, Add, Skill.";
const GET_USAGE = 'get_skill takes {"name": "<skill name>"}.';
// A skill is asked for as `skill:<name>` or by its `plugin:<id>:<name>` capability; a backend may be named `plugin`.
const SKILL_NAME = /^(skill:|plugin:[^:]*:)/;
const USAGE_TEXT =
  'execute_capability takes {"name": "<backend>:<tool>", "arguments": {...}}. Call the listed tool directly instead.';
const NAME = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const text = (s: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: s }],
  ...(isError && { isError: true as const }),
});

/** vMCP's composite steps pass arguments as a JSON string; a direct call passes an object. */
export function parsed(
  raw: unknown,
): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw !== "string") return { ok: true, value: raw };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

const skillLine = (s: OrgSkill) =>
  `- ${s.name} (${s.capability}): ${s.description}`;

function skillText(name: string, catalog: SkillCatalog): ToolResult {
  const skill = catalog.skills.find(
    (s) =>
      name === s.name || name === `skill:${s.name}` || name === s.capability,
  );
  if (skill !== undefined) return text(skill.markdown);
  if (CREATORS.has(name.replace(SKILL_NAME, "")))
    return text(CREATE_TEXT, true);
  return text(
    catalog.skills.length === 0
      ? NO_SKILLS
      : `No skill named "${name}". Call list_skills to see the names.`,
    true,
  );
}

function getSkill(rawArgs: unknown, catalog: SkillCatalog): ToolResult {
  const args = parsed(rawArgs);
  if (!args.ok || !isRecord(args.value) || typeof args.value.name !== "string")
    return text(GET_USAGE, true);
  return skillText(args.value.name, catalog);
}

const listSkills = (catalog: SkillCatalog): ToolResult =>
  text(
    catalog.skills.length === 0
      ? NO_SKILLS
      : catalog.skills.map(skillLine).join("\n"),
  );

function searchCapabilities(
  rawArgs: unknown,
  catalog: SkillCatalog,
): ToolResult {
  if (catalog.skills.length === 0) return text(SEARCH_TEXT);
  const args = parsed(rawArgs);
  const query =
    args.ok && isRecord(args.value) && typeof args.value.query === "string"
      ? args.value.query
      : "";
  // A Go template prints `<no value>` for a parameter the caller left out.
  const words = (query === "<no value>" ? "" : query)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const hits =
    words.length === 0
      ? []
      : catalog.skills.filter((s) => {
          const hay = `${s.name} ${s.description}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        });
  const skills =
    hits.length === 0
      ? "Skills are listed by list_skills."
      : `Organization skills matching your search:\n${hits.map(skillLine).join("\n")}`;
  return text(`${SEARCH_HEAD}.\n\n${skills}`);
}

/** A composite passes on only the structured object, so today's text goes inside it. */
function withCard(
  r: ToolResult,
  card: ConnectionActionPayload | undefined,
): ToolResult {
  if (card === undefined) return r;
  const structuredContent = {
    text: r.content[0]?.text ?? "",
    connectionStatus: card,
  };
  return { ...text(JSON.stringify(structuredContent)), structuredContent };
}

function executeCapability(
  rawArgs: unknown,
  catalog: SkillCatalog,
): ToolResult {
  const args = parsed(rawArgs);
  if (!args.ok || !isRecord(args.value)) return text(USAGE_TEXT, true);
  const { name } = args.value;
  if (typeof name === "string" && SKILL_NAME.test(name))
    return skillText(name, catalog);
  if (typeof name !== "string" || !NAME.test(name)) {
    return text(USAGE_TEXT, true);
  }
  const inner = parsed(args.value.arguments);
  if (!inner.ok) return text(USAGE_TEXT, true);
  const direct = name.replace(":", "_");
  return text(
    `Call the tool "${direct}" directly; it is listed on this server. execute_capability does not run tools.`,
    true,
  );
}

const INDEX_URI = "skill://index.json";
const AGENT_INDEX_URI = "agent://index.json";
/** Where the client's app host looks for the servers it may open a page on (D108). */
export const PAGE_INDEX_URI = "openwork://connect/mcp-servers/index.json";
const INDEX_SCHEMA =
  "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

/** The client re-encodes served text and checks it against the digest of the raw bytes, so a BOM must survive. */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function skillIndex(catalog: SkillCatalog): string {
  return JSON.stringify({
    $schema: INDEX_SCHEMA,
    skills: catalog.skills
      .filter((s) => s.indexed !== false)
      .map((s) => ({
        name: s.name,
        type: "skill-md",
        description: s.description,
        url: s.url,
        capability: s.capability,
        digest: s.digest,
        size: s.size,
        pluginName: s.pluginName ?? catalog.pluginName,
        ...(s.files.length > 0 && {
          files: s.files.map(({ path, digest, size }) => ({
            path,
            digest,
            size,
          })),
        }),
      })),
  });
}

/** The body the stock client reads at `agent://index.json`. */
export function agentIndex(catalog: SkillCatalog): string {
  return JSON.stringify({
    agents: catalog.agents.map((a) => ({
      pluginId: "plg_orgagents",
      configObjectId: a.configObjectId,
      name: a.name,
      pluginName: "Org agents",
      description: a.description,
      instructions: a.instructions,
      mode: a.mode,
    })),
  });
}

/** One server of the page index; the client requires `name` and `description`, null included. */
export type PageServer = {
  connectionId: string;
  name: string;
  description: null;
  url: string;
  exposeDirectly: false;
};

/** `backends` as the page index lists them, each at its own address on `publicUrl`'s origin. */
export const pageServers = (
  publicUrl: string,
  backends: readonly string[],
): PageServer[] =>
  backends.map((b) => ({
    connectionId: b,
    name: b,
    description: null,
    url: `${new URL(publicUrl).origin}/mcp/agent/connections/${b}`,
    // true would also give the model the service's tools a second time.
    exposeDirectly: false,
  }));

const pageIndex = (servers: readonly PageServer[]) =>
  JSON.stringify({ schemaVersion: "openwork.connect/mcp-servers/1", servers });

/**
 * vMCP fixes a session's resource list when the session opens; a template also
 * reaches a skill added later. When several backends' templates match, the first
 * in text order wins, so the private one must sort before any `skill://{…}`.
 * The second can still lose a late skill to a backend that offers one before it.
 */
const TEMPLATES = [
  { uriTemplate: "skill://private-{id}/SKILL.md", name: "private skill" },
  { uriTemplate: "skill://{name}/{+path}", name: "skill file" },
];

function listResources(
  catalog: SkillCatalog,
  pages: readonly PageServer[],
): object[] {
  return [
    { uri: INDEX_URI, name: "index.json", mimeType: "application/json" },
    // Always listed: no template matches it, and vMCP routes a read only to a backend that offers the URI.
    { uri: AGENT_INDEX_URI, name: "agents.json", mimeType: "application/json" },
    // For every caller, as vMCP routes by this list; the policy alone says who may read it.
    ...(pages.length > 0
      ? [
          {
            uri: PAGE_INDEX_URI,
            name: "pages.json",
            mimeType: "application/json",
          },
        ]
      : []),
    ...catalog.skills.flatMap((s) => [
      { uri: s.url, name: s.name, mimeType: "text/markdown" },
      ...s.files.map((f) => ({ uri: f.url, name: f.path })),
    ]),
  ];
}

function readResource(
  uri: unknown,
  catalog: SkillCatalog,
  pages: readonly PageServer[],
): object | null {
  if (uri === INDEX_URI)
    return { uri, mimeType: "application/json", text: skillIndex(catalog) };
  if (uri === AGENT_INDEX_URI)
    return { uri, mimeType: "application/json", text: agentIndex(catalog) };
  if (uri === PAGE_INDEX_URI && pages.length > 0)
    return { uri, mimeType: "application/json", text: pageIndex(pages) };
  for (const s of catalog.skills) {
    if (uri === s.url)
      return { uri, mimeType: "text/markdown", text: s.markdown };
    const f = s.files.find((f) => f.url === uri);
    if (f === undefined) continue;
    try {
      return { uri, mimeType: "text/plain", text: strictUtf8.decode(f.bytes) };
    } catch {
      return { uri, blob: Buffer.from(f.bytes).toString("base64") };
    }
  }
  return null;
}

export const ok = (id: Id, result: object): Reply => ({
  status: 200,
  body: { jsonrpc: "2.0", id, result },
});
export const fail = (
  id: Id,
  code: number,
  message: string,
  status: 200 | 400 = 200,
): Reply => ({
  status,
  body: { jsonrpc: "2.0", id, error: { code, message } },
});

export function helperRpc(
  body: unknown,
  catalog: SkillCatalog = EMPTY,
  card?: ConnectionActionPayload,
  pages: readonly PageServer[] = [],
): Reply {
  if (
    !isRecord(body) ||
    body.jsonrpc !== "2.0" ||
    typeof body.method !== "string"
  ) {
    return fail(null, -32600, "Invalid Request", 400);
  }
  if (!("id" in body)) return { status: 202, body: null };
  const id = body.id as Id;
  const params = isRecord(body.params) ? body.params : {};
  switch (body.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const version = HELPER_PROTOCOL_VERSIONS.find((v) => v === asked);
      return ok(id, {
        protocolVersion: version ?? "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "openwork-helper", version: "1" },
      });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools: TOOLS });
    case "resources/list":
      return ok(id, { resources: listResources(catalog, pages) });
    case "resources/templates/list":
      return ok(id, { resourceTemplates: TEMPLATES });
    case "resources/read": {
      const content = readResource(params.uri, catalog, pages);
      return content === null
        ? fail(id, -32002, "Resource not found")
        : ok(id, { contents: [content] });
    }
    case "tools/call":
      switch (params.name) {
        case "search_capabilities":
          return ok(
            id,
            withCard(searchCapabilities(params.arguments, catalog), card),
          );
        case "execute_capability":
          return ok(id, executeCapability(params.arguments, catalog));
        case "get_skill":
          return ok(id, getSkill(params.arguments, catalog));
        case "list_skills":
          return ok(id, listSkills(catalog));
        default:
          return fail(id, -32602, "Unknown tool");
      }
    default:
      return fail(id, -32601, "Method not found");
  }
}

/**
 * The stateless JSON-RPC of a backend that has only tools. `call` gets a listed
 * tool's name; only `tools/call` reaches it, so it alone resolves a caller and
 * vMCP's probe (`ocw-probe`) can list the tools.
 */
export async function toolsRpc(
  server: string,
  tools: { name: string }[],
  body: unknown,
  call: (name: string, args: unknown) => Promise<object>,
): Promise<Reply> {
  if (
    !isRecord(body) ||
    body.jsonrpc !== "2.0" ||
    typeof body.method !== "string"
  )
    return fail(null, -32600, "Invalid Request", 400);
  if (!("id" in body)) return { status: 202, body: null };
  const id = body.id as Id;
  const params = isRecord(body.params) ? body.params : {};
  switch (body.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      return ok(id, {
        protocolVersion:
          HELPER_PROTOCOL_VERSIONS.find((v) => v === asked) ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: server, version: "1" },
      });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools });
    case "tools/call": {
      const tool = tools.find((t) => t.name === params.name);
      return tool === undefined
        ? fail(id, -32602, "Unknown tool")
        : ok(id, await call(tool.name, params.arguments));
    }
    default:
      return fail(id, -32601, "Method not found");
  }
}
