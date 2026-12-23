import type { Config } from "@open-cowork/core";
import { testAutomationsConfig, testConfig } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { AGENT_SKILLS_PLUGIN_JS } from "../agents/skills-plugin.js";
import { AGENT_TAG_PLUGIN_JS } from "../agents/tag-plugin.js";
import { WEBSEARCH_PLUGIN_JS } from "../websearch/plugin.js";
import {
  cronJobHash,
  objectName,
  renderCronJob,
  renderOpencodeConfig,
  renderSecret,
  secretInputsHash,
} from "./render.js";
import type { AutomationRow } from "./schema.js";

const ID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const IMAGE = testAutomationsConfig.image;
const config: Config = { ...testConfig, automations: testAutomationsConfig };

const row = (over: Partial<AutomationRow> = {}): AutomationRow => ({
  id: ID,
  user_id: "user-1",
  name: "daily-digest",
  cron: "0 9 * * *",
  tz: "America/New_York",
  prompt: "prompt text",
  model: "claude-sonnet-5-5",
  enabled: true,
  active_deadline_seconds: 1800,
  status: "ok",
  mcp_token_id: "11111111-2222-4333-8444-555555555555",
  agent_id: null,
  ...over,
});

const decoded = (s: ReturnType<typeof renderSecret>) =>
  Object.fromEntries(
    Object.entries(s.data ?? {}).map(([k, v]) => [
      k,
      Buffer.from(v, "base64").toString(),
    ]),
  );

const podOf = (a: AutomationRow) =>
  renderCronJob(a, config).spec?.jobTemplate.spec?.template.spec;

test("cronjob is hardened and forbids overlap", () => {
  const cj = renderCronJob(row(), config);
  expect(cj).toMatchObject({ apiVersion: "batch/v1", kind: "CronJob" });
  expect(cj.metadata).toMatchObject({
    name: objectName(row()),
    namespace: "automations",
  });
  expect(cj.spec?.concurrencyPolicy).toBe("Forbid");
  expect(cj.spec?.schedule).toBe("0 9 * * *");
  expect(cj.spec).toMatchObject({
    timeZone: "America/New_York",
    startingDeadlineSeconds: 300,
    successfulJobsHistoryLimit: 3,
    failedJobsHistoryLimit: 3,
  });
  const pod = podOf(row());
  expect(pod?.runtimeClassName).toBe("gvisor");
  expect(pod?.restartPolicy).toBe("Never");
  expect(pod?.automountServiceAccountToken).toBe(false);
  expect(pod?.enableServiceLinks).toBe(false);
  expect(pod?.securityContext).toMatchObject({
    runAsNonRoot: true,
    runAsUser: 1000,
    runAsGroup: 1000,
    fsGroup: 1000,
    seccompProfile: { type: "RuntimeDefault" },
  });
  const c = pod?.containers[0];
  expect(c?.name).toBe("opencode");
  expect(c?.image).toBe(IMAGE);
  expect(c?.resources?.requests).toEqual({ cpu: "250m", memory: "640Mi" });
  // A read-only root needs these: HOME is /data.
  expect(c?.volumeMounts).toEqual([
    { name: "data", mountPath: "/data" },
    { name: "work", mountPath: "/work" },
    { name: "tmp", mountPath: "/tmp" },
    { name: "config", mountPath: "/data/.config" },
    {
      name: "opencode-config",
      mountPath: "/data/.config/opencode",
      readOnly: true,
    },
  ]);
  expect(c?.securityContext).toMatchObject({
    readOnlyRootFilesystem: true,
    allowPrivilegeEscalation: false,
    capabilities: { drop: ["ALL"] },
  });
  expect(c?.workingDir).toBe("/work");
  expect(c?.args).toEqual(["run", "--print-logs", "--", "$(OCW_PROMPT)"]);
  expect(c?.env).toEqual([
    { name: "HOME", value: "/data" },
    { name: "OPENCODE_DISABLE_MODELS_FETCH", value: "1" },
    { name: "OPENCODE_DISABLE_AUTOUPDATE", value: "1" },
    { name: "OPENCODE_DISABLE_PROJECT_CONFIG", value: "1" },
    { name: "OPENCODE_LOG_LEVEL", value: "WARN" },
    { name: "OPENCODE_DISABLE_FILEWATCHER", value: "1" },
  ]);
  expect(c?.envFrom).toEqual([{ secretRef: { name: objectName(row()) } }]);
  expect(pod?.volumes).toEqual([
    { name: "data", emptyDir: { sizeLimit: "2Gi" } },
    { name: "work", emptyDir: { sizeLimit: "1Gi" } },
    { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
    { name: "config", emptyDir: { sizeLimit: "256Mi" } },
    {
      name: "opencode-config",
      downwardAPI: {
        items: [
          {
            path: ".gitignore",
            fieldRef: {
              fieldPath:
                "metadata.annotations['open-cowork.dev/opencode-gitignore']",
            },
          },
          {
            path: "websearch/server.js",
            fieldRef: {
              fieldPath:
                "metadata.annotations['open-cowork.dev/websearch-server-js']",
            },
          },
          {
            path: "tag/server.js",
            fieldRef: {
              fieldPath:
                "metadata.annotations['open-cowork.dev/agent-tag-server-js']",
            },
          },
          {
            path: "skills/server.js",
            fieldRef: {
              fieldPath:
                "metadata.annotations['open-cowork.dev/agent-skills-server-js']",
            },
          },
        ],
      },
    },
  ]);
  const job = cj.spec?.jobTemplate.spec;
  expect(job?.backoffLimit).toBe(0);
  expect(job?.activeDeadlineSeconds).toBe(1800);
  expect(job?.ttlSecondsAfterFinished).toBeUndefined();
});

test("render puts automation-id on jobTemplate metadata", () => {
  const cj = renderCronJob(row(), config);
  for (const labels of [
    cj.metadata?.labels,
    cj.spec?.jobTemplate.metadata?.labels,
    cj.spec?.jobTemplate.spec?.template.metadata?.labels,
    renderSecret(row(), config, "k", "t").metadata?.labels,
  ]) {
    expect(labels?.["open-cowork.dev/automation-id"]).toBe(ID);
    expect(labels?.["app.kubernetes.io/managed-by"]).toBe("open-cowork");
    expect(labels?.["open-cowork.dev/owner"]).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(labels)).not.toContain("user-1");
  }
});

