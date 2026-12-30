import {
  type Computer,
  type ComputerAccessReport,
  type ComputerPolicy,
  type ComputerRunnerAccessResponse,
  projectComputer,
} from "@open-cowork/contract";
import { appendAudit, type Db, type Tx, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { isUuid } from "../http/uuid.js";
import type { ComputerRow } from "./registry.js";
import type { ComputerCaller } from "./routes.js";

type Reader = Db["kysely"] | Tx;

/** A computer that polled this recently takes work. */
export const TARGET_LIVE_MS = 60_000;

// Matched without case or compatibility forms, much as a Mac's file system does, and under its data volume's own path too. We don't know the home folder, so any member of /Users or /home counts as one.
// Root's home folder, and the folders above it and above the data volume, count too.
const SECRET_ROOTS =
  /^(\/system(\/volumes)?|(\/system\/volumes\/data)?(\/private)?(\/var(\/root(\/library)?)?)?)$/;
const SECRET =
  /\/(\.ssh|\.aws|\.gnupg|library\/keychains)(\/|$)|^(\/system\/volumes\/data)?(\/(users|home)(\/(?!shared$)[^/]+(\/library)?)?)?$/;

/** The first of these folders that is, is inside or holds one where keys are kept, or null. */
export const secretFolder = (folders: readonly string[]): string | null =>
  folders.find((f) => {
    const path = f.normalize("NFKC").toLowerCase();
    return SECRET.test(path) || SECRET_ROOTS.test(path);
  }) ?? null;

/** What `target` shares with each source still on the member's list, by source id. */
const grantsTo = (db: Reader, target: ComputerRow) =>
  db
    .selectFrom("app.computer_grants as g")
    .innerJoin("app.computers as s", "s.id", "g.source_id")
    .select([
      "g.source_id as sourceId",
      "g.folders",
      "g.writable_folders as writableFolders",
      "s.disconnected_at as revokedAt",
    ])
    .where("g.target_id", "=", target.id)
    .where("s.removed_at", "is", null)
    .orderBy("g.source_id")
    .execute();

const usableGrants = async (db: Reader, target: ComputerRow) =>
  (await grantsTo(db, target)).filter((g) => g.revokedAt === null);

/** What `target` shares with the source, or null: also while that one is disconnected. */
export async function usableGrant(
  db: Reader,
  target: ComputerRow,
  sourceId: string,
): Promise<{ folders: string[]; writableFolders: string[] } | null> {
  const grant = (await usableGrants(db, target)).find(
    (g) => g.sourceId === sourceId,
  );
  if (grant === undefined) return null;
  const { folders, writableFolders } = grant;
  return { folders, writableFolders };
}

/** What the client's own `decide` needs to answer for `target`. */
export async function policyFor(
  db: Reader,
  target: ComputerRow,
): Promise<ComputerPolicy> {
  const grants = await usableGrants(db, target);
  return {
    organization: { allowed: true, requireSandboxOnPersonal: true },
    owner: { choice: target.accessChoice },
    grants: grants.map(({ sourceId, folders, writableFolders }) => ({
      source: { kind: "computer", id: sourceId },
      targetId: target.id,
      scope: { surface: "sandbox", folders, writableFolders },
    })),
  };
}

/** Whether `target` takes work: it polled lately, or it is busy with a command, during which it does not poll. */
export async function targetLive(
  db: Reader,
  target: ComputerRow,
  now: number,
): Promise<boolean> {
  if (target.disconnectedAt !== null) return false;
  if (
    target.lastPollAt !== null &&
    now - target.lastPollAt.getTime() <= TARGET_LIVE_MS
  )
    return true;
  const busy = await db
    .selectFrom("app.computer_commands")
    .select("id")
    .where("target_id", "=", target.id)
    .where("status", "=", "claimed")
    .where("run_deadline", ">", new Date(now))
    .executeTakeFirst();
  return busy !== undefined;
}

/** The computer as the client's decision code takes it. */
export const asComputer = (row: ComputerRow, online: boolean): Computer =>
  projectComputer({
    id: row.id,
    kind: "desktop",
    provider: "openwork_desktop",
    label: row.label,
    ownerMemberId: row.userId,
    availability: online ? "online" : "offline",
  });

/**
 * Stores what the caller's owner shares, in place of what it said before. Of the sources it names, only the member's
 * other live computers are kept: a Mac also names Cloud chats and Workbot, which take no part here (D94).
 */
export async function reportAccess(
  deps: ServerDeps,
  { userId, computer }: ComputerCaller,
  { choice, grants }: ComputerAccessReport,
): Promise<void> {
  // By id as the database writes it, so one named twice counts once.
  const named = new Map(
    grants.flatMap((g) =>
      g.source.kind === "computer" && isUuid(g.source.id)
        ? [[g.source.id.toLowerCase(), g] as const]
        : [],
    ),
  );
  named.delete(computer.id);
  const line = await withTx(deps.db, async (t) => {
    // Not `for update`: two Macs that name each other would each wait for the other's row, which a grant's foreign key reads.
    const was = await t
      .selectFrom("app.computers")
      .select("access_choice")
      .where("id", "=", computer.id)
      .where("removed_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    // It tries again, as a new computer.
    if (was === undefined) throw new HttpError(404, "computer_not_found");
    const live =
      choice === "allow" && named.size > 0
        ? await t
            .selectFrom("app.computers")
            .select("id")
            .where("user_id", "=", userId)
            .where("id", "in", [...named.keys()])
            .where("removed_at", "is", null)
            .orderBy("id")
            .execute()
        : [];
    const kept = live.map(({ id }) => {
      const { folders = [], writableFolders = [] } = named.get(id) ?? {};
      return { source_id: id, folders, writable_folders: writableFolders };
    });
    const before = await t
      .selectFrom("app.computer_grants")
      .select(["source_id", "folders", "writable_folders"])
      .where("target_id", "=", computer.id)
      .orderBy("source_id")
      .execute();
    if (
      was.access_choice === choice &&
      JSON.stringify(before) === JSON.stringify(kept)
    )
      return null;
    await t
      .updateTable("app.computers")
      .set({ access_choice: choice })
      .where("id", "=", computer.id)
      .execute();
    await t
      .deleteFrom("app.computer_grants")
      .where("target_id", "=", computer.id)
      .execute();
    if (kept.length > 0)
      await t
        .insertInto("app.computer_grants")
        .values(
          kept.map((g) => ({
            ...g,
            user_id: userId,
            target_id: computer.id,
            reported_at: new Date(deps.now()),
          })),
        )
        .execute();
    const distinct = (lists: string[][]) => new Set(lists.flat()).size;
    return appendAudit(t, {
      actorSub: userId,
      actorKind: "user",
      action: "computer.access_changed",
      targetType: "computer",
      targetId: computer.id,
      after: {
        choice,
        sources: kept.map((g) => g.source_id),
        folders: distinct(kept.map((g) => g.folders)),
        writableFolders: distinct(kept.map((g) => g.writable_folders)),
        dropped: grants.length - kept.length,
      },
      result: "ok",
    });
  });
  if (line !== null) deps.log(line);
}

/** What we keep of the caller's last report, for its Devices page. */
export async function accessOf(
  deps: Pick<ServerDeps, "db">,
  { computer }: ComputerCaller,
): Promise<ComputerRunnerAccessResponse> {
  const grants = await grantsTo(deps.db.kysely, computer);
  return {
    organizationAllows: true,
    choice: computer.accessChoice,
    grants: grants.map(({ sourceId, folders, writableFolders, revokedAt }) => ({
      source: { kind: "computer", id: sourceId },
      folders,
      writableFolders,
      revokedAt: revokedAt?.toISOString() ?? null,
    })),
  };
}
