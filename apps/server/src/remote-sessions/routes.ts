import type { IncomingMessage } from "node:http";
import { cloudChatFilesSchema } from "@open-cowork/contract";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { storable } from "../agents/view.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireDesktop } from "../http/principal.js";
import { isUnsized, lengthRequired } from "../http/unsized.js";
import type { Caller } from "./desktop.js";
import { FILES_UNSUPPORTED, GATE_MIN, type RemoteSessions } from "./service.js";
import { type RemoteSessionRow, threadOf, unknownThread } from "./view.js";

/** 503 after the session check when C3 is not wired. */
export const remoteSessionsOn =
  (deps: ServerDeps): MiddlewareHandler<AppEnv> =>
  async (_c, next) => {
    if (deps.remoteSessions === undefined)
      throw new HttpError(503, "remote_sessions_not_configured");
    await next();
  };

// The client's shapes (automations.ts), written by hand.
const Status = z.object({
  threads: z
    .array(
      z
        .object({
          commandId: z.string().trim().min(1).max(160).optional(),
          sessionId: z.string().trim().min(1).max(240).optional(),
          version: z.string().trim().min(1).max(64).optional(),
        })
        .refine(
          (t) => (t.commandId === undefined) !== (t.sessionId === undefined),
        ),
    )
    .min(1)
    .max(10),
  waitMs: z.int().min(0).max(20_000).optional(),
  includePendingDetail: z.boolean().optional(),
});
export const SessionId = z.string().regex(/^ses_[A-Za-z0-9]{1,236}$/);
export const MessageId = z
  .string()
  .max(160)
  .regex(/^msg_[a-zA-Z0-9]+$/);

/** F1: 20 MiB of files as base64, plus the prompt and its context. */
export const SEND_BODY_MAX = 29 * 1024 * 1024;
/** The client's own limit on a file send or download (c: den.ts CLOUD_CHAT_FILE_TRANSFER_TIMEOUT_MS), so no member waits longer. */
export const FILE_TRANSFER_MS = 120_000;
const RequestId = z.string().trim().min(1).max(240).refine(storable);
const ACTIONS = {
  read: z.object({
    sessionId: SessionId,
    cloudChat: z.literal(true).optional(),
    limit: z.int().min(1).max(100).optional(),
    // Accepted and ignored: the newest page is always the answer.
    from: z.enum(["start", "end"]).optional(),
    cursor: z.string().nullable().optional(),
  }),
  send: z.object({
    sessionId: SessionId,
    // PostgreSQL refuses a NUL in the queued text.
    prompt: z.string().min(1).max(100_000).refine(storable),
    messageId: MessageId,
    // D60: the Cloud chats turn. `expectedBindingRevision` is undeclared, so dropped.
    cloudChat: z.literal(true).optional(),
    agent: z.enum(["build", "plan"]).optional(),
    model: z
      .strictObject({
        providerId: z.literal("openwork"),
        modelId: z.string().trim().min(1).max(240).refine(storable),
      })
      .optional(),
    // CC8: validated, never read; its text names tools the pod does not have.
    promptContext: z.string().min(1).max(100_000).optional(),
    files: cloudChatFilesSchema.optional(),
  }),
  stop: z.object({
    sessionId: SessionId,
    messageId: z.string().trim().min(1).max(160).refine(storable).optional(),
    cloudChat: z.literal(true).optional(),
  }),
  answer: z.discriminatedUnion("kind", [
    z.object({
      sessionId: SessionId,
      kind: z.literal("question"),
      requestId: RequestId,
      answers: z
        .array(
          z.array(z.string().trim().min(1).max(2000).refine(storable)).max(50),
        )
        .min(1)
        .max(10),
    }),
    z.object({
      sessionId: SessionId,
      kind: z.literal("permission"),
      requestId: RequestId,
      decision: z.enum(["once", "reject"]),
    }),
    z.object({
      sessionId: SessionId,
      kind: z.literal("dismiss"),
      requestId: RequestId,
    }),
  ]),
};

const SERVER_BUSY = {
  error: "server_busy",
  message: "Another upload is in progress. Try again in a moment.",
  retryable: true,
};
/** F3: a send over 8 MiB holds the file gate from before its body is read. */
const holdsGate = (c: Context<AppEnv>) =>
  Number(c.req.header("content-length")) > GATE_MIN;
const sendLimit = bodyLimit({
  maxSize: SEND_BODY_MAX,
  onError: () => {
    throw new HttpError(
      413,
      "payload_too_large",
      "The request body is too large",
    );
  },
});

/** An action this server lacks is unrouted, so the log and the path inventory show it as a gap. */
const knownAction: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!Object.hasOwn(ACTIONS, c.req.param("action") ?? "")) return c.notFound();
  await next();
};

const POLL_MS = 1_000;
const realSleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms).unref());

