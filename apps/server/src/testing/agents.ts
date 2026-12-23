// Vitest-free, like testing/fake-cluster.ts.
import {
  type Config,
  type Db,
  publish,
  saveDraft,
  withTx,
} from "@open-cowork/core";
import { testAutomationsConfig } from "@open-cowork/core/testing/config";
import { fileRequests } from "../agents/requests.js";
import { AgentService } from "../agents/service.js";
import { TurnRunner } from "../agents/turns.js";
import { AutomationService } from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { capabilityOf, type OrgSkill } from "../skills/catalog.js";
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
  log?: (line: string) => void;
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
  const log = o.log ?? (() => {});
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
      fileRequests: (a, t, calls) => fileRequests(agentDeps, a, t, calls),
    }),
  };
  return { deps, cluster, models };
}

export const testSkill = (
  name: string,
  description = `About ${name}.`,
): OrgSkill => ({
  name,
  capability: capabilityOf(name),
  url: "",
  description,
  markdown: "",
  digest: "",
  size: 0,
  files: [],
});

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

/** Every agent path the desktop's code names and we serve; the first `:p` is the agent's id. */
export const AGENT_PATHS = [
  "GET /v1/personal-agents",
  "POST /v1/personal-agents",
  "PATCH /v1/personal-agents/:p",
  "DELETE /v1/personal-agents/:p",
  "PUT /v1/personal-agents/:p/chat",
  "GET /v1/personal-agents/:p/shares",
  "PUT /v1/personal-agents/:p/shares/:p",
  "DELETE /v1/personal-agents/:p/shares/:p",
  "GET /v1/personal-agents/:p/tools",
  "PUT /v1/personal-agents/:p/skills/:p",
  "GET /v1/personal-agents/:p/memory",
  "PUT /v1/personal-agents/:p/memory",
  "POST /v1/personal-agents/:p/memory/notes",
  "POST /v1/personal-agents/:p/duplicate",
  "GET /v1/personal-agents/:p/standing-chat",
  "POST /v1/personal-agents/:p/standing-chat",
  "POST /v1/personal-agents/:p/standing-chat/stop",
  "POST /v1/personal-agents/:p/standing-chat/images",
  "GET /v1/personal-agents/:p/standing-chat/files/:p",
  "POST /v1/personal-agents/:p/routines",
  "PATCH /v1/personal-agents/:p/routines/:p",
  "POST /v1/personal-agents/:p/run",
  "GET /v1/personal-agents/:p/runs",
  "GET /v1/personal-agents/:p/runs/:p",
  "GET /v1/personal-agents/:p/requests",
  "POST /v1/personal-agents/:p/requests/:p/decision",
];

/** Every schedule an agent's proposal is filed with; each must also approve. */
export const ACCEPTED_SCHEDULES = [
  { kind: "daily", timezone: "America/Chicago", hour: 9, minute: 0 },
  {
    kind: "weekly",
    timezone: "Europe/London",
    daysOfWeek: [1, 3, 5],
    hour: 7,
    minute: 30,
  },
  {
    kind: "interval",
    timezone: "UTC",
    everyHours: 2,
    daysOfWeek: [1, 2, 3, 4, 5],
    startHour: 9,
    endHour: 18,
  },
  { kind: "interval", timezone: "Asia/Tokyo", everyHours: 1 },
];
