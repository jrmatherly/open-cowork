import { randomUUID } from "node:crypto";
import type {
  GatewayUsageBucket,
  GatewayUsageResetRequest,
} from "@open-cowork/contract";
import type { Db } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import { emailsOf } from "../admin/emails.js";
import { iso, storable } from "../agents/view.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import type { Principal } from "../http/principal.js";
import { gatewayUsageOf, rowOf } from "../http/routes/budgets.js";
import { UpstreamUnavailable } from "../models/errors.js";
import type { KeyRow } from "../models/key-billing-client.js";
import type { ModelsDeps } from "../models/plans.js";

type Status = "pending" | "approved" | "denied";

/** A member's reset requests as the usage status reads them, keyed by bucket id. */
export type ResetState = {
  pending: boolean;
  statuses: Record<string, Status>;
  extensions: Record<string, number>;
};

export const NO_RESETS: ResetState = {
  pending: false,
  statuses: {},
  extensions: {},
};

type Grant = { bucketId: string; usedMicroUsd: number; resetAt: string };

/** The asked bucket's figures when the member asked; `grants` is what each bucket of the key had used at approval. */
export type ResetDetail = {
  timeframe: "day" | "week";
  policyName: string;
  baseAllowanceMicroUsd: number;
  allowanceMicroUsd: number;
  usedMicroUsd: number;
  grants?: Grant[];
};

export type AdminRequest = {
  id: string;
  kind: "usage_reset";
  userId: string;
  email: string | null;
  reason: string;
  status: Status | "expired";
  createdAt: string;
  expiresAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  timeframe: "day" | "week";
  policyName: string;
  usedMicroUsd: number;
  baseAllowanceMicroUsd: number;
  /** Base plus any extension still running when the member asked: what `usedMicroUsd` counts against. */
  allowanceMicroUsd: number;
};

type Deps = Pick<ServerDeps, "db" | "log" | "now">;

const WEEK_MS = 7 * 86_400_000;
const KIND = "usage_reset";
const NOT_PENDING = "This request is no longer waiting.";
const PENDING = "You already have a request waiting for an admin.";
const NOT_AVAILABLE =
  "This member has no usage limit to reset now. Decline the request.";
const UNCONFIRMED =
  "The budget service did not confirm the reset. Check the member's usage before you try again.";

const detailOf = (d: unknown) => d as ResetDetail;
// usage_reset rows always carry expires_at: requestReset sets it to the bucket's resetAt.
const isoOf = (d: Date | null) => (d === null ? "" : iso(d));

/** Reads only: the member's requests in their current windows, and the extensions approvals still grant. */
export async function resetStateOf(
  deps: Pick<ServerDeps, "db">,
  userId: string,
  now: Date,
): Promise<ResetState> {
  const open = await deps.db.kysely
    .selectFrom("app.member_requests")
    .select(["subject", "status"])
    .where("user_id", "=", userId)
    .where("kind", "=", KIND)
    .where("expires_at", ">", now)
    .orderBy("created_at", "desc")
    .execute();
  const approved = await deps.db.kysely
    .selectFrom("app.member_requests")
    .select("detail")
    .where("user_id", "=", userId)
    .where("kind", "=", KIND)
    .where("status", "=", "approved")
    .where("reviewed_at", ">", new Date(now.getTime() - WEEK_MS))
    .execute();
  const state: ResetState = { pending: false, statuses: {}, extensions: {} };
  for (const r of open) {
    if (r.status === "expired") continue;
    if (r.status === "pending") state.pending = true;
    state.statuses[r.subject] ??= r.status;
  }
  for (const r of approved) {
    for (const g of detailOf(r.detail).grants ?? []) {
      if (Date.parse(g.resetAt) <= now.getTime()) continue;
      state.extensions[g.bucketId] =
        (state.extensions[g.bucketId] ?? 0) + g.usedMicroUsd;
    }
  }
  return state;
}

/** A pending request whose window has ended is expired (R6). Not audited: there is no actor. */
export async function expireResetRequests(db: Db, now: Date): Promise<void> {
  await db.kysely
    .updateTable("app.member_requests")
    .set({ status: "expired" })
    .where("kind", "=", KIND)
    .where("status", "=", "pending")
    .where("expires_at", "<=", now)
    .execute();
}

type RequestRow = {
  id: string;
  subject: string;
  reason: string;
  status: Status | "expired";
  detail: unknown;
  expires_at: Date | null;
  created_at: Date;
  reviewed_at: Date | null;
};

