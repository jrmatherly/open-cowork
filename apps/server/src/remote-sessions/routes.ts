import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { storable } from "../agents/view.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireDesktop } from "../http/principal.js";
import type { RemoteSessions } from "./service.js";
import { type RemoteSessionRow, threadOf, unknownThread } from "./view.js";

/** 503 after the session check when C3 is not wired. */
export const remoteSessionsOn =
  (deps: ServerDeps): MiddlewareHandler<AppEnv> =>
  async (_c, next) => {
    if (deps.remoteSessions === undefined)
      throw new HttpError(503, "remote_sessions_not_configured");
    await next();
  };

// The client's shapes (automations.ts), parsed here: the contract package is a dev dependency.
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
    messageId: z
      .string()
      .max(160)
      .regex(/^msg_[a-zA-Z0-9]+$/),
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
    files: z.array(z.unknown()).optional(),
  }),
  stop: z.object({
    sessionId: SessionId,
    messageId: z.string().max(160).optional(),
    cloudChat: z.literal(true).optional(),
  }),
  answer: z.discriminatedUnion("kind", [
    z.object({
      sessionId: SessionId,
      kind: z.literal("question"),
      requestId: RequestId,
      answers: z
        .array(z.array(z.string().trim().min(1).max(2000)).max(50))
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

// CC9: refused, not dropped, so a turn never runs without what the member attached.
const NO_FILES = {
  error: "files_unsupported",
  message:
    "Attachments aren't available in Cloud chats yet. Remove them and send again.",
};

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
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const sleep = opts.sleep ?? realSleep;
  // Per route, not on a prefix, so only served paths count as served.
  const guard = [requireDesktop(deps), remoteSessionsOn(deps)] as const;
  const actionGuard = [guard[0], knownAction, guard[1]] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const svc = (): RemoteSessions => deps.remoteSessions!;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;

  app.post("/v1/remote-sessions/status", ...guard, async (c) => {
    const body = await readBody(c, Status);
    const userId = caller(c);
    // S8: an id that can't be a session is simply not found.
    const ids = body.threads.flatMap((t) =>
      t.sessionId !== undefined && SessionId.safeParse(t.sessionId).success
        ? [t.sessionId]
        : [],
    );
    const load = async () =>
      new Map((await svc().rows(userId, ids)).map((r) => [r.id, r] as const));
    // Unchanged only when the client named the row's current version.
    const same = (rows: Map<string, RemoteSessionRow>) =>
      body.threads.map((t) => {
        const r = t.sessionId === undefined ? undefined : rows.get(t.sessionId);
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
      threads: body.threads.map((t, i) => {
        const ref = (t.sessionId ?? t.commandId) as string;
        const r = rows.get(ref);
        if (t.sessionId === undefined || r === undefined)
          return unknownThread(ref);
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
    const userId = caller(c);
    const owned = async (sessionId: string) => {
      const r = await svc().owned(userId, sessionId);
      if (r === null) throw new HttpError(404, "not_found");
      return r;
    };
    switch (action) {
      case "read": {
        const b = await readBody(c, ACTIONS.read);
        const out = await svc().read(await owned(b.sessionId), b.limit ?? 30);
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
        if (b.files !== undefined && b.files.length > 0)
          return c.json(NO_FILES);
        if (b.cloudChat === undefined)
          return c.json(await svc().send(row, b.prompt, b.messageId));
        const sent = await svc().send(
          row,
          b.prompt,
          b.messageId,
          row.cloud_chat
            ? { agent: b.agent, model: b.model?.modelId }
            : undefined,
        );
        return c.json(
          "error" in sent
            ? sent
            : { state: "accepted", sessionId: row.id, messageId: b.messageId },
        );
      }
      case "stop": {
        const b = await readBody(c, ACTIONS.stop);
        return c.json(
          await svc().stop(
            await owned(b.sessionId),
            b.cloudChat ? b.messageId : undefined,
          ),
        );
      }
      case "answer": {
        const { sessionId, ...answer } = await readBody(c, ACTIONS.answer);
        return c.json(await svc().answer(await owned(sessionId), answer));
      }
      default:
        throw new Error(action satisfies never);
    }
  });

  return app;
}
