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

// The desktop's strict diagnostics probe, reimplemented from its observable behaviour in the MIT client
// (different-ai/openwork apps/server/src/agent-context-cloud-probe.ts @ v0.18.79, performProbe). Failure
// codes keep the client's names. Unlike the client, an HTTP failure is reported as `<stage>_http_<status>`.

const STRICT_VERSION = "2025-06-18";
const STRICT_INIT_ID = "openwork-agent-diagnostics-initialize";
const STRICT_LIST_ID = "openwork-agent-diagnostics-tools-list";
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TOOLS = 100;
const TOOL_ID = /^[A-Za-z][A-Za-z0-9_.:-]*$/;
const SAFE_HEADER = /^[!-~]+$/;

export type StrictProbeResult = {
  ok: boolean;
  failure?: string;
  toolCount: number;
  bytes: number;
  cleanup: boolean;
};

class StrictFailure extends Error {}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function strictJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new StrictFailure("invalid_json");
  }
}

// Exactly one SSE message, of the default event type.
function strictSse(text: string): unknown {
  const messages: unknown[] = [];
  let event = "";
  let data: string[] = [];
  const dispatch = () => {
    if (data.length > 0) {
      if (event && event !== "message") throw new StrictFailure("invalid_json");
      messages.push(strictJson(data.join("\n")));
    }
    event = "";
    data = [];
  };
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (line === "") {
      dispatch();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const raw = colon < 0 ? "" : line.slice(colon + 1);
    const value = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (field === "event") event = value;
    if (field === "data") data.push(value);
  }
  dispatch();
  if (messages.length !== 1) throw new StrictFailure("invalid_json");
  return messages[0];
}

function strictResult(payload: unknown, id: string): Record<string, unknown> {
  if (!isObject(payload) || payload.jsonrpc !== "2.0")
    throw new StrictFailure("invalid_jsonrpc_envelope");
  if (Object.hasOwn(payload, "error")) throw new StrictFailure("jsonrpc_error");
  if (payload.id !== id) throw new StrictFailure("request_id_mismatch");
  if (!isObject(payload.result))
    throw new StrictFailure("invalid_jsonrpc_envelope");
  return payload.result;
}

function strictHeader(
  res: Response,
  name: string,
  max: number,
): string | undefined {
  const v = res.headers.get(name);
  if (v === null) return undefined;
  if (v.length === 0 || v.length > max || !SAFE_HEADER.test(v))
    throw new StrictFailure("invalid_session_header");
  return v;
}

