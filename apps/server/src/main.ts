// Copied from AI-OS-MultiUser apps/server/src/main.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { type ServerType, serve } from "@hono/node-server";
import { KubeConfig } from "@kubernetes/client-node";
import {
  type Config,
  type Db,
  loadConfig,
  openDatabase,
} from "@open-cowork/core";
import { fileRequests } from "./agents/requests.js";
import { AgentService } from "./agents/service.js";
import {
  startAgentLoop,
  stopTurnsOnAccessEnd,
  TurnRunner,
} from "./agents/turns.js";
import { retireMemberArtifacts } from "./artifacts/service.js";
import { createAuth } from "./auth/auth.js";
import { kubeAutomationCluster } from "./automations/k8s.js";
import {
  onKeyChanged as onAutomationKeyChanged,
  startAutomationLoops,
  suspendOnAccessEnd,
} from "./automations/reconcile.js";
import { AutomationService } from "./automations/service.js";
import { SWEEP_MS, stopWaiting, sweepCommands } from "./computers/commands.js";
import type { ServerDeps } from "./deps.js";
import { desktopAutomationsOn } from "./desktop-automations/enabled.js";
import {
  desktopAutomationPass,
  endRunsOnAccessEnd,
  PASS_MS,
} from "./desktop-automations/schedule.js";
import { runnerHub } from "./desktop-runners/hub.js";
import {
  revokeRunnersOnAccessEnd,
  runnerUpkeep,
} from "./desktop-runners/registry.js";
import { createApp } from "./http/app.js";
import { closeWithin, trackRequests } from "./http/close.js";
import type { PocketClaims } from "./identity/claims.js";
import { ensureOrg, recordLogin } from "./identity/login.js";
import { createPocketIdAdmin } from "./identity/pocket-id.js";
import { startDirectorySync } from "./identity/sync.js";
import { pageBackends } from "./mcp/cedar/compile.js";
import { internalApp } from "./mcp/internal-app.js";
import { k8sPolicyCluster, type PolicyCluster } from "./mcp/policy/k8s.js";
import {
  markInterruptedApplies,
  waitForApplies,
} from "./mcp/policy/versions.js";
import { skillCanary } from "./mcp/skill-canary.js";
import { migrateAll } from "./migrate-all.js";
import { AuthBackoff } from "./models/auth-backoff.js";
import { CpaClient } from "./models/cpa-client.js";
import { KeyBillingClient } from "./models/key-billing-client.js";
import { listOfferedModels } from "./models/offered.js";
import type { ModelsDeps } from "./models/plans.js";
import { startReconciler } from "./models/reconcile.js";
import { buildModels } from "./models/wiring.js";
import { startPassLoop } from "./pass-loop.js";
import {
  RemoteSessions,
  startRemoteSessionLoop,
} from "./remote-sessions/service.js";
import { startSkillCatalog } from "./skills/load.js";
import {
  revokeUpstreamOnAccessEnd,
  startKeepAlive,
} from "./upstream/keepalive.js";
import { seedProviders } from "./upstream/providers.js";
import { revokePending, storeDepsOf } from "./upstream/store.js";
import { pruneUsageEvents } from "./usage/ingest.js";
import { startPriceSync } from "./usage/prices.js";
import { startUsageSubscriber } from "./usage/subscriber.js";
import { createWorkspaces } from "./workspaces/admission.js";
import { k8sWorkspaceKube } from "./workspaces/kube.js";
import { createReaper, revokeOnAccessEnd } from "./workspaces/reaper.js";
import { onKeyChanged } from "./workspaces/service.js";

// new code: inside Kubernetes' default 30-second termination grace.
const STOP_GRACE_MS = 25_000;

/**
 * new code: the pod's Kubernetes config, or undefined outside a cluster. `loadFromCluster`
 * alone does not throw there: it yields a server of `https://undefined:undefined`.
 */
