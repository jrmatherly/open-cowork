import {
  type RemoteDevice,
  remoteDeviceAvailability,
} from "@open-cowork/contract";
import {
  appendAudit,
  type Db,
  hashToken,
  sql,
  type Tx,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { revokeDesktopSession } from "../desktop/sessions.js";
import { listRunners, revokeRunner } from "../desktop-runners/registry.js";
import type { RunnerCaller } from "../desktop-runners/tokens.js";
import { HttpError } from "../http/errors.js";
import type { Principal } from "../http/principal.js";
import { isUuid } from "../http/uuid.js";
import { announce, type Ended, expireCommandsOf } from "./commands.js";

const COLUMNS = [
  "id",
  "user_id as userId",
  "runner_ref as runnerRef",
  "label",
  "renamed_at as renamedAt",
  "platform",
  "app_version as appVersion",
  "session_id as sessionId",
  "access_choice as accessChoice",
  "last_seen_at as lastSeenAt",
  "last_poll_at as lastPollAt",
  "disconnected_at as disconnectedAt",
  "removed_at as removedAt",
  "created_at as createdAt",
] as const;

export type ComputerRow = {
  id: string;
  userId: string;
  /** The id the desktop chose, without an org suffix. */
  runnerRef: string;
  label: string;
  renamedAt: Date | null;
  platform: "darwin" | "win32" | "linux" | null;
  appVersion: string | null;
  sessionId: string | null;
  accessChoice: "allow" | "off" | null;
  lastSeenAt: Date | null;
  lastPollAt: Date | null;
  disconnectedAt: Date | null;
  removedAt: Date | null;
  createdAt: Date;
};

/** What a desktop's own report says. */
type Report = {
  label: string;
  platform: NonNullable<ComputerRow["platform"]>;
  appVersion: string;
  sessionId: string;
  machineKey?: string | undefined;
};

/** Live computers of one member. */
export const MAX_COMPUTERS = 20;

const notFound = () => new HttpError(404, "not_found");

/** The id the desktop chose: it adds the org to it when another live sign-in has registered the plain one. Every suffix goes, or an id sent with two would read as this computer's own suffixed one. */
const plainRef = (deps: ServerDeps, runnerRef: string): string => {
  const suffix = `:${deps.config.org.id}`;
  let ref = runnerRef;
  while (ref.endsWith(suffix)) ref = ref.slice(0, -suffix.length);
  return ref;
};

/**
 * The member's live computer for the id its desktop chose, made if missing, and seen now. Every sign-in of the
 * member can read that id, so only a report with the computer's own key moves it to a later sign-in; one without
 * a key stays with the sign-in that made it. Only such a move ends a disconnect, not a late report of the ended one.
 */
export async function ensureComputer(
  deps: ServerDeps,
  key: { userId: string; runnerRef: string },
  report: Report,
): Promise<ComputerRow> {
  const runnerRef = plainRef(deps, key.runnerRef);
  const machineKey =
    report.machineKey === undefined ? null : hashToken(report.machineKey);
  const now = new Date(deps.now());
  const touch = (db: Db["kysely"] | Tx) =>
    db
      .updateTable("app.computers")
      .set({
        last_seen_at: now,
        label: sql<string>`case when renamed_at is null then ${report.label} else label end`,
        platform: report.platform,
        app_version: report.appVersion,
        session_id: report.sessionId,
        ...(machineKey && { machine_key_sha256: machineKey }),
        disconnected_at: sql<Date | null>`case when session_id is distinct from ${report.sessionId} then null else disconnected_at end`,
      })
      .where("user_id", "=", key.userId)
      .where("runner_ref", "=", runnerRef)
      .where("removed_at", "is", null)
      .where((eb) => {
        const same = eb("session_id", "=", report.sessionId);
        // Else a report of the Mac's earlier sign-in, still under way, would take it back.
        const notOlder = sql<boolean>`not exists (
          select from app.sessions_desktop held, app.sessions_desktop mine
          where held.id::text = app.computers.session_id
            and mine.id = ${report.sessionId} and held.created_at > mine.created_at)`;
        // A stock desktop leaves its key out until it has read the feature flag.
        return machineKey === null
          ? same
          : eb.or([
              eb.and([eb("machine_key_sha256", "=", machineKey), notOlder]),
              eb.and([same, eb("machine_key_sha256", "is", null)]),
            ]);
      })
      .returning([...COLUMNS])
      .executeTakeFirst();

  const known = await touch(deps.db.kysely);
  if (known !== undefined) return known;
  const { row, line } = await withTx(deps.db, async (t) => {
    // One at a time per member, for the cap and against a second row for the same computer.
    await sql`select pg_advisory_xact_lock(hashtext('computers.ensure'), hashtext(${key.userId}))`.execute(
      t,
    );
    const made = await touch(t);
    if (made !== undefined) return { row: made, line: null };
    const live = await t
      .selectFrom("app.computers")
      .select("runner_ref")
      .where("user_id", "=", key.userId)
      .where("removed_at", "is", null)
      .execute();
    // The desktop reports again later, and makes a new one once the member has removed this one.
    if (live.some((r) => r.runner_ref === runnerRef))
      throw new HttpError(
        409,
        "computer_identity_conflict",
        "Another sign-in uses this computer's id. Remove it in Settings > Devices, and this computer comes back at its next report.",
      );
    if (live.length >= MAX_COMPUTERS)
      throw new HttpError(
        409,
        "too_many_computers",
        "Remove a computer in Settings > Devices before adding another.",
      );
    const row: ComputerRow = await t
      .insertInto("app.computers")
      .values({
        user_id: key.userId,
        runner_ref: runnerRef,
        label: report.label,
        platform: report.platform,
        app_version: report.appVersion,
        session_id: report.sessionId,
        machine_key_sha256: machineKey,
        last_seen_at: now,
        created_at: now,
      })
      .returning([...COLUMNS])
      .executeTakeFirstOrThrow();
    return { row, line: await audit(t, row, "computer.registered") };
  });
  if (line !== null) deps.log(line);
  return row;
}

/** The live computer this runner works for, seen now: the one its own sign-in last reported. Never another's, though the ids match. */
export async function computerOfRunner(
  deps: ServerDeps,
  runner: Pick<RunnerCaller, "userId" | "runnerRef" | "sessionId">,
): Promise<ComputerRow> {
  const row = await deps.db.kysely
    .updateTable("app.computers")
    .set({ last_seen_at: new Date(deps.now()) })
    .where("user_id", "=", runner.userId)
    .where("runner_ref", "=", plainRef(deps, runner.runnerRef))
    .where("session_id", "=", runner.sessionId)
    .where("removed_at", "is", null)
    .where("disconnected_at", "is", null)
    .returning([...COLUMNS])
    .executeTakeFirst();
  // Not a 401 or 403, on which the desktop drops its token: it tries again, and its report may only be on its way.
  if (row === undefined) throw new HttpError(409, "computer_not_reported");
  return row;
}

const audit = (
  t: Tx,
  row: ComputerRow,
  action: `computer.${"registered" | "renamed" | "removed" | "disconnected"}`,
): Promise<string> =>
  appendAudit(t, {
    actorSub: row.userId,
    actorKind: "user",
    action,
    targetType: "computer",
    targetId: row.id,
    result: "ok",
  });

/** The member's live computers, the oldest first. */
export function listComputers(
  deps: Pick<ServerDeps, "db">,
  userId: string,
): Promise<ComputerRow[]> {
  return deps.db.kysely
    .selectFrom("app.computers")
    .select([...COLUMNS])
    .where("user_id", "=", userId)
    .where("removed_at", "is", null)
    .orderBy("created_at")
    .orderBy("id")
    .execute();
}

/** The member's own live computer `id`, or 404. */
export async function computerOf(
  deps: Pick<ServerDeps, "db">,
  userId: string,
  id: string,
): Promise<ComputerRow> {
  if (!isUuid(id)) throw notFound();
  const row = await deps.db.kysely
    .selectFrom("app.computers")
    .select([...COLUMNS])
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .where("removed_at", "is", null)
    .executeTakeFirst();
  if (row === undefined) throw notFound();
  return row;
}

/** Sets `set` on a live computer and audits it; 404 when it was removed meanwhile. `also` may end commands. */
async function change(
  deps: ServerDeps,
  { id }: ComputerRow,
  action: Parameters<typeof audit>[2],
  set:
    | { label: string; renamed_at: Date }
    | { disconnected_at: ReturnType<typeof sql<Date | null>> }
    | { removed_at: Date },
  also: (t: Tx) => Promise<Ended[]> = async () => [],
): Promise<ComputerRow> {
  const { row, line, ended } = await withTx(deps.db, async (t) => {
    const row = await t
      .updateTable("app.computers")
      .set(set)
      .where("id", "=", id)
      .where("removed_at", "is", null)
      .returning([...COLUMNS])
      .executeTakeFirst();
    if (row === undefined) throw notFound();
    const ended = await also(t);
    return { row, line: await audit(t, row, action), ended };
  });
  deps.log(line);
  announce(deps, ended);
  return row;
}

export async function renameComputer(
  deps: ServerDeps,
  userId: string,
  id: string,
  label: string,
): Promise<ComputerRow> {
  return change(deps, await computerOf(deps, userId, id), "computer.renamed", {
    label,
    renamed_at: new Date(deps.now()),
  });
}

/** Ends every runner with this computer's id, whichever sign-in registered it. */
async function revokeRunnersOf(
  deps: ServerDeps,
  { userId, runnerRef }: ComputerRow,
): Promise<void> {
  for (const r of await listRunners(deps, userId))
    if (plainRef(deps, r.runner_ref) === runnerRef)
      await revokeRunner(deps, r.id, "device_removed");
}

/** Takes the computer off the member's list, with every grant to and from it. Its next report makes a new one. */
export async function removeComputer(
  deps: ServerDeps,
  userId: string,
  id: string,
): Promise<void> {
  const row = await computerOf(deps, userId, id);
  await revokeRunnersOf(deps, row);
  const now = new Date(deps.now());
  await change(
    deps,
    row,
    "computer.removed",
    { removed_at: now },
    async (t) => {
      await t
        .deleteFrom("app.computer_grants")
        .where((eb) =>
          eb.or([eb("target_id", "=", id), eb("source_id", "=", id)]),
        )
        .execute();
      return expireCommandsOf(t, id, now);
    },
  );
}

/** Signs that computer out; it stays on the list until someone signs in on it again. Refused for the caller's own. */
export async function disconnectComputer(
  deps: ServerDeps,
  p: Principal,
  id: string,
): Promise<{ row: ComputerRow; signedOut: boolean }> {
  const found = await computerOf(deps, p.userId, id);
  if (found.sessionId === null || found.sessionId === p.sessionId)
    throw new HttpError(
      400,
      "invalid_request",
      "Sign out on that computer instead.",
    );
  await revokeRunnersOf(deps, found);
  await revokeDesktopSession(deps, found.sessionId);
  // Not when it has reported under a new sign-in meanwhile: nothing would clear it again.
  const now = new Date(deps.now());
  const row = await change(
    deps,
    found,
    "computer.disconnected",
    {
      disconnected_at: sql<Date | null>`case when session_id = ${found.sessionId} then ${now}::timestamptz else disconnected_at end`,
    },
    (t) => expireCommandsOf(t, id, now),
  );
  return { row, signedOut: true };
}

/** The computer as the desktop's Devices page reads it. */
export function deviceView(row: ComputerRow, now: number): RemoteDevice {
  const disconnected = row.disconnectedAt !== null;
  return {
    id: row.id,
    kind: "desktop",
    provider: "openwork_desktop",
    source: "desktop_app",
    platform: row.platform,
    label: row.label,
    access: "mine",
    // Its last report still counts as recent for a while after it was signed out.
    availability: disconnected
      ? "offline"
      : remoteDeviceAvailability({
          kind: "desktop",
          provider: "openwork_desktop",
          state: "ready",
          lastSeenAt: row.lastSeenAt?.getTime() ?? null,
          now,
        }),
    state: "ready",
    statusDetail: null,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    appVersion: row.appVersion,
    // The desktop compares it with its own id to find itself in the list.
    computerId: row.runnerRef,
    workbotChat: null,
    workingSince: null,
    canRename: true,
    canRemove: true,
    disconnectedAt: row.disconnectedAt?.toISOString() ?? null,
    canDisconnect: !disconnected,
    remoteAccess: null,
  };
}
