import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { readerLeft, responseSent } from "../http/sent.js";
import { FILE_TRANSFER_MS } from "../remote-sessions/routes.js";
import { withUserLock } from "../workspaces/lock.js";
import {
  IMAGE_CSP,
  IMAGE_ID,
  IMAGE_MAX_BYTES,
  IMAGE_TYPES,
  IMAGES_MAX,
  imageTypeOf,
  readImage,
  saveImage,
} from "./images.js";
import { agentsOn } from "./routes.js";
import { accessTo, liveAccess, threadOf } from "./shares.js";
import { storable, turnOf } from "./view.js";

// The client sends back what the upload answered; only the id is used.
const Image = z.strictObject({
  id: z.string().regex(IMAGE_ID),
  name: z.string(),
  mediaType: z.string(),
  size: z.number(),
});

// The client's sendPersonalAgentChatMessageSchema (personal-agents.ts), with our own limits.
const Send = z.strictObject({
  clientMessageId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .transform((s) => s.toLowerCase()),
  message: z.string().trim().max(16_000).refine(storable),
  attachments: z.array(Image).max(IMAGES_MAX).optional(),
  // Accepted and ignored (S9).
  references: z.unknown().optional(),
  handBack: z.boolean().optional(),
});

// The client's personalAgentImageUploadSchema (personal-agents.ts); the route checks `data`.
const Upload = z.strictObject({
  name: z.string().trim().min(1).max(255).refine(storable),
  mediaType: z.enum(IMAGE_TYPES),
  data: z.string(),
});

/** The standing chat, each person's own: the thread from rows, a send that answers before the turn's Job starts, Stop, and an image's upload and read. */
export function agentChatRoutes(
  deps: ServerDeps,
  opts: { fileTransferMs?: number } = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), agentsOn(deps)] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const agents = () => deps.agents!;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const BASE = "/v1/personal-agents/:id/standing-chat";

  // Polled every 1.5 s while a turn runs: Postgres only, no cluster call.
  app.get(BASE, ...guard, async (c) => {
    const a = await accessTo(deps, c.req.param("id"), caller(c));
    return c.json({
      turns: (await agents().turns.thread(threadOf(a).id)).map(turnOf),
    });
  });

  // The client times out at 12 s, so the Job starts after the answer.
  app.post(BASE, ...guard, async (c) => {
    const a = await liveAccess(deps, c.req.param("id"), caller(c));
    const body = await readBody(c, Send);
    const imageIds = body.attachments?.map((i) => i.id) ?? [];
    if (body.message === "" && imageIds.length === 0)
      throw new HttpError(400, "invalid_request", "A message is required.");
    const { turn, created } = await agents().turns.send(a, {
      clientMessageId: body.clientMessageId,
      message: body.message,
      imageIds,
    });
    return c.json({ turn: turnOf(turn) }, created ? 201 : 200);
  });

  app.post(`${BASE}/stop`, ...guard, async (c) => {
    const a = await accessTo(deps, c.req.param("id"), caller(c));
    await agents().turns.stopThread(threadOf(a).id);
    return c.json({ ok: true });
  });

  // One at a time per person, the next body unread: an upload holds its image several times over, so many at once run out of memory.
  app.post(`${BASE}/images`, ...guard, (c) =>
    withUserLock(`agent-image:${caller(c)}`, async () => {
      const a = await liveAccess(deps, c.req.param("id"), caller(c));
      const { name, mediaType, data } = await readBody(c, Upload);
      const bytes = Buffer.from(data, "base64");
      if (
        bytes.length > IMAGE_MAX_BYTES ||
        imageTypeOf(bytes) !== mediaType ||
        // Node's decoder skips characters that are not base64.
        bytes.toString("base64") !== data
      )
        throw new HttpError(
          400,
          "invalid_request",
          "Choose a PNG, JPEG, GIF or WebP image of at most 5 MB.",
        );
      const image = await saveImage(
        deps.db,
        { agentId: a.agent.id, shareId: threadOf(a).shareId },
        { name, mediaType, bytes },
      );
      return c.json(image, 201);
    }),
  );

  // One at a time per person, the next image unread until this one is sent: the desktop asks for every image of a chat at once.
  // `?inline=1` changes nothing: the client draws the bytes itself.
  app.get(`${BASE}/files/:fileId`, ...guard, (c) => {
    const answer = Promise.withResolvers<Response>();
    withUserLock(`agent-image-read:${caller(c)}`, async () => {
      const a = await accessTo(deps, c.req.param("id"), caller(c));
      const id = c.req.param("fileId");
      const image =
        IMAGE_ID.test(id) && !readerLeft(c)
          ? await readImage(deps.db, threadOf(a).id, id)
          : null;
      if (image === null) throw new HttpError(404, "not_found");
      answer.resolve(
        new Response(image.data, {
          headers: {
            "content-type": image.mediaType,
            "content-disposition": "attachment",
            "content-security-policy": IMAGE_CSP,
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
        }),
      );
      await responseSent(c, opts.fileTransferMs ?? FILE_TRANSFER_MS, () =>
        deps.log("agents: image download deadline"),
      );
    }).catch(answer.reject);
    return answer.promise;
  });

  return app;
}
