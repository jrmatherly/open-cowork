// Copied from AI-OS-MultiUser packages/core/src/audit/audit.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { createHash } from "node:crypto";
import type { Db } from "../db/connect.js";
import { sql, type Tx } from "../db/tx.js";

// new code: the spec §7 event shape replaces AI-OS's type/actorId/subjectId/data, and plans name their own actions.
/** `action` is dotted lower-case, e.g. `desktop.session.created`. `actorSub` comes from the session, never a request body. */
export type AuditEvent = {
  actorSub: string | null;
  actorKind: "user" | "system" | "bot";
  action: string;
  targetType?: string;
  targetId?: string;
  before?: unknown;
  after?: unknown;
  ip?: string;
  result: "ok" | "denied" | "error";
};

// new code: the app.audit_log columns in camelCase.
export type AuditRow = {
  seq: number;
  ts: Date;
  actorSub: string | null;
  actorKind: AuditEvent["actorKind"];
  action: string;
  targetType: string | null;
  targetId: string | null;
  before: unknown;
  after: unknown;
  ip: string | null;
  result: AuditEvent["result"];
  prevHash: Buffer;
  hash: Buffer;
};

type Hashed = Omit<AuditRow, "prevHash" | "hash">;

const GENESIS = Buffer.alloc(32);
// Arbitrary, distinct from migrate's lock key.
const LOCK_KEY = 7_301_003;

/** JSON with keys sorted at every depth and no whitespace. Input is already JSON-shaped. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** SHA-256 over prev_hash, then the UTF-8 canonical JSON of the row's fields. */
function hashRow(prev: Uint8Array, row: Hashed): Buffer {
  return createHash("sha256")
    .update(prev)
    .update(
      canonical({
        seq: row.seq,
        ts: row.ts.toISOString(),
        actor_sub: row.actorSub,
        actor_kind: row.actorKind,
        action: row.action,
        target_type: row.targetType,
        target_id: row.targetId,
        before: row.before,
        after: row.after,
        ip: row.ip,
        result: row.result,
      }),
    )
    .digest();
}

// The round trip through JSON is what jsonb keeps, so the hash matches a later read.
const jsonShaped = (v: unknown): unknown =>
  v === undefined ? null : (JSON.parse(JSON.stringify(v)) ?? null);

/**
 * Appends inside the caller's transaction and writes the row to `log` before
 * that transaction commits. It takes a lock every audit write shares until
 * commit, so append last in the transaction.
 */
export async function appendAudit(
  trx: Tx,
  event: AuditEvent,
  log?: (line: string) => void,
): Promise<void> {
  // One writer at a time, so seq order is commit order and each row sees its predecessor.
  await sql`select pg_advisory_xact_lock(${LOCK_KEY})`.execute(trx);
  // The database refuses any other seq or prev_hash.
  // new code: the database also spells the ip, so the hash matches what a read returns.
  const head = (
    await sql<{
      seq: string | null;
      hash: Uint8Array | null;
      ip: string | null;
    }>`
      select h.seq::text as seq, h.hash, ${ipText(sql`${event.ip ?? null}::inet`)} as ip
      from (select 1) one left join app.audit_head() h on true`.execute(trx)
  ).rows[0];
  const prev = head?.hash ?? GENESIS;
  const row: Hashed = {
    seq: head?.seq == null ? 1 : Number(head.seq) + 1,
    ts: new Date(),
    actorSub: event.actorSub,
    actorKind: event.actorKind,
    action: event.action,
    targetType: event.targetType ?? null,
    targetId: event.targetId ?? null,
    before: jsonShaped(event.before),
    after: jsonShaped(event.after),
    ip: head?.ip ?? null,
    result: event.result,
  };
  const hash = hashRow(prev, row);
  const json = (v: unknown) => (v === null ? null : JSON.stringify(v));
  await sql`
    insert into app.audit_log (seq, ts, actor_sub, actor_kind, action, target_type,
      target_id, before, after, ip, result, prev_hash, hash)
    values (${row.seq}, ${row.ts}, ${row.actorSub}, ${row.actorKind}, ${row.action},
      ${row.targetType}, ${row.targetId}, ${json(row.before)}::jsonb,
      ${json(row.after)}::jsonb, ${row.ip}::inet, ${row.result}, ${prev}, ${hash})`.execute(
    trx,
  );
  log?.(
    JSON.stringify({
      ...row,
      prevHash: Buffer.from(prev).toString("hex"),
      hash: hash.toString("hex"),
    }),
  );
}

