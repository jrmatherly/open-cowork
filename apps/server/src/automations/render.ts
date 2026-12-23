import { createHash } from "node:crypto";
import type {
  V1CronJob,
  V1PodTemplateSpec,
  V1Secret,
} from "@kubernetes/client-node";
import {
  type Config,
  OCW_TOOLS_MCP_ID,
  renderRemoteConfig,
} from "@open-cowork/core";
import { AGENT_SKILLS_PLUGIN_JS } from "../agents/skills-plugin.js";
import { AGENT_TAG_PLUGIN_JS } from "../agents/tag-plugin.js";
import { BLOCK_BACKEND_SCOPE } from "../mcp/cedar/compile.js";
import { MCP_TOOLS_URL } from "../mcp/tokens.js";
import {
  OCW_LLM_PUBLIC_PATH,
  OCW_PROVIDER_ID,
  workloadOrigin,
} from "../models/offered.js";
import { WEBSEARCH_PLUGIN_JS, websearchConfig } from "../websearch/plugin.js";
import type { AutomationRow } from "./schema.js";

/** The run container; the log read names it. */
export const CONTAINER = "opencode";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** 52 chars at most (38-char name), so a manual Job's suffix keeps Job names within 63. */
export const objectName = (a: AutomationRow) =>
  `auto-${a.id.slice(0, 8)}-${a.name}`;

export function automationsOf(config: Config) {
  if (config.automations === undefined)
    throw new Error("automations are not configured");
  return config.automations;
}

/** The owner label's value: the user id stays out of the cluster. */
export const ownerLabel = (userId: string) => sha256(userId).slice(0, 16);

const labelsOf = (a: AutomationRow) => ({
  "app.kubernetes.io/managed-by": "open-cowork",
  "open-cowork.dev/automation-id": a.id,
  "open-cowork.dev/owner": ownerLabel(a.user_id),
});

const GITIGNORE_KEY = "open-cowork.dev/opencode-gitignore";
const GITIGNORE =
  "node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore\n";

// An annotation, not a Secret key: envFrom would turn a Secret key into an env var.
const WEBSEARCH_KEY = "open-cowork.dev/websearch-server-js";
const AGENT_TAG_KEY = "open-cowork.dev/agent-tag-server-js";
const AGENT_SKILLS_KEY = "open-cowork.dev/agent-skills-server-js";
export const OPENCODE_CONFIG_DIR = "/data/.config/opencode";
// M10: hosted engines can't start or prompt other sessions; only this entry removes OpenCode 2.6's tools.
const NO_CROSS_SESSION = "-opencode.tool.cross-session";

const metadataOf = (a: AutomationRow, config: Config) => ({
  name: objectName(a),
  namespace: automationsOf(config).namespace,
  labels: labelsOf(a),
});