export function inClusterConfig(): KubeConfig | undefined {
  if (!process.env.KUBERNETES_SERVICE_HOST) return undefined;
  try {
    const kc = new KubeConfig();
    kc.loadFromCluster();
    return kc;
  } catch {
    return undefined;
  }
}

/** `startReaper` comes with the workspace service and runs on its kube; it returns the reaper's stop. */
type BuiltDeps = ServerDeps & {
  startReaper?: () => () => Promise<void>;
  // new code: P8's rotation and reconcile loops; returns their stop.
  startAutomations?: () => () => void;
  // new code: C2's turn reader loop; returns its stop.
  startAgents?: () => () => void;
  // new code: C3's remote-session observer loop; returns its stop.
  startRemoteSessions?: () => () => void;
  // new code: Wave 3 desktop runners.
  /** The runner upkeep loop; returns its stop. */
  startDesktopRunners?: () => () => void;
  // new code: Wave 3 desktop automations.
  /** The clock and clean-up of runs on members' computers; returns its stop. */
  startDesktopAutomations?: () => () => void;
};

/** The deployed wiring. */
export function buildDeps(
  config: Config,
  db: Db,
  log: (line: string) => void,
  kc: KubeConfig | undefined,
): BuiltDeps {
  const now = Date.now;
  // new code: every sign-in records its login; the admin host gets a second instance with its own cookies.
  const onLogin = (c: PocketClaims) => recordLogin({ config, db, log, now }, c);
  const auth = createAuth({
    config,
    db,
    log,
    baseURL: config.publicUrl,
    onLogin,
  });
  const adminAuth = createAuth({
    config,
    db,
    log,
    baseURL: config.adminUrl,
    cookiePrefix: "ocw-admin",
    onLogin,
  });
  // new code: P2's Pocket ID admin API.
  const pocketId = createPocketIdAdmin({
    issuer: config.pocketId.issuer,
    apiKey: config.pocketId.apiKey,
  });
  // new code: P4's ToolHive client, only with config.mcp and only inside the cluster.
  let policyCluster: PolicyCluster | undefined;
  if (config.mcp !== undefined) {
    if (kc === undefined) {
      log("mcp: no in-cluster Kubernetes config; the policy routes answer 503");
    } else {
      policyCluster = k8sPolicyCluster(kc, config.mcp);
    }
  }
  // new code: P5, P7 and P8 push their revocation handlers.
  const deps: BuiltDeps = {
    config,
    db,
    auth,
    adminAuth,
    log,
    now,
    accessRevoked: [],
    pocketId,
    policyCluster,
    // new code: the pin lives under workspaces because the workspaces mount the same commit; the desktop reads it only through MCP.
    skills: startSkillCatalog({
      pin: config.mcp === undefined ? undefined : config.workspaces?.skills,
      log,
    }),
  };
  // new code: Phase B's skill catalog canary, off without MCP or the policy cluster.
  deps.skillCanary = skillCanary(deps);
  // new code: Wave 2 saved artifacts.
  deps.accessRevoked.push(function endArtifactsOnAccessEnd(userId) {
    return retireMemberArtifacts(deps, userId);
  });
  // new code: P5's model keys; both clients share one backoff, since CPA bans an address on repeated auth failures.
  if (config.cpa !== undefined) {
    const backoff = new AuthBackoff({ now, log });
    const http = {
      baseUrl: config.cpa.baseUrl,
      managementKey: config.cpa.managementKey,
      now,
      backoff,
    };
    deps.models = buildModels(deps, {
      cpa: new CpaClient(http),
      billing: new KeyBillingClient(http),
      backoff,
    });
  }
  // new code: P7's workspaces, after P5's block so its key revoke runs first when access ends.
  if (config.workspaces !== undefined) {
    if (kc === undefined) {
      log("workspaces: no in-cluster Kubernetes config");
    } else {
      const kube = k8sWorkspaceKube(kc, config.workspaces.namespace);
      const svc = createWorkspaces(deps, kube);
      deps.workspaces = svc;
      deps.startReaper = () =>
        createReaper(deps, svc, kube, { tickMs: 60_000 }).stop;
      deps.accessRevoked.push(revokeOnAccessEnd(svc));
      deps.models?.events.on("key-changed", onKeyChanged(svc, log));
    }
  }
  // new code: C3's remote sessions; the tools need the STS (internal-app.ts).
  const { workspaces } = deps;
  // new code: Wave 3 workspace tools.
  if (
    config.workspaces?.tools === true &&
    (workspaces === undefined || config.mcp?.exchangeClientSecret === undefined)
  )
    log("workspace-tools: off, needs workspaces and the MCP exchange secret");
  if (
    workspaces !== undefined &&
    (deps.models === undefined ||
      config.mcp?.exchangeClientSecret === undefined)
  )
    log(
      "remote-sessions: off, needs the MCP exchange secret and the model (CPA) config",
    );
  if (
    workspaces !== undefined &&
    deps.models !== undefined &&
    config.mcp?.exchangeClientSecret !== undefined
  ) {
    const sessions = new RemoteSessions({ ...deps, workspaces });
    deps.remoteSessions = sessions;
    deps.startRemoteSessions = () => startRemoteSessionLoop(sessions, log);
    // After revokeWorkspaceOnAccessEnd, which removes the pod first (S11).
    deps.accessRevoked.push(function endRemoteSessionsOnAccessEnd(userId) {
      return sessions.endOnAccessEnd(userId);
    });
  }
  // new code: Wave 3 desktop runners.
  if (config.desktopRunners && deps.remoteSessions === undefined)
    log(
      "desktop-runners: on, but remote sessions are off, so no task can be queued",
    );
  if (config.desktopRunners) {
    deps.startDesktopRunners = () =>
      startPassLoop(() => runnerUpkeep(deps), 60_000, "desktop-runners", log);
    deps.accessRevoked.push(revokeRunnersOnAccessEnd(deps));
  }
  // new code: Wave 3 computers.
  if (config.computers && !config.desktopRunners)
    log("computers: off, needs DESKTOP_RUNNERS");
  // new code: Wave 3 app pages on the desktop (D108).
  const forDesktops = pageBackends(config.mcp?.appResources);
  const noDesktop = (config.mcp?.appResources ?? [])
    .map((r) => r.backend)
    .filter((b) => !forDesktops.includes(b));
  if (noDesktop.length > 0)
    log(
      `app-pages: no desktop can open a page of ${[...new Set(noDesktop)].join(", ")}; the backend's name has a dot or starts with "tools"`,
    );
  // new code: P8's automations, after P5's block so the key is already revoked when access ends.
  const { models } = deps;
  if (
    config.automations !== undefined &&
    (config.mcp === undefined || models === undefined)
  )
    log("automations: off, needs the MCP and model (CPA) config");
  if (
    config.automations !== undefined &&
    config.mcp !== undefined &&
    models !== undefined
  ) {
    if (kc === undefined) {
      log("automations: no in-cluster Kubernetes config");
    } else {
      const cluster = kubeAutomationCluster(kc, config.automations.namespace);
      const service = new AutomationService({
        db,
        config,
        cluster,
        keys: models.keys,
        offered: () => listOfferedModels(deps),
        now,
        log,
      });
      const automations = { service, cluster };
      deps.automations = automations;
      const r = { config, db, log, now, automations, models };
      deps.startAutomations = () => startAutomationLoops(r);
      deps.accessRevoked.push(suspendOnAccessEnd(r));
      models.events.on("key-changed", onAutomationKeyChanged(r));
      // new code: C2's personal agents ride on automations (S2).
      const agentDeps = { db, config, now, log, automations };
      const turns = new TurnRunner({
        ...agentDeps,
        keys: models.keys,
        offered: () => listOfferedModels(deps),
        fileRequests: (a, t, calls) => fileRequests(agentDeps, a, t, calls),
      });
      deps.agents = { service: new AgentService(agentDeps), turns };
      deps.startAgents = () => startAgentLoop(turns, log);
      // After suspendOnAccessEnd; the model key and tokens are revoked before either runs.
      deps.accessRevoked.push(stopTurnsOnAccessEnd(db, turns, now, log));
    }
  }
  // new code: Wave 3 desktop automations. The pass also runs with the switch off, so what was open still ends.
  if (deps.automations !== undefined) {
    deps.startDesktopAutomations = () =>
      startPassLoop(
        () => desktopAutomationPass(deps),
        PASS_MS,
        "desktop-automations",
        log,
      );
    deps.accessRevoked.push(endRunsOnAccessEnd(deps));
  }
  if (config.desktopAutomations && !desktopAutomationsOn(deps))
    log("desktop-automations: off, needs DESKTOP_RUNNERS and automations");
  // new code: P4's upstream connections go with the user's access. Last, because it can wait for a refresh under way; `revokeVendors` asks the vendors afterwards.
  if (config.mcp !== undefined) {
    deps.accessRevoked.push(revokeUpstreamOnAccessEnd(deps));
    deps.revokeVendors = () => revokePending(storeDepsOf(deps));
  }
  return deps;
}