test("the pod template carries the .gitignore text for the read-only OpenCode config folder", () => {
  const tpl = renderCronJob(row(), config).spec?.jobTemplate.spec?.template;
  expect(
    tpl?.metadata?.annotations?.["open-cowork.dev/opencode-gitignore"],
  ).toBe(
    "node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore\n",
  );
});

test("the pod template carries the web search plugin", () => {
  const tpl = renderCronJob(row(), config).spec?.jobTemplate.spec?.template;
  expect(
    tpl?.metadata?.annotations?.["open-cowork.dev/websearch-server-js"],
  ).toBe(WEBSEARCH_PLUGIN_JS);
});

test("config searches the web through the cowork plugin with the env token", () => {
  const c = JSON.parse(renderOpencodeConfig(row(), config));
  expect(c.plugins).toEqual([
    {
      package: "/data/.config/opencode/websearch",
      options: {
        mcpUrl: "https://cowork.test:10444/mcp/agent/connections/tools",
        token: { env: "COWORK_MCP_TOKEN" },
        tools: ["firecrawl_firecrawl_search", "exa_web_search_exa"],
      },
    },
    "-opencode.tool.cross-session",
  ]);
  expect(c.websearch).toEqual({ provider: "cowork" });
});

const AGENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TAG = {
  package: "/data/.config/opencode/tag",
  options: { agentId: AGENT },
};
const pluginsOf = (a: AutomationRow) =>
  JSON.parse(
    decoded(renderSecret(a, config, "k", "t")).OPENCODE_CONFIG_CONTENT ?? "",
  ).plugins;

test("agent_routine_config_loads_agent_tag_plugin", () => {
  expect(pluginsOf(row({ agent_id: AGENT }))).toContainEqual(TAG);
});

test("plain_automation_has_no_tag", () => {
  const plugins: { package: string }[] = pluginsOf(row());
  expect(plugins.map((p) => p.package)).not.toContain(TAG.package);
});

test("automation_config_removes_cross_session_tools", () => {
  expect(pluginsOf(row())).toContain("-opencode.tool.cross-session");
  expect(pluginsOf(row({ agent_id: AGENT }))).toContain(
    "-opencode.tool.cross-session",
  );
});

test("nothing_changes_while_every_skill_is_on", () => {
  const a = row({ agent_id: AGENT });
  expect(renderSecret(a, config, "k", "t", [], [])).toEqual(
    renderSecret(a, config, "k", "t"),
  );
  expect(secretInputsHash(a, config, "k", [], [])).toBe(
    secretInputsHash(a, config, "k"),
  );
  expect(JSON.stringify(pluginsOf(a))).not.toContain("opencode/skills");
});

