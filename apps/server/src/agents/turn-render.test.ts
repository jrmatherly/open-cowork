import type { Config } from "@open-cowork/core";
import { testAutomationsConfig, testConfig } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { renderCronJob } from "../automations/render.js";
import type { AutomationRow } from "../automations/schema.js";
import {
  WORKSPACE_NODE,
  WORKSPACE_STORAGE_CLASS,
} from "../workspaces/render.js";
import { AGENT_PLUGIN_JS, AGENT_TOOLS } from "./plugin.js";
import {
  agentObjectName,
  renderAgentClaim,
  renderTurnJob,
  renderTurnSecret,
  sessionIdOf,
  systemPromptOf,
  type TurnInput,
  turnJobName,
} from "./turn-render.js";

const config: Config = { ...testConfig, automations: testAutomationsConfig };
const AGENT = "0f1e2d3c-4b5a-4968-8776-655443322110";
const TURN = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const input = (over: Partial<TurnInput> = {}): TurnInput => ({
  agent: { id: AGENT, name: "Inbox helper", brief: "Keep my inbox tidy." },
  routines: [],
  turnId: TURN,
  message: "hello there",
  model: "m1",
  ...over,
});

const job = () => renderTurnJob(input(), config);
const podOf = () => job().spec?.template.spec;

const decoded = (s: ReturnType<typeof renderTurnSecret>) =>
  Object.fromEntries(
    Object.entries(s.data ?? {}).map(([k, v]) => [
      k,
      Buffer.from(v, "base64").toString(),
    ]),
  );

test("the_job_is_c1s_pod_with_the_turn_changes", () => {
  const j = job();
  const pod = podOf();
  const c = pod?.containers[0];
  expect(j.metadata?.name).toBe(`turn-${TURN}`);
  expect(j.metadata?.namespace).toBe(testAutomationsConfig.namespace);
  expect(pod?.runtimeClassName).toBe("gvisor");
  expect(c?.image).toBe(testAutomationsConfig.image);
  expect(c?.resources).toEqual({
    requests: { cpu: "250m", memory: "640Mi" },
    limits: { memory: "1Gi" },
  });
  expect(c?.securityContext?.readOnlyRootFilesystem).toBe(true);
  expect(c?.envFrom?.[0]?.secretRef?.name).toBe(`agt-${AGENT}`);
  expect(c?.args).toEqual([
    "run",
    "--standalone",
    "--agent",
    "personal",
    "--session",
    sessionIdOf(AGENT),
    "--title=$(OCW_TITLE)",
    "--format",
    "json",
    "--",
    "$(OCW_PROMPT)",
  ]);
  expect(c?.args).not.toContain("--print-logs");
  expect(c?.env).toContainEqual({
    name: "OPENCODE_DB",
    value: "/state/opencode.db",
  });
  expect(pod?.volumes).toContainEqual({
    name: "state",
    persistentVolumeClaim: { claimName: `agt-${AGENT}` },
  });
  expect(c?.volumeMounts).toContainEqual({
    name: "state",
    mountPath: "/state",
  });
  expect(pod?.nodeSelector).toEqual({
    "open-cowork.dev/workspace-node": "true",
  });
  expect(j.spec).toMatchObject({
    activeDeadlineSeconds: 900,
    backoffLimit: 0,
    ttlSecondsAfterFinished: 86400,
  });
  expect(pod?.initContainers).toBeUndefined();
});

test("the_turn_pod_is_pinned_to_the_workspace_node", () => {
  expect(podOf()?.nodeSelector).toEqual(WORKSPACE_NODE);
  expect(podOf()?.securityContext?.fsGroupChangePolicy).toBe("OnRootMismatch");
  expect(WORKSPACE_NODE).toEqual({ "open-cowork.dev/workspace-node": "true" });
  expect(
    (renderAgentClaim(AGENT, config) as { spec: { storageClassName: string } })
      .spec.storageClassName,
  ).toBe(WORKSPACE_STORAGE_CLASS);
  const row: AutomationRow = {
    id: AGENT,
    user_id: "user-1",
    name: "daily-digest",
    cron: "0 9 * * *",
    tz: "UTC",
    prompt: "p",
    model: "m1",
    enabled: true,
    active_deadline_seconds: 1800,
    status: "ok",
    mcp_token_id: null,
    agent_id: null,
  };
  expect(
    renderCronJob(row, config).spec?.jobTemplate.spec?.template.spec
      ?.nodeSelector,
  ).toBeUndefined();
});

test("a_turn_job_has_no_c1_labels", () => {
  for (const labels of [
    job().metadata?.labels,
    job().spec?.template.metadata?.labels,
  ]) {
    expect(labels).toEqual({
      "app.kubernetes.io/managed-by": "open-cowork",
      "open-cowork.dev/agent-id": AGENT,
      "open-cowork.dev/turn-id": TURN,
    });
  }
});