/**
 * new code: the public listener, plus the internal one vMCP calls whenever
 * `config.mcp` is set (the composite helper must run without Part C too).
 */
export function startListeners(deps: ServerDeps): {
  servers: ServerType[];
  close(graceMs?: number): Promise<void>;
} {
  const { config, log } = deps;
  const servers = [
    serve({ fetch: createApp(deps).fetch, port: config.port }, () =>
      log(`listening :${config.port}`),
    ),
  ];
  if (config.mcp !== undefined) {
    const port = config.mcp.internalPort;
    servers.push(
      serve({ fetch: internalApp(deps).fetch, port }, () =>
        log(`listening internal :${port}`),
      ),
    );
  }
  // Not HTTP/2: serve() makes that only when given a createServer of its own.
  for (const s of servers) trackRequests(s as Server);
  return {
    servers,
    close: async (graceMs = 0) => {
      await Promise.all(
        servers.map((s) => closeWithin(s, graceMs).catch(() => {})),
      );
    },
  };
}

/** new code: P5's usage pipeline; CPA serves RESP on its HTTP port. Returns a stop that waits for the record in hand. */
function startUsage(
  deps: ModelsDeps,
  cpa: NonNullable<Config["cpa"]>,
): () => Promise<void> {
  const stopPrices = startPriceSync(deps);
  const url = new URL(cpa.baseUrl);
  const stopSubscriber = startUsageSubscriber({
    host: url.hostname,
    port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    managementKey: cpa.managementKey,
    db: deps.db,
    log: deps.log,
    now: deps.now,
    backoff: deps.models.authBackoff,
  });
  const prune = () =>
    pruneUsageEvents(deps.db).catch((e: unknown) =>
      deps.log(`warn: usage prune ${e instanceof Error ? e.name : "error"}`),
    );
  void prune();
  const pruneTimer = setInterval(() => void prune(), 86_400_000);
  pruneTimer.unref();
  return async () => {
    stopPrices();
    clearInterval(pruneTimer);
    await stopSubscriber();
  };
}

