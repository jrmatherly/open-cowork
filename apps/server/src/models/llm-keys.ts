import type { EventEmitter } from "node:events";
import {
  type AuditEvent,
  appendAudit,
  type Db,
  hashToken,
  type Keyring,
  parseToken,
  sql,
  type Tx,
  withTx,
} from "@open-cowork/core";
import { HttpError } from "../http/errors.js";
import { revokeCliTokens } from "../mcp/tokens.js";
import { BudgetNotConfigured, SeatLimitError } from "./errors.js";
import type {
  KeyRow,
  PlanAmounts,
  PlanRow,
  PriceRow,
  RouteBindings,
} from "./key-billing-client.js";
import {
  callerScope,
  generateModelKey,
  openKey,
  sealKey,
} from "./key-material.js";

export type Actor =
  | { kind: "system" }
  | { kind: "user"; userId: string; isAdmin: boolean };

export type CpaKeysPort = {
  addKeys(keys: string[]): Promise<void>;
  removeKeys(keys: string[]): Promise<void>;
  listKeys(): Promise<string[]>;
  waitForKey(key: string): Promise<boolean>;
  listModels(key: string): Promise<string[]>;
};

export type KeyBillingPort = {
  syncKeys(all: string[]): Promise<void>;
  bindPlan(scope: string, planId: string): Promise<void>;
  setConcurrency(scope: string, limit: number): Promise<void>;
  unbind(scope: string): Promise<void>;
  setLabel(scope: string, label: string): Promise<void>;
  bindRoute(
    scope: string,
    routeId: string,
    keep?: RouteBindings,
  ): Promise<void>;
};

/** The owner as the billing plugin shows a key: the email, or the user id when the email is blank or too long. */
export const keyLabel = (user: { id: string; email: string }): string => {
  // Trimmed because the plugin stores labels trimmed and drops empty ones; the reconciler compares.
  const email = user.email.trim();
  return email !== "" && email.length <= 64 ? email : user.id;
};

/** The plugin client as the rest of the server uses it; `KeyBillingClient` is the real one, `fakeBilling` the test one. */
export type BillingClient = KeyBillingPort & {
  listKeys(): Promise<KeyRow[]>;
  resetKeys(scopes: string[]): Promise<void>;
  listPlans(): Promise<PlanRow[]>;
  createPlan(p: { name: string } & PlanAmounts): Promise<string>;
  updatePlan(id: string, p: PlanAmounts): Promise<void>;
  listPrices(modelIds: string[]): Promise<PriceRow[]>;
};

export type KeyChanged = {
  userId: string;
  reason: "created" | "rotated" | "revoked";
};

export type LlmKeyServiceOptions = {
  db: Db;
  keyring: Keyring;
  cpa: CpaKeysPort;
  billing: KeyBillingPort;
  seatGate: SeatGate;
  events: EventEmitter;
  log: (line: string) => void;
  now: () => number;
  /** The D7 decision record; null keeps the seat gate at 5 users. */
  d7Decision: string | null;
  /** The plugin route every key is bound to; null makes no routes call. */
  userKeyRoute: string | null;
  /** The plugin route every CPA key that is not a model key is bound to; null makes no call. */
  serviceKeyRoute: string | null;
};

/** Session-free transaction lock for the seat count; always taken before appendAudit's 7_301_003. */
export const SEAT_LOCK = 7_301_005;
const SEAT_LIMIT = 5;
export const CONCURRENCY_DEFAULT = 3;
export const PUSH_LIMIT = 3;

type Reader = Db["kysely"] | Tx;
const reader = (db: Db | Tx): Reader => ("kysely" in db ? db.kysely : db);

type LlmKeyRow = {
  id: string;
  user_id: string;
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  key_id: string;
  status: "active" | "revoked";
  caller_scope: string | null;
  pushed_at: Date | null;
};

const KEY_COLUMNS = [
  "id",
  "user_id",
  "ciphertext",
  "nonce",
  "key_id",
  "status",
  "caller_scope",
  "pushed_at",
] as const;

/**
 * One push per key at a time, held across the CPA calls: a second push that
 * fails after the first made the key live would take the live key back out.
 * `wait: false` returns false at once when another push holds it, so repeat
 * requests never queue on a pool connection.
 */