// new code: inet's output form ("10.0.0.7", not text()'s "10.0.0.7/32"), null stays null.
function ipText(v: ReturnType<typeof sql>) {
  return sql`case when ${v} is null then null else format('%s', ${v}) end`;
}

type Stored = {
  seq: string;
  ts: Date;
  actor_sub: string | null;
  actor_kind: AuditRow["actorKind"];
  action: string;
  target_type: string | null;
  target_id: string | null;
  before: string | null;
  after: string | null;
  ip: string | null;
  result: AuditRow["result"];
  prev_hash: Uint8Array;
  hash: Uint8Array;
};

// Text casts, so both engines' drivers hand back the same shapes. Order by
// audit_log.seq, since a bare seq would sort the text alias.
const columns = sql`seq::text as seq, ts, actor_sub, actor_kind, action, target_type,
  target_id, before::text as before, after::text as after, ${ipText(sql`ip`)} as ip,
  result, prev_hash, hash`;

const toRow = (s: Stored): AuditRow => ({
  seq: Number(s.seq),
  ts: s.ts,
  actorSub: s.actor_sub,
  actorKind: s.actor_kind,
  action: s.action,
  targetType: s.target_type,
  targetId: s.target_id,
  before: s.before === null ? null : JSON.parse(s.before),
  after: s.after === null ? null : JSON.parse(s.after),
  ip: s.ip,
  result: s.result,
  prevHash: Buffer.from(s.prev_hash),
  hash: Buffer.from(s.hash),
});

// new code: newest first, paged by beforeSeq and filtered by action or actor; AI-OS lists oldest first per reader.
/** Rows newest first, below `beforeSeq` when given; `limit` is clamped to 1..200. */
export async function listAudit(
  db: Db,
  opts: {
    beforeSeq?: number;
    limit: number;
    action?: string;
    actorSub?: string;
  },
): Promise<AuditRow[]> {
  const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit) || 1));
  const where = [sql`true`];
  if (opts.beforeSeq !== undefined) {
    where.push(sql`audit_log.seq < ${Math.trunc(opts.beforeSeq)}`);
  }
  if (opts.action !== undefined) where.push(sql`action = ${opts.action}`);
  if (opts.actorSub !== undefined) {
    where.push(sql`actor_sub = ${opts.actorSub}`);
  }
  const r = await sql<Stored>`
    select ${columns} from app.audit_log where ${sql.join(where, sql` and `)}
    order by audit_log.seq desc limit ${limit}`.execute(db.kysely);
  return r.rows.map(toRow);
}

// new code: takes the Db and reports the first broken seq; AI-OS's admin-only check belongs to its RLS model.
/** Recomputes the chain from genesis and names the first row that does not match. */
export async function verifyAuditChain(
  db: Db,
): Promise<{ ok: true } | { ok: false; seq: number }> {
  // shortcut: reads the whole log in one query, page by seq once it outgrows memory.
  const r = await sql<Stored>`
    select ${columns} from app.audit_log order by audit_log.seq`.execute(
    db.kysely,
  );
  let prev: Uint8Array = GENESIS;
  for (const s of r.rows) {
    const row = toRow(s);
    if (!row.prevHash.equals(prev) || !hashRow(prev, row).equals(row.hash)) {
      return { ok: false, seq: row.seq };
    }
    prev = row.hash;
  }
  return { ok: true };
}
