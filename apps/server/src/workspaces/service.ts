import { randomBytes } from "node:crypto";
import {
  appendAudit,
  type Config,
  getValidPublished,
  open,
  seal,
  type Tx,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { workspaceDomain } from "../http/host.js";
import { accessOf } from "../identity/access.js";
import {
  MCP_TOKEN_TTL_MS,
  mintWorkloadToken,
  revokeWorkloadTokens,
} from "../mcp/tokens.js";
import { UpstreamUnavailable } from "../models/errors.js";
import {
  listOfferedModels,
  OCW_LLM_PUBLIC_PATH,
  workloadOrigin,
} from "../models/offered.js";
import { podAgentMap } from "../skills/pod-agents.js";
import type { SandboxStatus, WorkspaceKube } from "./kube.js";
import { tryWithUserLock, withUserLock } from "./lock.js";
import { buildWorkspaceOpenCodeConfig } from "./opencode-config.js";
import {
  healthUrl,
  hostFor,
  orgSkillsDir,
  renderClaim,
  renderRoute,
  renderSandboxSeed,
  renderWorkspace,
  slugFor,
  type WorkspaceInput,
  workspaceName,
  workspaceSecret,
} from "./render.js";

export type WorkspaceState =
  | "absent"
  | "suspended"
  | "starting"
  | "ready"
  | "full"
  | "revoked";

export type SuspendReason =
  | "idle"
  | "admin"
  | "evict"
  | "revoke"
  | "start-timeout";

export type WorkspaceView = {
  userId: string;
  email: string;
  slug: string;
  host: string;
  state: WorkspaceState;
  lastActiveAt: string | null;
  idleMinutes: number;
  nodeName: string | null;
  /** Set while starting: the mint at that start. */
  startingSince: string | null;
};

export interface WorkspaceService {
  /** Create if absent, then resume. */
  ensure(
    userId: string,
  ): Promise<{ slug: string; host: string; state: WorkspaceState }>;
  resume(userId: string): Promise<WorkspaceState>;
  /** With `judged`, only while the row still holds that start's token: a start since then is not suspended. */
  suspend(
    userId: string,
    reason: SuspendReason,
    judged?: Pick<WorkspaceRow, "token_expires_at">,
  ): Promise<void>;
  /** Suspends only when no call for the user is queued or running (it may be a start waiting on admission); false when skipped. */
  trySuspend(userId: string, reason: SuspendReason): Promise<boolean>;
  /** A fresh token into the Secret, the pod deleted, the route to the launcher, then watch for Ready. */
  cycle(userId: string, reason: "token-age" | "key-rotated"): Promise<void>;
  /** The workload tokens are revoked before any cluster call; `reason` is the suspend's when running (default admin). */
  remove(
    userId: string,
    opts: { purge: boolean; reason?: SuspendReason },
  ): Promise<void>;
  status(userId: string): Promise<WorkspaceState>;
  bySlug(slug: string): Promise<{ userId: string } | null>;
  list(): Promise<WorkspaceView[]>;
  /** A key-rotated cycle failed before the pod restarted, so the pod still holds the revoked model key. */
  keyStale(userId: string): boolean;
}

export type AdmissionSeams = {
  admit: (userId: string) => Promise<"ok" | "full">;
  withAdmissionLock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Between Ready polls; tests shorten it. */
  pollMs?: number;
};

const READY_POLLS = 90;
export const POLL_MS = 2000;
/** Each request to a workspace pod. */
export const PROBE_TIMEOUT_MS = 3000;

function settingsOf(config: Config) {
  const ws = config.workspaces;
  const domain = workspaceDomain(config);
  if (ws === undefined || domain === null) {
    throw new Error(
      "workspaces need config.workspaces and a dotted public host",
    );
  }
  return { ws, domain };
}

type RowChange = {
  mode?: "running" | "suspended";
  last_active_at?: Date;
  mcp_token_id?: string | null;
  token_expires_at?: Date | null;
};

export const tokenAad = (userId: string, which: "openwork" | "host") =>
  Buffer.from(`workspace:${userId}:${which}`);

export const workspaceRow = (db: ServerDeps["db"], userId: string) =>
  db.kysely
    .selectFrom("app.workspaces")
    .selectAll()
    .where("user_id", "=", userId)
    .executeTakeFirst();
export type WorkspaceRow = NonNullable<
  Awaited<ReturnType<typeof workspaceRow>>
>;

export function workspaceInput(config: Config, userId: string): WorkspaceInput {
  const { ws, domain } = settingsOf(config);
  return {
    userId,
    slug: slugFor(userId),
    domain,
    namespace: ws.namespace,
    image: ws.image,
    issuer: config.pocketId.issuer,
    oidcClientId: ws.oidcClientId,
    storage: ws.storage,
    modelsUrl: new URL(
      `${OCW_LLM_PUBLIC_PATH}/catalog.json`,
      workloadOrigin(config.publicUrl),
    ).href,
    skills: ws.skills,
    connectFence: ws.connectFence
      ? {
          analyticsOrigin:
            ws.analytics && new URL(ws.analytics.posthogHost).origin,
        }
      : undefined,
  };
}

export const lastActive = (row: WorkspaceRow) =>
  (row.last_active_at ?? row.created_at).getTime();

/** The mint at the last start or cycle, or null without a token. */
export const startedAt = (row: Pick<WorkspaceRow, "token_expires_at">) =>
  row.token_expires_at === null
    ? null
    : new Date(row.token_expires_at.getTime() - MCP_TOKEN_TTL_MS);

/** The row's two openwork-server tokens, unsealed. */
export async function openWorkspaceTokens(
  config: Config,
  row: WorkspaceRow,
): Promise<{ openworkToken: string; hostToken: string }> {
  const { token_key_id: keyId } = row;
  const sealed = (enc: Buffer | null, nonce: Buffer | null) => {
    if (enc === null || nonce === null || keyId === null) {
      throw new Error("workspace tokens missing");
    }
    return { ciphertext: enc, nonce, keyId };
  };
  const [openworkToken, hostToken] = await Promise.all([
    open(
      config.keyring,
      sealed(row.openwork_token_enc, row.openwork_token_nonce),
      tokenAad(row.user_id, "openwork"),
    ),
    open(
      config.keyring,
      sealed(row.host_token_enc, row.host_token_nonce),
      tokenAad(row.user_id, "host"),
    ),
  ]);
  return {
    openworkToken: openworkToken.toString(),
    hostToken: hostToken.toString(),
  };
}

/** The pod's openwork-server answers `/health` with 200. */
export async function workspaceHealthy(
  deps: ServerDeps,
  slug: string,
): Promise<boolean> {
  try {
    const res = await (deps.fetch ?? fetch)(
      healthUrl(slug, settingsOf(deps.config).ws.namespace),
      { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
    );
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

export function createWorkspaceService(
  deps: ServerDeps,
  kube: WorkspaceKube,
  seams: AdmissionSeams,
): WorkspaceService {
  const { db, config, log } = deps;
  const { ws, domain } = settingsOf(config);
  const pollMs = seams.pollMs ?? POLL_MS;
  const now = () => new Date(deps.now());
  let warnedVersion: number | null = null;
  // Bumped by every start, cycle and suspend: a watcher whose start is no longer the latest stops.
  const starts = new Map<string, number>();
  const nextStart = (userId: string) => {
    const n = (starts.get(userId) ?? 0) + 1;
    starts.set(userId, n);
    return n;
  };

  // shortcut: in memory, for one replica; a restart loses the mark and the pod waits for the token-age cycle. Move it to the row before running more than one.
  const stale = new Set<string>();

  const inputOf = (userId: string) => workspaceInput(config, userId);

  const isMember = async (userId: string) =>
    (await accessOf(db, config, userId))?.isMember === true;

  const rowOf = (userId: string) => workspaceRow(db, userId);
  type Row = WorkspaceRow;

  async function mustRow(userId: string): Promise<Row> {
    const row = await rowOf(userId);
    if (row === undefined) throw new Error("workspace row lost");
    return row;
  }

  /** Runs `change` and its audit row in one transaction, then logs the line. */
  async function record(
    userId: string,
    action: string,
    reason: string,
    change?: (trx: Tx) => Promise<unknown>,
  ): Promise<void> {
    log(
      await withTx(db, async (trx) => {
        await change?.(trx);
        return appendAudit(trx, {
          actorSub: null,
          actorKind: "system",
          action,
          targetType: "workspace",
          targetId: userId,
          after: { reason },
          result: "ok",
        });
      }),
    );
  }

  const setRow = (userId: string, values: RowChange) => (trx: Tx) =>
    trx
      .updateTable("app.workspaces")
      .set(values)
      .where("user_id", "=", userId)
      .execute();

  function modelsOrThrow() {
    if (deps.models === undefined) {
      throw new HttpError(503, "models_not_configured");
    }
    return deps.models;
  }

  /** The row, created with its two openwork-server tokens sealed when new. */
  async function createRow(userId: string): Promise<Row> {
    const existing = await rowOf(userId);
    if (existing !== undefined) return existing;
    const token = () => Buffer.from(randomBytes(32).toString("base64url"));
    const ow = await seal(
      config.keyring,
      token(),
      tokenAad(userId, "openwork"),
    );
    const host = await seal(config.keyring, token(), tokenAad(userId, "host"));
    const slug = slugFor(userId);
    await db.kysely
      .insertInto("app.workspaces")
      .values({
        user_id: userId,
        slug,
        sandbox_name: workspaceName(slug),
        mode: "creating",
        idle_minutes: ws.idleMinutes,
        openwork_token_enc: ow.ciphertext,
        openwork_token_nonce: ow.nonce,
        host_token_enc: host.ciphertext,
        host_token_nonce: host.nonce,
        // seal always uses the keyring's current key, so both share it.
        token_key_id: ow.keyId,
      })
      .onConflict((oc) => oc.column("user_id").doNothing())
      .execute();
    return mustRow(userId);
  }

  async function provision(row: Row): Promise<Row> {
    const input = inputOf(row.user_id);
    const objects = renderWorkspace(input);
    await kube.createClaim(renderClaim(input));
    await kube.apply(objects.service);
    await kube.apply(objects.securityPolicy);
    await kube.apply(objects.route);
    const seeded = (await kube.getSandbox(row.sandbox_name)) === null;
    if (seeded) await kube.createSandbox(renderSandboxSeed(input));
    await kube.apply(objects.sandbox);
    if (row.mode === "creating" || (row.mode === "running" && seeded)) {
      await record(
        row.user_id,
        "workspace.created",
        row.mode === "creating" ? "launch" : "recreate",
        setRow(row.user_id, { mode: "suspended" }),
      );
    }
    return mustRow(row.user_id);
  }

  /** P5's key and models and the OpenCode config: every refusal, before any mint or lock. */
  async function secretInputs(row: Row) {
    const userId = row.user_id;
    const models = modelsOrThrow();
    await models.keys.ensureKey(userId);
    const modelKey = await models.keys.getActiveKeyPlaintext(userId);
    if (modelKey === null) throw new UpstreamUnavailable();
    const offered = await listOfferedModels(deps);
    const published = await getValidPublished(db, config.org.id, {
      origin: config.publicUrl,
    });
    if (published?.config === null && warnedVersion !== published.version) {
      warnedVersion = published.version;
      log(`org_config_invalid version=${published.version}`);
    }
    const opencode = buildWorkspaceOpenCodeConfig(
      {
        publicUrl: config.publicUrl,
        models: offered,
        published: published?.config ?? null,
        toolsEnabled: config.mcp !== undefined,
        appPages: (config.mcp?.appResources?.length ?? 0) > 0,
        orgSkillsDir: config.workspaces?.skills
          ? orgSkillsDir(config.workspaces.skills.path)
          : undefined,
        orgAgents: deps.skills
          ? podAgentMap(deps.skills.current(), log)
          : undefined,
      },
      log,
    );
    return {
      opencodeJson: JSON.stringify(opencode),
      modelKey,
      ...(await openWorkspaceTokens(config, row)),
    };
  }

  /**
   * Mints a workload token, applies the Secret with all five keys, then deletes the pod.
   * The caller stores the returned columns only after this returns, so a failed start or cycle
   * leaves the reaper's token-age check pointing at the token the pod still holds.
   * The delete is why the row may then record the new token: a pod left up (a start whose row
   * write failed, a suspend not yet acted on) would keep its old token, which a use of the new one
   * bounds (introspect-route). The old pod can still run for its termination grace period (30 s
   * default) after the delete is accepted; the 15 min bound covers that.
   */
  async function freshSecret(
    userId: string,
    inputs: Awaited<ReturnType<typeof secretInputs>>,
  ): Promise<{ mcp_token_id: string; token_expires_at: Date }> {
    const minted = await mintWorkloadToken(
      db,
      { kind: "workspace", userId },
      now(),
    );
    const input = inputOf(userId);
    await kube.apply(
      workspaceSecret(input, { ...inputs, mcpToken: minted.token }),
    );
    await kube.deletePod(workspaceName(input.slug));
    stale.delete(userId);
    return { mcp_token_id: minted.tokenId, token_expires_at: minted.expiresAt };
  }

  /** Called under the user lock, after the start or cycle it watches. */
  function watchReady(userId: string): void {
    const slug = slugFor(userId);
    const name = workspaceName(slug);
    const start = nextStart(userId);
    const current = () => starts.get(userId) === start;
    const run = async () => {
      for (let i = 0; i < READY_POLLS && current(); i++) {
        // Wait first: right after a cycle the dying pod can still look Ready and answer /health.
        await new Promise((r) => setTimeout(r, pollMs));
        const sb = await kube.getSandbox(name).catch(() => null);
        if (sb?.ready !== true) continue;
        if (!(await workspaceHealthy(deps, slug))) continue;
        await withUserLock(userId, async () => {
          // A suspend or cycle since the probe makes this start stale; never route to a stopping pod.
          if (!current()) return;
          const sb = await kube.getSandbox(name);
          if (sb?.mode === "Running" && sb.ready) {
            await kube.apply(renderRoute(inputOf(userId), "sandbox"));
          }
        });
        return;
      }
      if (current()) {
        log(
          `error: workspace ${slug} not ready after ${(READY_POLLS * pollMs) / 1000}s`,
        );
      }
    };
    run().catch((e: unknown) =>
      log(
        `error: workspace watchReady ${e instanceof Error ? e.name : "unknown"}`,
      ),
    );
  }

  async function derive(
    row: Row,
    held?: SandboxStatus | null,
  ): Promise<{ state: WorkspaceState; nodeName: string | null }> {
    if (row.mode === "suspended") return { state: "suspended", nodeName: null };
    if (row.mode !== "running") return { state: "absent", nodeName: null };
    const sb =
      held === undefined ? await kube.getSandbox(row.sandbox_name) : held;
    const ready =
      sb?.mode === "Running" &&
      sb.ready &&
      (await kube.getRouteBackend(row.slug)) === "sandbox";
    return {
      state: ready ? "ready" : "starting",
      nodeName: sb?.nodeName ?? null,
    };
  }

  async function resumeLocked(userId: string): Promise<WorkspaceState> {
    if (!(await isMember(userId))) return "revoked";
    const row = await rowOf(userId);
    if (row === undefined) return "absent";
    if (row.mode === "running") {
      const sb = await kube.getSandbox(row.sandbox_name);
      // The spec field, not the status: the controller may not have reconciled a start yet.
      if (sb?.mode === "Running") return (await derive(row, sb)).state;
    }
    // Every start re-provisions, idempotently: a remove without purge deleted the policy, and an
    // image bump must land. The route goes to the launcher, which is right for a pod not yet Running.
    const started = await provision(row);
    const inputs = await secretInputs(started);
    const admitted = await seams.withAdmissionLock(async () => {
      if ((await seams.admit(userId)) === "full") return false;
      const token = await freshSecret(userId, inputs);
      await kube.setMode(started.sandbox_name, "Running");
      await record(
        userId,
        "workspace.resumed",
        "launch",
        setRow(userId, { mode: "running", last_active_at: now(), ...token }),
      );
      return true;
    });
    if (!admitted) {
      // A log line, not an audit row: a full tab reloads every 60 s.
      log(`workspace ${started.slug} refused: full`);
      return "full";
    }
    watchReady(userId);
    return "starting";
  }

  async function suspendLocked(
    userId: string,
    reason: SuspendReason,
    judged?: Pick<Row, "token_expires_at">,
  ) {
    const row = await rowOf(userId);
    if (row?.mode !== "running") return;
    if (
      judged !== undefined &&
      row.token_expires_at?.getTime() !== judged.token_expires_at?.getTime()
    ) {
      return;
    }
    nextStart(userId);
    // The route leaves first, so Envoy never routes to a terminating pod.
    await kube.apply(renderRoute(inputOf(userId), "launcher"));
    if ((await kube.getSandbox(row.sandbox_name)) !== null) {
      await kube.setMode(row.sandbox_name, "Suspended");
    }
    // Only now: a failed apply or setMode leaves the pod running on its token.
    await record(userId, "workspace.suspended", reason, async (trx) => {
      await revokeWorkloadTokens(
        trx,
        { kind: "workspace", subjectRef: userId },
        now(),
      );
      await setRow(userId, { mode: "suspended" })(trx);
    });
    stale.delete(userId);
  }

  const svc: WorkspaceService = {
    keyStale: (userId) => stale.has(userId),

    async ensure(userId) {
      const slug = slugFor(userId);
      const state = await withUserLock(userId, async () => {
        if (!(await isMember(userId))) return "revoked" as const;
        await modelsOrThrow().keys.ensureKey(userId);
        await listOfferedModels(deps);
        await createRow(userId);
        return resumeLocked(userId);
      });
      return { slug, host: hostFor(slug, domain), state };
    },

    resume: (userId) => withUserLock(userId, () => resumeLocked(userId)),

    suspend: (userId, reason, judged) =>
      withUserLock(userId, () => suspendLocked(userId, reason, judged)),

    async trySuspend(userId, reason) {
      const run = tryWithUserLock(userId, () => suspendLocked(userId, reason));
      if (run === null) return false;
      await run;
      return true;
    },

    cycle: (userId, reason) =>
      withUserLock(userId, async () => {
        let token: Awaited<ReturnType<typeof freshSecret>>;
        try {
          const row = await rowOf(userId);
          // A suspended workspace picks up the new key at its next resume.
          if (row?.mode !== "running") return;
          nextStart(userId);
          const inputs = await secretInputs(row);
          // A template change reaches only the next pod: apply it before the Secret, so a pod still on the old
          // template never runs with a Secret its mounts do not match, and before the delete.
          await kube.apply(renderWorkspace(inputOf(userId)).sandbox);
          // Its pod delete before the route: a failed one leaves the route on the pod that still runs.
          token = await freshSecret(userId, inputs);
        } catch (e) {
          // Not after this point: a later failure comes after the pod restarted on the new key.
          if (reason === "key-rotated") stale.add(userId);
          throw e;
        }
        await kube.apply(renderRoute(inputOf(userId), "launcher"));
        await record(userId, "workspace.cycled", reason, setRow(userId, token));
        watchReady(userId);
      }),

    remove: (userId, { purge, reason = "admin" }) =>
      withUserLock(userId, async () => {
        const row = await rowOf(userId);
        if (row === undefined) return;
        // Database only, before the cluster: a Kubernetes outage must not keep a departed member's token valid.
        await revokeWorkloadTokens(
          db,
          { kind: "workspace", subjectRef: userId },
          now(),
        );
        if (row.mcp_token_id !== null) {
          // Cleared so the reaper's departed-member sweep matches this row once.
          await db.kysely
            .updateTable("app.workspaces")
            .set({ mcp_token_id: null, token_expires_at: null })
            .where("user_id", "=", userId)
            .execute();
        }
        if (row.mode === "running") await suspendLocked(userId, reason);
        if (
          !purge &&
          row.mcp_token_id === null &&
          (await kube.getRouteBackend(row.slug)) === null
        ) {
          return;
        }
        await kube.remove(row.slug, { purge });
        await record(
          userId,
          "workspace.removed",
          purge ? "purge" : "remove",
          purge
            ? (trx) =>
                trx
                  .deleteFrom("app.workspaces")
                  .where("user_id", "=", userId)
                  .execute()
            : undefined,
        );
      }),

    async status(userId) {
      const row = await rowOf(userId);
      if (row === undefined) return "absent";
      if (!(await isMember(userId))) return "revoked";
      return (await derive(row)).state;
    },

    async bySlug(slug) {
      const row = await db.kysely
        .selectFrom("app.workspaces")
        .select("user_id")
        .where("slug", "=", slug)
        .executeTakeFirst();
      return row === undefined ? null : { userId: row.user_id };
    },

    async list() {
      const rows = await db.kysely
        .selectFrom("app.workspaces")
        .innerJoin("app.users", "app.users.id", "app.workspaces.user_id")
        .selectAll("app.workspaces")
        .select("app.users.email")
        .orderBy("app.workspaces.created_at")
        .execute();
      return Promise.all(
        rows.map(async (row): Promise<WorkspaceView> => {
          const { state, nodeName } = (await isMember(row.user_id))
            ? await derive(row)
            : { state: "revoked" as const, nodeName: null };
          const started = state === "starting" ? startedAt(row) : null;
          return {
            userId: row.user_id,
            email: row.email,
            slug: row.slug,
            host: hostFor(row.slug, domain),
            state,
            lastActiveAt: row.last_active_at?.toISOString() ?? null,
            idleMinutes: row.idle_minutes,
            nodeName,
            startingSince: started?.toISOString() ?? null,
          };
        }),
      );
    },
  };
  return svc;
}

/**
 * The `key-changed` listener. It never rejects: `events.emit` is not awaited,
 * and a rejected async listener would exit the process.
 */
export function onKeyChanged(
  svc: WorkspaceService,
  log: (line: string) => void,
): (ev: { userId: string; reason: "created" | "rotated" | "revoked" }) => void {
  return ({ userId, reason }) => {
    const run =
      reason === "rotated"
        ? () => svc.cycle(userId, "key-rotated")
        : reason === "revoked"
          ? () => svc.suspend(userId, "revoke")
          : null;
    run?.().catch((e: unknown) =>
      log(
        `error: workspace key-changed ${reason} ${e instanceof Error ? e.name : "unknown"}`,
      ),
    );
  };
}
