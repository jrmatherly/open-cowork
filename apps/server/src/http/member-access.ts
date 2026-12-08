import type { Config } from "@open-cowork/core";
import type { Context } from "hono";
import type { ServerDeps } from "../deps.js";
import { type Access, accessOf } from "../identity/access.js";

/**
 * The public-host browser session's member access, read fresh. Pages that must
 * send a signed-out visitor to SSO use this; `requireBrowser` answers 401 JSON instead.
 */
export async function memberAccess(
  deps: ServerDeps,
  config: Config,
  c: Context,
): Promise<Access | "signed_out" | "not_member"> {
  // The 60 s cookie cache would keep a session endAccess deleted alive.
  const found = await deps.auth.api.getSession({
    headers: c.req.raw.headers,
    query: { disableCookieCache: true },
  });
  if (found === null) return "signed_out";
  const user = await deps.db.kysely
    .selectFrom("app.users")
    .select("id")
    .where("ba_user_id", "=", found.user.id)
    .executeTakeFirst();
  const access =
    user === undefined ? null : await accessOf(deps.db, config, user.id);
  return access === null || !access.isMember ? "not_member" : access;
}
