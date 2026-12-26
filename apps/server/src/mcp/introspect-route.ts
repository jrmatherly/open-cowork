import { createHash, timingSafeEqual } from "node:crypto";
import { type Config, type Db, withTx } from "@open-cowork/core";
import { Hono } from "hono";
import { agentBlockScopes } from "../agents/tool-scopes.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { accessOf } from "../identity/access.js";
import {
  SKILL_CANARY_ONLY,
  SKILL_CANARY_ONLY_PREVIOUS,
} from "./cedar/compile.js";
import {
  appHostForbidIsLive,
  appliedCedar,
  artifactForbidIsLive,
  grantableBackends,
} from "./policy/versions.js";
import {
  CANARY_CLIENT_ID,
  CANARY_WINDOW_MS,
  canaryTokenFor,
  findActiveMcpToken,
  MAX_ACTIVE_DEADLINE_SECONDS,
  MCP_TOOLS_URL,
  type McpTokenRow,
} from "./tokens.js";

export type IntrospectionActive = {
  active: true;
  sub: string;
  iss: string;
  aud: string;
  exp: number;
  iat: number;
  client_id: string;
  scope: string;
  groups: string[];
  /** Absent for the canary, which is no user. */
  email?: string;
  name?: string | null;
};

const INACTIVE = { active: false } as const;
const TOUCH_EVERY_MS = 60_000;
const BOUND_MS = {
  desktop: 15 * 60_000,
  // One pod per workspace.
  workspace: 15 * 60_000,
  // A run-now Job can overlap a scheduled one on the newer token, and runs at most this long.
  automation: MAX_ACTIVE_DEADLINE_SECONDS * 1000,
} as const;

const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

/**
 * Records use at most once a minute. The first use of a desktop, workspace or
 * automation token also bounds the older live tokens of its own subject: it
 * proves the newer holder runs, so the older ones are dead weight once their
 * holder has had time to finish. A workspace token bounds only while the
 * workspace row records it: before that, the old pod's websearch plugin can
 * already read the new token from the mounted Secret while OpenCode still uses
 * the old one. The row may record it only after its first use, so a workspace
 * token bounds at every recorded use, not only the first.
 */