/** The desktop's two remote-session routes (C3); status never calls a pod. */
export function remoteSessionRoutes(
  deps: ServerDeps,
  opts: { sleep?: (ms: number) => Promise<void>; sendReadMs?: number } = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const sleep = opts.sleep ?? realSleep;
  // Per route, not on a prefix, so only served paths count as served.
  const guard = [requireDesktop(deps), remoteSessionsOn(deps)] as const;
  const actionGuard = [guard[0], knownAction, guard[1]] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const svc = (): RemoteSessions => deps.remoteSessions!;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;

  // F1: signed in, then sized, before any of the body is read.
  app.use("/v1/remote-sessions/send", ...guard, async (c, next) => {
    // bodyLimit buffers a body without a length before it can refuse it.
    if (isUnsized(c)) throw lengthRequired();
    const release = holdsGate(c) ? svc().fileGate.tryTake() : () => {};
    if (release === null) return c.json(SERVER_BUSY);
    // F3: a body that trickles in cannot hold the gate past the client's own deadline.
    const incoming = (c.env as { incoming?: IncomingMessage } | undefined)
      ?.incoming;
    const deadline = holdsGate(c)
      ? setTimeout(() => {
          if (incoming?.complete === false) {
            deps.log("remote-sessions: send body deadline");
            incoming.destroy();
          }
        }, opts.sendReadMs ?? FILE_TRANSFER_MS)
      : undefined;
    try {
      await sendLimit(c, next);
    } finally {
      clearTimeout(deadline);
      release();
    }
  });

  app.post("/v1/remote-sessions/status", ...guard, async (c) => {
    const body = await readBody(c, Status);
    const userId = caller(c);
    // S8: an id that can't be a session is simply not found.
    // A task on a computer is named by its command, which has the task's own id.
    const refs = body.threads.map(
      (t) => (t.sessionId ?? t.commandId) as string,
    );
    const ids = refs.filter((ref) => SessionId.safeParse(ref).success);
    const load = async () =>
      new Map((await svc().rows(userId, ids)).map((r) => [r.id, r] as const));
    // Unchanged only when the client named the row's current version.
    const same = (rows: Map<string, RemoteSessionRow>) =>
      body.threads.map((t, i) => {
        const r = rows.get(refs[i] as string);
        return r !== undefined && t.version === String(r.version);
      });
    let rows = await load();
    const wait = body.waitMs ?? 0;
    // Counted polls, not the clock, so a fake clock neither spins nor hangs.
    const gone = c.req.raw.signal;
    for (
      let i = 0;
      i * POLL_MS < wait && same(rows).every(Boolean) && !gone.aborted;
      i++
    ) {
      await sleep(Math.min(POLL_MS, wait - i * POLL_MS));
      rows = await load();
    }
    const unchanged = same(rows);
    return c.json({
      threads: refs.map((ref, i) => {
        const r = rows.get(ref);
        if (r === undefined) return unknownThread(ref);
        return unchanged[i]
          ? { ref, changed: false, version: String(r.version) }
          : threadOf(r, body.includePendingDetail === true);
      }),
      retryAfterMs: null,
    });
  });

  app.post("/v1/remote-sessions/:action", ...actionGuard, async (c) => {
    // knownAction has checked it.
    const action = c.req.param("action") as keyof typeof ACTIONS;
    const { userId, via, sessionId } = c.var.principal as Principal;
    // Only a person's own desktop app may answer a permission on a computer.
    const by: Caller = {
      source: "app",
      desktopSessionId: via === "desktop" ? sessionId : null,
    };
    const owned = async (sessionId: string) => {
      const r = await svc().owned(userId, sessionId);
      if (r === null) throw new HttpError(404, "not_found");
      return r;
    };
    switch (action) {
      case "read": {
        const b = await readBody(c, ACTIONS.read);
        const out = await svc().read(
          await owned(b.sessionId),
          b.limit ?? 30,
          by,
        );
        // The desktop drops a cloud read without these (cloud-chat-open.ts:44-46).
        return c.json(
          b.cloudChat && !("error" in out)
            ? { target: "cloud", sessionId: b.sessionId, ...out }
            : out,
        );
      }
      case "send": {
        const b = await readBody(c, ACTIONS.send);
        const row = await owned(b.sessionId);
        // CC9: refused, not dropped, so a turn never runs without what the member attached.
        if (b.files?.length && !(b.cloudChat && row.cloud_chat))
          return c.json(FILES_UNSUPPORTED);
        if (b.cloudChat === undefined)
          return c.json(
            await svc().send(row, b.prompt, b.messageId, undefined, {}, by),
          );
        const sent = await svc().send(
          row,
          b.prompt,
          b.messageId,
          row.cloud_chat
            ? { agent: b.agent, model: b.model?.modelId, files: b.files }
            : undefined,
          { gateHeld: holdsGate(c) },
          by,
        );
        return c.json(
          "error" in sent
            ? sent
            : { state: "accepted", sessionId: row.id, messageId: b.messageId },
        );
      }
      case "stop": {
        const b = await readBody(c, ACTIONS.stop);
        const row = await owned(b.sessionId);
        // A computer checks it against its newest message, which may have been typed there.
        const pinned = b.cloudChat || row.target === "desktop";
        return c.json(
          await svc().stop(row, pinned ? b.messageId : undefined, by),
        );
      }
      case "answer": {
        const { sessionId, ...answer } = await readBody(c, ACTIONS.answer);
        return c.json(await svc().answer(await owned(sessionId), answer, by));
      }
      default:
        throw new Error(action satisfies never);
    }
  });

  return app;
}