/** The client's reset-request body for one row. */
export function resetRequestView(
  row: RequestRow,
  user: { id: string; email: string; name: string | null },
): GatewayUsageResetRequest {
  const d = detailOf(row.detail);
  return {
    id: row.id,
    memberId: user.id,
    memberName: user.name ?? user.email,
    memberEmail: user.email,
    bucketId: row.subject,
    timeframe: d.timeframe,
    policyName: d.policyName,
    providerId: null,
    providerName: null,
    reason: row.reason,
    status: row.status,
    createdAt: iso(row.created_at),
    reviewedBy: null,
    reviewedAt: row.reviewed_at === null ? null : iso(row.reviewed_at),
    baseAllowanceMicroUsd: d.baseAllowanceMicroUsd,
    allowanceMicroUsd: d.allowanceMicroUsd,
    usedMicroUsd: d.usedMicroUsd,
    resetAt: isoOf(row.expires_at),
  };
}

/** The member asks for a reset of `bucket`, which the caller built from the member's own key. `reason` is trimmed. */
export async function requestReset(
  deps: Deps,
  input: {
    userId: string;
    bucket: GatewayUsageBucket;
    reason: string;
    ip?: string;
  },
): Promise<GatewayUsageResetRequest> {
  const { userId, bucket, reason } = input;
  if (!storable(reason))
    throw new HttpError(
      400,
      "invalid_request",
      "Remove the NUL and unpaired surrogate characters from the reason.",
    );
  const now = new Date(deps.now());
  await expireResetRequests(deps.db, now);
  const waiting = await deps.db.kysely
    .selectFrom("app.member_requests")
    .select("id")
    .where("user_id", "=", userId)
    .where("kind", "=", KIND)
    .where("status", "=", "pending")
    .executeTakeFirst();
  if (waiting !== undefined)
    throw new HttpError(409, "request_pending", PENDING);
  if (!bucket.canRequestReset)
    throw new HttpError(
      409,
      "reset_not_available",
      "You can ask once this limit runs out, and once for each period.",
    );
  const id = randomUUID();
  const detail: ResetDetail = {
    // gatewayUsageOf builds day and week buckets only.
    timeframe: bucket.timeframe as ResetDetail["timeframe"],
    policyName: bucket.policyName,
    baseAllowanceMicroUsd: bucket.baseAllowanceMicroUsd,
    allowanceMicroUsd: bucket.allowanceMicroUsd,
    usedMicroUsd: bucket.usedMicroUsd,
  };
  return auditedWrite(
    deps,
    {
      actorSub: userId,
      actorKind: "user",
      action: "usage_reset.request",
      targetType: "member_request",
      targetId: id,
      after: { bucketId: bucket.id, timeframe: bucket.timeframe },
      ip: input.ip,
    },
    async (trx) => {
      const row = await trx
        .insertInto("app.member_requests")
        .values({
          id,
          kind: KIND,
          user_id: userId,
          status: "pending",
          subject: bucket.id,
          reason,
          detail: JSON.stringify(detail),
          expires_at: new Date(bucket.resetAt),
          created_at: now,
        })
        .onConflict((oc) =>
          oc
            .columns(["user_id", "kind"])
            .where("status", "=", "pending")
            .doNothing(),
        )
        .returningAll()
        .executeTakeFirst();
      if (row === undefined)
        throw new HttpError(409, "request_pending", PENDING);
      const user = await trx
        .selectFrom("app.users")
        .select(["id", "email", "name"])
        .where("id", "=", userId)
        .executeTakeFirstOrThrow();
      return resetRequestView(row, user);
    },
  );
}

/** The portal's list: every pending request, oldest first, then the 50 newest others. */
export async function listResetRequests(
  deps: Pick<ServerDeps, "db">,
  now: Date,
): Promise<AdminRequest[]> {
  await expireResetRequests(deps.db, now);
  const base = deps.db.kysely
    .selectFrom("app.member_requests")
    .selectAll()
    .where("kind", "=", KIND);
  const rows = [
    ...(await base
      .where("status", "=", "pending")
      .orderBy("created_at")
      .execute()),
    ...(await base
      .where("status", "<>", "pending")
      .orderBy("created_at", "desc")
      .limit(50)
      .execute()),
  ];
  const email = await emailsOf(
    deps.db,
    rows.flatMap((r) => [r.user_id, r.reviewed_by]),
  );
  return rows.map((r) => {
    const d = detailOf(r.detail);
    return {
      id: r.id,
      kind: r.kind,
      userId: r.user_id,
      email: email(r.user_id),
      reason: r.reason,
      status: r.status,
      createdAt: iso(r.created_at),
      expiresAt: isoOf(r.expires_at),
      reviewedBy: email(r.reviewed_by),
      reviewedAt: r.reviewed_at === null ? null : iso(r.reviewed_at),
      timeframe: d.timeframe,
      policyName: d.policyName,
      usedMicroUsd: d.usedMicroUsd,
      baseAllowanceMicroUsd: d.baseAllowanceMicroUsd,
      allowanceMicroUsd: d.allowanceMicroUsd,
    };
  });
}

type Review = { id: string; actor: Principal; ip?: string };

