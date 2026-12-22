import {
  appendAudit,
  type Db,
  type Keyring,
  open,
  seal,
  sql,
  type Tx,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import type { TokenSet } from "./adapters.js";
import {
  NOT_SENT,
  refresh,
  revokeAtProvider,
  type StoredTokens,
} from "./oauth-client.js";
import {
  type ConnectionStatus,
  loadProvider,
  type ProviderId,
  type ProviderRow,
} from "./providers.js";

export type StoreDeps = {
  db: Db;
  keyring: Keyring;
  providers: (id: ProviderId) => Promise<ProviderRow>;
  fetch?: typeof fetch;
  now?: () => Date;
  log: (line: string) => void;
};

export type UserConnectionView = {
  provider: ProviderId;
  status: ConnectionStatus | null;
  connectedAt: Date | null;
  grantedScopes: string[];
  requestedScopes: string[] | null;
  externalAccountId: string | null;
  externalAccountLabel: string | null;
  allowAutomations: boolean;
};

export type TokenForUse =
  | { ok: true; accessToken: string; expiresAt: Date | null }
  | { ok: false; reason: "not_connected" | "reconnect_required" | "transient" };

const REFRESH_EARLY_MS = 120_000;
const TOUCH_EVERY_MS = 60_000;
const DAY_MS = 86_400_000;
/** How long a leaver's grant is kept while its vendor has not confirmed the revoke. */
const PENDING_DAYS = 7;
/** Each holds a pool connection while its vendor answers. */
const VENDORS_AT_ONCE = 5;

export function storeDepsOf(deps: ServerDeps): StoreDeps {
  return {
    db: deps.db,
    keyring: deps.config.keyring,
    providers: (id) => loadProvider(deps.db, deps.config, id),
    now: () => new Date(deps.now()),
    log: deps.log,
    ...(deps.fetch !== undefined && { fetch: deps.fetch }),
  };
}

const aad = (userId: string, p: ProviderId, which: "access" | "refresh") =>
  Buffer.from(`upstream:${userId}:${p}:${which}`);

type ConnectionRow = {
  id: string;
  status: ConnectionStatus;
  access_token_enc: Uint8Array | null;
  access_token_nonce: Uint8Array | null;
  access_expires_at: Date | null;
  refresh_token_enc: Uint8Array | null;
  refresh_token_nonce: Uint8Array | null;
  refresh_expires_at: Date | null;
  key_id: string;
  connected_at: Date;
  last_used_at: Date | null;
  last_error: string | null;
  updated_at: Date;
  version: number;
};

async function unseal(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
  row: ConnectionRow,
  which: "access" | "refresh",
): Promise<string | null> {
  const enc = row[`${which}_token_enc`];
  const nonce = row[`${which}_token_nonce`];
  if (enc === null || nonce === null) return null;
  const plain = await open(
    deps.keyring,
    {
      ciphertext: Buffer.from(enc),
      nonce: Buffer.from(nonce),
      keyId: row.key_id,
    },
    aad(userId, p, which),
  );
  return plain.toString("utf8");
}

/** Both tokens sealed under the current key; one key id covers the pair. */
async function sealPair(
  keyring: Keyring,
  userId: string,
  p: ProviderId,
  access: string,
  refreshToken: string | null,
) {
  const a = await seal(
    keyring,
    Buffer.from(access, "utf8"),
    aad(userId, p, "access"),
  );
  const r =
    refreshToken === null
      ? null
      : await seal(
          keyring,
          Buffer.from(refreshToken, "utf8"),
          aad(userId, p, "refresh"),
        );
  return {
    access_token_enc: a.ciphertext,
    access_token_nonce: a.nonce,
    refresh_token_enc: r?.ciphertext ?? null,
    refresh_token_nonce: r?.nonce ?? null,
    key_id: a.keyId,
  };
}

const fixedCap = (p: ProviderRow, connectedAt: Date) =>
  p.refreshMaxDays === null
    ? null
    : new Date(connectedAt.getTime() + p.refreshMaxDays * DAY_MS);

/** Saves a fresh connect. `connected_at` always moves forward, because the desktop polls on it. */
export async function saveConnection(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
  t: TokenSet,
  requestedScopes: string[] | null = null,
): Promise<{ connectedAt: Date }> {
  const provider = await deps.providers(p);
  const now = deps.now?.() ?? new Date();
  const sealed = await sealPair(
    deps.keyring,
    userId,
    p,
    t.accessToken,
    t.refreshToken,
  );
  return withTx(deps.db, async (trx) => {
    await lockConnection(trx, userId, p);
    const prev = await trx
      .selectFrom("app.upstream_connections")
      .select(["connected_at", "version"])
      .where("user_id", "=", userId)
      .where("provider", "=", p)
      .executeTakeFirst();
    const connectedAt =
      prev !== undefined && prev.connected_at.getTime() >= now.getTime()
        ? new Date(prev.connected_at.getTime() + 1)
        : now;
    const values = {
      ...sealed,
      status: "connected" as const,
      external_account_id: t.account.id,
      external_account_label: t.account.label,
      granted_scopes: t.scopes,
      requested_scopes: requestedScopes,
      access_expires_at: t.accessExpiresAt,
      refresh_expires_at: fixedCap(provider, connectedAt) ?? t.refreshExpiresAt,
      connected_at: connectedAt,
      last_error: null,
      updated_at: now,
    };
    await trx
      .insertInto("app.upstream_connections")
      // The provider's default applies to a new connection only; a reconnect keeps the user's choice.
      .values({
        user_id: userId,
        provider: p,
        ...values,
        allow_automations: provider.allowAutomationsDefault,
        version: 1,
      })
      .onConflict((oc) =>
        oc.columns(["user_id", "provider"]).doUpdateSet({
          ...values,
          version: sql<number>`app.upstream_connections.version + 1`,
        }),
      )
      .execute();
    return { connectedAt };
  });
}

/** Serializes save, refresh and disconnect for one user's connection to one provider. */
async function lockConnection(
  trx: Tx,
  userId: string,
  p: ProviderId,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext(${p}), hashtext(${userId}))`.execute(
    trx,
  );
}

async function readRow(
  db: Db | Tx,
  userId: string,
  p: ProviderId,
): Promise<ConnectionRow | undefined> {
  const kysely = "kysely" in db ? db.kysely : db;
  return kysely
    .selectFrom("app.upstream_connections")
    .select([
      "id",
      "status",
      "access_token_enc",
      "access_token_nonce",
      "access_expires_at",
      "refresh_token_enc",
      "refresh_token_nonce",
      "refresh_expires_at",
      "key_id",
      "connected_at",
      "last_used_at",
      "last_error",
      "updated_at",
      "version",
    ])
    .where("user_id", "=", userId)
    .where("provider", "=", p)
    .executeTakeFirst();
}

const fresh = (r: ConnectionRow, now: Date) =>
  r.access_expires_at === null ||
  r.access_expires_at.getTime() >= now.getTime() + REFRESH_EARLY_MS;

/** Matches the version read, so a reconnect saved since is not marked. */
async function markReconnect(
  db: Db,
  row: ConnectionRow,
  error: string,
  now: Date,
): Promise<void> {
  await db.kysely
    .updateTable("app.upstream_connections")
    .set({ status: "reconnect_required", last_error: error, updated_at: now })
    .where("id", "=", row.id)
    .where("version", "=", row.version)
    .execute();
}

/**
 * The user's live provider token, refreshed first when it ends within 120 s;
 * if that refresh fails for a passing reason, the live token is used until it expires.
 * The refresh runs under a per-user, per-provider transaction lock, so two
 * callers never redeem one rotating refresh token twice. Callers in this
 * process share only a refresh already under way; nothing is cached after it,
 * so a disconnect takes effect on the next call.
 */
export async function tokenForUse(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
): Promise<TokenForUse> {
  const now = deps.now?.() ?? new Date();
  const row = await readRow(deps.db, userId, p);
  if (row === undefined) return { ok: false, reason: "not_connected" };
  if (row.status !== "connected")
    return { ok: false, reason: "reconnect_required" };
  const provider = await deps.providers(p);
  if (
    provider.refreshMaxDays !== null &&
    row.refresh_expires_at !== null &&
    row.refresh_expires_at.getTime() <= now.getTime()
  ) {
    await markReconnect(deps.db, row, "refresh_window_ended", now);
    return { ok: false, reason: "reconnect_required" };
  }
  if (fresh(row, now)) return use(deps, userId, p, row, now);
  if (row.refresh_token_enc === null) {
    if (row.access_expires_at !== null && row.access_expires_at > now) {
      return use(deps, userId, p, row, now);
    }
    await markReconnect(deps.db, row, "access_expired", now);
    return { ok: false, reason: "reconnect_required" };
  }

  const out = await singleFlight(`${p}\0${userId}`, () =>
    refreshLocked(deps, userId, p, provider, now, false),
  );
  if ("version" in out) return use(deps, userId, p, out, now);
  if (!out.ok && out.reason === "transient") {
    // Read again: the vendor may have taken seconds to answer.
    const after = deps.now?.() ?? new Date();
    if (row.access_expires_at !== null && row.access_expires_at > after)
      return use(deps, userId, p, row, after);
  }
  return out;
}

const inflight = new Map<string, Promise<TokenForUse | ConnectionRow>>();

/**
 * Callers in this process share one refresh per user and provider. vMCP
 * exchanges on every backend request, so without this each concurrent caller
 * would hold a pool connection while waiting on the advisory lock.
 */
function singleFlight(
  key: string,
  run: () => Promise<TokenForUse | ConnectionRow>,
): Promise<TokenForUse | ConnectionRow> {
  const running = inflight.get(key);
  if (running !== undefined) return running;
  const started = run().finally(() => inflight.delete(key));
  inflight.set(key, started);
  return started;
}

/** Codes that say the vendor refused our client or request, so an operator has to act. */
const REFUSED = new Set([
  "no_client",
  "invalid_client",
  "unauthorized_client",
  "invalid_request",
  "access_denied",
  // GitHub, then Slack. Both answer HTTP 200 with these.
  "incorrect_client_credentials",
  "invalid_client_id",
  "bad_client_secret",
]);

function refreshFailedLine(
  p: ProviderId,
  status: number | null,
  error: string,
): string {
  // The vendor chose this text, so only a plain code is logged.
  const code = /^(?:[a-z_]{1,40}|http_\d{3})$/.test(error)
    ? error
    : "vendor_error";
  const why = status === null ? code : `${status} ${code}`;
  return REFUSED.has(code)
    ? `error: upstream ${p} refresh refused (${why}); check its client id and secret`
    : `upstream: ${p} refresh failed (${why})`;
}

/**
 * The refresh under `pg_advisory_xact_lock(provider, user)`. Without `force`
 * it returns the row unchanged when another caller refreshed meanwhile.
 */
async function refreshLocked(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
  provider: ProviderRow,
  now: Date,
  force: boolean,
): Promise<TokenForUse | ConnectionRow> {
  let line: string | null = null;
  const out = await withTx(
    deps.db,
    async (trx): Promise<TokenForUse | ConnectionRow> => {
      await lockConnection(trx, userId, p);
      const again = await readRow(trx, userId, p);
      if (again === undefined) return { ok: false, reason: "not_connected" };
      if (again.status !== "connected")
        return { ok: false, reason: "reconnect_required" };
      // Another caller refreshed while this one waited for the lock.
      if (!force && fresh(again, now)) return again;
      const refreshToken = await unseal(deps, userId, p, again, "refresh");
      if (refreshToken === null)
        return { ok: false, reason: "reconnect_required" };
      const r = await refresh(provider, refreshToken, deps.fetch ?? fetch, {
        now,
      });
      if (!r.ok && !r.dead) {
        line = refreshFailedLine(p, r.status, r.error);
        return { ok: false, reason: "transient" };
      }
      if (!r.ok) {
        const marked = await trx
          .updateTable("app.upstream_connections")
          .set({
            status: "reconnect_required",
            last_error: r.error,
            updated_at: now,
          })
          .where("id", "=", again.id)
          .where("version", "=", again.version)
          .executeTakeFirst();
        if (Number(marked.numUpdatedRows) !== 1)
          return { ok: false, reason: "transient" };
        line = await appendAudit(trx, {
          actorSub: null,
          actorKind: "system",
          action: "upstream.refresh_failed",
          targetType: "user",
          targetId: userId,
          after: { provider: p, error: r.error },
          result: "error",
        });
        return { ok: false, reason: "reconnect_required" };
      }
      const sealed = await sealPair(
        deps.keyring,
        userId,
        p,
        r.tokens.accessToken,
        r.tokens.refreshToken,
      );
      const updated = await trx
        .updateTable("app.upstream_connections")
        .set({
          ...sealed,
          access_expires_at: r.tokens.accessExpiresAt,
          // A fixed cap never moves on refresh.
          refresh_expires_at:
            provider.refreshMaxDays === null
              ? r.tokens.refreshExpiresAt
              : again.refresh_expires_at,
          ...(r.tokens.scopes.length > 0 && {
            granted_scopes: r.tokens.scopes,
          }),
          last_refreshed_at: now,
          last_used_at: now,
          last_error: null,
          updated_at: now,
          version: again.version + 1,
        })
        .where("id", "=", again.id)
        .where("version", "=", again.version)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1)
        return { ok: false, reason: "transient" };
      return {
        ok: true,
        accessToken: r.tokens.accessToken,
        expiresAt: r.tokens.accessExpiresAt,
      };
    },
  );
  if (line !== null) deps.log(line);
  return out;
}

/** Refreshes now, whatever the access token's expiry: the nightly keep-alive's outcome per row. */
export async function refreshConnection(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
): Promise<"refreshed" | "dead" | "transient" | "not_connected"> {
  const now = deps.now?.() ?? new Date();
  const out = await refreshLocked(
    deps,
    userId,
    p,
    await deps.providers(p),
    now,
    true,
  );
  if ("version" in out || out.ok) return "refreshed";
  return out.reason === "reconnect_required" ? "dead" : out.reason;
}

async function use(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
  row: ConnectionRow,
  now: Date,
): Promise<TokenForUse> {
  const accessToken = await unseal(deps, userId, p, row, "access");
  if (accessToken === null) return { ok: false, reason: "reconnect_required" };
  if (
    row.last_used_at === null ||
    now.getTime() - row.last_used_at.getTime() >= TOUCH_EVERY_MS
  ) {
    await deps.db.kysely
      .updateTable("app.upstream_connections")
      .set({ last_used_at: now })
      .where("id", "=", row.id)
      .execute();
  }
  return { ok: true, accessToken, expiresAt: row.access_expires_at };
}

const skippedLine = (p: ProviderId, e: unknown) =>
  `upstream: ${p} provider revoke skipped (${e instanceof Error ? e.name : "error"})`;
const notConfirmedLine = (p: ProviderId, status: number | null) =>
  `upstream: ${p} provider revoke not confirmed (${status ?? "not sent or no answer"})`;

/** The row's tokens for a revoke; null when it has none, or, with a log line, when they cannot be opened. */
async function openTokens(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
  row: ConnectionRow,
): Promise<StoredTokens | null> {
  try {
    const access = await unseal(deps, userId, p, row, "access");
    if (access === null) return null;
    const refreshToken = await unseal(deps, userId, p, row, "refresh");
    return {
      access,
      refresh: refreshToken,
      accessExpiresAt: row.access_expires_at,
    };
  } catch (e) {
    deps.log(skippedLine(p, e));
    return null;
  }
}

/** Null, with a log line, when the provider cannot be loaded. */
const providerForRevoke = (deps: StoreDeps, p: ProviderId) =>
  deps.providers(p).catch((e: unknown) => {
    deps.log(skippedLine(p, e));
    return null;
  });

/**
 * Under the refresh's advisory lock, so it waits for an in-flight refresh and
 * sees the tokens that refresh wrote: `self` deletes the row; `admin` keeps it
 * as `revoked` with both token pairs cleared. Then revokes those tokens at the
 * provider (best effort). False when there was none, or when `admin` met a
 * leaver's pending row, whose tokens `revokePending` still needs.
 */
export async function disconnect(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
  actor: { sub: string; via: "self" | "admin" },
): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const keep = actor.via === "admin";
  const out = await withTx(deps.db, async (trx) => {
    await lockConnection(trx, userId, p);
    const row = await readRow(trx, userId, p);
    if (row === undefined || (keep && isPending(row))) return null;
    if (!keep) {
      await trx
        .deleteFrom("app.upstream_connections")
        .where("id", "=", row.id)
        .execute();
    } else {
      await trx
        .updateTable("app.upstream_connections")
        .set({
          status: "revoked",
          access_token_enc: null,
          access_token_nonce: null,
          refresh_token_enc: null,
          refresh_token_nonce: null,
          updated_at: now,
          version: row.version + 1,
        })
        .where("id", "=", row.id)
        .execute();
    }
    const line = await appendAudit(trx, {
      actorSub: actor.sub,
      actorKind: "user",
      action: keep ? "upstream.revoked" : "upstream.disconnected",
      targetType: "upstream_connection",
      targetId: row.id,
      after: { userId, provider: p },
      result: "ok",
    });
    return { line, row };
  });
  if (out === null) return false;
  deps.log(out.line);
  const stored = await openTokens(deps, userId, p, out.row);
  // Already committed: a provider that fails to load only skips the best-effort revoke.
  const provider = stored === null ? null : await providerForRevoke(deps, p);
  if (stored !== null && provider !== null) {
    const r = await revokeAtProvider(provider, stored, deps.fetch ?? fetch);
    if (
      !r.confirmed &&
      r.refreshFailed !== "dead" &&
      provider.revokeUrl !== null
    )
      deps.log(notConfirmedLine(p, r.status));
  }
  return true;
}

/** `last_error` of a pending row whose refresh got no answer, or whose pass failed: the vendor may hold a rotated pair we never saved. */
const REFRESH_UNANSWERED = "refresh_unanswered";

/** A leaver's row that still holds the tokens its vendor has not confirmed as revoked. */
const isPending = (r: ConnectionRow) =>
  r.status === "revoked" && r.access_token_enc !== null;

/** A step in ending a leaver's connection; the caller logs the line once committed. */
const auditLeaver = (
  trx: Tx,
  row: ConnectionRow,
  userId: string,
  p: ProviderId,
  action:
    | "upstream.revoke_pending"
    | "upstream.disconnected"
    | "upstream.revoke_abandoned",
): Promise<string> =>
  appendAudit(trx, {
    actorSub: null,
    actorKind: "system",
    action,
    targetType: "upstream_connection",
    targetId: row.id,
    after: { userId, provider: p },
    result: action === "upstream.revoke_abandoned" ? "error" : "ok",
  });

/**
 * Ends a leaver's connection here, without asking the vendor: a row the vendor
 * can revoke stays as `revoked` with its tokens for `revokePending`; any other
 * is deleted. False when there was nothing to change.
 */
export async function endConnection(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  // Before the lock, which `revokePending` holds while a vendor answers.
  const seen = await readRow(deps.db, userId, p);
  if (seen === undefined || isPending(seen)) return false;
  const line = await withTx(deps.db, async (trx) => {
    await lockConnection(trx, userId, p);
    const row = await readRow(trx, userId, p);
    if (row === undefined || isPending(row)) return null;
    const provider = await trx
      .selectFrom("app.upstream_providers")
      .select(["revoke_url", "allow_automations_default"])
      .where("id", "=", p)
      .executeTakeFirstOrThrow();
    if (row.access_token_enc === null || provider.revoke_url === null) {
      await trx
        .deleteFrom("app.upstream_connections")
        .where("id", "=", row.id)
        .execute();
      return auditLeaver(trx, row, userId, p, "upstream.disconnected");
    }
    await trx
      .updateTable("app.upstream_connections")
      .set({
        status: "revoked",
        // A reconnect onto this row keeps the column, so reset it to the provider default now.
        allow_automations: provider.allow_automations_default,
        updated_at: now,
        version: row.version + 1,
      })
      .where("id", "=", row.id)
      .execute();
    return auditLeaver(trx, row, userId, p, "upstream.revoke_pending");
  });
  if (line === null) return false;
  deps.log(line);
  return true;
}

/**
 * Asks the vendor of every pending row to revoke it, and ends the rows that are
 * done or older than `PENDING_DAYS`. Never rejects: a failure is logged.
 */
export async function revokePending(deps: StoreDeps): Promise<void> {
  try {
    const rows = await deps.db.kysely
      .selectFrom("app.upstream_connections")
      .select(["user_id", "provider"])
      .where("status", "=", "revoked")
      .where("access_token_enc", "is not", null)
      .execute();
    for (let i = 0; i < rows.length; i += VENDORS_AT_ONCE)
      await Promise.all(
        rows.slice(i, i + VENDORS_AT_ONCE).map((r) =>
          revokeOne(deps, r.user_id, r.provider as ProviderId).catch(
            async (e: unknown) => {
              deps.log(
                `error: upstream revoke ${r.provider} ${r.user_id} ${e instanceof Error ? e.name : "error"}`,
              );
              await markUnanswered(deps, r.user_id, r.provider);
            },
          ),
        ),
      );
  } catch (e) {
    deps.log(
      `error: upstream revoke-pending ${e instanceof Error ? e.name : "error"}`,
    );
  }
}

/** The failed transaction may have lost a pair its refresh rotated. Best effort: the failure itself is already logged. */
async function markUnanswered(
  deps: StoreDeps,
  userId: string,
  provider: string,
): Promise<void> {
  try {
    await deps.db.kysely
      .updateTable("app.upstream_connections")
      .set({ last_error: REFRESH_UNANSWERED })
      .where("user_id", "=", userId)
      .where("provider", "=", provider)
      .where("status", "=", "revoked")
      .where("access_token_enc", "is not", null)
      .execute();
  } catch {
    // The other rows still have to be asked about.
  }
}

/**
 * One pending row, under its lock across the vendor call, so two passes never
 * redeem one rotating refresh token twice. `updated_at` stays: it dates the mark.
 */
async function revokeOne(
  deps: StoreDeps,
  userId: string,
  p: ProviderId,
): Promise<void> {
  const now = deps.now?.() ?? new Date();
  // Before the transaction, which may hold the only connection.
  const provider = await providerForRevoke(deps, p);
  const lines = await withTx(deps.db, async (trx): Promise<string[]> => {
    await lockConnection(trx, userId, p);
    const row = await readRow(trx, userId, p);
    if (row === undefined || !isPending(row)) return [];
    const stored =
      provider === null ? null : await openTokens(deps, userId, p, row);
    const r =
      provider === null || stored === null
        ? NOT_SENT
        : await revokeAtProvider(provider, stored, deps.fetch ?? fetch);

    const dead = r.refreshFailed === "dead";
    const lost = dead && row.last_error === REFRESH_UNANSWERED;
    const done = r.confirmed || (dead && !lost);
    const old =
      now.getTime() - row.updated_at.getTime() > PENDING_DAYS * DAY_MS;
    if (done || lost || old) {
      await trx
        .deleteFrom("app.upstream_connections")
        .where("id", "=", row.id)
        .execute();
      if (done)
        return [
          await auditLeaver(trx, row, userId, p, "upstream.disconnected"),
        ];
      const why = lost ? ", its token was lost" : ` after ${PENDING_DAYS} days`;
      return [
        await auditLeaver(trx, row, userId, p, "upstream.revoke_abandoned"),
        `error: upstream ${p} revoke abandoned${why}; remove the grant at the vendor`,
      ];
    }
    if (r.rotated !== null)
      await trx
        .updateTable("app.upstream_connections")
        .set({
          ...(await sealPair(
            deps.keyring,
            userId,
            p,
            r.rotated.accessToken,
            r.rotated.refreshToken,
          )),
          access_expires_at: r.rotated.accessExpiresAt,
          last_error: null,
        })
        .where("id", "=", row.id)
        .execute();
    else if (r.refreshFailed === "unanswered")
      await trx
        .updateTable("app.upstream_connections")
        .set({ last_error: REFRESH_UNANSWERED })
        .where("id", "=", row.id)
        .execute();
    return [notConfirmedLine(p, r.status)];
  });
  for (const line of lines) deps.log(line);
}

export async function setAutomationOptIn(
  db: Db,
  userId: string,
  p: ProviderId,
  allow: boolean,
): Promise<void> {
  await db.kysely
    .updateTable("app.upstream_connections")
    .set({ allow_automations: allow })
    .where("user_id", "=", userId)
    .where("provider", "=", p)
    .execute();
}

export async function listConnectionsForUser(
  db: Db,
  userId: string,
): Promise<UserConnectionView[]> {
  const rows = await db.kysely
    .selectFrom("app.upstream_connections")
    .select([
      "provider",
      "status",
      "connected_at",
      "granted_scopes",
      "requested_scopes",
      "external_account_id",
      "external_account_label",
      "allow_automations",
    ])
    .where("user_id", "=", userId)
    .orderBy("provider")
    .execute();
  return rows.map((r) => ({
    provider: r.provider as ProviderId,
    status: r.status,
    connectedAt: r.connected_at,
    grantedScopes: r.granted_scopes,
    requestedScopes: r.requested_scopes,
    externalAccountId: r.external_account_id,
    externalAccountLabel: r.external_account_label,
    allowAutomations: r.allow_automations,
  }));
}
