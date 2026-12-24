import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { slidingWindow } from "../http/rate-limit.js";
import { memberSkillsOn } from "./current.js";
import { activeSkills, configObjectOf } from "./private.js";
import {
  archiveSkill,
  createSkill,
  notFound,
  ownSkill,
  restoreSkill,
  saveSkill,
  writerOf,
} from "./service.js";
import { skillsPath } from "./share.js";

const WRITES_PER_HOUR = 60;

/** What we create: one skill, for its author. */
const OneSkill = z.object({
  orgWide: z.literal(false).optional(),
  components: z.tuple([z.object({ type: z.literal("skill") })]),
});
const Input = z.object({
  rawSourceText: z.string(),
  metadata: z.object({ name: z.string() }),
});
const Create = z.object({
  name: z.string().trim().min(1).max(255),
  components: z.tuple([z.object({ input: Input })]),
});
const Save = z.object({ input: Input });

/** The desktop Library's calls for a member's own skills (D85). */
export function memberSkillRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const user = requireUser(deps);
  // With the flag off these answer as any unknown route.
  const on: MiddlewareHandler<AppEnv> = async (c, next) =>
    memberSkillsOn(deps) ? next() : c.notFound();
  const userId = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const writer = (c: Context<AppEnv>) =>
    writerOf(c.var.principal as Principal, clientIp(c, deps.config));
  // shortcut: in memory, per replica; two replicas allow twice the rate. Count from a table before running a second replica.
  const writes = slidingWindow(deps.now, WRITES_PER_HOUR, 3_600_000);
  const limited: MiddlewareHandler<AppEnv> = async (c, next) => {
    // `writer` first: a refused session must not use up the member's writes.
    if (writes(writer(c).userId) > 0)
      throw new HttpError(
        429,
        "rate_limited",
        `You can create, edit or delete skills ${WRITES_PER_HOUR} times an hour. Try again later.`,
      );
    await next();
  };

  // An admin's "Add connector" (and command, agent or plugin create) posts here too; members post connectors to /v1/mcp-connections.
  app.post(
    "/v1/plugins",
    user,
    async (c, next) => {
      const body: unknown = await c.req.json().catch(() => undefined);
      if (memberSkillsOn(deps) && OneSkill.safeParse(body).success)
        return next();
      throw new HttpError(
        404,
        "feature_disabled",
        "Connectors are managed in the admin portal. Organization skills come from a repository your administrator configures. Org plugins can't be created on this server.",
      );
    },
    limited,
    async (c) => {
      const { name: title, components } = await readBody(c, Create);
      const { rawSourceText: markdown, metadata } = components[0].input;
      const id = await createSkill(deps, writer(c), {
        title,
        name: metadata.name,
        markdown,
      });
      return c.json({ item: { id } });
    },
  );

  // The owner's own grant would read as shared, so every access list is empty.
  app.get("/v1/plugins", on, user, async (c) =>
    c.json({
      items: (await activeSkills(deps.db, userId(c))).map(({ id }) => ({
        id,
        access: [],
      })),
    }),
  );
  app.get("/v1/plugins/:id/access", on, user, async (c) => {
    await ownSkill(deps, userId(c), "id", c.req.param("id"));
    return c.json({ items: [] });
  });
  // Any 2xx here makes the client say the skill is shared.
  app.post("/v1/plugins/:id/access", on, user, async (c) => {
    await ownSkill(deps, userId(c), "id", c.req.param("id"));
    throw new HttpError(
      409,
      "approval_required",
      `Sharing with everyone needs an administrator's approval.${skillsPath(deps) === undefined ? "" : ` Ask at ${new URL("/skills", deps.config.publicUrl)}.`}`,
    );
  });

  app.get("/v1/plugins/:id/config-objects", on, user, async (c) => {
    const skill = (await activeSkills(deps.db, userId(c))).find(
      (s) => s.id === c.req.param("id"),
    );
    if (skill === undefined) throw notFound();
    return c.json({
      items: [
        {
          configObjectId: skill.object_id,
          configObject: configObjectOf(skill, {
            rawSourceText: skill.markdown,
          }),
        },
      ],
    });
  });
  app.post("/v1/config-objects/:id/versions", on, user, limited, async (c) => {
    // A foreign skill answers 404 whatever the body holds.
    await ownSkill(deps, userId(c), "object_id", c.req.param("id"));
    const { input } = await readBody(c, Save);
    const id = await saveSkill(deps, writer(c), c.req.param("id"), {
      name: input.metadata.name,
      markdown: input.rawSourceText,
    });
    return c.json({ item: { id } });
  });

  app.post("/v1/plugins/:id/archive", on, user, limited, async (c) => {
    const id = c.req.param("id");
    await archiveSkill(deps, writer(c), id);
    return c.json({ item: { id } });
  });
  // Not limited: the client's Undo shows no refusal, and each restore needs an archive, which is.
  app.post("/v1/plugins/:id/restore", on, user, async (c) => {
    const id = c.req.param("id");
    await restoreSkill(deps, writer(c), id);
    return c.json({ item: { id } });
  });

  return app;
}
