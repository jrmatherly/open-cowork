import type { AutomationStatus } from "@open-cowork/core";
import { agentOverBudget } from "../agents/spend.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { accessOf } from "../identity/access.js";
import { revokeWorkloadTokens } from "../mcp/tokens.js";
import type { KeyChanged } from "../models/llm-keys.js";
import { objectName } from "./render.js";
import type { AutomationRow } from "./schema.js";
import {
  type AutomationDeps,
  TOKEN_MARGIN_MS,
  withAutomationLock,
} from "./service.js";

export type ReconcileDeps = Pick<
  ServerDeps,
  "db" | "config" | "log" | "now"
> & {
  automations: NonNullable<ServerDeps["automations"]>;
  models: {
    keys: AutomationDeps["keys"];
    offeredModels: () => Promise<string[]>;
  };
};

export type Outcome = "applied" | "suspended" | "resumed" | "unchanged";

const HOUR = 3600_000;

const errName = (e: unknown) => (e instanceof Error ? e.name : "unknown");

/** Null when CPA gives no list: no list, no model verdict (R6). */
async function offeredOrNull(deps: ReconcileDeps): Promise<string[] | null> {
  const list = await deps.models.offeredModels().catch(() => []);
  if (list.length > 0) return list;
  deps.log("warn: automations offered_models_unavailable");
  return null;
}

const rowsOf = (deps: ReconcileDeps, userId?: string) => {
  let q = deps.db.kysely.selectFrom("app.automations").selectAll();
  if (userId !== undefined) q = q.where("user_id", "=", userId);
  return q.execute();
};

/** Writes the status, then applies: a suspension (null key) writes the CronJob only. */
async function setAndApply(
  deps: ReconcileDeps,
  a: AutomationRow,
  status: AutomationStatus,
  reason: string | null,
  key: string | null,
  force = false,
): Promise<boolean> {
  await deps.db.kysely
    .updateTable("app.automations")
    .set({ status, status_reason: reason })
    .where("id", "=", a.id)
    .execute();
  return deps.automations.service.applyLocked({ ...a, status }, key, force);
}

type Decision = {
  status: AutomationStatus;
  reason: string | null;
  key: string | null;
};

/** Without a model list (CPA down) an invalid_model row stays as it is: no list, no verdict (R6). */
const modelGone = (a: AutomationRow, offered: string[] | null) =>
  offered === null ? a.status === "invalid_model" : !offered.includes(a.model);

/**
 * The first check that fails sets the status; a non-member never reaches a key call.
 * Without `ensure` a missing key suspends: after an admin's revoke, the next pass makes one.
 */
async function decide(
  deps: ReconcileDeps,
  a: AutomationRow,
  offered: string[] | null,
  ensure: boolean,
): Promise<Decision> {
  const { keys } = deps.models;
  const access = await accessOf(deps.db, deps.config, a.user_id);
  if (access?.isMember !== true)
    return { status: "suspended_access", reason: null, key: null };
  // The computer uses its own key, so an outage here must not stop it.
  if (a.execution_target === "desktop") {
    // D55: only an administrator uses a model that is not the organization's, and no longer once that role ends.
    const gone =
      a.model_provider === null ? modelGone(a, offered) : !access.isAdmin;
    return { status: gone ? "invalid_model" : "ok", reason: null, key: null };
  }
  let key = await keys.getActiveKeyPlaintext(a.user_id);
  if (key === null && ensure) {
    try {
      await keys.ensureKey(a.user_id);
    } catch (e) {
      if (e instanceof HttpError)
        return { status: "suspended_no_key", reason: e.code, key: null };
      throw e;
    }
    key = await keys.getActiveKeyPlaintext(a.user_id);
  }
  if (key === null)
    return { status: "suspended_no_key", reason: "key_unavailable", key: null };
  if (modelGone(a, offered))
    return { status: "invalid_model", reason: null, key: null };
  // Re-checked every pass, so a new month or a raised budget resumes without an event.
  if (
    a.agent_id !== null &&
    (await agentOverBudget(deps.db, a.agent_id, new Date(deps.now())))
  )
    return { status: "suspended_over_budget", reason: null, key: null };
  return { status: "ok", reason: null, key };
}

/** Brings one automation to what access, key and model allow, under its lock. */
export function reconcileOne(
  deps: ReconcileDeps,
  a: AutomationRow,
  offered: string[] | null,
  { ensure = true, force = false } = {},
): Promise<Outcome> {
  return withAutomationLock(a.id, async () => {
    const cur = await deps.db.kysely
      .selectFrom("app.automations")
      .selectAll()
      .where("id", "=", a.id)
      .executeTakeFirst();
    if (cur === undefined) return "unchanged";
    const d = await decide(deps, cur, offered, ensure);
    // A disabled row's CronJob is suspended, so it needs no token; a failed remove relies on this.
    const key = cur.enabled ? d.key : null;
    // Before the apply: a cluster outage must not keep the tokens live, and with no key the Job has nothing to lose.
    if (d.status === "suspended_no_key")
      await revokeWorkloadTokens(
        deps.db,
        { kind: "automation", subjectRef: cur.id },
        new Date(deps.now()),
      );
    const wrote =
      d.status === cur.status && d.reason === cur.status_reason
        ? await deps.automations.service.applyLocked(cur, key, force)
        : await setAndApply(deps, cur, d.status, d.reason, key, force);
    if (d.status !== cur.status)
      return d.status === "ok" ? "resumed" : "suspended";
    return wrote ? "applied" : "unchanged";
  });
}