test("a_routine_loads_the_skills_plugin_with_the_skills_that_are_off", () => {
  const a = row({ agent_id: AGENT });
  const { OPENCODE_CONFIG_CONTENT } = decoded(
    renderSecret(a, config, "k", "t", [], ["beta"]),
  );
  expect(JSON.parse(OPENCODE_CONFIG_CONTENT ?? "").plugins).toContainEqual({
    package: "/data/.config/opencode/skills",
    options: { off: ["beta"] },
  });
  expect(secretInputsHash(a, config, "k", [], ["beta"])).not.toBe(
    secretInputsHash(a, config, "k"),
  );
});

test.each([
  ["tag/server.js", AGENT_TAG_PLUGIN_JS],
  ["skills/server.js", AGENT_SKILLS_PLUGIN_JS],
])("pod_mounts_%s", (path, js) => {
  const tpl = renderCronJob(row(), config).spec?.jobTemplate.spec?.template;
  const item = tpl?.spec?.volumes
    ?.find((v) => v.name === "opencode-config")
    ?.downwardAPI?.items?.find((i) => i.path === path);
  const key = item?.fieldRef?.fieldPath.match(/\['(.+)'\]/)?.[1] ?? "";
  expect(tpl?.metadata?.annotations?.[key]).toBe(js);
});