test("the_plugin_is_mounted_beside_web_search", () => {
  const paths = podOf()
    ?.volumes?.find((v) => v.name === "opencode-config")
    ?.downwardAPI?.items?.map((i) => i.path);
  expect(paths).toContain("websearch/server.js");
  expect(paths).toContain("agent/server.js");
  expect(
    job().spec?.template.metadata?.annotations?.[
      "open-cowork.dev/agent-plugin-js"
    ],
  ).toBe(AGENT_PLUGIN_JS);
});

test("the_config_names_the_agent_and_both_plugins", () => {
  const text = decoded(
    renderTurnSecret(input(), config, "ocw_k_SECRETKEY", "ocw_m_SECRETTOKEN"),
  ).OPENCODE_CONFIG_CONTENT as string;
  expect(text).not.toContain("SECRETKEY");
  expect(text).not.toContain("SECRETTOKEN");
  const c = JSON.parse(text);
  expect(c.model).toBe("ocw-llms/m1");
  expect(c.plugins).toHaveLength(4);
  expect(c.plugins[1].package).toMatch(/\/opencode\/agent$/);
  expect(c.plugins).toContain("-opencode.tool.cross-session");
  expect(c.agent.personal.mode).toBe("primary");
  const prompt: string = c.agent.personal.prompt;
  expect(prompt).toContain("Keep my inbox tidy.");
  expect(prompt).toContain('"Inbox helper"');
  for (const t of AGENT_TOOLS) expect(prompt).toContain(t);
});

test("turn_config_loads_agent_tag_plugin", () => {
  const c = JSON.parse(
    decoded(renderTurnSecret(input(), config, "k", "t"))
      .OPENCODE_CONFIG_CONTENT as string,
  );
  expect(c.plugins).toContainEqual({
    package: "/data/.config/opencode/tag",
    options: { agentId: AGENT },
  });
  expect(
    podOf()
      ?.volumes?.find((v) => v.name === "opencode-config")
      ?.downwardAPI?.items?.map((i) => i.path),
  ).toContain("tag/server.js");
});

test("turn_config_denies_blocked_tools", () => {
  const permission = (blocks?: string[]) =>
    JSON.parse(
      decoded(renderTurnSecret(input(), config, "k", "t", blocks))
        .OPENCODE_CONFIG_CONTENT as string,
    ).permission;
  expect(permission()).toEqual({ external_directory: "allow" });
  // OpenCode names an MCP tool `<server>_<tool>`, with characters outside [A-Za-z0-9_-] as `_`.
  expect(
    permission(["block-backend:git.hub", "context7_query-docs", "x_a.b"]),
  ).toEqual({
    external_directory: "allow",
    "tools_git_hub_*": "deny",
    "tools_context7_query-docs": "deny",
    tools_x_a_b: "deny",
  });
});

test("the_secret_carries_the_message_and_title", () => {
  const s = renderTurnSecret(input(), config, "key-1", "token-1");
  expect(s.metadata?.name).toBe(`agt-${AGENT}`);
  expect(s.metadata?.labels).toEqual({
    "app.kubernetes.io/managed-by": "open-cowork",
    "open-cowork.dev/agent-id": AGENT,
  });
  const d = decoded(s);
  expect(d.OCW_PROMPT).toBe("hello there");
  expect(d.OCW_TITLE).toBe("Inbox helper");
  expect(d.TOKEN).toBe("key-1");
  expect(d.COWORK_MCP_TOKEN).toBe("token-1");
});

test("the_prompt_lists_routines_or_says_there_are_none", () => {
  expect(systemPromptOf(input())).toContain("You have no routines yet.");
  const routines = [{ id: "r1", name: "Morning digest", state: "enabled" }];
  const p = systemPromptOf(input({ routines }));
  expect(p).not.toContain("You have no routines yet.");
  expect(p).toContain(`Your routines: ${JSON.stringify(routines)}`);
  expect(p.startsWith('You are "Inbox helper", a personal agent')).toBe(true);
});

test("names_fit_kubernetes", () => {
  expect(agentObjectName(AGENT)).toMatch(/^[a-z0-9-]{1,63}$/);
  expect(turnJobName(TURN)).toMatch(/^[a-z0-9-]{1,63}$/);
  expect(sessionIdOf(AGENT)).toMatch(/^ses_[0-9a-f]{32}$/);
});

test("the_claim_is_one_gibibyte_on_the_workspace_class", () => {
  expect(renderAgentClaim(AGENT, config)).toEqual({
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: {
      name: `agt-${AGENT}`,
      namespace: testAutomationsConfig.namespace,
      labels: {
        "app.kubernetes.io/managed-by": "open-cowork",
        "open-cowork.dev/agent-id": AGENT,
      },
    },
    spec: {
      storageClassName: "local-path-workspaces",
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: "1Gi" } },
    },
  });
});

test("the_plugin_text_is_plain_js", () => {
  for (const s of [
    "propose_routine",
    "pause_routine",
    "set_brief",
    "codemode: false",
    'namespace: "agent"',
  ])
    expect(AGENT_PLUGIN_JS).toContain(s);
  for (const s of ["fetch(", "http", "require(", "import ", "${"])
    expect(AGENT_PLUGIN_JS).not.toContain(s);
});
