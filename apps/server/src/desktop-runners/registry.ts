import { appendAudit, sql, type Tx, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import type { Principal } from "../http/principal.js";
import { isUuid } from "../http/uuid.js";
import { desktopSessionLive } from "../mcp/tokens.js";
import { sendNotification } from "../notifications/service.js";
import { runnerHub } from "./hub.js";
import type { RunnerCaller } from "./tokens.js";
import type { Inventory, Registration, SessionReport } from "./wire.js";

const COLUMNS = [
  "id",
  "user_id",
  "runner_ref",
  "session_id",
  "capabilities",
  "platform",
  "app_version",
  "inventory",
  "access",
  "access_chosen",
  "access_reported_at",
  "created_at",
  "last_seen_at",
] as const;

export type RunnerRow = {
  id: string;
  user_id: string;
  runner_ref: string;
  session_id: string | null;
  capabilities: string[];
  platform: Registration["platform"];
  app_version: string;
  inventory: unknown;
  access: "off" | "created" | null;
  access_chosen: boolean | null;
  access_reported_at: Date | null;
  created_at: Date;
  last_seen_at: Date;
};

export type RevokeReason =
  | "session_ended"
  | "access_ended"
  | "replaced"
  | "device_removed";

const PLATFORM = { darwin: "Mac", win32: "Windows", linux: "Linux" } as const;
const WEEK_MS = 7 * 86_400_000;
/** Live runners of one sign-in. The desktop uses two ids at most, and each new one costs the member a notice. */
const RUNNERS_MAX = 4;

const notice = (r: RunnerRow) => {
  // The computer chose this text, so anything but a plain version stays out of a message we sign.
  const version = /^\d+\.\d+\.\d+(-[a-z]+(\.\d+)?)?$/.test(r.app_version)
    ? `, OpenWork ${r.app_version}`
    : "";
  return {
    title: "A computer was connected to your account",
    message: `A computer was connected to your account: ${PLATFORM[r.platform]}${version}. If this wasn't you, sign out of OpenWork everywhere and tell your administrator.`,
    key: `runner:${r.id}`,
  };
};

/** The id the desktop chose: it adds the org to it when another live sign-in has registered the plain one. Every suffix goes, or an id sent with two would read as this computer's own suffixed one. */
export const plainRef = (
  deps: Pick<ServerDeps, "config">,
  runnerRef: string,
): string => {
  const suffix = `:${deps.config.org.id}`;
  let ref = runnerRef;
  while (ref.endsWith(suffix)) ref = ref.slice(0, -suffix.length);
  return ref;
};

/** Ends the runner and its tokens; answers its member, or null when it had already ended. The caller audits, commits, then closes its streams. */
async function endRunner(
  t: Tx,
  runnerId: string,
  now: Date,
): Promise<string | null> {
  const row = await t
    .updateTable("app.desktop_runners")
    .set({ revoked_at: now })
    .where("id", "=", runnerId)
    .where("revoked_at", "is", null)
    .returning("user_id")
    .executeTakeFirst();
  if (row === undefined) return null;
  await t
    .updateTable("app.runner_tokens")
    .set({ revoked_at: now })
    .where("runner_id", "=", runnerId)
    .where("revoked_at", "is", null)
    .execute();
  return row.user_id;
}

function auditRevoke(
  t: Tx,
  runnerId: string,
  userId: string,
  reason: RevokeReason,
  ip?: string,
): Promise<string> {
  const byMember = reason === "replaced" || reason === "device_removed";
  return appendAudit(t, {
    actorSub: byMember ? userId : null,
    actorKind: byMember ? "user" : "system",
    action: "desktop_runner.revoke",
    targetType: "desktop_runner",
    targetId: runnerId,
    after: { reason },
    ip,
    result: "ok",
  });
}

/**
 * The caller's runner for the id its desktop chose. The same desktop session refreshes it. Another gets a 409
 * while that session lives, and after it a new runner, so tasks of the earlier sign-in can't be steered.
 */
export async function registerRunner(
  deps: ServerDeps,
  p: Principal,
  reg: Registration,
  ip?: string,
): Promise<{ runner: RunnerRow; created: boolean }> {
  if (p.via !== "desktop")
    throw new HttpError(
      404,
      "feature_disabled",
      "This sign-in can't connect a computer.",
    );
  const now = new Date(deps.now());
  const seen = {
    capabilities: reg.capabilities,
    platform: reg.platform,
    app_version: reg.appVersion,
    last_seen_at: now,
  };
  const { runner, created, lines, ended } = await withTx(deps.db, async (t) => {
    await sql`select pg_advisory_xact_lock(hashtext('desktop_runners.register'), hashtext(${p.userId}))`.execute(
      t,
    );
    const old = await t
      .selectFrom("app.desktop_runners as r")
      .leftJoin("app.sessions_desktop as s", "s.id", "r.session_id")
      .select(["r.id", "r.session_id", desktopSessionLive(now).as("live")])
      .where("r.user_id", "=", p.userId)
      .where("r.runner_ref", "=", reg.runnerId)
      .where("r.revoked_at", "is", null)
      .executeTakeFirst();
    if (old?.session_id === p.sessionId) {
      const runner = await t
        .updateTable("app.desktop_runners")
        .set(seen)
        .where("id", "=", old.id)
        .returning([...COLUMNS])
        .executeTakeFirstOrThrow();
      return { runner, created: false, lines: [], ended: null };
    }
    if (old?.live)
      throw new HttpError(409, "automation_runner_identity_conflict");
    const { n } = await t
      .selectFrom("app.desktop_runners")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("user_id", "=", p.userId)
      .where("session_id", "=", p.sessionId)
      .where("revoked_at", "is", null)
      .executeTakeFirstOrThrow();
    if (Number(n) >= RUNNERS_MAX)
      throw new HttpError(
        409,
        "too_many_runners",
        "This sign-in has connected too many computers. Sign out of OpenWork and in again.",
      );
    // Null as well when the upkeep pass ended it first, and audited that.
    const replaced = old === undefined ? null : await endRunner(t, old.id, now);
    const runner: RunnerRow = await t
      .insertInto("app.desktop_runners")
      .values({
        ...seen,
        user_id: p.userId,
        runner_ref: reg.runnerId,
        session_id: p.sessionId,
        created_at: now,
      })
      .returning([...COLUMNS])
      .executeTakeFirstOrThrow();
    // With the row, so no computer is ever connected without its notice.
    await sendNotification(
      deps,
      { userId: p.userId, clientKind: "desktop", subjectRef: p.sessionId },
      notice(runner),
      { quota: false, trx: t },
    );
    const lines: string[] = [];
    if (old !== undefined && replaced !== null)
      lines.push(await auditRevoke(t, old.id, p.userId, "replaced", ip));
    lines.push(
      await appendAudit(t, {
        actorSub: p.userId,
        actorKind: "user",
        action: "desktop_runner.register",
        targetType: "desktop_runner",
        targetId: runner.id,
        after: { platform: runner.platform, capabilities: runner.capabilities },
        ip,
        result: "ok",
      }),
    );
    return { runner, created: true, lines, ended: old?.id ?? null };
  });
  for (const line of lines) deps.log(line);
  if (ended !== null) runnerHub.close(ended);
  return { runner, created };
}

/** Ends the runner, its tokens and its event streams; false when it had already ended. */
export async function revokeRunner(
  deps: ServerDeps,
  runnerId: string,
  reason: RevokeReason,
): Promise<boolean> {
  const line = await withTx(deps.db, async (t) => {
    const userId = await endRunner(t, runnerId, new Date(deps.now()));
    return userId === null ? null : auditRevoke(t, runnerId, userId, reason);
  });
  if (line === null) return false;
  deps.log(line);
  runnerHub.close(runnerId);
  return true;
}

/** An `accessRevoked` handler: the member's computers stop with their access. */
export const revokeRunnersOnAccessEnd = (deps: ServerDeps) =>
  async function revokeRunnersOnAccessEnd(userId: string): Promise<void> {
    for (const { id } of await listRunners(deps, userId))
      await revokeRunner(deps, id, "access_ended");
  };

/** The member's live runners, the most recently seen first. */
export function listRunners(
  deps: Pick<ServerDeps, "db">,
  userId: string,
): Promise<RunnerRow[]> {
  return deps.db.kysely
    .selectFrom("app.desktop_runners")
    .select([...COLUMNS])
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .orderBy("last_seen_at", "desc")
    .orderBy("id")
    .execute();
}

/** The member's own live runner `id`, or null. */
export async function liveRunner(
  deps: Pick<ServerDeps, "db">,
  userId: string,
  id: string,
): Promise<RunnerRow | null> {
  if (!isUuid(id)) return null;
  const row = await deps.db.kysely
    .selectFrom("app.desktop_runners")
    .select([...COLUMNS])
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return row ?? null;
}

export async function saveInventory(
  deps: Pick<ServerDeps, "db">,
  runnerId: string,
  inventory: Inventory,
): Promise<void> {
  await deps.db.kysely
    .updateTable("app.desktop_runners")
    .set({ inventory: JSON.stringify(inventory) })
    .where("id", "=", runnerId)
    .execute();
}

/** Stores what the computer's owner allows; says whether that changed, which is when it is audited. */
export async function saveAccess(
  deps: ServerDeps,
  runner: RunnerCaller,
  { access, chosen }: SessionReport,
  ip?: string,
): Promise<boolean> {
  const line = await withTx(deps.db, async (t) => {
    const was = await t
      .selectFrom("app.desktop_runners")
      .select(["access", "access_chosen"])
      .where("id", "=", runner.runnerId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    await t
      .updateTable("app.desktop_runners")
      .set({
        access,
        access_chosen: chosen,
        access_reported_at: new Date(deps.now()),
      })
      .where("id", "=", runner.runnerId)
      .execute();
    if (was.access === access && was.access_chosen === chosen) return null;
    return appendAudit(t, {
      actorSub: runner.userId,
      actorKind: "user",
      action: "desktop_runner.access",
      targetType: "desktop_runner",
      targetId: runner.runnerId,
      before: { access: was.access, chosen: was.access_chosen },
      after: { access, chosen },
      ip,
      result: "ok",
    });
  });
  if (line !== null) deps.log(line);
  return line !== null;
}

/** The runner pass that needs no remote sessions: ends the runners whose desktop session has ended and deletes tokens dead for over a week. Says how many of both. */
export async function runnerUpkeep(deps: ServerDeps): Promise<number> {
  const left = await deps.db.kysely
    .selectFrom("app.desktop_runners as r")
    .leftJoin("app.sessions_desktop as s", "s.id", "r.session_id")
    .select("r.id")
    .where("r.revoked_at", "is", null)
    .where(desktopSessionLive(new Date(deps.now())), "is not", true)
    .execute();
  let ended = 0;
  for (const { id } of left)
    if (await revokeRunner(deps, id, "session_ended")) ended++;
  const cutoff = new Date(deps.now() - WEEK_MS);
  const r = await deps.db.kysely
    .deleteFrom("app.runner_tokens")
    .where((eb) =>
      eb.or([eb("expires_at", "<", cutoff), eb("revoked_at", "<", cutoff)]),
    )
    .executeTakeFirst();
  return ended + Number(r.numDeletedRows);
}
