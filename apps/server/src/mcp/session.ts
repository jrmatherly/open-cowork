const TIMEOUT_MS = 10_000;

/** The JSON-RPC reply in a JSON or event-stream body; null for an empty one. */
export function parsePayload(raw: string): unknown {
  if (!/^data:/m.test(raw)) return raw.trim() === "" ? null : JSON.parse(raw);
  const frames = raw
    .split(/\r?\n\r?\n/)
    .map((f) =>
      f
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n"),
    )
    .filter((d) => d !== "")
    .map((d) => JSON.parse(d) as unknown);
  return frames.find((f) => f !== null && typeof f === "object" && "id" in f);
}

const payloadOf = async (res: Response) => parsePayload(await res.text());

const SINGLE_VERSION = "2026-07-28";

/** One request to vMCP at `url` without a session, so nothing is opened, shared or closed. */
export function singleRequest(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch,
  clientName: string,
  method: string,
  params: { name?: string; uri?: string; [k: string]: unknown },
  signal: AbortSignal,
): Promise<Response> {
  const name = params.name ?? params.uri;
  return fetchImpl(url, {
    method: "POST",
    signal,
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      "mcp-protocol-version": SINGLE_VERSION,
      "mcp-method": method,
      ...(name !== undefined && { "mcp-name": name }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": SINGLE_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: clientName,
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

/** One request in the session: the reply on HTTP 200, else the status. */
export type Rpc = (
  id: number,
  method: string,
  params: unknown,
) => Promise<unknown | number>;

/**
 * Opens an MCP session at `url` as the desktop does (initialize, then
 * initialized), runs `use`, then ends the session. Answers
 * `initialize_http_<status>` when initialize is refused; a network or JSON
 * error throws.
 */
export async function inSession<T>(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch,
  clientName: string,
  use: (rpc: Rpc) => Promise<T>,
): Promise<T | `initialize_http_${number}`> {
  const base: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${bearer}`,
    "content-type": "application/json",
  };
  const post = (headers: Record<string, string>, body: unknown) =>
    fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  const init = await post(base, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      capabilities: {},
      clientInfo: { name: clientName, version: "1" },
      protocolVersion: "2025-06-18",
    },
  });
  if (init.status !== 200) {
    await init.body?.cancel();
    return `initialize_http_${init.status}`;
  }
  await payloadOf(init);
  const session = init.headers.get("mcp-session-id");
  const version = init.headers.get("mcp-protocol-version");
  const headers = {
    ...base,
    ...(session ? { "mcp-session-id": session } : {}),
    ...(version ? { "mcp-protocol-version": version } : {}),
  };
  try {
    const notice = await post(headers, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    await notice.body?.cancel();
    return await use(async (id, method, params) => {
      const res = await post(headers, { jsonrpc: "2.0", id, method, params });
      if (res.status === 200) return payloadOf(res);
      await res.body?.cancel();
      return res.status;
    });
  } finally {
    if (session) {
      await fetchImpl(url, {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    }
  }
}