/** Step 1 of approve and decline: the pending row, after expiring the ended ones. */
async function pendingRow(deps: Deps, id: string, now: Date) {
  await expireResetRequests(deps.db, now);
  const row = await deps.db.kysely
    .selectFrom("app.member_requests")
    .selectAll()
    .where("id", "=", id)
    .where("kind", "=", KIND)
    .executeTakeFirst();
  if (row === undefined) throw new HttpError(404, "not_found");
  if (row.status !== "pending")
    throw new HttpError(409, "request_not_pending", NOT_PENDING);
  return row;
}

/** Approve: a full fresh allowance through the plugin's reset, for the member's current key (R1, R12). */
export async function approveReset(
  deps: ModelsDeps,
  input: Review,
): Promise<void> {
  const now = new Date(deps.now());
  const req = await pendingRow(deps, input.id, now);
  let key: KeyRow | undefined;
  try {
    key = await rowOf(deps, req.user_id);
  } catch (e) {
    if (!(e instanceof HttpError && e.code === "no_model_key")) throw e;
  }
  if (key === undefined)
    throw new HttpError(
      409,
      "no_model_key",
      "This member has no model key to reset.",
    );
  const scope = key.scope;
  const bucketsOf = (row: KeyRow) =>
    gatewayUsageOf({
      orgId: deps.config.org.id,
      memberId: req.user_id,
      now,
      row,
    }).buckets;
  const buckets = key.unlimited ? [] : bucketsOf(key);
  if (!buckets.some((b) => b.id === req.subject))
    throw new HttpError(409, "reset_not_available", NOT_AVAILABLE);
  const grants: Grant[] = buckets.map((b) => ({
    bucketId: b.id,
    usedMicroUsd: b.usedMicroUsd,
    resetAt: b.resetAt,
  }));
  const asked = grants.find((g) => g.bucketId === req.subject) as Grant;
  // A reset that timed out may still have applied: it did when the asked bucket's spend dropped in the same window.
  // shortcut: after a key rotation the new key's spend may already be 0, so a late reset reads as unconfirmed; a retry is harmless.
  const applied = async () => {
    try {
      const again = (await deps.models.billing.listKeys()).find(
        (r) => r.scope === scope && r.deleted_at === undefined,
      );
      const b = again && bucketsOf(again).find((x) => x.id === req.subject);
      return (
        b !== undefined &&
        b.resetAt === asked.resetAt &&
        b.usedMicroUsd < asked.usedMicroUsd
      );
    } catch {
      return false;
    }
  };
  // grants join the audit row only once the reset applied; an error row records what was asked.
  const after: Record<string, unknown> = {
    userId: req.user_id,
    bucketId: req.subject,
  };
  await auditedWrite(
    deps,
    {
      actorSub: input.actor.userId,
      actorKind: "user",
      action: "usage_reset.approve",
      targetType: "member_request",
      targetId: req.id,
      after,
      ip: input.ip,
    },
    async (trx) => {
      const done = await trx
        .updateTable("app.member_requests")
        .set({
          status: "approved",
          reviewed_by: input.actor.userId,
          reviewed_at: now,
          detail: JSON.stringify({ ...detailOf(req.detail), grants }),
        })
        .where("id", "=", req.id)
        .where("status", "=", "pending")
        .returning("id")
        .executeTakeFirst();
      if (done === undefined)
        throw new HttpError(409, "request_not_pending", NOT_PENDING);
      try {
        await deps.models.billing.resetKeys([scope]);
      } catch (e) {
        // CpaAuthFailed and anything else never reached the plugin's reset: roll back as is.
        if (!(e instanceof UpstreamUnavailable)) throw e;
        if (!(await applied()))
          throw new HttpError(503, "reset_unconfirmed", UNCONFIRMED);
        after.confirmedBy = "re-read";
      }
      after.grants = grants;
    },
  );
}

/** Decline: the row is denied, and the bucket cannot be asked for again until it resets (R5). */
export async function declineReset(deps: Deps, input: Review): Promise<void> {
  const now = new Date(deps.now());
  const req = await pendingRow(deps, input.id, now);
  await auditedWrite(
    deps,
    {
      actorSub: input.actor.userId,
      actorKind: "user",
      action: "usage_reset.deny",
      targetType: "member_request",
      targetId: req.id,
      after: { userId: req.user_id, bucketId: req.subject },
      ip: input.ip,
    },
    async (trx) => {
      const done = await trx
        .updateTable("app.member_requests")
        .set({
          status: "denied",
          reviewed_by: input.actor.userId,
          reviewed_at: now,
        })
        .where("id", "=", req.id)
        .where("status", "=", "pending")
        .returning("id")
        .executeTakeFirst();
      if (done === undefined)
        throw new HttpError(409, "request_not_pending", NOT_PENDING);
    },
  );
}
