import {
  type AuditEvent,
  appendAudit,
  type Tx,
  withTx,
} from "@open-cowork/core";
import type { Context } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError } from "../http/errors.js";
import type { Principal } from "../http/principal.js";

/**
 * Runs `fn` and then appends the audit row, in one transaction, and logs the
 * line after commit. If anything fails it writes a `result: "error"` row in a
 * new transaction, logs that, and rethrows. Use it behind `requireAdmin`, or
 * behind `requireBrowser` for a member's own audited action (`/cli/reveal`).
 *
 * `fn` uses only `trx`. Never call `deps.db`, `withTx`, `syncNow`,
 * `syncDirectory` or a P5 key method inside it: PGlite gives the transaction
 * its one connection, so they hang, and on PostgreSQL they run outside this
 * transaction. Run those before or after `adminWrite`. An HTTP call with no
 * database use may run inside `fn`.
 */
export async function adminWrite<T>(
  deps: ServerDeps,
  c: Context<AppEnv>,
  ev: Pick<
    AuditEvent,
    "action" | "targetType" | "targetId" | "before" | "after"
  >,
  fn: (trx: Tx) => Promise<T>,
): Promise<T> {
  return auditedWrite(
    deps,
    {
      ...ev,
      actorSub: (c.var.principal as Principal).userId,
      actorKind: "user",
      ip: clientIp(c, deps.config),
    },
    fn,
  );
}

/** `adminWrite` without the request: the caller names the actor. The same rules for `fn` apply. */
export async function auditedWrite<T>(
  deps: Pick<ServerDeps, "db" | "log">,
  event: Omit<AuditEvent, "result">,
  fn: (trx: Tx) => Promise<T>,
): Promise<T> {
  let done: [T, string];
  try {
    done = await withTx(deps.db, async (trx) => {
      const value = await fn(trx);
      return [value, await appendAudit(trx, { ...event, result: "ok" })];
    });
  } catch (e) {
    const error = e instanceof HttpError ? e.code : "internal_error";
    const intended = event.after;
    const kept =
      intended !== null &&
      typeof intended === "object" &&
      !Array.isArray(intended)
        ? intended
        : {};
    const writeError = (after: Record<string, unknown>) =>
      withTx(deps.db, (trx) =>
        appendAudit(trx, { ...event, after, result: "error" }),
      );
    let line: string;
    try {
      line = await writeError({ ...kept, error });
    } catch {
      try {
        // The intended after may not serialise (a BigInt); the error row matters more than it.
        line = await writeError({ error });
      } catch {
        // The caller still gets fn's error (a 409 stays a 409); the log says the row is missing.
        line = `audit_write_failed action=${event.action}`;
      }
    }
    deps.log(line);
    throw e;
  }
  deps.log(done[1]);
  return done[0];
}