async function lockPush(
  trx: Tx,
  llmKeyId: string,
  wait: boolean,
): Promise<boolean> {
  if (wait) {
    await sql`select pg_advisory_xact_lock(hashtext('llm_keys.push'), hashtext(${llmKeyId}))`.execute(
      trx,
    );
    return true;
  }
  const r = await sql<{
    ok: boolean;
  }>`select pg_try_advisory_xact_lock(hashtext('llm_keys.push'), hashtext(${llmKeyId})) as ok`.execute(
    trx,
  );
  return r.rows[0]?.ok === true;
}

function liveRow(db: Db | Tx, userId: string): Promise<LlmKeyRow | undefined> {
  return reader(db)
    .selectFrom("app.llm_keys")
    .select([...KEY_COLUMNS])
    .where("user_id", "=", userId)
    .where("status", "<>", "revoked")
    .executeTakeFirst();
}

/** The `week` row that decides a user's plan: their override, else the org default. */
async function planRow(db: Db | Tx, userId: string) {
  const rows = await reader(db)
    .selectFrom("app.budgets")
    .select(["scope", "kb_plan_id", "concurrency"])
    .where("period", "=", "week")
    .where((eb) =>
      eb.or([
        eb.and([eb("scope", "=", "user"), eb("subject", "=", userId)]),
        eb("scope", "=", "org"),
      ]),
    )
    .execute();
  return (
    rows.find((r) => r.scope === "user") ?? rows.find((r) => r.scope === "org")
  );
}

/** The user's override plan id, else the org default's, else null. */
export async function resolvePlanId(
  db: Db | Tx,
  userId: string,
): Promise<string | null> {
  return (await planRow(db, userId))?.kb_plan_id ?? null;
}

/** Holder lookup by hash. Revoked keys are included so late usage records still count; callers check `status`. */
export async function lookupModelKey(
  db: Db,
  key: string,
): Promise<{
  userId: string;
  llmKeyId: string;
  status: LlmKeyRow["status"];
} | null> {
  const raw = parseToken("key", key);
  if (raw === null) return null;
  const row = await db.kysely
    .selectFrom("app.llm_keys")
    .select(["id", "user_id", "status"])
    .where("sha256", "=", hashToken(raw))
    .executeTakeFirst();
  return row === undefined
    ? null
    : { userId: row.user_id, llmKeyId: row.id, status: row.status };
}

/**
 * D7: until the decision is recorded, at most 5 users hold an active key.
 * Runs inside the insert transaction, after the seat lock.
 */
export class SeatGate {
  async assertSeat(
    trx: Tx,
    userId: string,
    d7Decision: string | null,
  ): Promise<void> {
    if (d7Decision !== null) return;
    const r = await sql<{ n: number }>`
      select count(distinct user_id)::int as n from app.llm_keys
      where status = 'active' and user_id <> ${userId}`.execute(trx);
    if ((r.rows[0]?.n ?? 0) >= SEAT_LIMIT) throw new SeatLimitError();
  }
}

export const auditActor = (
  a: Actor,
): Pick<AuditEvent, "actorSub" | "actorKind"> =>
  a.kind === "system"
    ? { actorSub: null, actorKind: "system" }
    : { actorSub: a.userId, actorKind: "user" };

/**
 * Each user's one live CPA key: created lazily, written to CPA, synced to
 * cpa-key-billing and bound to a plan. A row with `pushed_at` null still owes
 * those CPA steps; `finishPush` (or the reconciler) completes them.
 */
export class LlmKeyService {
  constructor(readonly options: LlmKeyServiceOptions) {}

  private pushing = 0;
  private readonly waiting: (() => void)[] = [];

