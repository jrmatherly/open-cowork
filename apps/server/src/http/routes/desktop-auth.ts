import { appendAudit, parseToken, withTx } from "@open-cowork/core";
import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import {
  exchangeGrant,
  isDesktopScheme,
  mintGrant,
  safeNext,
} from "../../desktop/handoff.js";
import { accessOf } from "../../identity/access.js";
import { clientIp } from "../client-ip.js";
import { HttpError } from "../errors.js";
import { isAdminHost } from "../host.js";
import {
  badSchemePage,
  handoffPage,
  notMemberPage,
  signInFailedPage,
} from "../pages.js";

const EXCHANGE_LIMIT = 20;
const WINDOW_MS = 60_000;
// Past this many tracked clients, stale ones are swept so the map cannot grow without bound.
const SWEEP_AT = 10_000;

/**
 * A sliding window per key. In memory, which holds because the server runs
 * as one replica. Returns the seconds to wait, or 0 when the hit is allowed.
 */
function slidingWindow(now: () => number, limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string): number => {
    const t = now();
    if (hits.size > SWEEP_AT) {
      for (const [k, list] of hits) {
        if ((list.at(-1) ?? 0) <= t - windowMs) hits.delete(k);
      }
    }
    const recent = (hits.get(key) ?? []).filter((h) => h > t - windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      const oldest = recent[0] as number;
      return Math.max(1, Math.ceil((oldest + windowMs - t) / 1000));
    }
    recent.push(t);
    hits.set(key, recent);
    return 0;
  };
}

const grantOf = (raw: unknown): string | null =>
  typeof raw === "object" &&
  raw !== null &&
  "grant" in raw &&
  typeof raw.grant === "string"
    ? parseToken("grant", raw.grant)
    : null;

/**
 * The desktop sign-in entry, the sign-in and error pages, the handoff page
 * and the grant exchange. The host gate keeps all but /auth/sign-in and
 * /auth/error off the admin host.
 */
export function desktopAuthRoutes(deps: ServerDeps): Hono<AppEnv> {
  const { config } = deps;
  const limited = slidingWindow(deps.now, EXCHANGE_LIMIT, WINDOW_MS);
  const app = new Hono<AppEnv>();

  app.use("/auth/*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  app.get("/", (c) => {
    if (c.req.query("desktopAuth") !== "1") {
      throw new HttpError(404, "not_found");
    }
    const scheme = c.req.query("desktopScheme");
    if (!isDesktopScheme(scheme)) return c.html(badSchemePage(), 400);
    return c.redirect(`/auth/desktop-handoff?scheme=${scheme}`);
  });

  app.get("/auth/sign-in", async (c) => {
    const auth = isAdminHost(c, config) ? deps.adminAuth : deps.auth;
    const { headers, response } = await auth.api.signInSocial({
      body: {
        provider: "pocket-id",
        callbackURL: safeNext(c.req.query("next")),
        errorCallbackURL: "/auth/error",
        disableRedirect: true,
      },
      headers: c.req.raw.headers,
      returnHeaders: true,
    });
    if (response.url === undefined) {
      throw new HttpError(500, "internal_error");
    }
    for (const cookie of headers.getSetCookie()) {
      c.header("set-cookie", cookie, { append: true });
    }
    return c.redirect(response.url);
  });

  app.get("/auth/error", (c) => c.html(signInFailedPage()));

  app.get("/auth/desktop-handoff", async (c) => {
    const scheme = c.req.query("scheme");
    if (!isDesktopScheme(scheme)) return c.html(badSchemePage(), 400);
    // The 60 s cookie cache would keep a session endAccess deleted alive.
    const found = await deps.auth.api.getSession({
      headers: c.req.raw.headers,
      query: { disableCookieCache: true },
    });
    if (found === null) {
      const here = `/auth/desktop-handoff?scheme=${scheme}`;
      return c.redirect(`/auth/sign-in?next=${encodeURIComponent(here)}`);
    }
    const user = await deps.db.kysely
      .selectFrom("app.users")
      .select("id")
      .where("ba_user_id", "=", found.user.id)
      .executeTakeFirst();
    const access =
      user === undefined ? null : await accessOf(deps.db, config, user.id);
    if (access === null || !access.isMember) {
      return c.html(notMemberPage(), 403);
    }
    const userId = access.user.id;
    const grant = await mintGrant(deps, {
      userId,
      orgId: config.org.id,
      scheme,
    });
    const line = await withTx(deps.db, (t) =>
      appendAudit(t, {
        actorSub: userId,
        actorKind: "user",
        action: "desktop.grant.issued",
        ip: clientIp(c, config),
        result: "ok",
      }),
    );
    deps.log(line);
    const link = `${scheme}://den-auth?grant=${grant}&denBaseUrl=${encodeURIComponent(config.publicUrl)}`;
    // The page carries the grant; a link followed from it must not send it on.
    c.header("referrer-policy", "no-referrer");
    return c.html(handoffPage(link));
  });

  app.post("/v1/auth/desktop-handoff/exchange", async (c) => {
    // Clients without a resolvable address share one bucket rather than going unlimited.
    const wait = limited(clientIp(c, config) ?? "unknown");
    if (wait > 0) {
      return c.json({ error: "rate_limited" }, 429, {
        "retry-after": String(wait),
      });
    }
    const raw: unknown = await c.req.json().catch(() => null);
    const grant = grantOf(raw);
    if (grant === null) throw new HttpError(400, "invalid_request");
    const body = await exchangeGrant(deps, grant, c.req.header("user-agent"));
    if (body === null) {
      throw new HttpError(
        400,
        "invalid_grant",
        "This sign-in link has expired. Sign in again.",
      );
    }
    const line = await withTx(deps.db, (t) =>
      appendAudit(t, {
        actorSub: body.user.id,
        actorKind: "user",
        action: "desktop.session.created",
        after: { via: "handoff" },
        ip: clientIp(c, config),
        result: "ok",
      }),
    );
    deps.log(line);
    return c.json(body);
  });

  return app;
}
