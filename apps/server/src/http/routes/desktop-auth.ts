import { appendAudit, parseToken, withTx } from "@open-cowork/core";
import { type Context, Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import {
  DEVICE_CLIENT_ID,
  decideDevice,
  displayUserCode,
  normaliseUserCode,
  pendingDevice,
  pollDevice,
  startDevice,
} from "../../desktop/device.js";
import {
  exchangeGrant,
  isDesktopScheme,
  mintGrant,
  safeNext,
} from "../../desktop/handoff.js";
import { revokeDesktopSession } from "../../desktop/sessions.js";
import { clientIp, limitBucket } from "../client-ip.js";
import { HttpError } from "../errors.js";
import { isAdminHost } from "../host.js";
import { memberAccess as memberAccessOf } from "../member-access.js";
import {
  badSchemePage,
  deviceApprovePage,
  deviceDonePage,
  deviceEntryPage,
  handoffPage,
  homePage,
  notMemberPage,
  signInAgainPage,
  signInFailedPage,
  tooManyAttemptsPage,
} from "../pages.js";
import { type Principal, requireDesktop } from "../principal.js";

const EXCHANGE_LIMIT = 20;
// The only anonymous write; one person starting sign-in never needs more.
const DEVICE_START_LIMIT = 10;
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

const GUESS_LIMIT = 10;
const GUESS_WINDOW_MS = 10 * 60_000;

/**
 * Failed user-code lookups per user, in memory like the window above.
 * Only failures count, so checking does not record a hit.
 */
function guessCounter(now: () => number) {
  const fails = new Map<string, number[]>();
  const recent = (key: string) => {
    const t = now();
    const list = (fails.get(key) ?? []).filter((h) => h > t - GUESS_WINDOW_MS);
    fails.set(key, list);
    return list;
  };
  return {
    blocked: (key: string) => recent(key).length >= GUESS_LIMIT,
    fail: (key: string) => {
      if (fails.size > SWEEP_AT) {
        for (const k of [...fails.keys()]) {
          if (recent(k).length === 0) fails.delete(k);
        }
      }
      recent(key).push(now());
    },
  };
}

const field = (raw: unknown, name: string): string | undefined =>
  typeof raw === "object" &&
  raw !== null &&
  name in raw &&
  typeof (raw as Record<string, unknown>)[name] === "string"
    ? ((raw as Record<string, unknown>)[name] as string)
    : undefined;

function ageOf(createdAt: Date, now: number): string {
  const minutes = Math.floor((now - createdAt.getTime()) / 60_000);
  if (minutes < 1) return "less than a minute ago";
  return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
}

const grantOf = (raw: unknown): string | null =>
  typeof raw === "object" &&
  raw !== null &&
  "grant" in raw &&
  typeof raw.grant === "string"
    ? parseToken("grant", raw.grant)
    : null;

/**
 * The desktop sign-in entry, the sign-in and error pages, the handoff page,
 * the grant exchange, and the RFC 8628 device flow. The host gate keeps all
 * but /auth/sign-in, /auth/error and /api/auth/* off the admin host; the
 * device endpoints refuse it themselves.
 */
export function desktopAuthRoutes(deps: ServerDeps): Hono<AppEnv> {
  const { config } = deps;
  const limited = slidingWindow(deps.now, EXCHANGE_LIMIT, WINDOW_MS);
  const deviceStarts = slidingWindow(deps.now, DEVICE_START_LIMIT, WINDOW_MS);
  const guesses = guessCounter(deps.now);
  let warnedUnknown = false;
  /** The limiter key. Clients without a resolvable address share one bucket rather than going unlimited. */
  const limitKey = (c: Context): string => {
    const ip = clientIp(c, config);
    if (ip !== undefined) return limitBucket(ip);
    // A misconfigured CLIENT_IP_HEADER puts the whole org in that one bucket.
    if (!warnedUnknown) {
      warnedUnknown = true;
      deps.log("warn: rate limit client_ip_unknown; check CLIENT_IP_HEADER");
    }
    return "unknown";
  };
  const app = new Hono<AppEnv>();

  const memberAccess = (c: Context) => memberAccessOf(deps, config, c);

  app.use("/auth/*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  // Hono runs GET handlers for HEAD. These pages mint, write or count a
  // guess, and a link checker's HEAD must do none of that.
  for (const path of ["/auth/desktop-handoff", "/auth/sign-in", "/device"]) {
    app.use(path, async (c, next) => {
      if (c.req.method !== "HEAD") return next();
      return c.body(null, 405, { allow: "GET" });
    });
  }

  // The desktop opens these from fixed Den paths that nothing can configure; our member page is the nearest match.
  app.get("/", (c) => {
    if (c.req.query("desktopAuth") !== "1") return c.redirect("/home");
    const scheme = c.req.query("desktopScheme");
    if (!isDesktopScheme(scheme)) return c.html(badSchemePage(), 400);
    return c.redirect(`/auth/desktop-handoff?scheme=${scheme}`);
  });
  app.get("/dashboard", (c) => c.redirect("/home"));
  app.get("/dashboard/*", (c) => c.redirect("/home"));

  app.get("/home", async (c) => {
    const access = await memberAccess(c);
    if (access === "signed_out") {
      return c.redirect(`/auth/sign-in?next=${encodeURIComponent("/home")}`);
    }
    if (access === "not_member") {
      return c.html(notMemberPage(config.pocketId.usersGroup), 403);
    }
    c.header("cache-control", "no-store");
    return c.html(
      homePage({
        email: access.user.email,
        workspaces: deps.workspaces !== undefined,
      }),
    );
  });

  app.get("/auth/sign-in", async (c) => {
    const auth = isAdminHost(c, config) ? deps.adminAuth : deps.auth;
    const started = await auth.api
      .signInSocial({
        body: {
          provider: "pocket-id",
          callbackURL: safeNext(c.req.query("next")),
          errorCallbackURL: "/auth/error",
          disableRedirect: true,
        },
        headers: c.req.raw.headers,
        returnHeaders: true,
      })
      .catch((e: unknown) => {
        deps.log(
          `error: /auth/sign-in ${e instanceof Error ? e.name : "unknown"}`,
        );
        return null;
      });
    // A browser page: a Pocket ID outage shows the error page, not JSON.
    if (started === null) return c.redirect("/auth/error");
    const { headers, response } = started;
    if (response.url === undefined) {
      deps.log("error: /auth/sign-in no_url");
      return c.redirect("/auth/error");
    }
    for (const cookie of headers.getSetCookie()) {
      c.header("set-cookie", cookie, { append: true });
    }
    return c.redirect(response.url);
  });

  app.get("/auth/error", (c) =>
    c.html(signInFailedPage(config.pocketId.usersGroup)),
  );

  app.get("/auth/desktop-handoff", async (c) => {
    const scheme = c.req.query("scheme");
    if (!isDesktopScheme(scheme)) return c.html(badSchemePage(), 400);
    const access = await memberAccess(c);
    if (access === "signed_out") {
      const here = `/auth/desktop-handoff?scheme=${scheme}`;
      return c.redirect(`/auth/sign-in?next=${encodeURIComponent(here)}`);
    }
    if (access === "not_member")
      return c.html(notMemberPage(config.pocketId.usersGroup), 403);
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
    const wait = limited(limitKey(c));
    if (wait > 0) {
      return c.json({ error: "rate_limited" }, 429, {
        "retry-after": String(wait),
      });
    }
    const raw: unknown = await c.req.json().catch(() => null);
    const grant = grantOf(raw);
    if (grant === null) throw new HttpError(400, "invalid_request");
    // Set only on a ws- host, where exchangeGrant accepts only that owner's web grant.
    const wsOwner = c.env?.wsOwner;
    const body = await exchangeGrant(
      deps,
      grant,
      c.req.header("user-agent"),
      wsOwner,
    );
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
        // exchangeGrant succeeds with wsOwner set only for a web grant (onItsHost).
        after: { via: wsOwner === undefined ? "handoff" : "workspace" },
        ip: clientIp(c, config),
        result: "ok",
      }),
    );
    deps.log(line);
    return c.json(body);
  });

  // A desktop bearer signs out here; a browser's cookie sign-out goes on to Better Auth.
  const desktop = requireDesktop(deps);
  app.post("/api/auth/sign-out", async (c, next) => {
    // A ws- host has no cookie sign-in, so requireDesktop answers 401 there.
    if (
      c.req.header("authorization") === undefined &&
      c.env?.wsOwner === undefined
    )
      return next();
    // The host gate passes /api/auth/* on the admin host, which has no desktop sessions.
    if (isAdminHost(c, config)) throw new HttpError(404, "not_found");
    await desktop(c, async () => {});
    const p = c.var.principal as Principal;
    await revokeDesktopSession(deps, p.sessionId);
    const line = await withTx(deps.db, (t) =>
      appendAudit(t, {
        actorSub: p.userId,
        actorKind: "user",
        action: "desktop.session.ended",
        ip: clientIp(c, config),
        result: "ok",
      }),
    );
    deps.log(line);
    return c.json({ success: true });
  });

  // The host gate passes /api/auth/* on the admin host for Better Auth; the device flow is public only.
  app.use("/api/auth/device/*", async (c, next) => {
    if (isAdminHost(c, config)) throw new HttpError(404, "not_found");
    await next();
  });

  // The client posts JSON with credentials omitted and follows no redirect; every error is a 400.
  app.post("/api/auth/device/code", async (c) => {
    const wait = deviceStarts(limitKey(c));
    if (wait > 0) {
      return c.json({ error: "rate_limited" }, 429, {
        "retry-after": String(wait),
      });
    }
    const raw: unknown = await c.req.json().catch(() => null);
    if (field(raw, "client_id") !== DEVICE_CLIENT_ID) {
      return c.json({ error: "invalid_client" }, 400);
    }
    return c.json(await startDevice(deps, DEVICE_CLIENT_ID));
  });

  app.post("/api/auth/device/token", async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const r = await pollDevice(
      deps,
      {
        grantType: field(raw, "grant_type") ?? "",
        deviceCode: field(raw, "device_code") ?? "",
        clientId: field(raw, "client_id") ?? "",
      },
      c.req.header("user-agent"),
    );
    return c.json(r.body, r.status);
  });

  app.use("/device", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
    // Under no-referrer a browser sends `Origin: null` on the approval form's
    // POST, which the origin check refuses. The page holds no secret to leak.
    c.header("referrer-policy", "same-origin");
  });

  app.get("/device", async (c) => {
    const raw = c.req.query("user_code");
    const access = await memberAccess(c);
    if (access === "signed_out") {
      const here =
        raw === undefined
          ? "/device"
          : `/device?user_code=${encodeURIComponent(raw)}`;
      return c.redirect(`/auth/sign-in?next=${encodeURIComponent(here)}`);
    }
    if (access === "not_member")
      return c.html(notMemberPage(config.pocketId.usersGroup), 403);
    if (raw === undefined || raw === "") return c.html(deviceEntryPage());
    const userId = access.user.id;
    if (guesses.blocked(userId)) return c.html(tooManyAttemptsPage(), 429);
    const code = normaliseUserCode(raw);
    const found = code === null ? null : await pendingDevice(deps, code);
    if (found === null) {
      guesses.fail(userId);
      return c.html(deviceEntryPage("That code was not found or has expired."));
    }
    return c.html(
      deviceApprovePage({
        userCode: found.userCode,
        shownCode: displayUserCode(found.userCode),
        age: ageOf(found.createdAt, deps.now()),
        orgName: config.org.name,
        email: access.user.email,
      }),
    );
  });

  app.post("/device", async (c) => {
    const form = await c.req.parseBody();
    const raw = typeof form.user_code === "string" ? form.user_code : "";
    const access = await memberAccess(c);
    if (access === "signed_out") {
      const here = `/device?user_code=${encodeURIComponent(raw)}`;
      return c.html(signInAgainPage(here), 401);
    }
    if (access === "not_member")
      return c.html(notMemberPage(config.pocketId.usersGroup), 403);
    const userId = access.user.id;
    if (guesses.blocked(userId)) return c.html(tooManyAttemptsPage(), 429);
    const decision = form.decision;
    if (decision !== "approve" && decision !== "deny") {
      return c.html(deviceEntryPage("Choose Approve or Deny."), 400);
    }
    const code = normaliseUserCode(raw);
    const result =
      code === null
        ? "not_found"
        : await decideDevice(deps, {
            userCode: code,
            userId,
            decision,
            ip: clientIp(c, config),
          });
    if (result !== "ok") {
      guesses.fail(userId);
      return c.html(deviceEntryPage("That code was not found or has expired."));
    }
    return c.html(deviceDonePage());
  });

  return app;
}