/**
 * Re-mints every token not good for another 24 h: null, revoked or expiring, including one
 * that expired while the server was down. Returns how many rows it re-minted.
 */
export async function rotateDueTokens(
  deps: ReconcileDeps,
  now = new Date(deps.now()),
): Promise<number> {
  const due = await deps.db.kysely
    .selectFrom("app.automations as a")
    .leftJoin("app.mcp_tokens as t", "t.id", "a.mcp_token_id")
    .selectAll("a")
    .where("a.enabled", "=", true)
    .where("a.execution_target", "=", "cloud")
    .where((eb) =>
      eb.or([
        eb("t.id", "is", null),
        eb("t.revoked_at", "is not", null),
        eb("t.expires_at", "<=", new Date(now.getTime() + TOKEN_MARGIN_MS)),
      ]),
    )
    .execute();
  if (due.length === 0) return 0;
  const offered = await offeredOrNull(deps);
  let minted = 0;
  for (const a of due) {
    const o = await reconcileOne(deps, a, offered).catch((e: unknown) => {
      deps.log(`error: automations rotate ${a.id} ${errName(e)}`);
      return "unchanged" as const;
    });
    if (o === "applied" || o === "resumed") minted++;
  }
  return minted;
}

/** The `accessRevoked` handler: P2 has revoked the tokens and P5 the key by now. */
export function suspendOnAccessEnd(
  deps: ReconcileDeps,
): (userId: string) => Promise<void> {
  return async function suspendAutomationsOnAccessEnd(userId) {
    for (const a of await rowsOf(deps, userId))
      await withAutomationLock(a.id, async () => {
        await revokeWorkloadTokens(
          deps.db,
          { kind: "automation", subjectRef: a.id },
          new Date(deps.now()),
        );
        await setAndApply(deps, a, "suspended_access", null, null);
      }).catch((e: unknown) =>
        deps.log(`error: automations access-end ${a.id} ${errName(e)}`),
      );
  };
}

/** The `"key-changed"` listener. `emit` is not awaited and a rejection would end the process, so it never rejects. */
export function onKeyChanged(deps: ReconcileDeps): (ev: KeyChanged) => void {
  // On "revoked" the next pass makes the key, not this handler.
  const handle = async (ev: KeyChanged) => {
    const rows = await rowsOf(deps, ev.userId);
    if (rows.length === 0) return;
    const offered = await offeredOrNull(deps);
    for (const a of rows)
      await reconcileOne(deps, a, offered, {
        ensure: ev.reason !== "revoked",
      }).catch((e: unknown) =>
        deps.log(
          `error: automations key-changed ${ev.reason} ${a.id} ${errName(e)}`,
        ),
      );
  };
  return (ev) => {
    handle(ev).catch((e: unknown) =>
      deps.log(`error: automations key-changed ${ev.reason} ${errName(e)}`),
    );
  };
}

/** One pass over every row, then the managed CronJobs with no row are deleted. */
export async function reconcileAutomations(deps: ReconcileDeps): Promise<{
  applied: number;
  suspended: number;
  resumed: number;
  deletedOrphans: number;
}> {
  const { log } = deps;
  const { cluster } = deps.automations;
  const offered = await offeredOrNull(deps);
  // Listed before the rows: a CronJob only exists once its row does, so none is taken for an orphan.
  const live = new Set(await cluster.listManagedCronJobs());
  const rows = await rowsOf(deps);
  const r = { applied: 0, suspended: 0, resumed: 0, deletedOrphans: 0 };
  for (const a of rows) {
    try {
      // Deleted out of band (Flux pruning the namespace): equal hashes would apply nothing.
      const o = await reconcileOne(deps, a, offered, {
        force: !live.has(objectName(a)),
      });
      if (o !== "unchanged") r[o]++;
    } catch (e) {
      log(`error: automations reconcile ${a.id} ${errName(e)}`);
    }
  }
  const known = new Set(rows.map(objectName));
  for (const n of live)
    if (!known.has(n))
      await cluster.deleteAll(n).then(
        () => r.deletedOrphans++,
        (e: unknown) => log(`error: automations orphan ${n} ${errName(e)}`),
      );
  return r;
}

/** Rotation first at start and then hourly; a reconcile pass after it and every 10 min. Passes never overlap. */
export function startAutomationLoops(deps: ReconcileDeps): () => void {
  const guarded = (what: string, fn: () => Promise<unknown>) => {
    let running = false;
    return async () => {
      if (running) return;
      running = true;
      try {
        await fn();
      } catch (e) {
        deps.log(`error: automations ${what} ${errName(e)}`);
      } finally {
        running = false;
      }
    };
  };
  const rotate = guarded("rotate", () => rotateDueTokens(deps));
  const reconcile = guarded("reconcile", () => reconcileAutomations(deps));
  void rotate().then(reconcile);
  const timers = [
    setInterval(() => void rotate(), HOUR),
    setInterval(() => void reconcile(), 10 * 60_000),
  ];
  for (const t of timers) t.unref();
  return () => {
    for (const t of timers) clearInterval(t);
  };
}
