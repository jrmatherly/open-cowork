import type { ServerResponse } from "node:http";
import { cloudChatLiveCursorSchema } from "@open-cowork/contract";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { storable } from "../agents/view.js";
import { orgDefaultModel } from "../automations/default-model.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireDesktop } from "../http/principal.js";
import { listOfferedModels } from "../models/offered.js";
import { EngineError } from "./engine.js";
import {
  FILE_TRANSFER_MS,
  MessageId,
  remoteSessionsOn,
  SessionId,
} from "./routes.js";
import type { RemoteSessions } from "./service.js";
import { validModelId } from "./view.js";

const PAGE = 50;
/** c: at most 20 files a turn, so the index has one or two digits and no leading zero. */
const FileIndex = z.string().regex(/^(0|[1-9][0-9]?)$/);
const FILE_HEADERS = {
  "content-type": "application/octet-stream",
  "content-disposition": "attachment",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};
const NOT_FOUND = () => new HttpError(404, "not_found");

const Create = z.strictObject({
  sessionId: z.string().regex(/^ses_[a-f0-9]{32}$/),
  title: z.string().trim().min(1).max(120).refine(storable),
});

/** D44: a workspace's own UI would open chats on its own pod. */
const desktopOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if ((c.var.principal as Principal).via !== "desktop")
    throw new HttpError(
      404,
      "feature_disabled",
      "Cloud chats are only available in the OpenWork desktop app.",
    );
  await next();
};

/** The desktop's Cloud chats list, create and composer (D60). v0.18.82 no longer reads the list; v0.18.81 does. */
export function cloudChatRoutes(
  deps: ServerDeps,
  opts: { fileTransferMs?: number } = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const guard = [
    requireDesktop(deps),
    desktopOnly,
    remoteSessionsOn(deps),
  ] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const svc = (): RemoteSessions => deps.remoteSessions!;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  /** Settles once the response is sent or its reader is cut off at the client's own deadline. */
  const sent = (c: Context<AppEnv>) =>
    new Promise<void>((done) => {
      const out = (c.env as { outgoing?: ServerResponse } | undefined)
        ?.outgoing;
      // A reader that already left closes nothing more.
      if (out === undefined || out.destroyed) return done();
      const deadline = setTimeout(() => {
        deps.log("remote-sessions: download deadline");
        out.destroy();
      }, opts.fileTransferMs ?? FILE_TRANSFER_MS);
      out.once("close", () => {
        clearTimeout(deadline);
        done();
      });
    });
  /** The caller's own cloud chat, else 404 with no pod call. */
  const chatOf = async (c: Context<AppEnv>, sessionId: string) => {
    if (!SessionId.safeParse(sessionId).success) throw NOT_FOUND();
    const row = await svc().owned(caller(c), sessionId);
    if (!row?.cloud_chat) throw NOT_FOUND();
    return row;
  };

  app.get("/v1/cloud/chats", ...guard, async (c) => {
    const cursor = c.req.query("cursor");
    if (cursor !== undefined && !SessionId.safeParse(cursor).success)
      throw new HttpError(400, "invalid_request", "cursor is not a chat id");
    return c.json(await svc().listChats(caller(c), cursor, PAGE));
  });

  app.post("/v1/cloud/chats", ...guard, async (c) => {
    const made = await svc().createChat(caller(c), await readBody(c, Create));
    if (made === "exists")
      throw new HttpError(
        409,
        "session_exists",
        "That chat id is already in use. Try again.",
      );
    if (made === "rate_limited")
      throw new HttpError(
        429,
        "rate_limited",
        "Too many new chats. Wait a minute and try again.",
      );
    return c.json(made);
  });

  app.get("/v1/cloud/chats/composer", ...guard, async (c) => {
    // Asked only once a default is published (a sweep without CPA stays a 409).
    let offered: Promise<string[]> | undefined;
    const list = () => (offered ??= listOfferedModels(deps));
    const modelId = await orgDefaultModel(deps, list);
    // F8: the client rejects duplicate ids, and needs the default in the list.
    const ids = [...new Set(await list())].filter(validModelId);
    return c.json({
      modelId,
      agents: ["build", "plan"],
      ...(validModelId(modelId) && {
        models: ids.map((id) => ({ id, name: id, protocol: "openai" })),
      }),
    });
  });

  // F7: answers from the database, so it works while the pod sleeps (S5).
  app.get("/v1/cloud/chats/:sessionId/runs", ...guard, async (c) => {
    const row = await chatOf(c, c.req.param("sessionId"));
    return c.json(
      await svc().runsOf(row, (c.var.principal as Principal).orgId),
    );
  });

  // F9: answers at once (no long-poll); a chat that isn't live or a pod failure is a 404, which ends the client's polling quietly.
  app.get("/v1/cloud/chats/:sessionId/live", ...guard, async (c) => {
    const cursor = c.req.query("cursor");
    if (
      cursor !== undefined &&
      !cloudChatLiveCursorSchema.safeParse(cursor).success
    )
      throw new HttpError(400, "invalid_request", "cursor is not valid");
    const row = await chatOf(c, c.req.param("sessionId"));
    const live = await svc().liveOf(row);
    if (live === null) throw NOT_FOUND();
    return c.json(live);
  });

  // F6: the bytes of one file the member attached; S5, a read never wakes the pod.
  app.get(
    "/v1/cloud/chats/:sessionId/messages/:messageId/files/:index",
    ...guard,
    async (c) => {
      const { sessionId, messageId, index } = c.req.param();
      if (
        !MessageId.safeParse(messageId).success ||
        !FileIndex.safeParse(index).success
      )
        throw NOT_FOUND();
      const row = await chatOf(c, sessionId);
      let file: Awaited<ReturnType<RemoteSessions["fileOf"]>>;
      try {
        file = await svc().fileOf(row, messageId, Number(index), sent(c));
      } catch (e) {
        if (e instanceof EngineError)
          throw new HttpError(
            502,
            "request_failed",
            "Your cloud computer couldn't send the file. Try again in a moment.",
          );
        throw e;
      }
      if (file === null) throw NOT_FOUND();
      if (file === "asleep")
        throw new HttpError(
          409,
          "workspace_asleep",
          "Your cloud computer is asleep. Send a message to wake it.",
        );
      if (file === "busy")
        throw new HttpError(
          503,
          "server_busy",
          "Another file transfer is in progress. Try again in a moment.",
        );
      return new Response(file, { headers: FILE_HEADERS });
    },
  );

  return app;
}
