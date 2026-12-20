// Vitest-free, so the remote-session suites can share it.
import { type Config, type Db, seal } from "@open-cowork/core";
import type {
  EngineForm,
  EngineJob,
  EngineMessage,
  EngineModel,
  EnginePermission,
} from "../remote-sessions/engine.js";
import { workspaceName } from "../workspaces/render.js";
import { tokenAad } from "../workspaces/service.js";

/** A job as the engine sends it: `time.started` in ms. */
export type WireJob = Omit<EngineJob, "started"> & {
  time?: { started: number };
};

/** The openwork token every fake pod accepts and `seedWorkspace` seals by default. */
export const FAKE_OPENWORK_TOKEN = "ow-test-token";

/** One member's pod behind openwork-server's v2 proxy. Tests set its fields directly. */
export type FakePod = {
  token: string;
  wsId: string;
  sessions: Map<string, { title: string; agent?: string; model?: EngineModel }>;
  /** Sids whose next new prompt ends at once as a turn on a model the pod lacks (CC15). */
  noRoute: Set<string>;
  /** Oldest first, as the engine stores them; answered newest first. */
  messages: Map<string, EngineMessage[]>;
  active: Set<string>;
  permissions: Map<string, EnginePermission[]>;
  forms: Map<string, EngineForm[]>;
  /** Running jobs keyed by root sid, descendants' included, in the engine's wire shape. */
  jobs: Map<string, WireJob[]>;
  /** Undelivered inbox entries per sid. */
  inbox: Map<string, number>;
  /** Form ids already replied to or rejected. */
  settled: Set<string>;
  /** Sees every prompt body before the fake handles it. */
  inspect?: (body: unknown) => void;
  /** When it returns a response, that answers the request in place of the fake. */
  answer?: (method: string, path: string) => Response | undefined;
  /** Runs a created shell; default a zero exit with empty output. A `running` status stays running. */
  shell?: (input: FakeShellInput) => FakeShellRun;
  /** Shells by id, as `POST /shell` made them. */
  shells: Map<string, FakeShellRun & { id: string }>;
  /** Files by path relative to the workspace folder, served by `/fs/*`. */
  files: Map<string, Uint8Array>;
};

