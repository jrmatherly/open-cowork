/**
 * OpenCode 2.x's `websearch` through the org tools server (vMCP): provider `cowork` calls
 * Firecrawl's search, then Exa's, with the member's own MCP token, so no search key enters a pod.
 * OpenCode 1.x omits the `plugins` and `websearch` keys with a warning (measured on 1.19.6).
 */

export const WEBSEARCH_PROVIDER_ID = "cowork";

/** vMCP's `{workload}_{tool}` names (home-cluster's backends `firecrawl` and `exa`), tried in this order. */
export const WEBSEARCH_TOOLS = [
  "firecrawl_firecrawl_search",
  "exa_web_search_exa",
] as const;

/** Where the plugin reads the member's MCP token: a mounted file (workspace) or an env var (automation). */
export type WebsearchToken = { file: string } | { env: string };

export function websearchConfig(i: {
  dir: string;
  mcpUrl: string;
  token: WebsearchToken;
}) {
  return {
    plugins: [
      {
        package: i.dir,
        options: { mcpUrl: i.mcpUrl, token: i.token, tools: WEBSEARCH_TOOLS },
      },
    ],
    websearch: { provider: WEBSEARCH_PROVIDER_ID },
  };
}

/**
 * The plugin's `server.js`, mounted read-only into each pod. Plain JS with no dependencies: OpenCode
 * loads it from a directory. String.raw keeps the regex backslashes; the text has no `${`.
 */
export const WEBSEARCH_PLUGIN_JS = String.raw`// Open CoWork's web search provider for OpenCode 2.x, rendered by the org server.
import { readFile } from "node:fs/promises";

const textOf = (result) =>
  (result?.content ?? []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");

// OpenCode's result schema rejects a key set to undefined, so absent fields stay absent.
const hit = (url, title, content) => ({
  url,
  ...(typeof title === "string" && title && { title }),
  ...(typeof content === "string" && content && { content }),
  time: {},
});

// Each tool's arguments and result mapping, by its vMCP name.
const TOOLS = {
  firecrawl_firecrawl_search: {
    args: (query) => ({ query, limit: 8 }),
    results: (result) =>
      ((result.structuredContent ?? JSON.parse(textOf(result) || "{}")).data?.web ?? [])
        .filter((w) => typeof w?.url === "string")
        .map((w) => hit(w.url, w.title, w.description)),
  },
  // Exa's MCP answers text blocks with URL:, Title: and Text: (or Highlights:) lines.
  exa_web_search_exa: {
    args: (query) => ({ query, numResults: 8 }),
    results: (result) =>
      textOf(result)
        .split(/\n-{3,}\n/)
        .flatMap((block) => {
          const url = /^URL:\s*(\S+)/m.exec(block)?.[1];
          if (!url) return [];
          const title = /^Title:\s*(.+)$/m.exec(block)?.[1]?.trim();
          const content = /^(?:Text|Highlights):\s*([\s\S]*)/m.exec(block)?.[1]?.trim();
          return [hit(url, title, content)];
        }),
  },
};

export default {
  id: "cowork.websearch",
  setup: async (ctx) => {
    // timeoutMs is for tests; each step gets its own, so a hung tool still leaves time for the next.
    const { mcpUrl, token, tools, timeoutMs = 20_000 } = ctx.options;
    let nextId = 0;
    // The session id (undefined for a stateless server), one promise shared by concurrent callers.
    let connection;
    let listed;

    const bearer = async () =>
      token.file ? (await readFile(token.file, "utf8")).trim() : (process.env[token.env] ?? "");

    const post = async (message, session, signal) => {
      const headers = {
        authorization: "Bearer " + (await bearer()),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      if (session) headers["mcp-session-id"] = session;
      // redirect "error": the bearer token goes to mcpUrl and nowhere else.
      return fetch(mcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        signal,
        redirect: "error",
      });
    };

    // The answer to request id, from a JSON body or an SSE stream that may carry other messages first.
    const answer = async (res, id, label) => {
      if (!res.ok) throw new Error(label + ": HTTP " + res.status);
      const body = await res.text();
      // SSE: events end at a blank line; an event's data lines join with "\n".
      const messages = (res.headers.get("content-type") ?? "").includes("text/event-stream")
        ? body
            .replace(/\r\n?/g, "\n")
            .split("\n\n")
            .map((event) =>
              event
                .split("\n")
                .filter((l) => l.startsWith("data:"))
                .map((l) => l.slice(l.startsWith("data: ") ? 6 : 5))
                .join("\n"),
            )
        : [body];
      for (const raw of messages) {
        let m;
        try {
          m = JSON.parse(raw);
        } catch {
          continue;
        }
        if (m?.id !== id || "method" in m) continue;
        if (m.error) throw new Error(label + ": " + (m.error.message ?? "error"));
        return m.result;
      }
      throw new Error(label + ": no answer");
    };

    // Shared by every waiting caller, so it runs on its own timeout, not one caller's signal.
    const initialize = async () => {
      const signal = AbortSignal.timeout(timeoutMs);
      const id = ++nextId;
      const res = await post(
        {
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "cowork-websearch", version: "1" },
          },
        },
        undefined,
        signal,
      );
      await answer(res, id, "initialize");
      const session = res.headers.get("mcp-session-id") ?? undefined;
      const sent = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session, signal);
      if (!sent.ok) throw new Error("notifications/initialized: HTTP " + sent.status);
      return session;
    };

    const connect = () => {
      if (!connection) {
        const started = initialize().catch((error) => {
          if (connection === started) connection = undefined;
          throw error;
        });
        connection = started;
      }
      return connection;
    };

    const rpc = async (method, params, signal, retried = false) => {
      const used = connect();
      // The shared initialize ignores this caller's signal, so its wait honours it here.
      const session = await Promise.race([
        used,
        new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
      const id = ++nextId;
      const res = await post({ jsonrpc: "2.0", id, method, params }, session, signal);
      // A server that lost the session (a restart answers 404 or 400) needs a new one; retry once.
      if (!res.ok && session && !retried) {
        await res.body?.cancel();
        if (connection === used) connection = undefined;
        return rpc(method, params, signal, true);
      }
      return answer(res, id, method);
    };

    // The configured tools this token may call, in order. Kept once found; an empty list is
    // asked again, so a grant added later works without a restart.
    const granted = async (signal) => {
      if (listed) return listed;
      const names = new Set();
      let cursor;
      do {
        const page = await rpc("tools/list", cursor ? { cursor } : {}, signal);
        for (const t of page?.tools ?? []) names.add(t.name);
        cursor = page?.nextCursor;
      } while (cursor);
      const found = tools.filter((t) => names.has(t) && t in TOOLS);
      if (found.length) listed = found;
      return found;
    };

    const execute = async (input, context) => {
      const step = () => AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
      let failure;
      let empty = false;
      for (const name of await granted(step())) {
        try {
          const result = await rpc("tools/call", { name, arguments: TOOLS[name].args(input.query) }, step());
          if (result?.isError) throw new Error(name + ": " + (textOf(result) || "failed"));
          const hits = TOOLS[name].results(result);
          if (hits.length) return hits;
          empty = true;
        } catch (error) {
          if (context.signal.aborted) throw error;
          failure = error;
        }
      }
      if (empty) return [];
      throw failure ?? new Error("no web search tool is granted to this member");
    };

    await ctx.websearch.transform((editor) => {
      editor.add({ id: "cowork", name: "Organization search", execute });
    });
  },
};
`;
