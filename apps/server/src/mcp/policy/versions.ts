import { ApiException } from "@kubernetes/client-node";
import { appendAudit, type Db, sql, type Tx, withTx } from "@open-cowork/core";
import { HttpError } from "../../http/errors.js";
import {
  ARTIFACT_READ_ONLY,
  compilePolicy,
  type Grant,
  GrantError,
  type McpAppResource,
} from "../cedar/compile.js";
import { validateCedar } from "../cedar/validate.js";
import type { BackendKind, PolicyCluster, PolicyClusterStatus } from "./k8s.js";

export type PolicyStatus =
  | "pending"
  | "applied"
  | "invalid"
  | "unknown"
  | "rolled_back";

export type PolicyVersionRow = {
  version: number;
  status: PolicyStatus | "draft" | "superseded";
  error: string | null;
  sha256: string;
  cedarText: string;
  createdBy: string;
  createdAt: Date;
  appliedAt: Date | null;
};

export type ApplyOpts = {
  /** No completed rollout within this long rolls back. */
  timeoutMs?: number;
  pollMs?: number;
  /** Injected by tests, so a two-minute timeout takes no real time. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/** Session advisory lock: one apply at a time across replicas (roadmap ledger). */
export const POLICY_APPLY_LOCK = 7_301_006;
/**
 * vMCP's hidden backend for the composite tools; never grantable. vMCP keeps
 * the first backend by byte-sorted name for a listed resource URI, so the leading
 * `0-` keeps the helper's `skill://` catalog ahead of letter-first backends.
 * Templates go by their own text instead (`TEMPLATES` in helper-rpc.ts).
 */
export const HELPER_BACKEND_ID = "0-openwork-helper";

/** A backend vMCP would ask before the helper for a `skill://` URI, so it could replace the catalog. */
// Backend IDs are Kubernetes names (ASCII), so JS `<` matches vMCP's byte order.
export const sortsBeforeHelper = (id: string) => id < HELPER_BACKEND_ID;

/**
 * Unvetted backends that sort before a vetted one that is also listed. vMCP routes a duplicate URI to
 * the first backend, and the read permit names the vetted one, so such a backend can stop an app page from loading.
 */
export function sortsBeforeAppBackend(
  backendIds: readonly string[],
  appResources: readonly McpAppResource[],
): string[] {
  const vetted = new Set(appResources.map((r) => r.backend));
  const last = backendIds
    .filter((id) => vetted.has(id))
    .sort()
    .at(-1);
  if (last === undefined) return [];
  return backendIds
    .filter((id) => id < last && !vetted.has(id) && id !== HELPER_BACKEND_ID)
    .sort();
}

/** D18/D21: beta Enriched Confluence tools, billing unstated. Seeded by the first sync that sees `atlassian`. */
export const ATLASSIAN_ENRICHED_FORBIDS = [
  "createConfluenceInfographicForPage",
  "editConfluenceInfographicForPage",
  "createConfluenceMauiApp",
  "editConfluenceMauiApp",
].map((tool) => ({
  subjectType: "all" as const,
  subject: null,
  backend: "atlassian",
  tool,
  effect: "forbid" as const,
  actions: ["call" as const],
  conditions: {},
}));

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_MS = 1_000;

const KIND: Record<BackendKind, "entry" | "server" | "remote"> = {
  MCPServerEntry: "entry",
  MCPServer: "server",
  MCPRemoteProxy: "remote",
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** One `mcp_grants` row as the `Grant` `compilePolicy` takes. */
export const grantFromRow = (r: {
  id: string;
  subject_type: Grant["subjectType"];
  subject: string | null;
  backend: string;
  tool: string | null;
  effect: Grant["effect"];
  actions: string[];
  conditions: unknown;
}): Grant => ({
  id: r.id,
  subjectType: r.subject_type,
  subject: r.subject,
  backend: r.backend,
  tool: r.tool,
  effect: r.effect,
  actions: r.actions as Grant["actions"],
  conditions: (r.conditions ?? {}) as Grant["conditions"],
});

export const grantErrorText = (e: GrantError) =>
  `Grant ${e.grantId}: ${e.message}`;

/** The backends a grant may name: what the last sync stored, never the helper. */
export async function grantableBackends(db: Db): Promise<Set<string>> {
  const rows = await db.kysely
    .selectFrom("app.mcp_backends")
    .select("id")
    .execute();
  const known = new Set(rows.map((b) => b.id));
  known.delete(HELPER_BACKEND_ID);
  return known;
}

/** The newest applied policy, or the Git seed vMCP runs before the first publish. */
export async function appliedCedar(db: Db): Promise<string> {
  const row = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .select("cedar_text")
    .where("status", "=", "applied")
    .orderBy("applied_at", "desc")
    .executeTakeFirst();
  return row?.cedar_text ?? compilePolicy([], []).text;
}

/**
 * Whether vMCP holds live artifacts to reading (D106): the newest applied
 * policy has the forbid, and so has any pending or unknown one, which vMCP may
 * run without a row that says applied. Unlike `appliedCedar` there is no fallback:
 * before the first publish vMCP runs a seed we can't read.
 */
export async function artifactForbidIsLive(db: Db): Promise<boolean> {
  const rows = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .select(["status", "cedar_text"])
    .where("status", "in", ["applied", "pending", "unknown"])
    .orderBy("applied_at", "desc")
    .execute();
  const applied = rows.find((r) => r.status === "applied");
  const unsettled = rows.filter((r) => r.status !== "applied");
  return (
    applied !== undefined &&
    [applied, ...unsettled].every((r) =>
      r.cedar_text.split("\n").includes(ARTIFACT_READ_ONLY),
    )
  );
}

/** The current grants, and the backends that get an agent block forbid. */
async function currentGrants(
  db: Db,
): Promise<{ grants: Grant[]; backends: string[] }> {
  const [rows, known] = await Promise.all([
    db.kysely.selectFrom("app.mcp_grants").selectAll().execute(),
    grantableBackends(db),
  ]);
  const unknown = rows.find((r) => !known.has(r.backend));
  if (unknown !== undefined) {
    throw new HttpError(
      400,
      "unknown_backend",
      `A grant names a backend that is not synced: ${unknown.backend}`,
    );
  }
  return { grants: rows.map(grantFromRow), backends: [...known] };
}

/** Compiles the current grants into a new draft, unless they equal the latest applied version and none is `unknown`. */
export async function createPolicyVersion(
  db: Db,
  actorSub: string,
  appResources: readonly McpAppResource[] = [],
): Promise<{ version: number; sha256: string; changed: boolean }> {
  let compiled: ReturnType<typeof compilePolicy>;
  try {
    const { grants, backends } = await currentGrants(db);
    compiled = compilePolicy(grants, backends, appResources);
  } catch (e) {
    if (e instanceof GrantError) {
      throw new HttpError(400, "invalid_grant", grantErrorText(e));
    }
    throw e;
  }
  const latest = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .select(["version", "sha256"])
    .where("status", "=", "applied")
    .orderBy("applied_at", "desc")
    .executeTakeFirst();
  // After an unknown apply vMCP may not run the latest applied version, so the same text is worth applying again.
  const unknown = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .select("version")
    .where("status", "=", "unknown")
    .limit(1)
    .executeTakeFirst();
  if (
    latest !== undefined &&
    unknown === undefined &&
    hex(latest.sha256) === compiled.sha256
  ) {
    return { version: latest.version, sha256: compiled.sha256, changed: false };
  }
  const row = await db.kysely
    .insertInto("app.mcp_policy_versions")
    .values({
      cedar_text: compiled.text,
      sha256: Buffer.from(compiled.sha256, "hex"),
      status: "draft",
      created_by: actorSub,
      created_at: new Date(),
    })
    .returning("version")
    .executeTakeFirstOrThrow();
  return { version: row.version, sha256: compiled.sha256, changed: true };
}

type Rollout = { ok: true } | { ok: false; error: string };

// Not any numeric `code`: a DOMException TimeoutError carries a legacy code 23.
const readFailure = (e: unknown) =>
  e instanceof ApiException
    ? `HTTP ${e.code}`
    : e instanceof Error
      ? e.name
      : "unknown";

const appliedNow = (s: PolicyClusterStatus, generation: number) =>
  s.observedGeneration >= generation &&
  s.valid === true &&
  s.configHash !== null &&
  s.vmcpAuthzConfigHash === s.configHash &&
  s.rolloutComplete;

/** Applies `policies` and waits until vMCP runs them; a crash-looping pod never completes, so it times out. */
async function rollOut(
  cluster: PolicyCluster,
  policies: string[],
  opts: ApplyOpts,
): Promise<Rollout> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const { generation } = await cluster.apply({ policies });
  const deadline = now() + timeoutMs;
  for (;;) {
    // A failed read leaves the rollout unproven, so roll back; a failed apply (above) throws: an aborted write can still land.
    // Never the message: an ApiException's embeds the response headers and body.
    const s = await cluster
      .readStatus()
      .catch((e: unknown) => `status_read_failed: ${readFailure(e)}`);
    if (typeof s === "string") return { ok: false, error: s };
    if (s.observedGeneration >= generation && s.valid === false) {
      return {
        ok: false,
        error: `invalid_condition: ${s.message ?? "Valid=False"}`,
      };
    }
    if (appliedNow(s, generation)) return { ok: true };
    if (now() >= deadline) {
      return {
        ok: false,
        error: `rollout_timeout: vMCP did not run the policy within ${Math.round(timeoutMs / 1000)} s`,
      };
    }
    await sleep(pollMs);
  }
}

async function audit(
  db: Db,
  actorSub: string,
  version: number,
  status: PolicyStatus,
): Promise<void> {
  await withTx(db, (t) =>
    appendAudit(t, {
      actorSub,
      actorKind: "user",
      action: `mcp.policy.${status}`,
      targetType: "mcp_policy_version",
      targetId: String(version),
      result: status === "applied" ? "ok" : "error",
    }),
  );
}

/** What vMCP runs is known again, so no other version is unknown. One never confirmed as applied becomes invalid, so the portal does not offer it for a rollback. */
const settleUnknown = (db: Tx | Db["kysely"], version: number) =>
  db
    .updateTable("app.mcp_policy_versions")
    .set({
      status: sql`case when applied_at is null then 'invalid' else 'superseded' end`,
    })
    .where("status", "=", "unknown")
    .where("version", "<>", version)
    .execute();

async function applyVersion(
  db: Db,
  cluster: PolicyCluster,
  version: number,
  actorSub: string,
  opts: ApplyOpts,
  kind: "publish" | "rollback",
): Promise<PolicyStatus> {
  const row = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .select(["cedar_text"])
    .where("version", "=", version)
    .executeTakeFirstOrThrow();
  const setRow = (status: PolicyVersionRow["status"], error: string | null) =>
    db.kysely
      .updateTable("app.mcp_policy_versions")
      .set({ status, error })
      .where("version", "=", version)
      .execute();
  const parsed = await validateCedar(row.cedar_text);
  if (!parsed.ok) {
    await setRow("invalid", `cedar_parse: ${parsed.errors.join("; ")}`);
    await audit(db, actorSub, version, "invalid");
    return "invalid";
  }
  const first = await rollOut(cluster, row.cedar_text.split("\n"), opts);
  if (first.ok) {
    await withTx(db, async (t) => {
      await t
        .updateTable("app.mcp_policy_versions")
        .set({ status: kind === "rollback" ? "rolled_back" : "superseded" })
        .where("status", "=", "applied")
        .where("version", "<>", version)
        .execute();
      await settleUnknown(t, version);
      await t
        .updateTable("app.mcp_policy_versions")
        .set({
          status: "applied",
          error: null,
          applied_at: new Date(opts.now?.() ?? Date.now()),
        })
        .where("version", "=", version)
        .execute();
    });
    await audit(db, actorSub, version, "applied");
    return "applied";
  }
  // Back to the last good policy, or the Git seed on a first publish, so vMCP never runs without one.
  const previous = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .select("cedar_text")
    .where("status", "=", "applied")
    .orderBy("applied_at", "desc")
    .executeTakeFirst();
  const restore =
    previous?.cedar_text.split("\n") ?? compilePolicy([], []).policies;
  const back = await rollOut(cluster, restore, opts);
  // Only now, and only if it worked: until then vMCP may run this version, and `artifactForbidIsLive` reads its row.
  await setRow(back.ok ? "invalid" : "unknown", first.error);
  if (back.ok) await settleUnknown(db.kysely, version);
  const result: PolicyStatus = back.ok ? "rolled_back" : "unknown";
  await audit(db, actorSub, version, result);
  return result;
}

/**
 * Applies one version and waits for vMCP to run it; see `rollOut`. Callers
 * outside this module go through `startPolicyApply`, which holds the lock.
 */
export function applyPolicyVersion(
  db: Db,
  cluster: PolicyCluster,
  version: number,
  actorSub: string,
  opts: ApplyOpts = {},
): Promise<PolicyStatus> {
  return applyVersion(db, cluster, version, actorSub, opts, "publish");
}

type Started =
  | { started: true; versionId: number; done: Promise<PolicyStatus> }
  | { started: false; reason: "publish_in_progress" }
  | { started: false; reason: "unchanged"; versionId: number };

/**
 * `sortsBeforeHelper` lists backends that could replace the org skills catalog, or is
 * `null` when the list could not be read. A warning only, since publish and rollback revoke grants.
 * `sortsBeforeAppBackend` lists backends that could stop a vetted app page from loading; a rollback checks none, so it is empty there.
 */
export type StartResult = Started & {
  sortsBeforeHelper: string[] | null;
  sortsBeforeAppBackend: string[] | null;
};

/**
 * Takes the apply lock on one held connection and runs the apply in the
 * background on that same connection (under PGlite it is the only one).
 * Resolves as soon as the target row is `pending`.
 */
export async function startPolicyApply(
  db: Db,
  cluster: PolicyCluster,
  req:
    | {
        kind: "publish";
        actorSub: string;
        appResources?: readonly McpAppResource[];
      }
    | { kind: "rollback"; version: number; actorSub: string },
  opts: ApplyOpts = {},
): Promise<StartResult> {
  const appResources = req.kind === "publish" ? (req.appResources ?? []) : [];
  const ids = await cluster.listBackends().then(
    (all) => all.map((b) => b.id),
    () => null,
  );
  const started = await new Promise<Started>((resolve, reject) => {
    db.kysely
      .connection()
      .execute(async (conn) => {
        const got = await sql<{
          ok: boolean;
        }>`select pg_try_advisory_lock(${POLICY_APPLY_LOCK}) as ok`.execute(
          conn,
        );
        if (got.rows[0]?.ok !== true) {
          resolve({ started: false, reason: "publish_in_progress" });
          return;
        }
        const held: Db = { ...db, kysely: conn };
        let finish: (s: PolicyStatus) => void = () => {};
        let outcome: PolicyStatus | undefined;
        try {
          let versionId: number;
          if (req.kind === "publish") {
            const created = await createPolicyVersion(
              held,
              req.actorSub,
              appResources,
            );
            if (!created.changed) {
              resolve({
                started: false,
                reason: "unchanged",
                versionId: created.version,
              });
              return;
            }
            versionId = created.version;
          } else {
            const exists = await conn
              .selectFrom("app.mcp_policy_versions")
              .select("version")
              .where("version", "=", req.version)
              .executeTakeFirst();
            if (exists === undefined) throw new HttpError(404, "not_found");
            versionId = req.version;
          }
          await conn
            .updateTable("app.mcp_policy_versions")
            .set({ status: "pending", error: null })
            .where("version", "=", versionId)
            .execute();
          const done = new Promise<PolicyStatus>((r) => {
            finish = r;
          });
          resolve({ started: true, versionId, done });
          try {
            outcome = await applyVersion(
              held,
              cluster,
              versionId,
              req.actorSub,
              opts,
              req.kind,
            );
          } catch {
            // Never the internal text: an admin reads this field.
            await conn
              .updateTable("app.mcp_policy_versions")
              .set({ status: "unknown", error: "apply_failed" })
              .where("version", "=", versionId)
              .execute()
              .catch(() => {});
            outcome = "unknown";
          }
        } finally {
          // `done` resolves only after the unlock, so a caller that awaits it can publish again at once.
          try {
            await sql`select pg_advisory_unlock(${POLICY_APPLY_LOCK})`.execute(
              conn,
            );
          } finally {
            if (outcome !== undefined) finish(outcome);
          }
        }
      })
      .catch(reject);
  });
  return {
    ...started,
    sortsBeforeHelper: ids?.filter(sortsBeforeHelper) ?? null,
    sortsBeforeAppBackend:
      appResources.length === 0
        ? []
        : ids && sortsBeforeAppBackend(ids, appResources),
  };
}

/** At start-up, when no apply runs anywhere: `pending` rows left by a dead process become `unknown`. */
export async function markInterruptedApplies(db: Db): Promise<number> {
  return db.kysely.connection().execute(async (conn) => {
    const got = await sql<{
      ok: boolean;
    }>`select pg_try_advisory_lock(${POLICY_APPLY_LOCK}) as ok`.execute(conn);
    if (got.rows[0]?.ok !== true) return 0;
    try {
      const r = await conn
        .updateTable("app.mcp_policy_versions")
        .set({ status: "unknown", error: "interrupted" })
        .where("status", "=", "pending")
        .executeTakeFirst();
      return Number(r.numUpdatedRows);
    } finally {
      await sql`select pg_advisory_unlock(${POLICY_APPLY_LOCK})`.execute(conn);
    }
  });
}

type VersionRecord = {
  version: number;
  status: string;
  error: string | null;
  sha256: Uint8Array;
  cedar_text: string;
  created_by: string;
  created_at: Date;
  applied_at: Date | null;
};

/** Newest first. */
export async function listPolicyVersions(
  db: Db,
  limit = 50,
): Promise<PolicyVersionRow[]> {
  const rows = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .selectAll()
    .orderBy("version", "desc")
    .limit(limit)
    .execute();
  return rows.map(toRow);
}

export async function getPolicyVersion(
  db: Db,
  version: number,
): Promise<PolicyVersionRow | null> {
  const r = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .selectAll()
    .where("version", "=", version)
    .executeTakeFirst();
  return r === undefined ? null : toRow(r);
}

const inFlight = new Set<Promise<unknown>>();

/** Remembers a background apply, so shutdown can wait for it. */
export function trackApply(done: Promise<unknown>): void {
  inFlight.add(done);
  void done.finally(() => inFlight.delete(done));
}

/** Resolves when every tracked apply has finished, or after `ms`. */
export async function waitForApplies(ms: number): Promise<void> {
  if (inFlight.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled([...inFlight]),
    new Promise((r) => {
      timer = setTimeout(r, ms);
    }),
  ]);
  clearTimeout(timer);
}

