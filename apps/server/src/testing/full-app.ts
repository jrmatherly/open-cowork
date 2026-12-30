import {
  testAutomationsConfig,
  testCpaConfig,
  testWorkspacesConfig,
} from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { AgentService } from "../agents/service.js";
import { TurnRunner } from "../agents/turns.js";
import { AutomationService } from "../automations/service.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { recordLogin } from "../identity/login.js";
import { listOfferedModels } from "../models/offered.js";
import { RemoteSessions } from "../remote-sessions/service.js";
import { seedProviders } from "../upstream/providers.js";
import { createWorkspaceService } from "../workspaces/service.js";
import { fakePolicyCluster } from "./e2e-server.js";
import { fakeEngine } from "./fake-engine.js";
import { fakeWorkspaces } from "./fake-workspaces.js";
import { createDesktopSessionRow, PUBLIC, U1 } from "./identity.js";
import { FakeAutomationCluster, makeTestDeps, type ServerCtx } from "./kit.js";
import { runLogin } from "./mock-idp.js";
import { withModels } from "./models.js";
import { fakeKube } from "./workspaces.js";

/** The app with every optional feature on over fakes, and a desktop session for U1, whom the suite's `idp` must list. */
export async function fullFeatureApp({
  deps: kitDeps,
  idp,
  db,
  clock,
}: ServerCtx): Promise<{
  app: Hono<AppEnv>;
  deps: ServerDeps;
  bearer: string;
  /** Signs `sub` in on `host`; returns the cookie. */
  login(host: string, sub: string): Promise<string>;
}> {
  // Every optional feature on, over fakes, so no route answers 503 before it reads its input.
  const config = {
    ...kitDeps.config,
    mcp: {
      introspection: {
        clientId: "vmcp-tools",
        clientSecret: "intro-secret",
      },
      namespace: "mcp",
      policyName: "mcp-policy",
      vmcpName: "tools",
      internalPort: 8081,
      exchangeClientSecret: "exchange-secret",
      memberSkills: true,
      appResources: [{ backend: "linear", uri: "ui://linear/x.html" }],
    },
    cpa: testCpaConfig,
    workspaces: testWorkspacesConfig,
    automations: testAutomationsConfig,
    desktopRunners: true,
    computers: true,
    desktopAutomations: true,
  };
  const { deps, cpa, billing, models } = withModels(
    makeTestDeps(
      { db, config },
      { now: clock.now, policyCluster: fakePolicyCluster() },
      { onLogin: (c) => recordLogin(deps, c) },
    ),
  );
  billing.prices = cpa.models.map((model_id) => ({
    model_id,
    input_per_1m: 1,
    output_per_1m: 2,
    source: "reference",
    in_models: true,
  }));
  deps.workspaces = createWorkspaceService(deps, fakeKube(), {
    admit: async () => "ok",
    withAdmissionLock: (fn) => fn(),
    pollMs: 10,
  });
  const cluster = new FakeAutomationCluster();
  deps.automations = {
    cluster,
    service: new AutomationService({
      db,
      config,
      cluster,
      keys: models.keys,
      offered: () => listOfferedModels(deps),
      now: clock.now,
      log: () => {},
    }),
  };
  // Without it the sweep stops at agentsOn's 503 and never reaches an agent handler.
  const agentDeps = {
    db,
    config,
    now: clock.now,
    log: () => {},
    automations: deps.automations,
  };
  deps.agents = {
    service: new AgentService(agentDeps),
    turns: new TurnRunner({
      ...agentDeps,
      keys: models.keys,
      offered: () => listOfferedModels(deps),
    }),
  };
  // Without it the sweep stops at remoteSessionsOn's 503.
  deps.remoteSessions = new RemoteSessions({
    ...deps,
    fetch: fakeEngine().fetch,
    workspaces: fakeWorkspaces(),
  });
  await seedProviders(db, config);
  const app = createApp(deps);
  const login = async (host: string, sub: string) => {
    const { cookie } = await runLogin(app, idp, { host, sub });
    if (cookie === null) throw new Error(`${sub} did not sign in`);
    return cookie;
  };
  // The sign-in creates the user the session row points at.
  await login(PUBLIC, U1);
  const bearer = await createDesktopSessionRow(db, U1);
  return { app, deps, bearer, login };
}
