import { createHash } from "node:crypto";
import type { V1CronJob, V1Secret } from "@kubernetes/client-node";
import { type Config, renderRemoteConfig } from "@open-cowork/core";
import { MCP_TOOLS_URL } from "../mcp/tokens.js";
import {
  OCW_LLM_PUBLIC_PATH,
  OCW_PROVIDER_ID,
  workloadOrigin,
} from "../models/offered.js";
import type { AutomationRow } from "./schema.js";

/** The run container; the log read names it. */
export const CONTAINER = "opencode";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** 52 chars at most (38-char name), so a manual Job's suffix keeps Job names within 63. */
export const objectName = (a: AutomationRow) =>
  `auto-${a.id.slice(0, 8)}-${a.name}`;

function automationsOf(config: Config) {
  if (config.automations === undefined)
    throw new Error("automations are not configured");
  return config.automations;
}

const labelsOf = (a: AutomationRow) => ({
  "app.kubernetes.io/managed-by": "open-cowork",
  "open-cowork.dev/automation-id": a.id,
  "open-cowork.dev/owner": sha256(a.user_id).slice(0, 16),
});

const metadataOf = (a: AutomationRow, config: Config) => ({
  name: objectName(a),
  namespace: automationsOf(config).namespace,
  labels: labelsOf(a),
});

/** The OpenCode config for one run. It holds no secret: the key and token come from the pod env. */
export function renderOpencodeConfig(a: AutomationRow, config: Config): string {
  const origin = workloadOrigin(config.publicUrl);
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    model: `${OCW_PROVIDER_ID}/${a.model}`,
    // The admin's published desktop config stays out of automations.
    ...renderRemoteConfig({
      baseURL: new URL(OCW_LLM_PUBLIC_PATH, origin).href,
      models: [a.model],
      published: null,
      tools: { url: MCP_TOOLS_URL(origin), token: "{env:COWORK_MCP_TOKEN}" },
    }),
    // `run` rejects every ask, and reading /data or /tmp from /work asks.
    permission: { external_directory: "allow" },
  });
}

export function renderSecret(
  a: AutomationRow,
  config: Config,
  modelKey: string,
  mcpToken: string,
): V1Secret {
  const values: Record<string, string> = {
    OPENCODE_CONFIG_CONTENT: renderOpencodeConfig(a, config),
    OCW_PROMPT: a.prompt,
    TOKEN: modelKey,
    COWORK_MCP_TOKEN: mcpToken,
  };
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: metadataOf(a, config),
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
          template: {
            metadata: { labels },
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
                  args: [
                    "run",
                    "--print-logs",
                    "--log-level",
                    "WARN",
                    "--",
                    "$(OCW_PROMPT)",
                  ],
                  env: [
                    { name: "HOME", value: "/data" },
                    { name: "OPENCODE_DISABLE_MODELS_FETCH", value: "1" },
                    { name: "OPENCODE_DISABLE_AUTOUPDATE", value: "1" },
                    // A file the run writes under /work never becomes config.
                    { name: "OPENCODE_DISABLE_PROJECT_CONFIG", value: "1" },
                  ],
                  // OPENCODE_CONFIG_CONTENT, OCW_PROMPT, TOKEN and COWORK_MCP_TOKEN.
                  envFrom: [{ secretRef: { name: objectName(a) } }],
                  securityContext: {
                    readOnlyRootFilesystem: true,
                    allowPrivilegeEscalation: false,
                    capabilities: { drop: ["ALL"] },
                  },
                  // gVisor adds 32Mi per pod, so every container sets a memory limit.
                  resources: {
                    requests: { cpu: "250m", memory: "512Mi" },
                    limits: { memory: "1Gi" },
                  },
                  volumeMounts: [
                    { name: "data", mountPath: "/data" },
                    { name: "work", mountPath: "/work" },
                    { name: "tmp", mountPath: "/tmp" },
                  ],
                },
              ],
              volumes: [
                // Each run installs about 191 MB of npm packages under HOME.
                { name: "data", emptyDir: { sizeLimit: "2Gi" } },
                { name: "work", emptyDir: { sizeLimit: "1Gi" } },
                { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
              ],
            },
          },
        },
      },
    },
  };
}

// shortcut: JSON.stringify, not sorted keys; the render builds keys in a fixed order, so only a code change reorders them, and that costs one re-apply.
const hashOf = (v: unknown) => sha256(JSON.stringify(v));

/** Covers every CronJob render input, and any change to the render itself. */
export const cronJobHash = (a: AutomationRow, config: Config) =>
  hashOf(renderCronJob(a, config));

/** The Secret render with the key replaced by its hash and the token by its id: no plaintext, every input. */
export const secretInputsHash = (
  a: AutomationRow,
  config: Config,
  modelKey: string,
) =>
  hashOf(
    renderSecret(
      a,
      config,
      `sha256:${sha256(modelKey)}`,
      `id:${a.mcp_token_id}`,
    ),
  );
