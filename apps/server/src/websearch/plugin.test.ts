import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import {
  WEBSEARCH_PLUGIN_JS,
  WEBSEARCH_PROVIDER_ID,
  WEBSEARCH_TOOLS,
  websearchConfig,
} from "./plugin.js";

const FIRECRAWL = "firecrawl_firecrawl_search";
const EXA = "exa_web_search_exa";

/** home-cluster's raw firecrawl_search body (SSE), taken from the pod. */
const firecrawlSse = readFileSync(
  new URL("./firecrawl-search.sse", import.meta.url),
  "utf8",
);
const firecrawlResult = JSON.parse(
  firecrawlSse
    .split("\n")
    .find((l) => l.startsWith("data: "))
    ?.slice(6) ?? "",
).result;
const exaResult = JSON.parse(
  readFileSync(
    new URL("./exa-web-search.synthetic.json", import.meta.url),
    "utf8",
  ),
).result;

type Seen = {
  method: string;
  name?: string;
  args?: unknown;
  auth: string | null;
};

/**
 * A streamable-HTTP MCP server like vMCP: a session from `initialize`, 404 for an unknown
 * session, and the tools it lists answered with the fixtures, or as failed when named in `fail`,
 * empty when named in `empty`, never when named in `hang`.
 */
async function mcpStub(o: {
  tools: string[];
  sse?: boolean;
  fail?: string[];
  empty?: string[];
  hang?: string[];
  firecrawl?: object;
}) {
  const seen: Seen[] = [];
  let session = "";
  let sessions = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const m = JSON.parse(body);
    seen.push({
      method: m.method,
      name: m.params?.name,
      args: m.params?.arguments,
      auth: req.headers.authorization ?? null,
    });
    if (m.method === "initialize") {
      session = `s${++sessions}`;
      res.setHeader("mcp-session-id", session);
    } else if (req.headers["mcp-session-id"] !== session) {
      res.writeHead(404);
      return res.end();
    }
    if (m.id === undefined) {
      res.writeHead(202);
      return res.end();
    }
    const name = m.params?.name;
    if (o.hang?.includes(name)) return;
    const result =
      m.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
        : m.method === "tools/list"
          ? {
              tools: [
                { name: "other_tool", inputSchema: { type: "object" } },
                ...o.tools.map((n) => ({ name: n, inputSchema: {} })),
              ],
            }
          : o.fail?.includes(name)
            ? {
                isError: true,
                content: [{ type: "text", text: "backend down" }],
              }
            : o.empty?.includes(name)
              ? { content: [{ type: "text", text: "" }] }
              : name === FIRECRAWL
                ? (o.firecrawl ?? firecrawlResult)
                : exaResult;
    const msg = JSON.stringify({ jsonrpc: "2.0", id: m.id, result });
    if (o.sse) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(`event: message\ndata: ${msg}\n\n`);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(msg);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  stops.push(
    () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp/agent/connections/tools`,
    seen,
    dropSession: () => {
      session = "gone";
    },
  };
}

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s()));
  delete process.env.COWORK_TEST_TOKEN;
});

const dir = mkdtempSync(join(tmpdir(), "ocw-websearch-"));
writeFileSync(join(dir, "server.js"), WEBSEARCH_PLUGIN_JS);
const tokenFile = join(dir, "mcp-token");
writeFileSync(tokenFile, "m-file\n");

type Provider = {
  id: string;
  name: string;
  execute: (
    input: { query: string },
    ctx: { signal: AbortSignal },
  ) => Promise<unknown[]>;
};

/** Loads the shipped plugin text as OpenCode does and returns the provider it registers. */
async function provider(
  mcpUrl: string,
  token: object = { file: tokenFile },
  extra: object = {},
): Promise<Provider> {
  const mod = await import(pathToFileURL(join(dir, "server.js")).href);
  const added: Provider[] = [];
  await mod.default.setup({
    options: { mcpUrl, token, tools: WEBSEARCH_TOOLS, ...extra },
    websearch: {
      transform: async (edit: (e: { add: (p: Provider) => void }) => void) =>
        edit({ add: (p) => added.push(p) }),
    },
  });
  expect(added).toHaveLength(1);
  return added[0] as Provider;
}

const search = (p: Provider, query = "opencode release notes") =>
  p.execute({ query }, { signal: new AbortController().signal });

test("registers provider cowork as Organization search", async () => {
  const p = await provider("http://127.0.0.1:1/");
  expect({ id: p.id, name: p.name }).toEqual({
    id: WEBSEARCH_PROVIDER_ID,
    name: "Organization search",
  });
  expect(WEBSEARCH_PROVIDER_ID).toBe("cowork");
});

test("maps home-cluster's Firecrawl body, answered as SSE", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL, EXA], sse: true });
  const results = await search(await provider(mcp.url));
  expect(results).toHaveLength(3);
  expect(results[0]).toEqual({
    url: "https://opencode.ai/changelog",
    title: "OpenCode | Changelog and release notes for every version",
    content: firecrawlResult.structuredContent.data.web[0].description,
    time: {},
  });
  expect(mcp.seen.filter((s) => s.method === "tools/call")).toEqual([
    {
      method: "tools/call",
      name: FIRECRAWL,
      args: { query: "opencode release notes", limit: 8 },
      auth: "Bearer m-file",
    },
  ]);
});

test("reads Firecrawl's text content when structuredContent is absent", async () => {
  const { structuredContent: _, ...textOnly } = firecrawlResult;
  const mcp = await mcpStub({ tools: [FIRECRAWL], firecrawl: textOnly });
  const results = await search(await provider(mcp.url));
  expect(results.map((r) => (r as { url: string }).url)).toEqual([
    "https://opencode.ai/changelog",
    "https://github.com/anomalyco/opencode/releases",
    "https://opencodeskills.dev/opencode-release-notes/",
  ]);
});

test("a failed Firecrawl call falls back to Exa, answered as JSON", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL, EXA], fail: [FIRECRAWL] });
  const results = await search(await provider(mcp.url));
  expect(results).toEqual([
    {
      url: "https://example.org/exa-one",
      title: "Exa result one",
      content: "First Exa result text.",
      time: {},
    },
    {
      url: "https://example.org/exa-two",
      title: "Exa result two",
      content: "Second Exa result highlight.",
      time: {},
    },
  ]);
  expect(
    mcp.seen.filter((s) => s.method === "tools/call").map((s) => s.args),
  ).toEqual([
    { query: "opencode release notes", limit: 8 },
    { query: "opencode release notes", numResults: 8 },
  ]);
});

test("a Firecrawl call that never answers times out and falls back to Exa", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL, EXA], hang: [FIRECRAWL] });
  const p = await provider(mcp.url, { file: tokenFile }, { timeoutMs: 300 });
  expect(await search(p)).toHaveLength(2);
});

test("an empty Firecrawl answer falls back to Exa", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL, EXA], empty: [FIRECRAWL] });
  const results = await search(await provider(mcp.url));
  expect(results).toHaveLength(2);
});

test("with only Firecrawl listed, its failure throws", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], fail: [FIRECRAWL] });
  await expect(search(await provider(mcp.url))).rejects.toThrow(/backend down/);
});

test("with no search tool granted, a search throws", async () => {
  const mcp = await mcpStub({ tools: [] });
  await expect(search(await provider(mcp.url))).rejects.toThrow(
    /no web search tool/,
  );
});

test("an empty answer from every tool is no results, not an error", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], empty: [FIRECRAWL] });
  expect(await search(await provider(mcp.url))).toEqual([]);
});

test("an unreachable server throws", async () => {
  await expect(
    search(await provider("http://127.0.0.1:1/mcp")),
  ).rejects.toThrow();
});

test("the Bearer token comes from the env when configured so", async () => {
  process.env.COWORK_TEST_TOKEN = "m-env";
  const mcp = await mcpStub({ tools: [FIRECRAWL] });
  await search(await provider(mcp.url, { env: "COWORK_TEST_TOKEN" }));
  expect(new Set(mcp.seen.map((s) => s.auth))).toEqual(
    new Set(["Bearer m-env"]),
  );
});

test("tools/list runs once across searches; one session serves them", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL] });
  const p = await provider(mcp.url);
  await search(p);
  await search(p, "second");
  expect(mcp.seen.map((s) => s.method)).toEqual([
    "initialize",
    "notifications/initialized",
    "tools/list",
    "tools/call",
    "tools/call",
  ]);
});

test("a dropped session starts a new one and the search goes on", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL] });
  const p = await provider(mcp.url);
  await search(p);
  mcp.dropSession();
  expect(await search(p, "second")).toHaveLength(3);
  expect(mcp.seen.map((s) => s.method).slice(4)).toEqual([
    "tools/call",
    "initialize",
    "notifications/initialized",
    "tools/call",
  ]);
});

test("websearchConfig names the plugin dir, its options and the default provider", () => {
  expect(
    websearchConfig({
      dir: "/etc/opencode/websearch",
      mcpUrl: "https://x/mcp",
      token: { file: "/etc/opencode/mcp-token" },
    }),
  ).toEqual({
    plugins: [
      {
        package: "/etc/opencode/websearch",
        options: {
          mcpUrl: "https://x/mcp",
          token: { file: "/etc/opencode/mcp-token" },
          tools: [FIRECRAWL, EXA],
        },
      },
    ],
    websearch: { provider: "cowork" },
  });
});

test("the workspace image test mounts this exact plugin", async () => {
  // images/workspace/test.sh copies it to /etc/opencode/websearch/server.js; `vitest -u` rewrites it.
  await expect(WEBSEARCH_PLUGIN_JS).toMatchFileSnapshot(
    "../../../../images/workspace/websearch-server.test.js",
  );
});