export type FakeShellInput = {
  command: string;
  cwd?: string;
  timeout?: number;
  metadata?: Record<string, unknown>;
};
export type FakeShellRun = {
  status: string;
  exit?: number;
  output: Uint8Array | string;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const empty = () => new Response(null, { status: 204 });

/** A `fetch` serving one fake pod per slug; `calls` records `METHOD /path?query` in order. */
export function fakeEngine(): {
  fetch: typeof fetch;
  pod(slug: string): FakePod;
  calls: string[];
  /** The pod label (`ws-<slug>`) of each request, in order. */
  hosts: string[];
} {
  const pods = new Map<string, FakePod>();
  const calls: string[] = [];
  const hosts: string[] = [];
  const pod = (slug: string): FakePod => {
    let p = pods.get(slug);
    if (p === undefined) {
      p = {
        token: FAKE_OPENWORK_TOKEN,
        wsId: `wrk_${slug}`,
        sessions: new Map(),
        noRoute: new Set(),
        messages: new Map(),
        active: new Set(),
        permissions: new Map(),
        forms: new Map(),
        jobs: new Map(),
        inbox: new Map(),
        settled: new Set(),
        shells: new Map(),
        files: new Map(),
      };
      pods.set(slug, p);
    }
    return p;
  };

  const fetchFn = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    const label = url.hostname.split(".")[0] ?? "";
    hosts.push(label);
    const p = label.startsWith("ws-") ? pods.get(label.slice(3)) : undefined;
    if (p === undefined) throw new TypeError("fetch failed");
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${p.token}`)
      return json({ code: "unauthorized", message: "Unauthorized" }, 401);
    const override = p.answer?.(method, url.pathname);
    if (override !== undefined) return override;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    return route(p, method, url, body, new Headers(init?.headers));
  }) as typeof fetch;

  return { fetch: fetchFn, pod, calls, hosts };
}

function route(
  p: FakePod,
  method: string,
  url: URL,
  // biome-ignore lint/suspicious/noExplicitAny: request bodies are read field by field.
  body: any,
  headers: Headers,
): Response {
  if (url.pathname === "/workspaces")
    return json({ items: [{ id: p.wsId }], activeId: p.wsId });
  const api = `/workspace/${p.wsId}/opencode2/api`;
  if (url.pathname.startsWith(`${api}/shell`))
    return shellRoute(
      p,
      method,
      url.pathname.slice(`${api}/shell`.length),
      url,
      body,
    );
  if (url.pathname.startsWith(`${api}/fs/`))
    return fsRoute(p, url.pathname.slice(`${api}/fs/`.length), url, headers);
  if (url.pathname === `${api}/experimental/job` && method === "GET") {
    const root = url.searchParams.get("sessionID") ?? "";
    if (!p.sessions.has(root))
      return json({ _tag: "SessionNotFoundError", sessionID: root }, 404);
    return json({ data: p.jobs.get(root) ?? [] });
  }
  if (url.pathname === `${api}/permission/request` && method === "GET")
    return json({
      location: { directory: "/data/workspace" },
      data: [...p.permissions].flatMap(([sessionID, list]) =>
        list.map((x) => ({ ...x, sessionID })),
      ),
    });
  const prefix = `${api}/session`;
  if (!url.pathname.startsWith(prefix))
    return json({ code: "not_found", message: "Not found" }, 404);
  const [sid, ...rest] = url.pathname
    .slice(prefix.length)
    .split("/")
    .filter((s) => s !== "")
    .map(decodeURIComponent);
  const op = `${method} ${rest.join("/")}`;

  if (sid === undefined && method === "POST") {
    if (!p.sessions.has(body.id))
      p.sessions.set(body.id, {
        title: body.title,
        ...(body.agent !== undefined && { agent: body.agent }),
        ...(body.model !== undefined && { model: body.model }),
      });
    return json({
      data: { id: body.id, title: p.sessions.get(body.id)?.title },
    });
  }
  if (sid === "active" && method === "GET")
    return json({
      data: Object.fromEntries(
        [...p.active].map((s) => [s, { type: "running" }]),
      ),
    });
  if (sid === undefined || !p.sessions.has(sid))
    return json(
      { code: "session_unavailable", message: "Session unavailable" },
      404,
    );

  const msgs = p.messages.get(sid) ?? [];
  const forms = p.forms.get(sid) ?? [];
  const perms = p.permissions.get(sid) ?? [];
  if (op === "POST prompt") {
    p.inspect?.(body);
    let m = msgs.find((x) => x.id === body.id);
    if (m === undefined) {
      m = {
        type: "user",
        id: body.id,
        time: { created: Date.now() },
        text: body.text,
        // The pod stores each file inline, as measured; EngineMessage names only what reads keep.
        ...(Array.isArray(body.files) && {
          files: body.files.map((f: { uri: string; name?: string }) => {
            const [, mime = "", data = ""] =
              /^data:([^;]*);base64,(.*)$/s.exec(f.uri) ?? [];
            return { data, mime, source: { type: "inline" }, name: f.name };
          }),
        }),
      } as EngineMessage;
      if (p.noRoute.delete(sid)) {
        const end: EngineMessage = {
          type: "idle",
          id: `${body.id}_end`,
          time: { created: Date.now() },
          outcome: "failed",
          error: {
            type: "provider.no-route",
            message: `Model unavailable: ocw-llms/${p.sessions.get(sid)?.model?.id}`,
          },
        };
        p.messages.set(sid, [...msgs, m, end]);
      } else {
        p.messages.set(sid, [...msgs, m]);
        p.active.add(sid);
      }
    }
    return json({ data: { ...m, sessionID: sid, delivery: "immediate" } });
  }
  if (op === "POST agent" || op === "POST model") {
    const s = p.sessions.get(sid);
    if (s !== undefined && op === "POST agent") s.agent = body.agent;
    if (s !== undefined && op === "POST model") s.model = body.model;
    return empty();
  }
  if (op === "POST interrupt") {
    const interrupted = p.active.delete(sid);
    return json({ interrupted });
  }
  if (rest[0] === "message" && rest.length === 2 && method === "GET") {
    const m = msgs.find((x) => x.id === rest[1]);
    return m === undefined
      ? json({ _tag: "MessageNotFoundError", messageID: rest[1] }, 404)
      : json({ data: m });
  }
  if (op === "GET message") {
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const type = url.searchParams.get("type");
    return json({
      data: [...msgs]
        .reverse()
        .filter((m) => type === null || m.type === type)
        .slice(0, limit),
      cursor: null,
    });
  }
  if (op === "GET permission") return json({ data: perms });
  if (op === "GET form") return json({ data: forms });
  if (op === "GET inbox")
    return json({
      data: Array.from({ length: p.inbox.get(sid) ?? 0 }, (_, i) => ({
        id: `msg_inbox${i}`,
        sessionID: sid,
        type: "synthetic",
      })),
    });
  if (method === "POST" && rest[0] === "permission" && rest[2] === "reply") {
    if (!perms.some((x) => x.id === rest[1]))
      return json({ _tag: "PermissionNotFoundError", message: "gone" }, 404);
    p.permissions.set(
      sid,
      perms.filter((x) => x.id !== rest[1]),
    );
    return empty();
  }
  if (
    rest[0] === "form" &&
    rest[1] !== undefined &&
    ((method === "POST" && rest[2] === "reply") ||
      (method === "DELETE" && rest.length === 2))
  ) {
    if (p.settled.has(rest[1]))
      return json({ _tag: "FormAlreadySettledError", message: "settled" }, 409);
    if (!forms.some((x) => x.id === rest[1]))
      return json({ _tag: "FormNotFoundError", message: "gone" }, 404);
    p.forms.set(
      sid,
      forms.filter((x) => x.id !== rest[1]),
    );
    p.settled.add(rest[1]);
    return empty();
  }
  return json({ code: "not_found", message: "Not found" }, 404);
}

const LOCATION = { directory: "/data/workspace" };
const bytesOf = (v: Uint8Array | string) =>
  typeof v === "string" ? new TextEncoder().encode(v) : v;

/** OpenCode's `/api/shell` as measured in Task 1 of the workspace tools plan. */
function shellRoute(
  p: FakePod,
  method: string,
  rest: string,
  url: URL,
  // biome-ignore lint/suspicious/noExplicitAny: request bodies are read field by field.
  body: any,
): Response {
  if (rest === "" && method === "POST") {
    const id = `sh_${p.shells.size + 1}`;
    const run = p.shell?.(body as FakeShellInput) ?? {
      status: "exited",
      exit: 0,
      output: "",
    };
    p.shells.set(id, { ...run, id });
    return json({ location: LOCATION, data: { id, status: "running" } });
  }
  const [id = "", sub] = rest.split("/").filter((s) => s !== "");
  const sh = p.shells.get(decodeURIComponent(id));
  if (sh === undefined)
    return json(
      { _tag: "ShellNotFoundError", id, message: "Shell command not found" },
      404,
    );
  if (method === "DELETE" && sub === undefined) {
    p.shells.delete(sh.id);
    return empty();
  }
  if (method === "GET" && sub === undefined)
    return json({
      location: LOCATION,
      data: {
        id: sh.id,
        status: sh.status,
        ...(sh.exit !== undefined && { exit: sh.exit }),
      },
    });
  if (method === "GET" && sub === "output") {
    const all = bytesOf(sh.output);
    const cursor = Number(url.searchParams.get("cursor") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 65_536);
    const page = all.subarray(cursor, cursor + limit);
    return json({
      location: LOCATION,
      data: {
        output: new TextDecoder().decode(page),
        cursor: cursor + page.byteLength,
        size: all.byteLength,
        truncated: false,
      },
    });
  }
  return json({ code: "not_found", message: "Not found" }, 404);
}

/** OpenCode's `/api/fs/*` as measured: list and find take query parameters, read takes path segments and a Range. */
function fsRoute(
  p: FakePod,
  rest: string,
  url: URL,
  headers: Headers,
): Response {
  const notFound = (path: string) =>
    json(
      { _tag: "FileNotFoundError", path, message: `File not found: ${path}` },
      404,
    );
  if (rest === "list") {
    const dir = (url.searchParams.get("path") ?? "").replace(/\/+$/, "");
    const prefix = dir === "" ? "" : `${dir}/`;
    const seen = new Map<string, "file" | "directory">();
    for (const f of p.files.keys()) {
      if (!f.startsWith(prefix)) continue;
      const [head, ...more] = f.slice(prefix.length).split("/");
      if (head === undefined) continue;
      seen.set(
        more.length > 0 ? `${prefix}${head}/` : `${prefix}${head}`,
        more.length > 0 ? "directory" : "file",
      );
    }
    if (dir !== "" && seen.size === 0) return notFound(dir);
    return json({
      location: LOCATION,
      data: [...seen].sort().map(([path, type]) => ({ path, type })),
    });
  }
  if (rest === "find") {
    const q = url.searchParams.get("query") ?? "";
    const limit = Number(url.searchParams.get("limit") ?? 50);
    return json({
      location: LOCATION,
      data: [...p.files.keys()]
        .filter((f) => (f.split("/").pop() ?? "").includes(q))
        .slice(0, limit)
        .map((path) => ({ path, type: "file" })),
    });
  }
  if (rest.startsWith("read/")) {
    const path = rest
      .slice("read/".length)
      .split("/")
      .map(decodeURIComponent)
      .join("/");
    const file = p.files.get(path);
    if (file === undefined) return notFound(path);
    const m = /^bytes=(\d+)-(\d*)$/.exec(headers.get("range") ?? "");
    if (m === null) return new Response(file, { status: 200 });
    const start = Number(m[1]);
    if (start >= file.byteLength)
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${file.byteLength}` },
      });
    const end = Math.min(
      m[2] === "" ? file.byteLength - 1 : Number(m[2]),
      file.byteLength - 1,
    );
    return new Response(file.subarray(start, end + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${file.byteLength}` },
    });
  }
  return json({ code: "not_found", message: "Not found" }, 404);
}

/** A workspace row whose sealed openwork token `engineFor` opens; the user must exist. */
export async function seedWorkspace(
  db: Db,
  config: Config,
  userId: string,
  slug: string,
  openworkToken = FAKE_OPENWORK_TOKEN,
): Promise<void> {
  const sealed = (v: string, which: "openwork" | "host") =>
    seal(config.keyring, Buffer.from(v), tokenAad(userId, which));
  const ow = await sealed(openworkToken, "openwork");
  const host = await sealed("host-test-token", "host");
  await db.kysely
    .insertInto("app.workspaces")
    .values({
      user_id: userId,
      slug,
      sandbox_name: workspaceName(slug),
      mode: "running",
      openwork_token_enc: ow.ciphertext,
      openwork_token_nonce: ow.nonce,
      host_token_enc: host.ciphertext,
      host_token_nonce: host.nonce,
      token_key_id: ow.keyId,
    })
    .execute();
}
