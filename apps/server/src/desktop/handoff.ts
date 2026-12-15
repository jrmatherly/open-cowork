import {
  appendAudit,
  hashToken,
  mintToken,
  type Tx,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { createDesktopSession, onItsHost } from "./sessions.js";

export const GRANT_TTL_MS = 120_000;
export const DESKTOP_SCHEMES = ["openwork", "openwork-dev"] as const;
export type DesktopScheme = (typeof DESKTOP_SCHEMES)[number];
/** The scheme of a grant minted for a workspace's web UI, spent only on its owner's ws- host. */
export const WEB_SCHEME = "web";

export type ExchangeBody = {
  token: string;
  user: { id: string; email: string; name: string | null };
  organization: { id: string; slug: string; name: string };
  connectEnabled: boolean;
};

export function isDesktopScheme(s: string | undefined): s is DesktopScheme {
  return (DESKTOP_SCHEMES as readonly (string | undefined)[]).includes(s);
}

/** Mints an `ocw_g_` grant, valid for `GRANT_TTL_MS`, and stores only its hash. */
export async function mintGrant(
  deps: Pick<ServerDeps, "db" | "now">,
  opts: {
    userId: string;
    orgId: string;
    scheme: DesktopScheme | typeof WEB_SCHEME;
  },
  trx?: Tx,
): Promise<string> {
  const now = deps.now();
  const { token, sha256 } = mintToken("grant");
  await (trx ?? deps.db.kysely)
    .insertInto("app.handoff_grants")
    .values({
      sha256,
      user_id: opts.userId,
      org_id: opts.orgId,
      desktop_scheme: opts.scheme,
      created_at: new Date(now),
      expires_at: new Date(now + GRANT_TTL_MS),
    })
    .execute();
  return token;
}

/** Mints a grant for `userId` in the org and audits it in the same transaction. */
export async function issueGrant(
  deps: Pick<ServerDeps, "db" | "now" | "config" | "log">,
  opts: {
    userId: string;
    scheme: DesktopScheme | typeof WEB_SCHEME;
    ip: string | undefined;
  },
): Promise<string> {
  const { userId, scheme, ip } = opts;
  const { token, line } = await withTx(deps.db, async (t) => {
    const token = await mintGrant(
      deps,
      { userId, orgId: deps.config.org.id, scheme },
      t,
    );
    const line = await appendAudit(t, {
      actorSub: userId,
      actorKind: "user",
      action: "desktop.grant.issued",
      ip,
      result: "ok",
      after: { scheme },
    });
    return { token, line };
  });
  deps.log(line);
  return token;
}

/**
 * Spends `grant` and opens a session for its user, or null when the grant is
 * unknown, used or expired. One conditional update claims it, so two
 * concurrent exchanges cannot both win. A `web` grant opens a workspace
 * session and only on its owner's ws- host (`wsOwner`); a desktop grant only
 * off any ws- host. A mismatch still spends the grant.
 */
export async function exchangeGrant(
  deps: Pick<ServerDeps, "db" | "now" | "log">,
  grant: string,
  userAgent?: string,
  wsOwner?: string,
  ip?: string,
): Promise<ExchangeBody | null> {
  const now = new Date(deps.now());
  const done = await withTx(deps.db, async (t) => {
    const claimed = await t
      .updateTable("app.handoff_grants")
      .set({ used_at: now })
      .where("sha256", "=", hashToken(grant))
      .where("used_at", "is", null)
      .where("expires_at", ">", now)
      .returning(["user_id", "org_id", "desktop_scheme"])
      .executeTakeFirst();
    if (claimed === undefined) return null;
    const web = claimed.desktop_scheme === WEB_SCHEME;
    if (!onItsHost(web, claimed.user_id, wsOwner)) return null;
    const user = await t
      .selectFrom("app.users")
      .select(["id", "email", "name"])
      .where("id", "=", claimed.user_id)
      .executeTakeFirstOrThrow();
    const organization = await t
      .selectFrom("app.orgs")
      .select(["id", "slug", "name"])
      .where("id", "=", claimed.org_id)
      .executeTakeFirstOrThrow();
    const via = web ? "workspace" : "handoff";
    const { token } = await createDesktopSession(
      deps,
      { userId: user.id, orgId: organization.id, via, userAgent },
      t,
    );
    const line = await appendAudit(t, {
      actorSub: user.id,
      actorKind: "user",
      action: "desktop.session.created",
      after: { via },
      ip,
      result: "ok",
    });
    return { body: { token, user, organization, connectEnabled: true }, line };
  });
  if (done === null) return null;
  deps.log(done.line);
  return done.body;
}

const isControl = (ch: string) => {
  const n = ch.charCodeAt(0);
  return n < 0x20 || (n >= 0x7f && n <= 0x9f);
};

/**
 * `next` when it is a path on this host, else `/`, which each host redirects
 * to its home. A second `/` or any backslash could make a browser read it as
 * another host.
 */
export function safeNext(next: string | undefined): string {
  if (
    next === undefined ||
    next[0] !== "/" ||
    next[1] === "/" ||
    next.includes("\\") ||
    [...next].some(isControl)
  ) {
    return "/";
  }
  return next;
}