/** Migrates, starts the server and stops it on SIGINT or SIGTERM. */
export async function run(): Promise<void> {
  // As process 1 in a container, node ignores a signal it has no handler for, so a pod
  // deleted before the listener exists would wait out its whole grace period.
  const early = () => process.exit(0);
  process.once("SIGINT", early);
  process.once("SIGTERM", early);
  const log = (line: string) => console.log(line);
  const config = loadConfig();
  // new code: one role and one database URL, so the server migrates on every start under migrate's lock.
  const db = await openDatabase({
    url: config.databaseUrl,
    poolMax: config.databasePoolMax,
  });
  await migrateAll(db, config);
  // new code: the one org exists before the first request.
  await ensureOrg(db, config.org);
  // new code: P4's upstream provider catalogue; enabling one stays an admin step.
  await seedProviders(db, config);
  const deps = buildDeps(config, db, log, inClusterConfig());
  // new code: a publish cut short by the last shutdown is marked unknown, not left pending.
  if (deps.policyCluster !== undefined) await markInterruptedApplies(db);
  const listeners = startListeners(deps);
  // new code: P2's directory sync, stopped before the server closes.
  const stopSync = startDirectorySync(deps);
  // new code: P4's nightly keep-alive and dead-token purge, whenever MCP is on.
  const stopKeepAlive =
    config.mcp === undefined ? () => {} : startKeepAlive(deps, { hourUtc: 3 });
  // new code: P5's reconciler; its first pass also re-creates a missing default plan.
  const { models } = deps;
  const stopReconciler =
    models === undefined ? () => {} : startReconciler({ ...deps, models });
  // new code: P5's price mirror, usage subscriber and usage prune.
  const stopUsage =
    models === undefined || config.cpa === undefined
      ? async () => {}
      : startUsage({ ...deps, models }, config.cpa);
  // new code: P7's reaper, whenever the workspace service is on.
  const stopReaper = deps.startReaper?.() ?? (async () => {});
  // new code: P8's token rotation and reconcile loops.
  const stopAutomations = deps.startAutomations?.() ?? (() => {});
  // new code: C2's turn reader loop.
  const stopAgents = deps.startAgents?.() ?? (() => {});
  // new code: C3's remote-session observer loop.
  const stopRemoteSessions = deps.startRemoteSessions?.() ?? (() => {});
  // new code: Wave 3 desktop runners.
  const stopDesktopRunners = deps.startDesktopRunners?.() ?? (() => {});
  // new code: Wave 3 desktop automations.
  const stopDesktopAutomations = deps.startDesktopAutomations?.() ?? (() => {});
  // new code: Wave 3 computers. Also while they are off: what was queued before must still go.
  const stopComputers = startPassLoop(
    () => sweepCommands(deps),
    SWEEP_MS,
    "computers",
    log,
  );
  // new code: Phase B's skill catalog canary.
  const stopCanary = deps.skillCanary?.start() ?? (() => {});
  const stop = () => {
    stopSync();
    stopCanary();
    const reaperStopped = Promise.race([
      stopReaper(),
      new Promise((r) => setTimeout(r, STOP_GRACE_MS).unref()),
    ]);
    stopKeepAlive();
    stopReconciler();
    stopAutomations();
    stopAgents();
    stopRemoteSessions();
    stopDesktopRunners();
    stopDesktopAutomations();
    // new code: its event streams never end by themselves and would hold the close for the whole grace.
    runnerHub.stop();
    // new code: Wave 3 computers, whose polls we hold for 25 s.
    stopComputers();
    stopWaiting();
    // new code: the usage drain gets the same grace as the reaper.
    const usageStopped = Promise.race([
      stopUsage(),
      new Promise((r) => setTimeout(r, STOP_GRACE_MS).unref()),
    ]);
    // Requests under way may finish. A connection that carries none ends at
    // once: a browser's spare one would hold the process until it let go.
    // new code: a policy apply under way finishes, or gives up, before the pool closes.
    void Promise.all([
      listeners.close(STOP_GRACE_MS),
      waitForApplies(STOP_GRACE_MS),
      usageStopped,
      reaperStopped,
    ])
      .then(() => db.close())
      .then(() => process.exit(0));
  };
  process.off("SIGINT", early);
  process.off("SIGTERM", early);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await run();
}
