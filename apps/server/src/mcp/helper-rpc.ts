// No imports: the built file also runs alone in the ToolHive smoke test's stub.

/**
 * The stateless JSON-RPC behind vMCP's two composite tools. The stock desktop's
 * health probe needs the names `search_capabilities` and `execute_capability`;
 * it never calls them. The org's real tools are already listed beside them, so
 * neither tool dispatches anything: each tells the model to call the listed tool.
 */

export const HELPER_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2025-11-25",
] as const;

type Id = string | number | null;
type Reply = { status: 200 | 202 | 400; body: object | null };
type ToolResult = {
  content: { type: "text"; text: string }[];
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
];

const SEARCH_TEXT =
  "Your organization's tools are already listed on this server. Call them by their listed names; this search has nothing more to add.";
const USAGE_TEXT =
  'execute_capability takes {"name": "<backend>:<tool>", "arguments": {...}}. Call the listed tool directly instead.';
const NAME = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const text = (s: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: s }],
  ...(isError && { isError: true as const }),
});

/** vMCP's composite steps pass arguments as a JSON string; a direct call passes an object. */
function parsed(raw: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw !== "string") return { ok: true, value: raw };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function executeCapability(rawArgs: unknown): ToolResult {
  const args = parsed(rawArgs);
  if (!args.ok || !isRecord(args.value)) return text(USAGE_TEXT, true);
  const { name } = args.value;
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

const ok = (id: Id, result: object): Reply => ({
  status: 200,
  body: { jsonrpc: "2.0", id, result },
});
const fail = (
  id: Id,
  code: number,
  message: string,
  status: 200 | 400 = 200,
): Reply => ({
  status,
  body: { jsonrpc: "2.0", id, error: { code, message } },
});

export function helperRpc(body: unknown): Reply {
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
        capabilities: { tools: {} },
        serverInfo: { name: "openwork-helper", version: "1" },
      });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools: TOOLS });
    case "tools/call":
      if (params.name === "search_capabilities")
        return ok(id, text(SEARCH_TEXT));
      if (params.name === "execute_capability") {
        return ok(id, executeCapability(params.arguments));
      }
      return fail(id, -32602, "Unknown tool");
    default:
      return fail(id, -32601, "Method not found");
  }
}
