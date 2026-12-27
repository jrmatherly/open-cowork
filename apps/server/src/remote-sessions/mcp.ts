import type { RemoteSessionAnswerInput } from "@open-cowork/contract";
import { z } from "zod";
import { storable } from "../agents/view.js";
import type { ServerDeps } from "../deps.js";
import { accessOf } from "../identity/access.js";
import { parsed, type Reply, toolsRpc } from "../mcp/helper-rpc.js";
import { findActiveMcpToken } from "../mcp/tokens.js";
import type { Caller } from "./desktop.js";
import { newMessageId } from "./engine.js";
import type { ActionResult } from "./row.js";
import type { RemoteSessions } from "./service.js";
import { type RemoteSessionRow, threadOf, unknownThread } from "./view.js";

/** The agent tools behind vMCP's `remote-session` backend (C3, S1-S3). */

export const REMOTE_SESSION_AUDIENCE = "urn:open-cowork:remote-session";

type CallerDeps = Pick<ServerDeps, "db" | "config" | "now">;
/** The member, and the desktop or browser session the token was minted in. */
export type ToolCaller = { userId: string; desktopSessionId: string | null };

/**
 * S1, S2: the bearer's member when it is a live desktop token; `"desktop_only"` for a live
 * member token of another kind, which the STS echoes too unless it is a page credential; null otherwise.
 */
export async function remoteSessionCaller(
  deps: CallerDeps,
  bearer: string,
): Promise<ToolCaller | "desktop_only" | null> {
  const row = await findActiveMcpToken(deps.db, bearer, new Date(deps.now()));
  if (row === null) return null;
  const access = await accessOf(deps.db, deps.config, row.user_id);
  if (access?.isMember !== true) return null;
  return row.client_kind === "desktop"
    ? { userId: row.user_id, desktopSessionId: row.subject_ref }
    : "desktop_only";
}

const SessionId = z.string().trim().min(1).max(240);
/** cr1: only an id we could have made reaches the database; any other is unknown (S8). */
const OUR_ID = /^ses_[A-Za-z0-9]{1,236}$/;
// PostgreSQL refuses a NUL in text.
const Prompt = z
  .string()
  .min(1)
  .max(16_000)
  .regex(/\S/, "Must not be blank")
  .refine(storable, "Must not hold a NUL character");
const INPUT = {
  create: z
    .object({
      prompt: Prompt,
      title: z
        .string()
        .trim()
        .max(120)
        .refine(storable, "Must not hold a NUL character")
        .optional(),
      computerId: z.uuid().optional(),
      workspaceId: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .refine(storable, "Must not hold a NUL character")
        .optional(),
    })
    .refine((i) => i.workspaceId === undefined || i.computerId !== undefined, {
      message: "workspaceId needs a computerId",
      path: ["workspaceId"],
    }),
  status: z.object({ sessionIds: z.array(SessionId).max(10).optional() }),
  read: z.object({
    sessionId: SessionId,
    limit: z.int().min(1).max(100).optional(),
  }),
  send: z.object({ sessionId: SessionId, prompt: Prompt }),
  stop: z.object({ sessionId: SessionId }),
  answer: z.object({
    sessionId: SessionId,
    requestId: z.string().trim().min(1).max(240).refine(storable),
    kind: z.enum(["permission", "question", "dismiss"]),
    decision: z.enum(["once", "reject"]).optional(),
    answers: z
      .array(
        z.array(z.string().trim().min(1).max(2000).refine(storable)).max(50),
      )
      .min(1)
      .max(10)
      .optional(),
  }),
  computers: z.object({}),
};
type Name = keyof typeof INPUT;

const DESCRIPTION: Record<Name, string> = {
  create:
    "Start a task that keeps working after this chat ends. Without computerId it runs in the member's own cloud computer, which may take a minute to start. With computerId (from the computers tool) it runs on that computer of the same member, if its owner allowed tasks from other devices.",
  status:
    "Show the state of the member's tasks: the ten newest, or the ones named by sessionIds.",
  read: "Read the latest messages of one task, and any question or permission it is waiting on.",
  send: "Send a follow-up message to one task.",
  stop: "Stop the work one task is doing.",
  answer:
    'Answer a task\'s waiting request: kind "permission" with decision "once" or "reject"; kind "question" with answers, one list of chosen option labels or typed text per question; or kind "dismiss" to decline it. A permission for one of the organization\'s tools can only be rejected here: the member approves it in OpenWork. A permission on one of the member\'s computers can\'t be answered here.',
  computers:
    "List the member's own computers that are connected to OpenWork, and whether each allows tasks from the member's other devices.",
};

const READ_ONLY = new Set<Name>(["status", "read", "computers"]);
const TOOLS = (Object.keys(INPUT) as Name[]).map((name) => {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(INPUT[name], {
    io: "input",
  });
  return {
    name,
    description: DESCRIPTION[name],
    inputSchema,
    annotations: { readOnlyHint: READ_ONLY.has(name) },
  };
});

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: object;
  isError?: true;
};

const SIGN_IN = "Sign in again to use this tool.";
const NO_SUCH = "No such task.";
const DESKTOP_ONLY = "This tool works only in the OpenWork desktop app.";

const refusal = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});
/** T4-c1: a service refusal is an error result in the member's words, never a JSON-RPC error. */
const result = (r: ActionResult<object>): ToolResult =>
  "error" in r && typeof r.error === "string"
    ? refusal(r.message ?? r.error)
    : {
        content: [{ type: "text", text: JSON.stringify(r) }],
        structuredContent: r,
      };
