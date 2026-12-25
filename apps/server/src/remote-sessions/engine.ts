import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ServerDeps } from "../deps.js";
import { activeWorkspace } from "../workspaces/activity.js";
import { podOrigin } from "../workspaces/render.js";
import { openWorkspaceTokens, workspaceRow } from "../workspaces/service.js";

type Time = { created: number; completed?: number };
export type EnginePart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text?: string }
  | {
      type: "tool";
      id: string;
      name: string;
      state: { status: string; title?: string };
    };
/** The v2 messages view.ts reads; other fields are left out. */
export type EngineMessage =
  | {
      type: "user";
      id: string;
      time: Time;
      text: string;
      /** In the pod's order; the position is the download's index. */
      files?: { name: string; mime: string }[];
    }
  | { type: "assistant"; id: string; time: Time; content: EnginePart[] }
  | {
      type: "idle";
      id: string;
      time: Time;
      outcome?: string;
      error?: { type: string; message: string };
    };
/** A file for the pod; `data` is standard base64. */
export type EngineFile = { name: string; mime: string; data: string };
/** The engine's `Model.Ref` without its variant. */
export type EngineModel = { id: string; providerID: string };
export type EngineField = {
  key: string;
  type: string;
  title: string;
  description?: string;
  options?: { value: string; label: string; description?: string }[];
  custom?: boolean;
  hidden?: boolean;
};
export type EnginePermission = {
  id: string;
  action: string;
  resources: string[];
};
export type EngineForm = { id: string; title: string; fields: EngineField[] };
/** A job's own sessionID is the root; a subagent's helper session is childSessionID. `started` is ms. */
export type EngineJob = {
  id: string;
  kind: string;
  childSessionID?: string;
  started?: number;
};

const JOBS_MAX = 8;
const jobList = z.array(
  z.object({
    id: z.string(),
    kind: z.string(),
    childSessionID: z.string().optional(),
    time: z.object({ started: z.number().optional() }).optional(),
  }),
);
/** FR-I3: a pod-supplied helper id goes into URLs and the row's jsonb. */
const HELPER_ID = /^[\w-]{1,240}$/;
const permissionList = z.array(z.object({ id: z.string() }));

export class EngineError extends Error {
  override readonly name = "EngineError";
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`engine ${status} ${code}`);
  }
}

/** FR-I2: the server runs in a 192 MB heap and a pod is not trusted input. */
const BODY_MAX = 8 * 1024 * 1024;

/** One file read: a 20 MiB file is about 28 MB of base64 and JSON. */
export const FILE_READ_MAX = 29 * 1024 * 1024;
export const FILE_CALL_TIMEOUT_MS = 60_000;

const DATA_KEY = new TextEncoder().encode('"data":"');
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const KEEP_MAX = 1024;
const QUOTE_BYTE = Uint8Array.of(QUOTE);

/**
 * F4: replaces every `"data":"<value>"` longer than 1024 bytes with `""` as the body streams, so only what is left counts
 * against `max`. In JSON an unescaped `"data":"` can only start a key and its value. It relies on the pod's compact JSON
 * (measured); a spaced `"data": "` is not stripped and hits `max`. Raw bytes are streamed, not held, so only the call's
 * timeout bounds them: a page with several 20 MiB turns moves far more than `max`.
 */
