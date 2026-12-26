import { appendAudit, withTx } from "@open-cowork/core";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { resolveDesktopSession } from "../desktop/sessions.js";
import { accessOf } from "../identity/access.js";
import { clientIp } from "./client-ip.js";
import { HttpError } from "./errors.js";
import { allowedOrigins, isAdminHost } from "./host.js";

export type Principal = {
  userId: string;
  email: string;
  name: string | null;
  groups: string[];
  isAdmin: boolean;
  orgId: string;
  via: "desktop" | "browser" | "workspace";
  sessionId: string;
};

/** Whether the caller is the page of a member's browser workspace; set behind `requireUser`. */
export const isWorkspace = (c: Context<AppEnv>): boolean =>
  (c.var.principal as Principal).via === "workspace";

/** The four 401 codes the server sends; each one signs the client out. */
export const SESSION_CODES = {
  unauthorized: "unauthorized",
  invalid_token: "invalid_token",
  session_expired: "session_expired",
  session_revoked: "session_revoked",
} as const;

type SessionCode = keyof typeof SESSION_CODES;

const MESSAGES: Record<SessionCode, string> = {
  unauthorized: "Sign in first",
  invalid_token: "Sign in again",
  session_expired: "Sign in again",
  session_revoked: "Your access has ended",
};

export const ended = (code: SessionCode) =>
  new HttpError(401, SESSION_CODES[code], MESSAGES[code]);

export const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const BEARER = /^Bearer (.+)$/i;

async function principalOf(
  deps: ServerDeps,
  userId: string,
  orgId: string | null,
  via: Principal["via"],
  sessionId: string,
): Promise<Principal> {
  const access = await accessOf(deps.db, deps.config, userId);
  if (access === null || !access.isMember) throw ended("session_revoked");
  return {
    userId,
    email: access.user.email,
    name: access.user.name,
    groups: access.groups,
    isAdmin: access.isAdmin,
    orgId: orgId ?? deps.config.org.id,
    via,
    sessionId,
  };
}

async function fromBearer(
  deps: ServerDeps,
  header: string,
  c: Context<AppEnv>,
): Promise<Principal> {
  const token = BEARER.exec(header)?.[1];
  if (token === undefined) throw ended("invalid_token");
  // c.env is undefined under app.request without bindings.
  const r = await resolveDesktopSession(deps, token, c.env?.wsOwner);
  if (!r.ok) throw ended(r.code);
  const { session } = r;
  return principalOf(
    deps,
    session.userId,
    session.orgId,
    session.via === "workspace" ? "workspace" : "desktop",
    session.id,
  );
}

async function fromCookie(
  deps: ServerDeps,
  which: "public" | "admin",
  c: Context<AppEnv>,
): Promise<Principal> {
  // A ws- host is signed in by its owner's bearer only, never by a cookie.
  if (c.env?.wsOwner !== undefined) throw ended("invalid_token");
  // /v1 is exempt from the app-wide origin check, so cookie writes are checked here, before any lookup.
  if (!SAFE_METHODS.has(c.req.method)) {
    const sent = c.req.header("origin");
    if (sent === undefined || !allowedOrigins(c, deps.config).includes(sent)) {
      throw new HttpError(403, "bad_origin");
    }
  }
  const auth = which === "admin" ? deps.adminAuth : deps.auth;
  // The 60 s cookie cache would keep a session endAccess deleted alive.
  const found = await auth.api.getSession({
    headers: c.req.raw.headers,
    query: { disableCookieCache: true },
  });
  if (found === null) throw ended("unauthorized");
  const user = await deps.db.kysely
    .selectFrom("app.users")
    .select("id")
    .where("ba_user_id", "=", found.user.id)
    .executeTakeFirst();
  if (user === undefined) throw ended("session_revoked");
  return principalOf(deps, user.id, null, "browser", found.session.id);
}

/** A desktop bearer only. */
export function requireDesktop(deps: ServerDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const header = c.req.header("authorization");
    if (header === undefined) throw ended("unauthorized");
    c.set("principal", await fromBearer(deps, header, c));
    await next();
  };
}

/** The `which` host's Better Auth cookie, from a current member. */
export function requireBrowser(
  deps: ServerDeps,
  which: "public" | "admin",
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set("principal", await fromCookie(deps, which, c));
    await next();
  };
}

/** A desktop bearer when `Authorization` is sent, otherwise the public cookie. */
export function requireUser(deps: ServerDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const header = c.req.header("authorization");
    c.set(
      "principal",
      header === undefined
        ? await fromCookie(deps, "public", c)
        : await fromBearer(deps, header, c),
    );
    await next();
  };
}

/**
 * The admin host's cookie from a user who is an admin now: rights come from
 * the synced groups on every request, never from the sign-in alone.
 */
export function requireAdmin(deps: ServerDeps): MiddlewareHandler<AppEnv> {
  const browser = requireBrowser(deps, "admin");
  return async (c, next) => {
    if (!isAdminHost(c, deps.config)) throw new HttpError(404, "not_found");
    await browser(c, async () => {
      const principal = c.var.principal as Principal;
      if (!principal.isAdmin) {
        const line = await withTx(deps.db, (t) =>
          appendAudit(t, {
            actorSub: principal.userId,
            actorKind: "user",
            action: "admin.denied",
            targetType: "route",
            targetId: c.req.path,
            ip: clientIp(c, deps.config),
            result: "denied",
          }),
        );
        deps.log(line);
        throw new HttpError(403, "forbidden");
      }
      await next();
    });
  };
}