const invalid = (e: z.ZodError) => refusal(z.prettifyError(e));

/** A result with the task it is about, as the desktop's task card reads it. */
const about = (row: RemoteSessionRow, r: object) =>
  row.target === "cloud"
    ? { target: "cloud", sessionId: row.id, ...r }
    : {
        // First, so what a computer answered can't name another task.
        ...r,
        target: "desktop",
        commandId: row.id,
        sessionId: row.id,
        computerId: row.runner_id,
        workspaceId: row.desktop_workspace_id,
      };

async function callTool(
  svc: RemoteSessions,
  { userId, desktopSessionId }: ToolCaller,
  name: Name,
  raw: unknown,
): Promise<ToolResult> {
  const args = parsed(raw);
  if (!args.ok) return refusal("The arguments are not valid JSON.");
  const value = args.value ?? {};
  // S8: unknown and foreign ids look the same.
  const owned = async (id: string) =>
    OUR_ID.test(id) ? svc.owned(userId, id) : null;
  const by: Caller = { source: "tool", desktopSessionId };
  switch (name) {
    case "create": {
      const p = INPUT.create.safeParse(value);
      if (!p.success) return invalid(p.error);
      // F15: a blank title is absent, so the service falls back to the prompt.
      const r = await svc.create(
        userId,
        { ...p.data, title: p.data.title || undefined },
        by,
      );
      return result(
        "error" in r ? r : about(r, { state: "starting", title: r.title }),
      );
    }
    case "status": {
      const p = INPUT.status.safeParse(value);
      if (!p.success) return invalid(p.error);
      const ids = p.data.sessionIds;
      if (ids === undefined)
        return result({
          threads: (await svc.list(userId, 10)).map((r) => threadOf(r, true)),
        });
      const rows = new Map(
        (
          await svc.rows(
            userId,
            ids.filter((id) => OUR_ID.test(id)),
          )
        ).map((r) => [r.id, r]),
      );
      return result({
        threads: ids.map((id) => {
          const r = rows.get(id);
          return r === undefined ? unknownThread(id) : threadOf(r, true);
        }),
      });
    }
    case "read": {
      const p = INPUT.read.safeParse(value);
      if (!p.success) return invalid(p.error);
      const row = await owned(p.data.sessionId);
      if (row === null) return refusal(NO_SUCH);
      const r = await svc.read(row, p.data.limit ?? 30, by);
      return result("error" in r ? r : about(row, r));
    }
    case "send": {
      const p = INPUT.send.safeParse(value);
      if (!p.success) return invalid(p.error);
      const row = await owned(p.data.sessionId);
      if (row === null) return refusal(NO_SUCH);
      const r = await svc.send(
        row,
        p.data.prompt,
        newMessageId(),
        undefined,
        {},
        by,
      );
      return result(
        "error" in r
          ? r
          : about(row, { messageId: r.messageId, state: "sent" }),
      );
    }
    case "stop": {
      const p = INPUT.stop.safeParse(value);
      if (!p.success) return invalid(p.error);
      const row = await owned(p.data.sessionId);
      if (row === null) return refusal(NO_SUCH);
      const r = await svc.stop(row, undefined, by);
      return result(
        "error" in r
          ? r
          : about(row, {
              stopped: r.stopped,
              ...(r.reason !== null && { reason: r.reason }),
            }),
      );
    }
    case "answer": {
      const p = INPUT.answer.safeParse(value);
      if (!p.success) return invalid(p.error);
      // T8-m4: an unknown id is unknown whatever else the input lacks.
      const row = await owned(p.data.sessionId);
      if (row === null) return refusal(NO_SUCH);
      const a = answerOf(p.data);
      if ("error" in a) return result(a);
      const r = await svc.answer(row, a, by);
      return result(
        "error" in r
          ? r
          : about(row, {
              answeredRequestId: r.requestId,
              state: "answered",
            }),
      );
    }
    case "computers":
      return result({ computers: await svc.computers(userId, by) });
  }
}

/** F16: the flat tool input as the service's union. */
function answerOf(
  i: z.infer<typeof INPUT.answer>,
): RemoteSessionAnswerInput | { error: string; message: string } {
  const { kind, requestId } = i;
  if (kind === "dismiss") return { kind, requestId };
  if (kind === "permission")
    return i.decision === undefined
      ? {
          error: "invalid_answer",
          message: 'A permission answer needs decision "once" or "reject".',
        }
      : { kind, requestId, decision: i.decision };
  return i.answers === undefined
    ? {
        error: "invalid_answer",
        message:
          "A question answer needs answers, one list of option labels or typed text per question.",
      }
    : { kind, requestId, answers: i.answers };
}

/**
 * The stateless JSON-RPC at `/mcp/remote-session`. `caller` resolves the bearer as
 * `remoteSessionCaller` does; only `tools/call` asks for it, so a list costs no lookup.
 */
export const remoteSessionRpc = (
  deps: ServerDeps,
  caller: () => Promise<ToolCaller | "desktop_only" | null>,
  body: unknown,
): Promise<Reply> =>
  toolsRpc("open-cowork-remote-session", TOOLS, body, async (name, args) => {
    const who = await caller();
    if (who === null) return refusal(SIGN_IN);
    if (who === "desktop_only") return refusal(DESKTOP_ONLY);
    // biome-ignore lint/style/noNonNullAssertion: the route is mounted only with remote sessions.
    const svc = deps.remoteSessions!;
    return callTool(svc, who, name as Name, args);
  });