async function recordUse(db: Db, row: McpTokenRow, now: Date): Promise<void> {
  const last = row.last_used_at;
  if (last !== null && now.getTime() - last.getTime() < TOUCH_EVERY_MS) return;
  const kind = row.client_kind;
  await withTx(db, async (t) => {
    const touched = await t
      .updateTable("app.mcp_tokens")
      .set({ last_used_at: now })
      .where("id", "=", row.id)
      // Of two first uses, one runs the bound.
      .$if(last === null, (q) => q.where("last_used_at", "is", null))
      .returning("id")
      .executeTakeFirst();
    if (
      touched === undefined ||
      kind === "cli" ||
      kind === "artifact" ||
      kind === "app-host" ||
      row.subject_ref === null ||
      (last !== null && kind !== "workspace")
    ) {
      return;
    }
    const bound = new Date(now.getTime() + BOUND_MS[kind]);
    await t
      .updateTable("app.mcp_tokens")
      .set({ expires_at: bound })
      .where("client_kind", "=", kind)
      .where("user_id", "=", row.user_id)
      .where("subject_ref", "=", row.subject_ref)
      .where("created_at", "<", row.created_at)
      .where("revoked_at", "is", null)
      // Already bounded rows are not rewritten at each use.
      .where("expires_at", ">", bound)
      .$if(kind === "workspace", (q) =>
        q.where(({ exists, selectFrom }) =>
          exists(
            selectFrom("app.workspaces")
              .select("user_id")
              .where("user_id", "=", row.user_id)
              .where("mcp_token_id", "=", row.id),
          ),
        ),
      )
      .execute();
  });
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/**
 * The hour window of `token` when it is the canary's for this hour or the
 * previous one under the current keyring key, so prepending a key revokes it.
 * Both candidates are compared, so the time says nothing about which was close.
 */
function canaryWindow(config: Config, token: string, now: Date): number | null {
  const w = Math.floor(now.getTime() / CANARY_WINDOW_MS);
  let found: number | null = null;
  for (const c of [w, w - 1])
    if (same(canaryTokenFor(config.keyring, c), token)) found = c;
  return found;
}

/** Whether the live policy holds the forbid, this release's or the last one's; a rollback to an older version would not. */
const forbidIsLive = async (db: Db) =>
  (await appliedCedar(db))
    .split("\n")
    .some((p) => p === SKILL_CANARY_ONLY || p === SKILL_CANARY_ONLY_PREVIOUS);

/** RFC 7662 answer for `token`, with live groups; inactive unless the owner is a current member or it is the canary's. */
export async function introspectionResponse(
  db: Db,
  config: Config,
  token: string,
  now: Date = new Date(),
): Promise<IntrospectionActive | typeof INACTIVE> {
  const origin = new URL(config.publicUrl).origin;
  const window = canaryWindow(config, token, now);
  // Without the forbid in force the token falls through and reads as unknown.
  if (window !== null && (await forbidIsLive(db))) {
    return {
      active: true,
      sub: CANARY_CLIENT_ID,
      iss: origin,
      aud: MCP_TOOLS_URL(origin),
      exp: ((window + 2) * CANARY_WINDOW_MS) / 1000,
      iat: (window * CANARY_WINDOW_MS) / 1000,
      client_id: CANARY_CLIENT_ID,
      scope: "mcp:read",
      groups: [],
    };
  }
  const row = await findActiveMcpToken(db, token, now);
  if (row === null) return INACTIVE;
  // The policy can change after the mint, and only its forbid keeps this kind to reading.
  if (row.client_kind === "artifact" && !(await artifactForbidIsLive(db)))
    return INACTIVE;
  if (row.client_kind === "app-host" && !(await appHostForbidIsLive(db)))
    return INACTIVE;
  const access = await accessOf(db, config, row.user_id);
  if (access === null || !access.isMember) return INACTIVE;
  await recordUse(db, row, now);
  // Fails closed: a lookup error throws (500) instead of answering active without the blocks.
  const blocks =
    row.client_kind === "automation"
      ? await agentBlockScopes(db, row.client_id, async () => [
          ...(await grantableBackends(db)),
        ])
      : [];
  return {
    active: true,
    sub: row.user_id,
    iss: origin,
    aud: MCP_TOOLS_URL(origin),
    exp: seconds(row.expires_at),
    iat: seconds(row.created_at),
    client_id: row.client_id,
    scope: [...row.scopes, ...blocks].join(" "),
    // Code-point order, so the claim doesn't depend on the database's collation.
    groups: [...access.groups].sort(),
    email: access.user.email,
    name: access.user.name,
  };
}

/** The `id:secret` pair of an HTTP Basic header, each half URL-decoded (RFC 6749 §2.3.1). */
function basicCredentials(
  header: string | undefined,
): { id: string; secret: string } | null {
  const m = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header ?? "");
  if (m === null) return null;
  const pair = Buffer.from(m[1] as string, "base64").toString("utf8");
  const colon = pair.indexOf(":");
  if (colon < 0) return null;
  try {
    return {
      id: decodeURIComponent(pair.slice(0, colon)),
      secret: decodeURIComponent(pair.slice(colon + 1)),
    };
  } catch {
    return null;
  }
}

/** `POST /oauth/introspect` for vMCP, and the empty `GET /oauth/jwks` that lets it skip OIDC discovery. */
export function introspectRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/oauth/introspect", async (c) => {
    const mcp = deps.config.mcp;
    const creds = basicCredentials(c.req.header("authorization"));
    const ok =
      mcp !== undefined &&
      creds !== null &&
      // Both run, so the timing never says which half was wrong.
      [
        same(creds.id, mcp.introspection.clientId),
        same(creds.secret, mcp.introspection.clientSecret),
      ].every(Boolean);
    if (!ok) {
      return c.json({ error: "invalid_client" }, 401, {
        "www-authenticate": 'Basic realm="open-cowork"',
      });
    }
    const form = new URLSearchParams(await c.req.text());
    const token = form.get("token") ?? "";
    return c.json(
      await introspectionResponse(
        deps.db,
        deps.config,
        token,
        new Date(deps.now()),
      ),
    );
  });

  app.get("/oauth/jwks", (c) => c.json({ keys: [] }));

  return app;
}
