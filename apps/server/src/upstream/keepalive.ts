import { appendAudit, type Db, open, sql, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { purgeDeadMcpTokens } from "../mcp/tokens.js";
import { revokeAtProvider } from "./oauth-client.js";
import { isProviderId } from "./providers.js";
import { refreshConnection, type StoreDeps, storeDepsOf } from "./store.js";

/** Session advisory lock: one keep-alive at a time across replicas (roadmap ledger). */
export const KEEPALIVE_LOCK = 7_301_004;
const WINDOW_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;

export type KeepAliveResult = {
  refreshed: number;
  dead: number;
  purged: number;
  tokensPurged: number;
  /** Connect tickets and states a day past expiry; they hold sealed PKCE verifiers. */
  statesPurged: number;
};

/** Best-effort provider revoke of one row's tokens, then the row is deleted. */
async function revokeAndDelete(
  deps: StoreDeps,
  row: {
    id: string;
    user_id: string;
    provider: string;
    key_id: string;
    access_token_enc: Uint8Array | null;
    access_token_nonce: Uint8Array | null;
    refresh_token_enc: Uint8Array | null;
    refresh_token_nonce: Uint8Array | null;
    access_expires_at: Date | null;
  },
): Promise<void> {
  if (isProviderId(row.provider)) {
    const unseal = async (
      enc: Uint8Array | null,
      nonce: Uint8Array | null,
      which: string,
    ) =>
      enc === null || nonce === null
        ? null
        : ((
            await open(
              deps.keyring,
              {
                ciphertext: Buffer.from(enc),
                nonce: Buffer.from(nonce),
                keyId: row.key_id,
              },
              Buffer.from(`upstream:${row.user_id}:${row.provider}:${which}`),
            ).catch(() => null)
          )?.toString("utf8") ?? null);
    const access = await unseal(
      row.access_token_enc,
      row.access_token_nonce,
      "access",
    );
    if (access !== null) {
      await revokeAtProvider(
        await deps.providers(row.provider),
        {
          access,
          refresh: await unseal(
            row.refresh_token_enc,
            row.refresh_token_nonce,
            "refresh",
          ),
          accessExpiresAt: row.access_expires_at,
        },
        deps.fetch ?? fetch,
      );
    }
  }
  await deps.db.kysely
    .deleteFrom("app.upstream_connections")
    .where("id", "=", row.id)
    .execute();
}

const ROW_COLUMNS = [
  "id",
  "user_id",
  "provider",
  "key_id",
  "access_token_enc",
  "access_token_nonce",
  "refresh_token_enc",
  "refresh_token_nonce",
  "access_expires_at",
] as const;

/**
 * The nightly pass: purge week-old dead MCP tokens; refresh connections whose
 * sliding refresh window ends within 7 days (a fixed-cap provider cannot be
 * extended, so it is skipped); purge the connections of users who are no longer
 * active members (a backstop for `revokeUpstreamOnAccessEnd`).
 */
export async function runKeepAlive(
  deps: ServerDeps,
  now: Date,
): Promise<KeepAliveResult> {
  const store: StoreDeps = { ...storeDepsOf(deps), now: () => now };
  const tokensPurged = await purgeDeadMcpTokens(deps.db, now);
  const statesPurged = Number(
    (
      await deps.db.kysely
        .deleteFrom("app.upstream_connect_states")
        .where("expires_at", "<", new Date(now.getTime() - DAY_MS))
        .executeTakeFirst()
    ).numDeletedRows,
  );

  const gone = await deps.db.kysely
    .selectFrom("app.upstream_connections as c")
    .innerJoin("app.users as u", "u.id", "c.user_id")
    .select(ROW_COLUMNS.map((k) => `c.${k}` as const))
    .where((eb) =>
      eb.or([
        eb("u.status", "<>", "active"),
        eb.not(
          eb.exists(
            eb
              .selectFrom("app.user_groups as g")
              .select("g.user_id")
              .whereRef("g.user_id", "=", "c.user_id")
              .where("g.group_name", "=", deps.config.pocketId.usersGroup),
          ),
        ),
      ]),
    )
    .execute();
  for (const row of gone) await revokeAndDelete(store, row);

  const due = await deps.db.kysely
    .selectFrom("app.upstream_connections as c")
    .innerJoin("app.upstream_providers as p", "p.id", "c.provider")
    .select(["c.user_id", "c.provider", "c.allow_automations"])
    .where("c.status", "=", "connected")
    .where("c.refresh_token_enc", "is not", null)
    .where("p.refresh_max_days", "is", null)
    .where("p.enabled", "=", true)
    .where("c.refresh_expires_at", "<", new Date(now.getTime() + WINDOW_MS))
    .execute();
  let refreshed = 0;
  let dead = 0;
  for (const row of due) {
    if (!isProviderId(row.provider)) continue;
    const outcome = await refreshConnection(store, row.user_id, row.provider);
    if (outcome === "refreshed") refreshed += 1;
    if (outcome !== "dead") continue;
    dead += 1;
    // Automations cannot reconnect for their owner; this row is what the portal shows them.
    if (row.allow_automations) {
      deps.log(
        await withTx(deps.db, (t) =>
          appendAudit(t, {
            actorSub: null,
            actorKind: "system",
            action: "upstream.reconnect_required",
            targetType: "user",
            targetId: row.user_id,
            after: { provider: row.provider },
            result: "error",
          }),
        ),
      );
    }
  }
  return { refreshed, dead, purged: gone.length, tokensPurged, statesPurged };
}

/** One keep-alive under the session lock on a held connection; null when another replica holds it. */
export async function keepAliveOnce(
  deps: ServerDeps,
  now: Date,
): Promise<KeepAliveResult | null> {
  return deps.db.kysely.connection().execute(async (conn) => {
    const got = await sql<{
      ok: boolean;
    }>`select pg_try_advisory_lock(${KEEPALIVE_LOCK}) as ok`.execute(conn);
    if (got.rows[0]?.ok !== true) return null;
    try {
      // Under PGlite the held connection is the only one, so the pass runs on it.
      const held: Db = { ...deps.db, kysely: conn };
      return await runKeepAlive({ ...deps, db: held }, now);
    } finally {
      await sql`select pg_advisory_unlock(${KEEPALIVE_LOCK})`.execute(conn);
    }
  });
}

/** Runs daily at `hourUtc`. Returns the stopper. */
export function startKeepAlive(
  deps: ServerDeps,
  opts: { hourUtc: number },
): () => void {
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    const now = deps.now();
    const next = new Date(now);
    next.setUTCHours(opts.hourUtc, 0, 0, 0);
    if (next.getTime() <= now) next.setTime(next.getTime() + DAY_MS);
    timer = setTimeout(async () => {
      try {
        const r = await keepAliveOnce(deps, new Date(deps.now()));
        if (r !== null) {
          deps.log(
            `upstream keep-alive: ${r.refreshed} refreshed, ${r.dead} dead, ${r.purged} purged, ${r.tokensPurged} tokens purged`,
          );
        }
      } catch (e) {
        deps.log(
          `error: upstream keep-alive ${e instanceof Error ? e.name : "error"}`,
        );
      }
      schedule();
    }, next.getTime() - now);
    timer.unref();
  };
  schedule();
  return () => clearTimeout(timer);
}

/**
 * For `deps.accessRevoked`: on access end, revoke at each provider (best effort)
 * and delete the user's connections. The STS already refuses such a user, so
 * this is hygiene. A named function, because `endAccess` logs failures by name.
 */
export function revokeUpstreamOnAccessEnd(
  deps: ServerDeps,
): (userId: string) => Promise<void> {
  return async function revokeUpstreamOnAccessEnd(userId: string) {
    const store = storeDepsOf(deps);
    const rows = await deps.db.kysely
      .selectFrom("app.upstream_connections")
      .select([...ROW_COLUMNS])
      .where("user_id", "=", userId)
      .execute();
    for (const row of rows) await revokeAndDelete(store, row);
  };
}
