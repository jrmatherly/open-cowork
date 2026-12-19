import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { storable } from "../agents/view.js";
import { orgDefaultModel } from "../automations/default-model.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireDesktop } from "../http/principal.js";
import { listOfferedModels } from "../models/offered.js";
import { remoteSessionsOn, SessionId } from "./routes.js";
import type { RemoteSessions } from "./service.js";

const PAGE = 50;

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

/** The desktop's Cloud chats list, create and composer (D60). */
export function cloudChatRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const guard = [
    requireDesktop(deps),
    desktopOnly,
    remoteSessionsOn(deps),
  ] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const svc = (): RemoteSessions => deps.remoteSessions!;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;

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

  app.get("/v1/cloud/chats/composer", ...guard, async (c) =>
    c.json({
      modelId: await orgDefaultModel(deps, () => listOfferedModels(deps)),
      agents: ["build", "plan"],
    }),
  );

  return app;
}