export async function stripInlineData(
  chunks: AsyncIterable<Uint8Array>,
  max: number,
): Promise<string> {
  // One growing buffer: per-piece arrays would let many short values cost far more heap than `max`.
  let out = Buffer.allocUnsafe(Math.min(max, 64 * 1024));
  let emitted = 0;
  const emit = (b: Uint8Array) => {
    if (emitted + b.byteLength > max)
      throw new EngineError(502, "response_too_large");
    if (emitted + b.byteLength > out.byteLength) {
      const next = Buffer.allocUnsafe(
        Math.min(max, Math.max(out.byteLength * 2, emitted + b.byteLength)),
      );
      out.copy(next, 0, 0, emitted);
      out = next;
    }
    out.set(b, emitted);
    emitted += b.byteLength;
  };
  let matched = 0;
  let inValue = false;
  let escaped = false;
  let dropping = false;
  let value: number[] = [];
  for await (const chunk of chunks) {
    let start = 0;
    for (let i = 0; i < chunk.byteLength; i++) {
      const b = chunk[i] as number;
      if (!inValue) {
        matched = b === DATA_KEY[matched] ? matched + 1 : b === QUOTE ? 1 : 0;
        if (matched === DATA_KEY.byteLength) {
          emit(chunk.subarray(start, i + 1));
          start = i + 1;
          inValue = true;
          matched = 0;
          value = [];
          dropping = false;
          escaped = false;
        }
        continue;
      }
      start = i + 1;
      if (!escaped && b === QUOTE) {
        if (!dropping) emit(Uint8Array.from(value));
        emit(QUOTE_BYTE);
        inValue = false;
        continue;
      }
      escaped = !escaped && b === BACKSLASH;
      if (dropping) continue;
      value.push(b);
      if (value.length > KEEP_MAX) {
        dropping = true;
        value = [];
      }
    }
    if (!inValue && start < chunk.byteLength) emit(chunk.subarray(start));
  }
  if (inValue && !dropping) emit(Uint8Array.from(value));
  return out.toString("utf8", 0, emitted);
}

