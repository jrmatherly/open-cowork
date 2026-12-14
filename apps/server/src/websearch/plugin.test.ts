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
 * A streamable-HTTP MCP server like vMCP: a session from `initialize`, `unknownSession` (404) for
 * a session it does not hold, and the tools it lists answered with the fixtures, or as failed when
 * named in `fail`, empty when named in `empty`, never when named in `hang`. `sseSplit` sends each
 * answer as SSE with CRLF line ends, after a notification event, its JSON over two `data:` lines.
 * `redirect` answers every request with a 307 to another path. `failInit` answers that many first
 * initializes with a 500, `slowInit` delays every initialize by ms, and `callStatus` answers every
 * tools/call with that status.
 */
async function mcpStub(o: {
  tools: string[];
  sse?: boolean;
  fail?: string[];
  empty?: string[];
  hang?: string[];
  firecrawl?: object;
  unknownSession?: number;
  sseSplit?: boolean;
  redirect?: boolean;
  failInit?: number;
  slowInit?: number;
  callStatus?: number;
}) {
  const seen: Seen[] = [];
  const live = new Set<string>();
  let sessions = 0;
  let redirected = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/elsewhere") {
      redirected++;
      res.writeHead(500);
      return res.end();
    }
    if (o.redirect) {
      res.writeHead(307, { location: "/elsewhere" });
      return res.end();
    }
    let body = "";
    for await (const c of req) body += c;
    const m = JSON.parse(body);
    seen.push({
      method: m.method,
      name: m.params?.name,
      args: m.params?.arguments,
      auth: req.headers.authorization ?? null,
    });
    if (m.method === "initialize" && o.failInit && sessions < o.failInit) {
      sessions++;
      res.writeHead(500);
      return res.end();
    }
    if (m.method === "initialize" && o.slowInit)
      await new Promise((r) => setTimeout(r, o.slowInit));
    if (m.method === "tools/call" && o.callStatus) {
      res.writeHead(o.callStatus);
      return res.end();
    }
    if (m.method === "initialize") {
      const session = `s${++sessions}`;
      live.add(session);
      res.setHeader("mcp-session-id", session);
    } else if (!live.has(String(req.headers["mcp-session-id"]))) {
      res.writeHead(o.unknownSession ?? 404);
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
    if (o.sseSplit) {
      const cut = msg.indexOf(',"result"');
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(
        'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n' +
          `event: message\r\ndata: ${msg.slice(0, cut)}\r\ndata: ${msg.slice(cut)}\r\n\r\n`,
      );
    }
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
    redirected: () => redirected,
    dropSession: () => live.clear(),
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

test("after a server restart that answers 400 for the old session, searches recover", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], unknownSession: 400 });
  const p = await provider(mcp.url);
  await search(p);
  mcp.dropSession();
  expect(await search(p, "second")).toHaveLength(3);
  expect(await search(p, "third")).toHaveLength(3);
  expect(mcp.seen.map((s) => s.method).slice(4)).toEqual([
    "tools/call",
    "initialize",
    "notifications/initialized",
    "tools/call",
    "tools/call",
  ]);
});

test("three concurrent first searches share one session", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], unknownSession: 400 });
  const p = await provider(mcp.url);
  const all = await Promise.all([search(p), search(p, "b"), search(p, "c")]);
  expect(all.map((r) => r.length)).toEqual([3, 3, 3]);
  expect(mcp.seen.filter((s) => s.method === "initialize")).toHaveLength(1);
});

test("a failed initialize is not kept: the next search connects again", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], failInit: 1 });
  const p = await provider(mcp.url);
  await expect(search(p)).rejects.toThrow(/initialize: HTTP 500/);
  expect(await search(p, "second")).toHaveLength(3);
});

test("a call that fails again on a fresh session throws after one retry", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], callStatus: 400 });
  await expect(search(await provider(mcp.url))).rejects.toThrow(/HTTP 400/);
  expect(mcp.seen.filter((s) => s.method === "initialize")).toHaveLength(2);
});

test("a search cancelled while the shared initialize runs stops at once", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], slowInit: 1000 });
  const p = await provider(mcp.url);
  const stop = new AbortController();
  const started = Date.now();
  const cancelled = p.execute({ query: "a" }, { signal: stop.signal });
  const other = search(p, "b");
  setTimeout(() => stop.abort(), 50);
  await expect(cancelled).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(500);
  expect(await other).toHaveLength(3);
});

test("a redirect is refused, so the token never follows it", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], redirect: true });
  await expect(search(await provider(mcp.url))).rejects.toThrow();
  expect(mcp.redirected()).toBe(0);
});

test("an SSE event with several data lines and CRLF line ends parses", async () => {
  const mcp = await mcpStub({ tools: [FIRECRAWL], sseSplit: true });
  const results = await search(await provider(mcp.url));
  expect(results).toHaveLength(3);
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
