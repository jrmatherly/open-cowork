import type { V1Job, V1Secret } from "@kubernetes/client-node";
import type { Config } from "@open-cowork/core";
import {
  automationsOf,
  OPENCODE_CONFIG_DIR,
  opaqueSecret,
  podTemplate,
  renderOpencodeConfig,
} from "../automations/render.js";
import {
  WORKSPACE_NODE,
  WORKSPACE_STORAGE_CLASS,
} from "../workspaces/render.js";
import { AGENT_PLUGIN_JS } from "./plugin.js";

export const TURN_DEADLINE_SECONDS = 900;

/** The agent's PVC and its Secret. */
export const agentObjectName = (agentId: string) => `agt-${agentId}`;
export const turnJobName = (turnId: string) => `turn-${turnId}`;
/** OpenCode takes only ids that start with `ses`; it creates the session on first use. */
export const sessionIdOf = (agentId: string) =>
  `ses_${agentId.replaceAll("-", "")}`;

export type TurnInput = {
  agent: { id: string; name: string; brief: string };
  /** Not archived. */
  routines: { id: string; name: string; state: string }[];
  turnId: string;
  message: string;
  /** The bare model id. */
  model: string;
};

// An annotation, not a Secret key: envFrom would turn a Secret key into an env var.
const AGENT_PLUGIN_KEY = "open-cowork.dev/agent-plugin-js";
const STATE_DIR = "/state";

const agentLabels = (agentId: string) => ({
  "app.kubernetes.io/managed-by": "open-cowork",
  "open-cowork.dev/agent-id": agentId,
});

const metadataOf = (agentId: string, config: Config) => ({
  name: agentObjectName(agentId),
  namespace: automationsOf(config).namespace,
  labels: agentLabels(agentId),
});

export function systemPromptOf(i: Pick<TurnInput, "agent" | "routines">) {
  return `You are "${i.agent.name}", a personal agent that works for one person through this standing chat. Reply in the first person, in one or two plain sentences, with no headings, tables or ids.

Your job, in the person's words:
${i.agent.brief}

${i.routines.length === 0 ? "You have no routines yet." : `Your routines: ${JSON.stringify(i.routines)}`}

You cannot change yourself directly. To change what you do, call one of these tools. Each one sends a request that the person approves or denies in this chat, so say it was sent for approval and never that it is done:
- agent_propose_routine {name, instructions, schedule}: add a routine that runs on a schedule in the cloud. Its instructions are the whole task and must be complete on their own.
- agent_pause_routine {routineId}: pause one of the routines listed above.
- agent_set_brief {brief}: replace the description of your job above.
- agent_remember {note}: add one short fact or preference, at most 2,000 characters, to your memory notes. Use it when the person asks you to remember something.
A schedule is exactly one of {"kind":"daily","timezone":"America/New_York","hour":9,"minute":0}, {"kind":"weekly","timezone":"America/New_York","daysOfWeek":[1,2,3,4,5],"hour":9,"minute":0} (0 is Sunday) or {"kind":"interval","timezone":"America/New_York","everyHours":1,"daysOfWeek":[1,2,3,4,5],"startHour":9,"endHour":18}, with the person's own IANA time zone. Ask for the time zone if you do not know it.
When the person describes a job you have no routine for, propose one without asking first: choose a sensible schedule and say it in words.`;
}

export function renderAgentClaim(agentId: string, config: Config): object {
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: metadataOf(agentId, config),
    spec: {
      storageClassName: WORKSPACE_STORAGE_CLASS,
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: "1Gi" } },
    },
  };
}

export function renderTurnSecret(
  i: TurnInput,
  config: Config,
  modelKey: string,
  mcpToken: string,
  blocks: string[] = [],
): V1Secret {
  return opaqueSecret(metadataOf(i.agent.id, config), {
    OPENCODE_CONFIG_CONTENT: renderOpencodeConfig({ model: i.model }, config, {
      plugins: [{ package: `${OPENCODE_CONFIG_DIR}/agent` }],
      agent: { personal: { mode: "primary", prompt: systemPromptOf(i) } },
      agentId: i.agent.id,
      blocks,
    }),
    OCW_PROMPT: i.message,
    OCW_TITLE: i.agent.name,
    TOKEN: modelKey,
    COWORK_MCP_TOKEN: mcpToken,
  });
}

/** C1's run pod, continuing the agent's one session from the database on its own claim. */
export function renderTurnJob(
  i: Pick<TurnInput, "agent" | "turnId">,
  config: Config,
): V1Job {
  const id = i.agent.id;
  // No owner or automation-id label, so C1's Job lists never see a turn.
  const labels = { ...agentLabels(id), "open-cowork.dev/turn-id": i.turnId };
  const template = podTemplate(labels, agentObjectName(id), config);
  const pod = template.spec;
  const c = pod?.containers[0];
  const configVolume = pod?.volumes?.find((v) => v.name === "opencode-config");
  if (
    pod === undefined ||
    c === undefined ||
    configVolume?.downwardAPI === undefined
  )
    throw new Error("the pod template changed shape");
  template.metadata = {
    ...template.metadata,
    annotations: {
      ...template.metadata?.annotations,
      [AGENT_PLUGIN_KEY]: AGENT_PLUGIN_JS,
    },
  };
  c.args = [
    "run",
    "--standalone",
    "--agent",
    "personal",
    "--session",
    sessionIdOf(id),
    // Names the session, which also skips OpenCode's title request. One arg, so a name starting with "-" stays a value.
    "--title=$(OCW_TITLE)",
    "--format",
    "json",
    "--",
    "$(OCW_PROMPT)",
  ];
  c.env = [
    ...(c.env ?? []),
    { name: "OPENCODE_DB", value: `${STATE_DIR}/opencode.db` },
  ];
  c.volumeMounts = [
    ...(c.volumeMounts ?? []),
    { name: "state", mountPath: STATE_DIR },
  ];
  pod.volumes = [
    ...(pod.volumes ?? []),
    {
      name: "state",
      persistentVolumeClaim: { claimName: agentObjectName(id) },
    },
  ];
  configVolume.downwardAPI.items = [
    ...(configVolume.downwardAPI.items ?? []),
    {
      path: "agent/server.js",
      fieldRef: { fieldPath: `metadata.annotations['${AGENT_PLUGIN_KEY}']` },
    },
  ];
  // local-path-workspaces provisions only on the workspace node.
  pod.nodeSelector = WORKSPACE_NODE;
  // As the workspace pods: chown /state once, not on every turn.
  pod.securityContext = {
    ...pod.securityContext,
    fsGroupChangePolicy: "OnRootMismatch",
  };
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: turnJobName(i.turnId),
      namespace: automationsOf(config).namespace,
      labels,
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: TURN_DEADLINE_SECONDS,
      // A backstop for a Job whose row is gone: the reader deletes the Job once it has the result.
      ttlSecondsAfterFinished: 86400,
      template,
    },
  };
}