type Hook = (evt: { headers: Record<string, string> }) => void;
async function setupTag(options: object) {
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(AGENT_TAG_PLUGIN_JS).toString("base64")}`
  );
  const hooks: [string, Hook, unknown][] = [];
  await mod.default.setup({
    options,
    session: {
      hook: async (n: string, cb: Hook, o: unknown) => hooks.push([n, cb, o]),
    },
  });
  return hooks;
}

test("tag_plugin_replaces_user_agent_on_ocw_llms", async () => {
  expect(await setupTag({})).toEqual([]);
  const [[name, cb, opts] = []] = await setupTag({ agentId: AGENT });
  expect(name).toBe("model.request");
  expect(opts).toEqual({ providerID: "ocw-llms" });
  const evt = { headers: { "user-agent": "opencode/2.5.1", "X-Other": "1" } };
  (cb as Hook)(evt);
  expect(evt.headers).toEqual({
    "X-Other": "1",
    "User-Agent": `ocw-agent/${AGENT}`,
  });
});

// The namespace quota counts both: a container missing either is refused (FailedCreate on the Job only).
test("every container sets a memory request and limit", () => {
  const pod = podOf(row());
  const all = [...(pod?.containers ?? []), ...(pod?.initContainers ?? [])];
  expect(all.length).toBeGreaterThan(0);
  for (const c of all) {
    expect(c.resources?.requests?.memory).toBe("640Mi");
    expect(c.resources?.limits?.memory).toBe("1Gi");
  }
});

test("no secret material in the CronJob", () => {
  expect(JSON.stringify(renderCronJob(row(), config))).not.toMatch(
    /ocw_k_|ocw_m_|prompt text/,
  );
});

test("config reads the key and token from env, on the gateway routes, offering only ocw-llms", () => {
  const c = JSON.parse(renderOpencodeConfig(row(), config));
  // testConfig.publicUrl is https://cowork.test
  expect(c.provider["ocw-llms"].options).toEqual({
    baseURL: "https://cowork.test:10444/llm/v1",
    apiKey: "{env:TOKEN}",
  });
  expect(c.provider["ocw-llms"].models).toEqual({ "claude-sonnet-5-5": {} });
  expect(c.mcp.tools).toMatchObject({
    url: "https://cowork.test:10444/mcp/agent/connections/tools",
    headers: { Authorization: "Bearer {env:COWORK_MCP_TOKEN}" },
  });
  expect(c.enabled_providers).toEqual(["ocw-llms"]);
  expect(c.model).toBe("ocw-llms/claude-sonnet-5-5");
  expect(c.permission).toEqual({ external_directory: "allow" });
  expect(c).toMatchObject({
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
  });
});

test("secret carries the owner's key and the automation token; the config holds neither", () => {
  const data = decoded(renderSecret(row(), config, "ocw_k_A", "ocw_m_B"));
  expect(data).toMatchObject({
    TOKEN: "ocw_k_A",
    COWORK_MCP_TOKEN: "ocw_m_B",
    OCW_PROMPT: "prompt text",
  });
  expect(data.OPENCODE_CONFIG_CONTENT).toBe(
    renderOpencodeConfig(row(), config),
  );
  expect(data.OPENCODE_CONFIG_CONTENT).not.toMatch(/ocw_k_|ocw_m_/);
});

test("secret has apiVersion and kind", () => {
  expect(renderSecret(row(), config, "k", "t")).toMatchObject({
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: { name: objectName(row()), namespace: "automations" },
  });
});

test("disabled or non-ok automations render suspend: true", () => {
  expect(renderCronJob(row(), config).spec?.suspend).toBe(false);
  expect(renderCronJob(row({ enabled: false }), config).spec?.suspend).toBe(
    true,
  );
  for (const status of [
    "suspended_no_key",
    "suspended_access",
    "invalid_model",
  ] as const)
    expect(renderCronJob(row({ status }), config).spec?.suspend).toBe(true);
});

test("objectName stays within 52 chars", () => {
  const name = objectName(row({ name: "a".repeat(38) }));
  expect(name).toBe(`auto-0f1e2d3c-${"a".repeat(38)}`);
  expect(name.length).toBe(52);
});

test("a schedule-only change moves cronJobHash, not secretInputsHash", () => {
  const b = row({ cron: "0 10 * * *" });
  expect(cronJobHash(b, config)).not.toBe(cronJobHash(row(), config));
  expect(secretInputsHash(b, config, "k")).toBe(
    secretInputsHash(row(), config, "k"),
  );
});

test("a render change moves cronJobHash", () => {
  const other: Config = {
    ...config,
    automations: { ...testAutomationsConfig, image: `${IMAGE.slice(0, -1)}1` },
  };
  expect(cronJobHash(row(), other)).not.toBe(cronJobHash(row(), config));
  expect(cronJobHash(row({ active_deadline_seconds: 600 }), config)).not.toBe(
    cronJobHash(row(), config),
  );
});

test("a publicUrl change moves secretInputsHash, not cronJobHash", () => {
  const other = { ...config, publicUrl: "https://cowork.other" };
  expect(secretInputsHash(row(), other, "k")).not.toBe(
    secretInputsHash(row(), config, "k"),
  );
  expect(cronJobHash(row(), other)).toBe(cronJobHash(row(), config));
});

test("secretInputsHash moves with the key and the token id, and holds no plaintext key", () => {
  const base = secretInputsHash(row(), config, "ocw_k_A");
  expect(base).toMatch(/^[0-9a-f]{64}$/);
  expect(secretInputsHash(row(), config, "ocw_k_B")).not.toBe(base);
  expect(
    secretInputsHash(
      row({ mcp_token_id: "99999999-2222-4333-8444-555555555555" }),
      config,
      "ocw_k_A",
    ),
  ).not.toBe(base);
  expect(
    secretInputsHash(row({ prompt: "other" }), config, "ocw_k_A"),
  ).not.toBe(base);
  expect(
    secretInputsHash(row({ model: "other-model" }), config, "ocw_k_A"),
  ).not.toBe(base);
});

test("rendering without automations configured throws", () => {
  expect(() => renderCronJob(row(), testConfig)).toThrow(/not configured/);
  expect(() => renderSecret(row(), testConfig, "k", "t")).toThrow(
    /not configured/,
  );
});

test("the CronJob and config renders are pinned", () => {
  expect(cronJobHash(row(), config)).toBe(
    "e4b0f8b38fd82610cfea671f988612eedc6189c478efb6dcba27c1d1d66721db",
  );
  expect(renderOpencodeConfig(row(), config)).toBe(
    '{"$schema":"https://opencode.ai/config.json","autoupdate":false,"share":"disabled","model":"ocw-llms/claude-sonnet-5-5","provider":{"ocw-llms":{"name":"Open CoWork","models":{"claude-sonnet-5-5":{}},"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"https://cowork.test:10444/llm/v1","apiKey":"{env:TOKEN}"}}},"enabled_providers":["ocw-llms"],"mcp":{"tools":{"type":"remote","enabled":true,"url":"https://cowork.test:10444/mcp/agent/connections/tools","headers":{"Authorization":"Bearer {env:COWORK_MCP_TOKEN}"},"oauth":false}},"plugins":[{"package":"/data/.config/opencode/websearch","options":{"mcpUrl":"https://cowork.test:10444/mcp/agent/connections/tools","token":{"env":"COWORK_MCP_TOKEN"},"tools":["firecrawl_firecrawl_search","exa_web_search_exa"]}},"-opencode.tool.cross-session"],"websearch":{"provider":"cowork"},"permission":{"external_directory":"allow"}}',
  );
});