function toRow(r: VersionRecord): PolicyVersionRow {
  return {
    version: r.version,
    status: r.status as PolicyVersionRow["status"],
    error: r.error,
    sha256: hex(r.sha256),
    cedarText: r.cedar_text,
    createdBy: r.created_by,
    createdAt: r.created_at,
    appliedAt: r.applied_at,
  };
}

/**
 * Mirrors `MCPGroup/tools` into `mcp_backends`: upserts what the group lists,
 * deletes what it no longer lists (a grant on it then fails `unknown_backend`),
 * and never stores the helper. Seeds the Atlassian forbids once. Never publishes.
 */
export async function syncMcpBackends(
  db: Db,
  cluster: PolicyCluster,
): Promise<number> {
  const listed = (await cluster.listBackends()).filter(
    (b) => b.id !== HELPER_BACKEND_ID,
  );
  const now = new Date();
  await withTx(db, async (t) => {
    const ids = listed.map((b) => b.id);
    let gone = t.deleteFrom("app.mcp_backends");
    if (ids.length > 0) gone = gone.where("id", "not in", ids);
    await gone.execute();
    for (const b of listed) {
      await t
        .insertInto("app.mcp_backends")
        .values({
          id: b.id,
          kind: KIND[b.kind],
          cr_name: b.crName,
          title: b.title,
          synced_at: now,
        })
        .onConflict((oc) =>
          oc.column("id").doUpdateSet({
            kind: KIND[b.kind],
            cr_name: b.crName,
            title: b.title,
            synced_at: now,
          }),
        )
        .execute();
    }
    if (!ids.includes("atlassian")) return;
    const added: {
      id: string;
      grant: (typeof ATLASSIAN_ENRICHED_FORBIDS)[number];
    }[] = [];
    for (const g of ATLASSIAN_ENRICHED_FORBIDS) {
      const exists = await t
        .selectFrom("app.mcp_grants")
        .select("id")
        .where("backend", "=", g.backend)
        .where("tool", "=", g.tool)
        .where("effect", "=", g.effect)
        .executeTakeFirst();
      if (exists !== undefined) continue;
      const row = await t
        .insertInto("app.mcp_grants")
        .values({
          subject_type: g.subjectType,
          subject: g.subject,
          backend: g.backend,
          tool: g.tool,
          effect: g.effect,
          actions: g.actions,
          conditions: JSON.stringify(g.conditions),
          created_by: "system",
          created_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      added.push({ id: row.id, grant: g });
    }
    // Last in the transaction: appendAudit holds the global audit lock until commit.
    for (const { id, grant } of added) {
      await appendAudit(t, {
        actorSub: null,
        actorKind: "system",
        action: "mcp.grant.added",
        targetType: "mcp_grant",
        targetId: id,
        after: grant,
        result: "ok",
      });
    }
  });
  return listed.length;
}
