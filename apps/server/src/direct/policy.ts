import {
  type AuditEvent,
  appendAudit,
  sql,
  type Tx,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { CEDAR_ACTIONS } from "../mcp/cedar/actions.js";
import {
  callHints,
  evaluateTool,
  principalFromIntrospection,
} from "../mcp/cedar/evaluate.js";
import { appliedCedar } from "../mcp/policy/versions.js";
import {
  listConnectionsForUser,
  storeDepsOf,
  tokenForUse,
} from "../upstream/store.js";
import type { DirectCaller } from "./caller.js";
import { COPY } from "./copy.js";

export type DirectUse = "download" | "create" | "replace" | "draft";

/** The vMCP tool whose grants and forbids govern each transfer; `what` completes `COPY.notPermitted`. */
export const DIRECT_TOOLS: Record<
  DirectUse,
  { backend: "google-drive" | "google-gmail"; tool: string; what: string }
> = {
  download: {
    backend: "google-drive",
    tool: "download_file_content",
    what: "downloading Drive files",
  },
  create: {
    backend: "google-drive",
    tool: "create_file",
    what: "creating Drive files",
  },
  replace: {
    backend: "google-drive",
    tool: "update_file",
    what: "changing existing Drive files",
  },
  draft: {
    backend: "google-gmail",
    tool: "create_draft",
    what: "creating Gmail drafts",
  },
};

export const DRIVE_FULL_SCOPE = "https://www.googleapis.com/auth/drive";
const AUDIT_EVERY_MS = 3_600_000;

type DirectEvent = {
  action: string;
  targetType: string;
  targetId: string | null;
  after: Record<string, unknown>;
};

const append = (
  t: Tx,
  caller: DirectCaller,
  e: DirectEvent,
  result: AuditEvent["result"],
) =>
  appendAudit(t, {
    ...e,
    targetId: e.targetId ?? undefined,
    actorSub: caller.userId,
    actorKind: "user",
    result,
  });

export async function directAudit(
  deps: ServerDeps,
  caller: DirectCaller,
  e: DirectEvent,
): Promise<void> {
  deps.log(await withTx(deps.db, (t) => append(t, caller, e, "ok")));
}

/** `directAudit`, at most once per user, action and target per hour: one pull is many requests, and a refused model retries. */
export async function directAuditHourly(
  deps: ServerDeps,
  caller: DirectCaller,
  e: DirectEvent & { targetId: string },
  result: AuditEvent["result"],
): Promise<void> {
  const since = new Date(deps.now() - AUDIT_EVERY_MS);
  const line = await withTx(deps.db, async (t) => {
    const recent = await sql<{ n: number }>`
      select count(*)::int as n from app.audit_log
      where action = ${e.action} and actor_sub = ${caller.userId}
        and target_id = ${e.targetId} and ts > ${since}`.execute(t);
    if ((recent.rows[0]?.n ?? 0) > 0) return null;
    return append(t, caller, e, result);
  });
  if (line !== null) deps.log(line);
}

/** Refuses unless Google is on and the applied policy lets the caller call the tool `use` maps to. */
export async function authorizeDirect(
  deps: ServerDeps,
  caller: DirectCaller,
  use: DirectUse,
): Promise<void> {
  const provider =
    deps.config.mcp &&
    (await deps.db.kysely
      .selectFrom("app.upstream_providers")
      .select("enabled")
      .where("id", "=", "google")
      .executeTakeFirst());
  if (provider?.enabled !== true)
    throw new HttpError(409, "google_unavailable", COPY.googleUnavailable);
  const { backend, tool, what } = DIRECT_TOOLS[use];
  const { allowed } = evaluateTool(
    await appliedCedar(deps.db),
    principalFromIntrospection(caller.claims),
    { backend, tool },
    CEDAR_ACTIONS.call,
    callHints({}),
    "call",
  );
  if (allowed) return;
  const name = `${backend}_${tool}`;
  await directAuditHourly(
    deps,
    caller,
    {
      action: "direct.denied",
      targetType: "mcp_tool",
      targetId: name,
      after: { tool: name },
    },
    "denied",
  );
  throw new HttpError(403, "tool_not_permitted", COPY.notPermitted(what));
}

/** The caller's own Google access token; `fullDrive` also requires the scope a replace needs. */
export async function googleAccess(
  deps: ServerDeps,
  caller: DirectCaller,
  opts: { connectionId?: string; fullDrive?: boolean },
): Promise<string> {
  if (
    opts.connectionId !== undefined &&
    opts.connectionId !== "google-workspace"
  )
    throw new HttpError(409, "connection_unavailable", COPY.connection);
  const connections = `${new URL(deps.config.publicUrl).origin}/connections`;
  const t = await tokenForUse(storeDepsOf(deps), caller.userId, "google");
  if (!t.ok) {
    switch (t.reason) {
      case "not_connected":
        throw new HttpError(
          409,
          "google_not_connected",
          COPY.notConnected(connections),
        );
      case "reconnect_required":
        throw new HttpError(
          409,
          "google_reconnect_required",
          COPY.reconnect(connections),
        );
      case "transient":
        throw new HttpError(503, "temporarily_unavailable", COPY.unavailable);
    }
  }
  if (opts.fullDrive) {
    const google = (await listConnectionsForUser(deps.db, caller.userId)).find(
      (c) => c.provider === "google",
    );
    if (!google?.grantedScopes.includes(DRIVE_FULL_SCOPE))
      throw new HttpError(
        409,
        "drive_scope_missing",
        COPY.scopeMissing(connections),
      );
  }
  return t.accessToken;
}
