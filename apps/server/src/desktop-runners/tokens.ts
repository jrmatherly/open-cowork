import { type Db, hashToken, mintToken, sql, type Tx } from "@open-cowork/core";
import type { MiddlewareHandler } from "hono";
import { auditedWrite } from "../admin/audit-write.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { BEARER, ended } from "../http/principal.js";
import { accessOf } from "../identity/access.js";
import { desktopSessionLive } from "../mcp/tokens.js";

/** Without all of these the computer's owner could not turn it off, or its requests would skip the journal. */
export const REQUIRED_CAPABILITIES = [
  "remote_session_v1",
  "remote_session_control_v1",
  "remote_session_recovery_v1",
  "remote_session_answer_v1",
  "remote_session_choice_v1",
] as const;
export const ACCEPTED_CAPABILITIES = [
  ...REQUIRED_CAPABILITIES,
  "remote_session_only_v1",
  "remote_session_access_v1",
  "computer_shell_v1",
] as const;
/** What the desktop reads from the token itself. `remote_session_access_v1` stays out, a second lock on the `all` choice we don't offer; all seven would also come close to its 512 characters. */
export const HEAD_CAPABILITIES: readonly string[] = [
  "remote_session_control_v1",
  "remote_session_recovery_v1",
  "remote_session_choice_v1",
];

export const RUNNER_TOKEN_TTL_MS = 60 * 60_000;
/** What the desktop's limit of 512 leaves beside the 50 characters of `.ocw_r_` and the secret. */
const HEAD_MAX = 462;
export const RUNNER_TOKEN = /^[A-Za-z0-9_-]{1,462}\.ocw_r_[A-Za-z0-9_-]{43}$/;

export type RunnerCaller = {
  /** Our row's id: the `computerId` members see. */
  runnerId: string;
  /** The id the desktop chose for itself. */
  runnerRef: string;
  /** The desktop session that registered it. */
  sessionId: string;
  userId: string;
  capabilities: string[];
  tokenSha256: Buffer;
  /** The token is expired or superseded and lives only for the automation it is running: it may finish that, never start more. */
  heldOnly: boolean;
};

type TokenOwner = {
  userId: string;
  orgId: string;
  runnerRef: string;
  capabilities: string[];
};

/** The part of the token the desktop reads; 400 when it would make the token too long. */
export function tokenHead(
  deps: Pick<ServerDeps, "config">,
  owner: TokenOwner,
  expiresAt: number,
): string {
  const head = Buffer.from(
    JSON.stringify({
      v: 2,
      a: deps.config.publicUrl,
      o: owner.orgId,
      m: owner.userId,
      r: owner.runnerRef,
      c: owner.capabilities.filter((c) => HEAD_CAPABILITIES.includes(c)),
      e: expiresAt,
    }),
  ).toString("base64url");
  if (head.length > HEAD_MAX) throw new HttpError(400, "invalid_request");
  return head;
}

/** Mints and audits a runner's token, which ends no older one: the first use does (`runnerCaller`). */
export async function mintRunnerToken(
  deps: ServerDeps,
  runner: TokenOwner & { id: string },
  ip?: string,
): Promise<{ token: string; expiresAt: number }> {
  const now = deps.now();
  const expiresAt = now + RUNNER_TOKEN_TTL_MS;
  const token = `${tokenHead(deps, runner, expiresAt)}.${mintToken("runner").token}`;
  await auditedWrite(
    deps,
    {
      actorSub: runner.userId,
      actorKind: "user",
      action: "desktop_runner.token",
      targetType: "desktop_runner",
      targetId: runner.id,
      after: { expiresAt },
      ip,
    },
    (t) =>
      t
        .insertInto("app.runner_tokens")
        .values({
          sha256: hashToken(token),
          runner_id: runner.id,
          created_at: new Date(now),
          expires_at: new Date(expiresAt),
        })
        .execute(),
  );
  return { token, expiresAt };
}

/**
 * The live runner `bearer` names, or null: also while the switch is off, once the desktop session that
 * registered it has ended, and for a member without access. A token's first use ends the runner's older ones,
 * except for what a hold still lets them finish (`heldOnly`).
 */
export async function runnerCaller(
  deps: ServerDeps,
  bearer: string,
): Promise<RunnerCaller | null> {
  if (!deps.config.desktopRunners || !RUNNER_TOKEN.test(bearer)) return null;
  const sha256 = hashToken(bearer);
  const at = deps.now();
  const now = new Date(at);
  const row = await deps.db.kysely
    .selectFrom("app.runner_tokens as t")
    .innerJoin("app.desktop_runners as r", "r.id", "t.runner_id")
    .innerJoin("app.sessions_desktop as s", "s.id", "r.session_id")
    .select([
      "r.id",
      "r.runner_ref",
      "s.id as session_id",
      "r.user_id",
      "r.capabilities",
      "r.last_seen_at",
      "t.first_used_at",
      "t.created_at",
      sql<boolean>`t.revoked_at is null and t.expires_at > ${now}`.as("live"),
    ])
    .where("t.sha256", "=", sha256)
    .where((eb) =>
      eb.or([
        eb.and([eb("t.revoked_at", "is", null), eb("t.expires_at", ">", now)]),
        ...(deps.config.desktopAutomations
          ? [eb("t.held_until", ">", now)]
          : []),
      ]),
    )
    .where("r.revoked_at", "is", null)
    .where(desktopSessionLive(now))
    .where("s.via", "in", ["handoff", "device"])
    .executeTakeFirst();
  if (row === undefined) return null;
  const access = await accessOf(deps.db, deps.config, row.user_id);
  if (access === null || !access.isMember) return null;
  if (row.first_used_at === null) {
    // One statement, so a token never counts as used with its older ones still live.
    await sql`
      with used as (
        update app.runner_tokens set first_used_at = ${now}
        where sha256 = ${sha256} and first_used_at is null)
      update app.runner_tokens set revoked_at = ${now}
      where runner_id = ${row.id} and sha256 <> ${sha256}
        and created_at < ${row.created_at} and revoked_at is null`.execute(
      deps.db.kysely,
    );
  }
  if (at - row.last_seen_at.getTime() > 60_000) {
    await deps.db.kysely
      .updateTable("app.desktop_runners")
      .set({ last_seen_at: now })
      .where("id", "=", row.id)
      .execute();
  }
  return {
    runnerId: row.id,
    runnerRef: row.runner_ref,
    sessionId: row.session_id,
    userId: row.user_id,
    capabilities: row.capabilities,
    tokenSha256: sha256,
    heldOnly: !row.live,
  };
}

/** Keeps a token valid until `until` for the automation it is running (D91 as amended). Ending its runner, session or member still ends it. */
export async function holdToken(
  db: Db | Tx,
  tokenSha256: Buffer,
  until: Date,
): Promise<void> {
  await ("kysely" in db ? db.kysely : db)
    .updateTable("app.runner_tokens")
    .set({ held_until: until })
    .where("sha256", "=", tokenSha256)
    .execute();
}

/** A runner token only; every other kind is 401. */
export function requireRunner(deps: ServerDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const bearer = BEARER.exec(c.req.header("authorization") ?? "")?.[1];
    const runner =
      bearer === undefined ? null : await runnerCaller(deps, bearer);
    if (runner === null) throw ended("invalid_token");
    c.set("runner", runner);
    await next();
  };
}
