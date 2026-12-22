import { appendAudit, type Db, sql, withTx } from "@open-cowork/core";
import {
  purgeRetiredArtifacts,
  retireNonMemberArtifacts,
} from "../artifacts/service.js";
import type { ServerDeps } from "../deps.js";
import { purgeDeadMcpTokens } from "../mcp/tokens.js";
import { isProviderId } from "./providers.js";
import {
  endConnection,
  refreshConnection,
  revokePending,
  type StoreDeps,
  storeDepsOf,
} from "./store.js";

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
  /** Artifacts retired more than 30 days ago (A12). */
  artifactsPurged: number;
  /** Non-members whose live artifacts this pass retired (F2 backstop). */
  artifactOwnersRetired: number;
};

/**
 * `endConnection` for one row; a row of an unknown provider is just deleted.
 * A failure is logged and answers false, so it cannot stop the other rows.
 */
async function purge(
  deps: StoreDeps,
  row: { user_id: string; provider: string },
): Promise<boolean> {
  try {
    if (isProviderId(row.provider))
      return await endConnection(deps, row.user_id, row.provider);
    await deps.db.kysely
      .deleteFrom("app.upstream_connections")
      .where("user_id", "=", row.user_id)
      .where("provider", "=", row.provider)
      .execute();
    return true;
  } catch (e) {
    deps.log(
      `error: upstream access-end ${row.provider} ${e instanceof Error ? e.name : "error"}`,
    );
    return false;
  }
}

/** `revokePending`, with a failure logged instead of thrown. */
export async function revokePendingOrLog(deps: StoreDeps): Promise<void> {
  try {
    await revokePending(deps);
  } catch (e) {
    deps.log(
      `error: upstream revoke-pending ${e instanceof Error ? e.name : "error"}`,
    );
  }
}

/**
 * The nightly pass: purge week-old dead MCP tokens and month-old retired artifacts; refresh connections whose
 * sliding refresh window ends within 7 days (a fixed-cap provider cannot be
 * extended, so it is skipped); end the connections of users who are no longer
 * active members (a backstop for `revokeUpstreamOnAccessEnd`), without asking a
 * vendor to revoke; retire the live artifacts of non-members (a backstop for
 * `retireMemberArtifacts`).
 */
export async function runKeepAlive(
  deps: ServerDeps,
  now: Date,
): Promise<KeepAliveResult> {
  const store: StoreDeps = { ...storeDepsOf(deps), now: () => now };
  const tokensPurged = await purgeDeadMcpTokens(deps.db, now);
  const artifactsPurged = await purgeRetiredArtifacts(deps.db, now);
  // Isolated both ways: a failed retire cannot cost the night's refreshes, nor they the retire.
  let artifactOwnersRetired = 0;
  try {
    artifactOwnersRetired = await retireNonMemberArtifacts(
      { ...deps, now: () => now.getTime() },
      deps.config.pocketId.usersGroup,
    );
  } catch (e) {
    deps.log(
      `error: keep-alive artifact backstop ${e instanceof Error ? e.name : "error"}`,
    );
  }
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
    .select(["c.user_id", "c.provider"])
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
  let purged = 0;
  for (const row of gone) if (await purge(store, row)) purged += 1;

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
    try {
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
    } catch (e) {
      // One connection that cannot be opened must not cost the other refreshes or the night's revokes.
      deps.log(
        `error: upstream keep-alive ${row.provider} ${e instanceof Error ? e.name : "error"}`,
      );
    }
  }
  return {
    refreshed,
    dead,
    purged,
    tokensPurged,
    statesPurged,
    artifactsPurged,
    artifactOwnersRetired,
  };
}

/**
 * One keep-alive under the session lock on a held connection, then the pending
 * vendor revokes; null when another replica holds the lock.
 */
export async function keepAliveOnce(
  deps: ServerDeps,
  now: Date,
): Promise<KeepAliveResult | null> {
  const result = await deps.db.kysely.connection().execute(async (conn) => {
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
  // On the pool: the held connection would ask one vendor at a time.
  if (result !== null)
    await revokePendingOrLog({ ...storeDepsOf(deps), now: () => now });
  return result;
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
            `upstream keep-alive: ${r.refreshed} refreshed, ${r.dead} dead, ${r.purged} purged, ${r.tokensPurged} tokens purged, ${r.artifactsPurged} artifacts purged, ${r.artifactOwnersRetired} artifact owners retired`,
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
 * For `deps.accessRevoked`: on access end, end each of the user's connections
 * here. It asks no vendor: `deps.revokeVendors` and the nightly pass do. A named
 * function, because `endAccess` logs failures by name.
 */
export function revokeUpstreamOnAccessEnd(
  deps: ServerDeps,
): (userId: string) => Promise<void> {
  return async function revokeUpstreamOnAccessEnd(userId: string) {
    const store = storeDepsOf(deps);
    const rows = await deps.db.kysely
      .selectFrom("app.upstream_connections")
      .select(["user_id", "provider"])
      .where("user_id", "=", userId)
      .execute();
    // At once: a refresh under way holds its row's lock until its vendor answers.
    await Promise.all(rows.map((row) => purge(store, row)));
  };
}