export async function replayStrictProbe(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StrictProbeResult> {
  const base: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${bearer}`,
    "content-type": "application/json",
  };
  let remaining = MAX_RESPONSE_BYTES;
  let toolCount = 0;
  let session: string | undefined;
  let version: string | undefined;

  // shortcut: reads the whole body before checking the shared budget, where the client stops at the
  // chunk that crosses it; the outcome is the same code.
  const readBody = async (res: Response): Promise<string> => {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > remaining)
      throw new StrictFailure("response_too_large");
    remaining -= bytes.byteLength;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new StrictFailure("invalid_utf8");
    }
  };
  const readPayload = async (res: Response): Promise<unknown> => {
    const media = (res.headers.get("content-type") ?? "")
      .split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    if (media !== "application/json" && media !== "text/event-stream")
      throw new StrictFailure("invalid_content_type");
    const text = await readBody(res);
    return media === "text/event-stream" ? strictSse(text) : strictJson(text);
  };
  const post = (headers: Record<string, string>, body: unknown) =>
    fetchImpl(url, {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify(body),
    });
  const requireStatus = (res: Response, stage: string, ok: boolean) => {
    if (!ok) throw new StrictFailure(`${stage}_http_${res.status}`);
  };

  let failure: string | undefined;
  try {
    const initBody = {
      jsonrpc: "2.0",
      id: STRICT_INIT_ID,
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: {
          name: "openwork-server-agent-context-diagnostics",
          version: "1.0.0",
        },
        protocolVersion: STRICT_VERSION,
      },
    };
    let init = await post(base, initBody);
    // The client retries initialize once after a 401.
    if (init.status === 401) init = await post(base, initBody);
    requireStatus(init, "initialize", init.status === 200);
    const initResult = strictResult(await readPayload(init), STRICT_INIT_ID);
    const offered = initResult.protocolVersion;
    if (
      typeof offered !== "string" ||
      offered.length === 0 ||
      offered.length > 128
    )
      throw new StrictFailure("invalid_jsonrpc_envelope");
    if (offered !== STRICT_VERSION)
      throw new StrictFailure("unsupported_protocol_version");
    session = strictHeader(init, "mcp-session-id", 1024);
    version = strictHeader(init, "mcp-protocol-version", 128);
    const headers = {
      ...base,
      ...(session ? { "mcp-session-id": session } : {}),
      ...(version ? { "mcp-protocol-version": version } : {}),
    };

    const notice = await post(headers, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    });
    requireStatus(
      notice,
      "initialized",
      notice.status >= 200 && notice.status < 300,
    );
    await readBody(notice);

    const listed = await post(headers, {
      jsonrpc: "2.0",
      id: STRICT_LIST_ID,
      method: "tools/list",
      params: {},
    });
    requireStatus(listed, "tools_list", listed.status === 200);
    const list = strictResult(await readPayload(listed), STRICT_LIST_ID);
    if (list.nextCursor !== undefined && list.nextCursor !== null)
      throw new StrictFailure("pagination_unsupported");
    if (!Array.isArray(list.tools)) throw new StrictFailure("invalid_catalog");
    toolCount = list.tools.length;
    if (toolCount > MAX_TOOLS) throw new StrictFailure("invalid_catalog");
    const seen = new Set<string>();
    for (const tool of list.tools) {
      const name = isObject(tool) ? tool.name : undefined;
      if (
        typeof name !== "string" ||
        name.length > 160 ||
        !TOOL_ID.test(name) ||
        seen.has(name)
      )
        throw new StrictFailure("invalid_catalog");
      seen.add(name);
    }
    if (!REQUIRED.every((n) => seen.has(n)))
      throw new StrictFailure("required_tools_missing");
  } catch (error) {
    if (!(error instanceof StrictFailure)) throw error;
    failure = error.message;
  }

  let cleanup = false;
  if (session !== undefined) {
    try {
      const res = await fetchImpl(url, {
        method: "DELETE",
        redirect: "manual",
        headers: {
          accept: base.accept as string,
          authorization: base.authorization as string,
          "mcp-session-id": session,
          ...(version ? { "mcp-protocol-version": version } : {}),
        },
      });
      await res.body?.cancel();
      cleanup = res.status >= 200 && res.status < 300;
    } catch {}
  }
  const bytes = MAX_RESPONSE_BYTES - remaining;
  return failure === undefined
    ? { ok: true, toolCount, bytes, cleanup }
    : { ok: false, failure, toolCount, bytes, cleanup };
}

// The desktop's catalog session, from its observable steps in the MIT client (different-ai/openwork
// apps/server/src/connect-skill-catalog.ts @ v0.18.81, readMcpSkillIndex): a session named
// openwork-server-skill-catalog, then one resources/read, whose text is JSON.
async function readCatalogIndex(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch,
  params: { uri: string; _meta?: unknown },
): Promise<{ index: unknown } | { failure: string }> {
  const base: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${bearer}`,
    "content-type": "application/json",
  };
  const post = (headers: Record<string, string>, body: unknown) =>
    fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body) });
  const init = await post(base, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      capabilities: {},
      clientInfo: { name: "openwork-server-skill-catalog", version: "1.0.0" },
      protocolVersion: "2025-06-18",
    },
  });
  if (init.status !== 200) return { failure: `initialize_http_${init.status}` };
  await payloadOf(init);
  const session = init.headers.get("mcp-session-id");
  const version = init.headers.get("mcp-protocol-version");
  const headers = {
    ...base,
    ...(session ? { "mcp-session-id": session } : {}),
    ...(version ? { "mcp-protocol-version": version } : {}),
  };
  const notice = await post(headers, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  if (notice.status !== 202 || (await notice.text()) !== "")
    return { failure: "initialized_not_202_empty" };
  const read = await post(headers, {
    jsonrpc: "2.0",
    id: 2,
    method: "resources/read",
    params,
  });
  if (read.status !== 200)
    return { failure: `resources_read_http_${read.status}` };
  const contents = resultOf(await payloadOf(read))?.contents;
  const text = Array.isArray(contents)
    ? (contents[0] as { text?: unknown } | undefined)?.text
    : undefined;
  if (typeof text !== "string") return { failure: "index_missing" };
  try {
    return { index: JSON.parse(text) };
  } catch {
    return { failure: "index_not_json" };
  }
}

// The skill index read carries the client's sync `_meta`.
export async function replaySkillCatalogRead(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; skills: number; failure?: string }> {
  const r = await readCatalogIndex(url, bearer, fetchImpl, {
    uri: "skill://index.json",
    _meta: { "io.openwork/skills": { known: {} } },
  });
  if ("failure" in r) return { ok: false, skills: 0, failure: r.failure };
  const skills = (r.index as { skills?: unknown } | null)?.skills;
  return Array.isArray(skills)
    ? { ok: true, skills: skills.length }
    : { ok: false, skills: 0, failure: "index_not_json" };
}

// The agent index read is the same session with no `_meta`.
export async function replayAgentIndexRead(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; agents: number; failure?: string }> {
  const r = await readCatalogIndex(url, bearer, fetchImpl, {
    uri: "agent://index.json",
  });
  if ("failure" in r) return { ok: false, agents: 0, failure: r.failure };
  const agents = (r.index as { agents?: unknown } | null)?.agents;
  return Array.isArray(agents)
    ? { ok: true, agents: agents.length }
    : { ok: false, agents: 0, failure: "index_not_json" };
}

if (import.meta.main) {
  const [mode, target] = process.argv.slice(2);
  const bearer = process.env.PROBE_BEARER;
  if (
    (mode !== "strict" && mode !== "skills" && mode !== "agents") ||
    !target ||
    !bearer
  ) {
    console.error(
      "usage: PROBE_BEARER=<token> node --experimental-strip-types probe-replay.ts strict|skills|agents <url>",
    );
    process.exit(2);
  }
  if (mode === "skills") {
    const r = await replaySkillCatalogRead(target, bearer);
    console.log(
      `SKILLS ok=${r.ok} skills=${r.skills} failure=${r.failure ?? "none"}`,
    );
    process.exit(r.ok ? 0 : 1);
  }
  if (mode === "agents") {
    const r = await replayAgentIndexRead(target, bearer);
    console.log(
      `AGENTS ok=${r.ok} agents=${r.agents} failure=${r.failure ?? "none"}`,
    );
    process.exit(r.ok ? 0 : 1);
  }
  const r = await replayStrictProbe(target, bearer);
  console.log(
    `STRICT ok=${r.ok} tools=${r.toolCount} bytes=${r.bytes} cleanup=${r.cleanup} failure=${r.failure ?? "none"}`,
  );
  process.exit(r.ok ? 0 : 1);
}