  private async cappedPush(
    llmKeyId: string,
    reason: "created" | "rotated",
  ): Promise<void> {
    // Each push holds a pool connection for up to ~45 s under a slow CPA; waiting here holds none.
    if (this.pushing < PUSH_LIMIT) this.pushing += 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      await this.finishPush(llmKeyId, reason);
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) this.pushing -= 1;
      else next();
    }
  }

  private get db() {
    return this.options.db;
  }

  async ensureKey(
    userId: string,
  ): Promise<{ llmKeyId: string; created: boolean }> {
    const existing = await liveRow(this.db, userId);
    if (existing !== undefined) {
      if (existing.pushed_at === null)
        await this.cappedPush(existing.id, "rotated");
      return { llmKeyId: existing.id, created: false };
    }
    const now = new Date(this.options.now());
    const { key, sha256 } = generateModelKey();
    const sealed = await sealKey(key, userId, this.options.keyring);
    let line: string | null = null;
    const out = await withTx(this.db, async (trx) => {
      await sql`select pg_advisory_xact_lock(${SEAT_LOCK})`.execute(trx);
      const again = await liveRow(trx, userId);
      if (again !== undefined) return { row: again, created: false };
      await this.options.seatGate.assertSeat(
        trx,
        userId,
        this.options.d7Decision,
      );
      if ((await resolvePlanId(trx, userId)) === null)
        throw new BudgetNotConfigured();
      await trx
        .insertInto("app.llm_keys")
        .values({
          user_id: userId,
          prefix: key.slice(0, 10),
          sha256,
          ciphertext: sealed.ciphertext,
          nonce: sealed.nonce,
          key_id: sealed.keyId,
          caller_scope: callerScope(key),
          created_at: now,
        })
        .onConflict((oc) =>
          oc.column("user_id").where("status", "<>", "revoked").doNothing(),
        )
        .execute();
      const row = await liveRow(trx, userId);
      if (row === undefined) throw new Error("llm_keys insert lost");
      line = await appendAudit(trx, {
        actorSub: userId,
        actorKind: "user",
        action: "model_key.created",
        targetType: "llm_key",
        targetId: row.id,
        result: "ok",
      });
      return { row, created: true };
    });
    if (line !== null) this.options.log(line);
    if (out.row.pushed_at === null)
      await this.cappedPush(out.row.id, out.created ? "created" : "rotated");
    return { llmKeyId: out.row.id, created: out.created };
  }

  /**
   * CPA write, plugin sync and plan bind, then `pushed_at`, under the row's
   * push lock. Idempotent; any failure leaves `pushed_at` null and the key out
   * of CPA. Returns at once, with nothing done, while another push holds the lock.
   * Only the call that lands the key emits `key-changed`: a key landed late (after
   * a failed rotate) is `rotated`, so a running workspace drops the removed one.
   */
  async finishPush(
    llmKeyId: string,
    reason: "created" | "rotated",
  ): Promise<void> {
    const { cpa, billing, log, userKeyRoute } = this.options;
    const userId = await withTx(this.db, async (trx) => {
      // Another push of this key is in flight; it or the reconciler finishes the job.
      if (!(await lockPush(trx, llmKeyId, false))) return null;
      const row = await trx
        .selectFrom("app.llm_keys")
        .select([...KEY_COLUMNS])
        .where("id", "=", llmKeyId)
        .executeTakeFirstOrThrow();
      if (row.pushed_at !== null || row.status === "revoked") return null;
      const key = await openKey(row, row.user_id, this.options.keyring);
      const { email } = await trx
        .selectFrom("app.users")
        .select("email")
        .where("id", "=", row.user_id)
        .executeTakeFirstOrThrow();
      try {
        const plan = await planRow(trx, row.user_id);
        if (plan?.kb_plan_id == null) throw new BudgetNotConfigured();
        const scope = row.caller_scope ?? callerScope(key);
        await cpa.addKeys([key]);
        // CPA reloads its access list after a write; until then the key answers 401.
        if (!(await cpa.waitForKey(key))) log("warn: cpa_key_not_live");
        await billing.syncKeys(await cpa.listKeys());
        await billing.bindPlan(scope, plan.kb_plan_id);
        // An unrouted key would schedule onto the owner's seats.
        if (userKeyRoute !== null) await billing.bindRoute(scope, userKeyRoute);
        await billing.setConcurrency(
          scope,
          plan.concurrency ?? CONCURRENCY_DEFAULT,
        );
        // Best-effort: the reconciler retries a missing label.
        await billing
          .setLabel(scope, keyLabel({ id: row.user_id, email }))
          .catch(() => log("warn: key label failed"));
      } catch (e) {
        // The plugin leaves an unbound key unlimited, so it must not stay in CPA.
        await cpa
          .removeKeys([key])
          .catch(() => log("warn: cpa_unbound_key_left"));
        throw e;
      }
      await trx
        .updateTable("app.llm_keys")
        .set({ pushed_at: new Date(this.options.now()) })
        .where("id", "=", llmKeyId)
        .execute();
      return row.user_id;
    });
    if (userId !== null) this.emit({ userId, reason });
  }

  async getActiveKeyPlaintext(userId: string): Promise<string | null> {
    const row = await liveRow(this.db, userId);
    if (row === undefined || row.status !== "active") return null;
    return openKey(row, userId, this.options.keyring);
  }

  /** Any pushed active key, oldest first; only for reading CPA's model catalog with no caller at hand. */
  async anyLiveKeyPlaintext(): Promise<string | null> {
    const row = await this.db.kysely
      .selectFrom("app.llm_keys")
      .select([...KEY_COLUMNS])
      .where("status", "=", "active")
      .where("pushed_at", "is not", null)
      .orderBy("created_at")
      .executeTakeFirst();
    return row === undefined
      ? null
      : openKey(row, row.user_id, this.options.keyring);
  }

  /** Admin only: a new key is a new plugin scope, so rotating resets the user's spent windows. */
  async rotate(userId: string, actor: Actor): Promise<{ llmKeyId: string }> {
    if (actor.kind !== "user" || !actor.isAdmin)
      throw new HttpError(403, "forbidden");
    const old = await liveRow(this.db, userId);
    if (old === undefined) throw new HttpError(404, "no_model_key");
    const oldKey = await openKey(old, userId, this.options.keyring);
    const now = new Date(this.options.now());
    const { key, sha256 } = generateModelKey();
    const sealed = await sealKey(key, userId, this.options.keyring);
    let fresh = "";
    const line = await withTx(this.db, async (trx) => {
      // As in revoke: a push of the old key in flight must not add it back.
      await lockPush(trx, old.id, true);
      await trx
        .updateTable("app.llm_keys")
        .set({ status: "revoked", revoked_at: now })
        .where("id", "=", old.id)
        .execute();
      // CLI MCP tokens were minted with this key (/api/opencode/config): they end with it, in the same commit.
      await revokeCliTokens(trx, userId, now);
      const inserted = await trx
        .insertInto("app.llm_keys")
        .values({
          user_id: userId,
          prefix: key.slice(0, 10),
          sha256,
          ciphertext: sealed.ciphertext,
          nonce: sealed.nonce,
          key_id: sealed.keyId,
          caller_scope: callerScope(key),
          created_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      fresh = inserted.id;
      return appendAudit(trx, {
        ...auditActor(actor),
        action: "model_key.rotate",
        targetType: "llm_key",
        targetId: inserted.id,
        before: { llmKeyId: old.id },
        result: "ok",
      });
    });
    this.options.log(line);
    try {
      await this.finishPush(fresh, "rotated");
    } finally {
      await this.removeFromCpa(oldKey, old.caller_scope);
    }
    return { llmKeyId: fresh };
  }

  async revoke(userId: string, actor: Actor): Promise<void> {
    const row = await liveRow(this.db, userId);
    if (row === undefined) return;
    const line = await withTx(this.db, async (trx) => {
      // Waits out a push in flight, so it cannot add the key back after the removal below.
      await lockPush(trx, row.id, true);
      const now = new Date(this.options.now());
      await trx
        .updateTable("app.llm_keys")
        .set({ status: "revoked", revoked_at: now })
        .where("id", "=", row.id)
        .execute();
      await revokeCliTokens(trx, userId, now);
      return appendAudit(trx, {
        ...auditActor(actor),
        action: "model_key.revoke",
        targetType: "llm_key",
        targetId: row.id,
        result: "ok",
      });
    });
    this.options.log(line);
    // Opened only now: a key that cannot be opened must still end.
    await this.removeFromCpa(
      openKey(row, userId, this.options.keyring),
      row.caller_scope,
    );
    this.emit({ userId, reason: "revoked" });
  }

  /** For a revoked row; the reconciler removes a key left in CPA on its next pass. */
  private async removeFromCpa(
    opening: string | Promise<string>,
    scope: string | null,
  ): Promise<void> {
    try {
      const key = await opening;
      await this.options.cpa.removeKeys([key]);
      // An unbound key has no plan limits, so it stays bound while it is still in CPA.
      await this.options.billing.unbind(scope ?? callerScope(key));
    } catch (e) {
      this.options.log(
        `warn: model key removal left CPA behind (${e instanceof Error ? e.name : "error"})`,
      );
    }
  }

  private emit(payload: KeyChanged): void {
    this.options.events.emit("key-changed", payload);
  }
}
