// The stock desktop's cloud MCP health probe, replayed from its observable steps in the MIT client
// (different-ai/openwork apps/server/src/cloud-mcp-health.ts @ cd51d80, readDirectCloudTools):
// initialize 2025-06-18, notifications/initialized, tools/list, then a check that both direct names are present.

const REQUIRED = ["search_capabilities", "execute_capability"];

async function payloadOf(res: Response): Promise<unknown> {
  const raw = await res.text();
  const sse =
    (res.headers.get("content-type") ?? "").includes("text/event-stream") ||
    /^data:/m.test(raw);
  if (!sse) return raw.trim() === "" ? null : JSON.parse(raw);
  const frames = raw
    .split(/\r?\n\r?\n/)
    .map((f) =>
      f
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n"),
    )
    .filter((d) => d !== "");
  return frames.length === 1
    ? JSON.parse(frames[0] as string)
    : frames.map((f) => JSON.parse(f));
}

function resultOf(payload: unknown): Record<string, unknown> | null {
  const items = Array.isArray(payload) ? payload : [payload];
  for (const item of items) {
    if (item !== null && typeof item === "object" && "result" in item)
      return (item as { result: Record<string, unknown> }).result;
  }
  return null;
}

export async function replayDesktopProbe(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; names: string[]; failure?: string }> {
  const base: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${bearer}`,
    "content-type": "application/json",
  };
  const init = await fetchImpl(url, {
    method: "POST",
    headers: base,
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: {
          name: "openwork-server-cloud-mcp-health",
          version: "1.0.0",
        },
        protocolVersion: "2025-06-18",
      },
    }),
  });
  if (!init.ok)
    return { ok: false, names: [], failure: `initialize_http_${init.status}` };
  await payloadOf(init);
  const session = init.headers.get("mcp-session-id");
  const version = init.headers.get("mcp-protocol-version");
  const headers = {
    ...base,
    ...(session ? { "mcp-session-id": session } : {}),
    ...(version ? { "mcp-protocol-version": version } : {}),
  };
  const notice = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    }),
  });
  if (!notice.ok)
    return {
      ok: false,
      names: [],
      failure: `initialized_http_${notice.status}`,
    };
  const listed = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: 2,
      jsonrpc: "2.0",
      method: "tools/list",
      params: {},
    }),
  });
  if (!listed.ok)
    return {
      ok: false,
      names: [],
      failure: `tools_list_http_${listed.status}`,
    };
  const result = resultOf(await payloadOf(listed));
  const tools = Array.isArray(result?.tools)
    ? (result.tools as { name?: unknown }[])
    : null;
  if (tools === null)
    return { ok: false, names: [], failure: "tools_list_unparsable" };
  const names = tools
    .map((t) => (typeof t.name === "string" ? t.name : ""))
    .filter((n) => n !== "");
  const missing = REQUIRED.filter((n) => !names.includes(n));
  return missing.length === 0
    ? { ok: true, names }
    : { ok: false, names, failure: "cloud_tools_missing" };
}
