// Vitest-free, like testing/fake-cluster.ts.
import {
  type Config,
  type Db,
  publish,
  saveDraft,
  withTx,
} from "@open-cowork/core";
import { testAutomationsConfig } from "@open-cowork/core/testing/config";
import { AgentService } from "../agents/service.js";
import { TurnRunner } from "../agents/turns.js";
import { AutomationService } from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { makeTestDeps } from "./deps.js";
import { FakeAutomationCluster } from "./fake-cluster.js";
import { fakeModels } from "./workspaces.js";

/**
 * `makeTestDeps` with automations and agents wired to a FakeAutomationCluster.
 * `models` is the fake key service's state: set `refusal` or `plaintext` to refuse a key.
 */
export function testAgents(o: {
  db: Db;
  config: Config;
  now: () => number;
  agentLimitPerUser?: number;
  limitPerUser?: number;
}): {
  deps: ServerDeps;
  cluster: FakeAutomationCluster;
  models: ReturnType<typeof fakeModels>;
} {
  const { db, now } = o;
  const cluster = new FakeAutomationCluster();
  const models = fakeModels();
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
      keys: models.models.keys,
      offered: async () => ["m1"],
      now,
      log,
    }),
  };
  deps.automations = automations;
  const agentDeps = { db, config, now, log, automations };
  deps.agents = {
    service: new AgentService(agentDeps),
    turns: new TurnRunner({
      ...agentDeps,
      keys: models.models.keys,
      offered: async () => ["m1"],
    }),
  };
  return { deps, cluster, models };
}

/** Publishes an org config whose default model is `model` (`ocw-llms/<id>`). */
export function publishModel(
  deps: Pick<ServerDeps, "db" | "config">,
  model: string,
): Promise<void> {
  return withTx(deps.db, async (t) => {
    const org = deps.config.org.id;
    const { version } = await saveDraft(t, org, { model }, "test");
    await publish(t, org, version, "test");
  });
}
