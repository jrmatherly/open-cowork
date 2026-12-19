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
  /** When it returns a response, that answers the request in place of the fake. */
  answer?: (method: string, path: string) => Response | undefined;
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
} {
  const pods = new Map<string, FakePod>();
  const calls: string[] = [];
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
    const p = label.startsWith("ws-") ? pods.get(label.slice(3)) : undefined;
    if (p === undefined) throw new TypeError("fetch failed");
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${p.token}`)
      return json({ code: "unauthorized", message: "Unauthorized" }, 401);
    const override = p.answer?.(method, url.pathname);
    if (override !== undefined) return override;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    return route(p, method, url, body);
  }) as typeof fetch;

  return { fetch: fetchFn, pod, calls };
}

function route(
  p: FakePod,
  method: string,
  url: URL,
  // biome-ignore lint/suspicious/noExplicitAny: request bodies are read field by field.
  body: any,
): Response {
  if (url.pathname === "/workspaces")
    return json({ items: [{ id: p.wsId }], activeId: p.wsId });
  const api = `/workspace/${p.wsId}/opencode2/api`;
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
    let m = msgs.find((x) => x.id === body.id);
    if (m === undefined) {
      m = {
        type: "user",
        id: body.id,
        time: { created: Date.now() },
        text: body.text,
      };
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
  if (op === "GET message") {
    const limit = Number(url.searchParams.get("limit") ?? 50);
    return json({ data: [...msgs].reverse().slice(0, limit), cursor: null });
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