// OpenCode's permission action for an MCP tool: `<server>_<tool>`, other characters as `_` (tool/mcp.ts:26-30 at v2.5.1).
const mcpAction = (tool: string) =>
  `${OCW_TOOLS_MCP_ID}_${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

/** An agent's block scopes as OpenCode denies, so the model never sees those tools. Cedar enforces them. */
const denies = (blocks: string[]) =>
  Object.fromEntries(
    blocks.map((s) => [
      s.startsWith(BLOCK_BACKEND_SCOPE)
        ? `${mcpAction(s.slice(BLOCK_BACKEND_SCOPE.length))}_*`
        : mcpAction(s),
      "deny",
    ]),
  );

/**
 * The OpenCode config for one run. It holds no secret: the key and token come from the pod env.
 * `extra.plugins` are appended to the web-search plugin; `extra.agent` becomes the `agent` key.
 * `extra.agentId` loads the tag plugin, so the agent's model requests are billed to it.
 * `extra.blocks` are the agent's block scopes (`agentBlockScopes`).
 * `extra.skillsOff` loads the skills plugin, which steers the agent away from the skills named.
 * `extra.textOnly` says the model takes no images, so OpenCode sends a line of text for each one in the session.
 * `extra.allow` are the only permission actions the run may use; without it, every tool is on but the blocked ones and
 * OpenCode's cross-session tools.
 */
export function renderOpencodeConfig(
  a: Pick<AutomationRow, "model">,
  config: Config,
  extra: {
    plugins?: object[];
    agent?: Record<string, unknown>;
    agentId?: string;
    blocks?: string[];
    skillsOff?: string[];
    textOnly?: boolean;
    allow?: string[];
  } = {},
): string {
  const origin = workloadOrigin(config.publicUrl);
  const mcpUrl = MCP_TOOLS_URL(origin);
  const websearch = websearchConfig({
    dir: `${OPENCODE_CONFIG_DIR}/websearch`,
    mcpUrl,
    token: { env: "COWORK_MCP_TOKEN" },
  });
  const remote = renderRemoteConfig({
    baseURL: new URL(OCW_LLM_PUBLIC_PATH, origin).href,
    apiKey: "{env:TOKEN}",
    models: [a.model],
    published: null,
    tools: { url: mcpUrl, token: "{env:COWORK_MCP_TOKEN}" },
  });
  if (extra.textOnly) {
    const provider = remote.provider as Record<
      typeof OCW_PROVIDER_ID,
      { models: Record<string, object> }
    >;
    provider[OCW_PROVIDER_ID].models[a.model] = {
      modalities: { input: ["text"], output: ["text"] },
    };
  }
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    model: `${OCW_PROVIDER_ID}/${a.model}`,
    // The admin's published desktop config stays out of automations.
    ...remote,
    // A configured provider never fails over to a built-in one, so no policy is needed here.
    ...websearch,
    plugins: [
      ...websearch.plugins,
      ...(extra.plugins ?? []),
      ...(extra.agentId === undefined
        ? []
        : [
            {
              package: `${OPENCODE_CONFIG_DIR}/tag`,
              options: { agentId: extra.agentId },
            },
          ]),
      ...(extra.skillsOff?.length
        ? [
            {
              package: `${OPENCODE_CONFIG_DIR}/skills`,
              options: { off: extra.skillsOff },
            },
          ]
        : []),
      NO_CROSS_SESSION,
    ],
    // OpenCode takes the last match, so the blocks come last.
    permission: {
      ...(extra.allow === undefined
        ? // `run` rejects every ask, and reading /data or /tmp from /work asks.
          { external_directory: "allow" }
        : {
            "*": "deny",
            ...Object.fromEntries(extra.allow.map((a) => [a, "allow"])),
          }),
      ...denies(extra.blocks ?? []),
    },
    ...(extra.agent && { agent: extra.agent }),
  });
}

export function renderSecret(
  a: AutomationRow,
  config: Config,
  modelKey: string,
  mcpToken: string,
  blocks: string[] = [],
  skillsOff: string[] = [],
): V1Secret {
  return opaqueSecret(metadataOf(a, config), {
    OPENCODE_CONFIG_CONTENT: renderOpencodeConfig(a, config, {
      agentId: a.agent_id ?? undefined,
      blocks,
      skillsOff,
    }),
    OCW_PROMPT: a.prompt,
    TOKEN: modelKey,
    COWORK_MCP_TOKEN: mcpToken,
  });
}

/** A Secret whose `data` is `values`, base64-encoded. */
export function opaqueSecret(
  metadata: V1Secret["metadata"],
  values: Record<string, string | Buffer>,
): V1Secret {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata,
    type: "Opaque",
    data: Object.fromEntries(
      Object.entries(values).map(([k, v]) => [
        k,
        Buffer.from(v).toString("base64"),
      ]),
    ),
  };
}

export function renderCronJob(a: AutomationRow, config: Config): V1CronJob {
  const labels = labelsOf(a);
  return {
    apiVersion: "batch/v1",
    kind: "CronJob",
    metadata: metadataOf(a, config),
    spec: {
      schedule: a.cron,
      timeZone: a.tz,
      suspend: !a.enabled || a.status !== "ok",
      concurrencyPolicy: "Forbid",
      startingDeadlineSeconds: 300,
      successfulJobsHistoryLimit: 3,
      failedJobsHistoryLimit: 3,
      jobTemplate: {
        // The controller copies only these labels onto each Job.
        metadata: { labels },
        spec: {
          backoffLimit: 0,
          activeDeadlineSeconds: a.active_deadline_seconds,
          // No ttlSecondsAfterFinished: it would delete Jobs before history reads them.
          template: podTemplate(labels, objectName(a), config),
        },
      },
    },
  };
}

/** The run pod C1's CronJob template has always used; a turn Job starts from it. */
export function podTemplate(
  labels: Record<string, string>,
  secretName: string,
  config: Config,
): V1PodTemplateSpec {
  return {
    metadata: {
      labels,
      annotations: {
        [GITIGNORE_KEY]: GITIGNORE,
        [WEBSEARCH_KEY]: WEBSEARCH_PLUGIN_JS,
        [AGENT_TAG_KEY]: AGENT_TAG_PLUGIN_JS,
        [AGENT_SKILLS_KEY]: AGENT_SKILLS_PLUGIN_JS,
      },
    },
    spec: {
      runtimeClassName: "gvisor",
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: CONTAINER,
          image: automationsOf(config).image,
          workingDir: "/work",
          // `--` keeps a prompt starting with `-` from being read as a flag.
          args: ["run", "--print-logs", "--", "$(OCW_PROMPT)"],
          env: [
            { name: "HOME", value: "/data" },
            { name: "OPENCODE_DISABLE_MODELS_FETCH", value: "1" },
            { name: "OPENCODE_DISABLE_AUTOUPDATE", value: "1" },
            // A file the run writes under /work never becomes config.
            { name: "OPENCODE_DISABLE_PROJECT_CONFIG", value: "1" },
            // 2.x rejects `--log-level WARN` and 1.x `--log-level warn`; this env works on both.
            { name: "OPENCODE_LOG_LEVEL", value: "WARN" },
            { name: "OPENCODE_DISABLE_FILEWATCHER", value: "1" },
          ],
          // OPENCODE_CONFIG_CONTENT, OCW_PROMPT, TOKEN and COWORK_MCP_TOKEN.
          envFrom: [{ secretRef: { name: secretName } }],
          securityContext: {
            readOnlyRootFilesystem: true,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          // gVisor adds 32Mi per pod, so every container sets a memory limit.
          // OpenCode peaks near 630Mi (gVisor reads ~590Mi); three runs at 640Mi + 32Mi fit the 2Gi quota.
          resources: {
            requests: { cpu: "250m", memory: "640Mi" },
            limits: { memory: "1Gi" },
          },
          volumeMounts: [
            { name: "data", mountPath: "/data" },
            { name: "work", mountPath: "/work" },
            { name: "tmp", mountPath: "/tmp" },
            { name: "config", mountPath: "/data/.config" },
            {
              name: "opencode-config",
              mountPath: OPENCODE_CONFIG_DIR,
              readOnly: true,
            },
          ],
        },
      ],
      volumes: [
        { name: "data", emptyDir: { sizeLimit: "2Gi" } },
        { name: "work", emptyDir: { sizeLimit: "1Gi" } },
        { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
        // Without it the runtime makes /data/.config root-owned for the mount below,
        // and tools a prompt runs could not write ~/.config.
        { name: "config", emptyDir: { sizeLimit: "256Mi" } },
        // OpenCode skips its per-run plugin npm install only when its config
        // folder is unwritable, and crashes unless .gitignore is already there.
        {
          name: "opencode-config",
          downwardAPI: {
            items: [
              {
                path: ".gitignore",
                fieldRef: {
                  fieldPath: `metadata.annotations['${GITIGNORE_KEY}']`,
                },
              },
              {
                path: "websearch/server.js",
                fieldRef: {
                  fieldPath: `metadata.annotations['${WEBSEARCH_KEY}']`,
                },
              },
              {
                path: "tag/server.js",
                fieldRef: {
                  fieldPath: `metadata.annotations['${AGENT_TAG_KEY}']`,
                },
              },
              {
                path: "skills/server.js",
                fieldRef: {
                  fieldPath: `metadata.annotations['${AGENT_SKILLS_KEY}']`,
                },
              },
            ],
          },
        },
      ],
    },
  };
}

// shortcut: JSON.stringify, not sorted keys; the render builds keys in a fixed order, so only a code change reorders them, and that costs one re-apply.
export const hashOf = (v: unknown) => sha256(JSON.stringify(v));

/** Covers every CronJob render input, and any change to the render itself. */
export const cronJobHash = (a: AutomationRow, config: Config) =>
  hashOf(renderCronJob(a, config));

/** The Secret render with the key replaced by its hash and the token by its id: no plaintext, every input. */
export const secretInputsHash = (
  a: AutomationRow,
  config: Config,
  modelKey: string,
  blocks: string[] = [],
  skillsOff: string[] = [],
) =>
  hashOf(
    renderSecret(
      a,
      config,
      `sha256:${sha256(modelKey)}`,
      `id:${a.mcp_token_id}`,
      blocks,
      skillsOff,
    ),
  );