async function cappedText(res: Response): Promise<string> {
  if (res.body === null) return "";
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of res.body) {
    n += chunk.byteLength;
    // Leaving the loop cancels the rest of the stream.
    if (n > BODY_MAX) throw new EngineError(502, "response_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface Engine {
  /** Our id is the engine's; a repeat is 200 with the session unchanged. */
  createSession(
    id: string,
    title: string,
    opts?: { agent?: string; model?: EngineModel },
  ): Promise<void>;
  /** 204 whatever the agent; an unknown one fails the next turn instead. */
  switchAgent(sid: string, agent: string): Promise<void>;
  /** 204 whatever the model; one the pod lacks fails the next turn with `provider.no-route`. */
  switchModel(sid: string, model: EngineModel): Promise<void>;
  /** A repeated messageId is deduped by the engine. A file prompt waits up to `FILE_CALL_TIMEOUT_MS`; the echoed message is not read. */
  prompt(
    sid: string,
    text: string,
    messageId: string,
    files?: EngineFile[],
  ): Promise<void>;
  /** One file of a user message, or null when the session, message or index is missing. */
  messageFile(
    sid: string,
    messageId: string,
    index: number,
  ): Promise<Buffer | null>;
  interrupt(sid: string): Promise<boolean>;
  /** Newest first; `type` keeps one message type (the pod filters on one only). */
  messages(
    sid: string,
    limit: number,
    type?: "assistant",
  ): Promise<EngineMessage[]>;
  active(): Promise<Set<string>>;
  permissions(sid: string): Promise<EnginePermission[]>;
  forms(sid: string): Promise<EngineForm[]>;
  replyPermission(
    sid: string,
    perId: string,
    decision: "once" | "reject",
  ): Promise<void>;
  replyForm(
    sid: string,
    frmId: string,
    answer: Record<string, unknown>,
  ): Promise<"ok" | "settled">;
  rejectForm(sid: string, frmId: string): Promise<"ok" | "settled">;
  /** Running helper jobs of sid and its descendants, at most 8. */
  runningJobs(sid: string): Promise<EngineJob[]>;
  /** Entries waiting to be delivered to sid. */
  inbox(sid: string): Promise<number>;
  /** Every pending permission on the pod, children's included. */
  pendingPermissionIds(): Promise<Set<string>>;
}

const hexId = () => randomUUID().replaceAll("-", "");
export const newSessionId = () => `ses_${hexId()}`;
export const newMessageId = () => `msg_${hexId()}`;
export const newRunId = () => `run_${hexId()}`;

type EngineDeps = Pick<ServerDeps, "db" | "config" | "fetch" | "log">;

/** One member's pod behind openwork-server's v2 proxy; `base` is `/workspace/<activeId>/opencode2/api`. */
export type PodApi = {
  base: string;
  /** The answer's JSON, or undefined for an empty body; any non-2xx throws. `strip` applies F4's inline-data stripping to a 2xx. */
  call(
    op: string,
    ref: string,
    method: string,
    path: string,
    body?: unknown,
    opts?: { strip?: boolean },
  ): Promise<unknown>;
  /** A POST whose 2xx body is not read; any non-2xx throws with the pod's code. */
  send(
    op: string,
    ref: string,
    path: string,
    body: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<void>;
  /** A GET whose body is read under `maxBytes`; any non-2xx throws. */
  bytes(
    op: string,
    ref: string,
    path: string,
    opts: {
      headers?: Record<string, string>;
      maxBytes: number;
      timeoutMs?: number;
    },
  ): Promise<{ status: number; headers: Headers; body: Uint8Array }>;
};

/** The body, or an `EngineError` as soon as it passes `max` bytes; the rest is never read. */
export async function cappedBytes(
  res: Response,
  max: number,
): Promise<Uint8Array> {
  if (res.body === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of res.body) {
    n += chunk.byteLength;
    if (n > max) throw new EngineError(502, "response_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function errorCode(text: string): string {
  try {
    const b = JSON.parse(text) as { _tag?: unknown; code?: unknown };
    if (typeof b._tag === "string") return b._tag;
    if (typeof b.code === "string") return b.code;
  } catch {}
  return "engine_error";
}

/** Resolves the pod's origin, token and active workspace id once per call. */
export async function podApi(
  deps: EngineDeps,
  userId: string,
  slug: string,
  opts: { timeoutMs?: number; label?: string } = {},
): Promise<PodApi> {
  const label = opts.label ?? "remote-sessions";
  const ns = deps.config.workspaces?.namespace;
  const row =
    ns === undefined ? undefined : await workspaceRow(deps.db, userId);
  if (row === undefined || row.slug !== slug)
    deps.log(`${label}: workspace - 503`);
  const tokens =
    row === undefined || row.slug !== slug
      ? undefined
      : await openWorkspaceTokens(deps.config, row).catch((e: unknown) => {
          deps.log(`${label}: tokens ${e instanceof Error ? e.name : "error"}`);
          return undefined;
        });
  if (ns === undefined || tokens === undefined)
    throw new EngineError(503, "workspace_unavailable");
  const bearer = `Bearer ${tokens.openworkToken}`;
  const origin = podOrigin(slug, ns);
  const fetchFn = deps.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  function failed(op: string, ref: string, e: unknown): EngineError {
    const err =
      e instanceof EngineError
        ? e
        : e instanceof Error && e.name === "TimeoutError"
          ? new EngineError(504, "timeout")
          : e instanceof SyntaxError
            ? new EngineError(502, "engine_error")
            : new EngineError(502, "pod_unreachable");
    const what =
      e instanceof EngineError
        ? e.status
        : e instanceof Error
          ? e.name
          : "error";
    deps.log(`${label}: ${op} ${ref} ${what}`);
    return err;
  }

  async function call(
    op: string,
    ref: string,
    method: string,
    path: string,
    body?: unknown,
    o: { strip?: boolean } = {},
  ): Promise<unknown> {
    try {
      const res = await fetchFn(`${origin}${path}`, {
        method,
        headers: {
          authorization: bearer,
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // A pod is not trusted input: a redirect could point the server at any address it can reach.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text =
        o.strip && res.ok && res.body !== null
          ? await stripInlineData(res.body, BODY_MAX)
          : await cappedText(res);
      let parsed: unknown;
      try {
        parsed = text === "" ? undefined : JSON.parse(text);
      } catch (e) {
        // An error answer that isn't JSON keeps its status.
        if (res.ok) throw e;
      }
      if (!res.ok) {
        const b = (parsed ?? {}) as { _tag?: unknown; code?: unknown };
        const code =
          typeof b._tag === "string"
            ? b._tag
            : typeof b.code === "string"
              ? b.code
              : "engine_error";
        throw new EngineError(res.status, code);
      }
      return parsed;
    } catch (e) {
      throw failed(op, ref, e);
    }
  }

  async function send(
    op: string,
    ref: string,
    path: string,
    body: unknown,
    o: { timeoutMs?: number } = {},
  ): Promise<void> {
    try {
      const res = await fetchFn(`${origin}${path}`, {
        method: "POST",
        headers: { authorization: bearer, "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(o.timeoutMs ?? timeoutMs),
      });
      if (!res.ok)
        throw new EngineError(res.status, errorCode(await cappedText(res)));
      await res.body?.cancel();
    } catch (e) {
      throw failed(op, ref, e);
    }
  }

  async function bytes(
    op: string,
    ref: string,
    path: string,
    o: {
      headers?: Record<string, string>;
      maxBytes: number;
      timeoutMs?: number;
    },
  ): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
    try {
      const res = await fetchFn(`${origin}${path}`, {
        headers: { ...o.headers, authorization: bearer },
        redirect: "error",
        signal: AbortSignal.timeout(o.timeoutMs ?? timeoutMs),
      });
      if (!res.ok)
        throw new EngineError(res.status, errorCode(await cappedText(res)));
      return {
        status: res.status,
        headers: res.headers,
        body: await cappedBytes(res, o.maxBytes),
      };
    } catch (e) {
      throw failed(op, ref, e);
    }
  }

  const ws = activeWorkspace.safeParse(
    await call("workspaces", "-", "GET", "/workspaces"),
  );
  if (!ws.success) {
    deps.log(`${label}: workspaces - parse`);
    throw new EngineError(502, "engine_error");
  }
  return {
    base: `/workspace/${encodeURIComponent(ws.data.activeId)}/opencode2/api`,
    call,
    send,
    bytes,
  };
}

const OCTET = "application/octet-stream";

const fileMessage = z.object({
  data: z.object({ files: z.array(z.unknown()).nullish() }),
});
const filePart = z.object({ data: z.string() });

/** The pod's user message lists `{data, mime, source, name?}` parts; a read keeps only name and mime. */
function withFileNames(m: EngineMessage): EngineMessage {
  const files = (m as { files?: unknown } | null)?.files;
  if (m?.type !== "user" || !Array.isArray(files)) return m;
  return {
    ...m,
    files: files.map((f: { name?: unknown; mime?: unknown }, i) => ({
      name: typeof f?.name === "string" && f.name !== "" ? f.name : `file-${i}`,
      mime: typeof f?.mime === "string" ? f.mime : OCTET,
    })),
  };
}

/** The remote-session engine over the member's pod (`podApi`). */
export async function engineFor(
  deps: EngineDeps,
  userId: string,
  slug: string,
  opts: { timeoutMs?: number } = {},
): Promise<Engine> {
  const {
    call,
    send,
    bytes,
    base: api,
  } = await podApi(deps, userId, slug, opts);
  const base = `${api}/session`;
  const at = (sid: string, ...rest: string[]) =>
    [base, sid, ...rest]
      .map((s, i) => (i === 0 ? s : encodeURIComponent(s)))
      .join("/");

  async function data<T>(op: string, sid: string, path: string): Promise<T> {
    const b = (await call(op, sid, "GET", path)) as { data?: T } | undefined;
    if (b?.data === undefined) unparsed(op, sid);
    return b.data;
  }
  function parsed<T>(
    op: string,
    sid: string,
    schema: z.ZodType<T>,
    v: unknown,
  ): T {
    const r = schema.safeParse(v);
    if (!r.success) unparsed(op, sid);
    return r.data;
  }
  function unparsed(op: string, sid: string): never {
    deps.log(`remote-sessions: ${op} ${sid} parse`);
    throw new EngineError(502, "engine_error");
  }
  /** A 409 is a form already replied to or rejected. */
  const settle = (p: Promise<unknown>): Promise<"ok" | "settled"> =>
    p.then(
      () => "ok",
      (e: unknown) => {
        if (e instanceof EngineError && e.status === 409) return "settled";
        throw e;
      },
    );

  return {
    async createSession(id, title, opts = {}) {
      await call("create", id, "POST", base, { id, title, ...opts });
    },
    async switchAgent(sid, agent) {
      await call("agent", sid, "POST", at(sid, "agent"), { agent });
    },
    async switchModel(sid, model) {
      await call("model", sid, "POST", at(sid, "model"), { model });
    },
    async prompt(sid, text, messageId, files = []) {
      await send(
        "prompt",
        sid,
        at(sid, "prompt"),
        {
          text,
          id: messageId,
          ...(files.length > 0 && {
            files: files.map((f) => ({
              uri: `data:${f.mime};base64,${f.data}`,
              name: f.name,
            })),
          }),
        },
        files.length > 0 ? { timeoutMs: FILE_CALL_TIMEOUT_MS } : {},
      );
    },
    async messageFile(sid, messageId, index) {
      let body: Uint8Array;
      try {
        ({ body } = await bytes(
          "message-file",
          sid,
          at(sid, "message", messageId),
          {
            maxBytes: FILE_READ_MAX,
            timeoutMs: FILE_CALL_TIMEOUT_MS,
          },
        ));
      } catch (e) {
        // Research: a missing message and a gone session are both 404; neither ends the row from here.
        if (e instanceof EngineError && e.status === 404) return null;
        throw e;
      }
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(body));
      } catch {
        unparsed("message-file", sid);
      }
      const { files } = parsed("message-file", sid, fileMessage, json).data;
      const part = files?.[index];
      if (part === undefined) return null;
      const { data } = parsed("message-file", sid, filePart, part);
      return Buffer.from(data, "base64");
    },
    async interrupt(sid) {
      const b = (await call(
        "interrupt",
        sid,
        "POST",
        at(sid, "interrupt"),
        {},
      )) as { interrupted?: unknown } | undefined;
      return b?.interrupted === true;
    },
    async messages(sid, limit, type) {
      const b = (await call(
        "messages",
        sid,
        "GET",
        `${at(sid, "message")}?limit=${limit}${type ? `&type=${type}` : ""}`,
        undefined,
        { strip: true },
      )) as { data?: EngineMessage[] } | undefined;
      if (b?.data === undefined) unparsed("messages", sid);
      return b.data.map(withFileNames);
    },
    async active() {
      return new Set(
        Object.keys(
          await data<Record<string, unknown>>("active", "-", `${base}/active`),
        ),
      );
    },
    permissions: (sid) => data("permissions", sid, at(sid, "permission")),
    forms: (sid) => data("forms", sid, at(sid, "form")),
    async replyPermission(sid, perId, decision) {
      await call(
        "permission-reply",
        sid,
        "POST",
        at(sid, "permission", perId, "reply"),
        {
          decision,
        },
      );
    },
    replyForm: (sid, frmId, answer) =>
      settle(
        call("form-reply", sid, "POST", at(sid, "form", frmId, "reply"), {
          answer,
        }),
      ),
    rejectForm: (sid, frmId) =>
      settle(call("form-reject", sid, "DELETE", at(sid, "form", frmId))),
    async runningJobs(sid) {
      const list = await data<unknown>(
        "jobs",
        sid,
        `${api}/experimental/job?sessionID=${encodeURIComponent(sid)}&descendants=true&status=running`,
      );
      // shortcut: jobs without a childSessionID (background shell, codemode) are dropped as unmeasured; count them once their shape is measured.
      return (
        parsed("jobs", sid, jobList, list)
          .filter((j) => HELPER_ID.test(j.childSessionID ?? ""))
          .map(
            ({ time, ...j }): EngineJob =>
              time?.started === undefined ? j : { ...j, started: time.started },
          )
          // Engine order is unmeasured: earlier turns' dead jobs must not crowd this turn's out.
          .sort((a, b) => (b.started ?? -1) - (a.started ?? -1))
          .slice(0, JOBS_MAX)
      );
    },
    async inbox(sid) {
      return parsed(
        "inbox",
        sid,
        z.array(z.unknown()),
        await data("inbox", sid, at(sid, "inbox")),
      ).length;
    },
    async pendingPermissionIds() {
      const list = await data(
        "permission-requests",
        "-",
        `${api}/permission/request`,
      );
      return new Set(
        parsed("permission-requests", "-", permissionList, list).map(
          (p) => p.id,
        ),
      );
    },
  };
}
