import { describe, expect, it } from "vitest";
import {
  replayAgentIndexRead,
  replaySkillCatalogRead,
  replayStrictProbe,
} from "./probe-replay.ts";

type Sent = {
  method: string;
  headers: Headers;
  body: Record<string, unknown> | null;
};
type Reply = {
  body: string;
  type?: string;
  status?: number;
  headers?: Record<string, string>;
};

const REQUIRED = [
  { name: "search_capabilities" },
  { name: "execute_capability" },
];

function rpc(id: unknown, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function initReply(version = "2025-06-18"): (req: Sent) => Reply {
  return (req) => ({
    body: rpc(req.body?.id, {
      protocolVersion: version,
      capabilities: {},
      serverInfo: { name: "fake", version: "1" },
    }),
    headers: { "mcp-session-id": "sess-1" },
  });
}

function listReply(result: Record<string, unknown>): (req: Sent) => Reply {
  return (req) => ({ body: rpc(req.body?.id, result) });
}

// A fake MCP server: initialize, notifications/initialized, tools/list, DELETE.
function fakeServer(
  over: {
    initialize?: (req: Sent) => Reply;
    notice?: Reply;
    list?: (req: Sent) => Reply;
  } = {},
): { fetchImpl: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchImpl = (async (
    _url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const req: Sent = {
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    sent.push(req);
    let reply: Reply;
    if (req.method === "DELETE") reply = { body: "", status: 200 };
    else if (req.body?.method === "initialize")
      reply = (over.initialize ?? initReply())(req);
    else if (req.body?.method === "notifications/initialized")
      reply = over.notice ?? { body: "", status: 202 };
    else
      reply = (
        over.list ??
        listReply({ tools: [...REQUIRED, { name: "yardstick_x" }] })
      )(req);
    return new Response(reply.body === "" ? null : reply.body, {
      status: reply.status ?? 200,
      headers: {
        "content-type": reply.type ?? "application/json",
        ...reply.headers,
      },
    });
  }) as typeof fetch;
  return { fetchImpl, sent };
}

const URL_ = "http://gateway.test/mcp/agent";

describe("replayStrictProbe", () => {
  it("strict_probe_passes_a_conforming_server", async () => {
    const { fetchImpl, sent } = fakeServer();
    const r = await replayStrictProbe(URL_, "tok", fetchImpl);
    expect(r).toMatchObject({ ok: true, toolCount: 3, cleanup: true });
    expect(r.failure).toBeUndefined();
    expect(r.bytes).toBeGreaterThan(0);
    const first = sent[0]?.body as {
      id: unknown;
      params: { protocolVersion: string; clientInfo: { name: string } };
    };
    expect(first.id).toBe("openwork-agent-diagnostics-initialize");
    expect(first.params.protocolVersion).toBe("2025-06-18");
    expect(first.params.clientInfo.name).toBe(
      "openwork-server-agent-context-diagnostics",
    );
    const last = sent.at(-1);
    expect(last?.method).toBe("DELETE");
    expect(last?.headers.get("mcp-session-id")).toBe("sess-1");
  });

  it("strict_probe_refuses_another_protocol_version", async () => {
    const { fetchImpl } = fakeServer({ initialize: initReply("2025-03-26") });
    const r = await replayStrictProbe(URL_, "tok", fetchImpl);
    expect(r).toMatchObject({
      ok: false,
      failure: "unsupported_protocol_version",
    });
  });

  it("strict_probe_counts_bytes_across_all_three_bodies", async () => {
    const { fetchImpl } = fakeServer({
      initialize: (req) => ({
        body: rpc(req.body?.id, {
          protocolVersion: "2025-06-18",
          pad: "x".repeat(40_000 - 80),
        }),
        headers: { "mcp-session-id": "sess-1" },
      }),
      list: listReply({ tools: REQUIRED, pad: "y".repeat(30_000) }),
    });
    const r = await replayStrictProbe(URL_, "tok", fetchImpl);
    expect(r).toMatchObject({
      ok: false,
      failure: "response_too_large",
      cleanup: true,
    });
  });

  it("strict_probe_refuses_101_tools", async () => {
    const tools = [
      ...REQUIRED,
      ...Array.from({ length: 99 }, (_, i) => ({ name: `t${i}` })),
    ];
    const { fetchImpl } = fakeServer({ list: listReply({ tools }) });
    expect((await replayStrictProbe(URL_, "tok", fetchImpl)).failure).toBe(
      "invalid_catalog",
    );
  });

  it("strict_probe_refuses_a_next_cursor", async () => {
    const { fetchImpl } = fakeServer({
      list: listReply({ tools: REQUIRED, nextCursor: "2" }),
    });
    expect((await replayStrictProbe(URL_, "tok", fetchImpl)).failure).toBe(
      "pagination_unsupported",
    );
  });

  it("strict_probe_refuses_two_sse_messages", async () => {
    const { fetchImpl } = fakeServer({
      list: (req) => {
        const m = rpc(req.body?.id, { tools: REQUIRED });
        return {
          type: "text/event-stream",
          body: `event: message\ndata: ${m}\n\nevent: message\ndata: ${m}\n\n`,
        };
      },
    });
    expect((await replayStrictProbe(URL_, "tok", fetchImpl)).failure).toBe(
      "invalid_json",
    );
  });

  it("strict_probe_refuses_a_tool_name_starting_with_a_digit", async () => {
    const { fetchImpl } = fakeServer({
      list: listReply({ tools: [...REQUIRED, { name: "1tool" }] }),
    });
    expect((await replayStrictProbe(URL_, "tok", fetchImpl)).failure).toBe(
      "invalid_catalog",
    );
  });

  it("strict_probe_refuses_a_duplicate_tool_name", async () => {
    const { fetchImpl } = fakeServer({
      list: listReply({ tools: [...REQUIRED, REQUIRED[0]] }),
    });
    expect((await replayStrictProbe(URL_, "tok", fetchImpl)).failure).toBe(
      "invalid_catalog",
    );
  });

  it("strict_probe_refuses_text_plain", async () => {
    const { fetchImpl } = fakeServer({
      list: (req) => ({
        type: "text/plain",
        body: rpc(req.body?.id, { tools: REQUIRED }),
      }),
    });
    expect((await replayStrictProbe(URL_, "tok", fetchImpl)).failure).toBe(
      "invalid_content_type",
    );
  });

  it("strict_probe_refuses_a_missing_required_tool", async () => {
    const { fetchImpl } = fakeServer({
      list: listReply({ tools: [{ name: "search_capabilities" }] }),
    });
    const r = await replayStrictProbe(URL_, "tok", fetchImpl);
    expect(r).toMatchObject({
      ok: false,
      failure: "required_tools_missing",
      toolCount: 1,
    });
  });

  it("strict_probe_names_the_stage_of_an_http_failure", async () => {
    const { fetchImpl } = fakeServer({
      list: () => ({ body: "", status: 403 }),
    });
    expect((await replayStrictProbe(URL_, "tok", fetchImpl)).failure).toBe(
      "tools_list_http_403",
    );
  });
});

const INDEX = JSON.stringify({
  $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
  skills: [{ name: "smoke-skill", url: "skill://smoke-skill/SKILL.md" }],
});
const indexReply = (req: Sent): Reply => ({
  body: rpc(req.body?.id, {
    contents: [
      { uri: "skill://index.json", mimeType: "application/json", text: INDEX },
    ],
  }),
});

describe("replaySkillCatalogRead", () => {
  it("catalog_read_passes_a_conforming_server", async () => {
    const { fetchImpl, sent } = fakeServer({ list: indexReply });
    expect(await replaySkillCatalogRead(URL_, "tok", fetchImpl)).toEqual({
      ok: true,
      skills: 1,
    });
    const init = sent[0]?.body as {
      params: { clientInfo: { name: string } };
    };
    expect(init.params.clientInfo.name).toBe("openwork-server-skill-catalog");
    const read = sent.find((r) => r.body?.method === "resources/read")
      ?.body as { params: { uri: string; _meta: Record<string, unknown> } };
    expect(read.params.uri).toBe("skill://index.json");
    expect(read.params._meta["io.openwork/skills"]).toBeDefined();
    expect(
      sent
        .find((r) => r.body?.method === "resources/read")
        ?.headers.get("mcp-session-id"),
    ).toBe("sess-1");
  });

  it("catalog_read_fails_when_the_notification_has_a_body", async () => {
    const { fetchImpl } = fakeServer({
      list: indexReply,
      notice: { body: "{}", status: 202 },
    });
    expect(await replaySkillCatalogRead(URL_, "tok", fetchImpl)).toMatchObject({
      ok: false,
      failure: "initialized_not_202_empty",
    });
  });

  it("catalog_read_fails_when_the_read_is_refused", async () => {
    const { fetchImpl } = fakeServer({
      list: () => ({ body: "", status: 403 }),
    });
    expect(await replaySkillCatalogRead(URL_, "tok", fetchImpl)).toMatchObject({
      ok: false,
      failure: "resources_read_http_403",
    });
  });
});

describe("replayAgentIndexRead", () => {
  it("agent_read_passes_a_conforming_server", async () => {
    const text = JSON.stringify({ agents: [{ name: "smoke-agent" }] });
    const { fetchImpl, sent } = fakeServer({
      list: (req) => ({
        body: rpc(req.body?.id, {
          contents: [{ uri: "agent://index.json", text }],
        }),
      }),
    });
    expect(await replayAgentIndexRead(URL_, "tok", fetchImpl)).toEqual({
      ok: true,
      agents: 1,
    });
    const init = sent[0]?.body as {
      params: { clientInfo: { name: string } };
    };
    expect(init.params.clientInfo.name).toBe("openwork-server-skill-catalog");
    const read = sent.find((r) => r.body?.method === "resources/read");
    expect(read?.body?.params).toEqual({ uri: "agent://index.json" });
    expect(read?.headers.get("mcp-session-id")).toBe("sess-1");
  });

  it("agent_read_fails_when_refused", async () => {
    const { fetchImpl } = fakeServer({
      list: () => ({ body: "", status: 403 }),
    });
    expect(await replayAgentIndexRead(URL_, "tok", fetchImpl)).toEqual({
      ok: false,
      agents: 0,
      failure: "resources_read_http_403",
    });
  });
});
