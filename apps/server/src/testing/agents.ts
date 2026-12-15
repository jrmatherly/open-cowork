// Vitest-free, like testing/fake-cluster.ts.
import type { Config, Db } from "@open-cowork/core";
import { testAutomationsConfig } from "@open-cowork/core/testing/config";
import { AgentService } from "../agents/service.js";
import { AutomationService } from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { makeTestDeps } from "./deps.js";
import { FakeAutomationCluster } from "./fake-cluster.js";
import { fakeModels } from "./workspaces.js";

/** `makeTestDeps` with automations and agents wired to a FakeAutomationCluster. */
export function testAgents(o: {
  db: Db;
  config: Config;
  now: () => number;
  agentLimitPerUser?: number;
  limitPerUser?: number;
}): { deps: ServerDeps; cluster: FakeAutomationCluster } {
  const { db, now } = o;
  const cluster = new FakeAutomationCluster();
  const config = {
    ...o.config,
    automations: {
      ...testAutomationsConfig,
      limitPerUser: o.limitPerUser ?? 10,
      agentLimitPerUser: o.agentLimitPerUser ?? 5,
    },
  };
  const deps = makeTestDeps({ db, config }, { now });
  const log = () => {};
  const automations = {
    cluster,
    service: new AutomationService({
      db,
      config,
      cluster,
      keys: fakeModels().models.keys,
      offered: async () => ["m1"],
      now,
      log,
    }),
  };
  deps.automations = automations;
  deps.agents = {
    service: new AgentService({ db, config, now, log, automations }),
  };
  return { deps, cluster };
}
