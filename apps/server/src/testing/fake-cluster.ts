// Vitest-free, like testing/models.ts.
import { randomUUID } from "node:crypto";
import type { V1CronJob, V1Job, V1Secret } from "@kubernetes/client-node";
import {
  type AutomationCluster,
  ClaimQuotaExceeded,
  tailBytes,
} from "../automations/k8s.js";
import { ownerLabel } from "../automations/render.js";

const nameOf = (o: { metadata?: { name?: string } }) => o.metadata?.name ?? "";
const idOf = (o: { metadata?: { labels?: Record<string, string> } }) =>
  o.metadata?.labels?.["open-cowork.dev/automation-id"];

/** The automations namespace in memory. `ops` records each write in order, as `<op> <name>`. */
export class FakeAutomationCluster implements AutomationCluster {
  secrets = new Map<string, V1Secret>();
  cronJobs = new Map<string, V1CronJob>();
  jobs = new Map<string, V1Job>();
  /** Log text by Job name. */
  logs = new Map<string, string>();
  claims = new Map<string, object>();
  /** When set, creating a new claim past this many rejects with `ClaimQuotaExceeded`. */
  claimQuota?: number;
  ops: string[] = [];
  /** How many read calls (gets, lists, logs) reached the cluster. */
  reads = 0;
  /** Runs inside `createJob` before the Job is stored or recorded. */
  beforeCreateJob?: () => Promise<void>;
  #runs = 0;

  async applySecret(s: V1Secret) {
    this.ops.push(`applySecret ${nameOf(s)}`);
    this.secrets.set(nameOf(s), structuredClone(s));
    this.#collect();
  }

  /** The garbage collector: a Secret goes once the Job that owns it is gone, or going. */
  #collect() {
    const live = new Set(
      [...this.jobs.values()]
        .filter((j) => j.metadata?.deletionTimestamp === undefined)
        .map((j) => j.metadata?.uid),
    );
    for (const [n, s] of this.secrets)
      if (s.metadata?.ownerReferences?.some((o) => !live.has(o.uid)))
        this.secrets.delete(n);
  }

  /** Keeps the uid across re-applies, as the API server does. */
  async applyCronJob(c: V1CronJob) {
    this.ops.push(`applyCronJob ${nameOf(c)}`);
    const uid = this.cronJobs.get(nameOf(c))?.metadata?.uid ?? randomUUID();
    const stored = structuredClone(c);
    stored.metadata = { ...stored.metadata, uid };
    this.cronJobs.set(nameOf(c), stored);
  }

  async getCronJob(name: string) {
    this.reads++;
    return structuredClone(this.cronJobs.get(name)) ?? null;
  }

  /** Jobs go only when the CronJob owns them, as the garbage collector decides. */
  async deleteAll(name: string) {
    this.ops.push(`deleteAll ${name}`);
    const uid = this.cronJobs.get(name)?.metadata?.uid;
    this.cronJobs.delete(name);
    this.secrets.delete(name);
    for (const [n, j] of this.jobs)
      if (uid && j.metadata?.ownerReferences?.some((o) => o.uid === uid))
        this.jobs.delete(n);
  }

  async listManagedCronJobs() {
    this.reads++;
    return [...this.cronJobs.values()]
      .filter(
        (c) =>
          c.metadata?.labels?.["app.kubernetes.io/managed-by"] ===
          "open-cowork",
      )
      .map(nameOf);
  }

  async createJob(j: V1Job) {
    await this.beforeCreateJob?.();
    this.ops.push(`createJob ${nameOf(j)}`);
    const stored = structuredClone(j);
    stored.metadata = { ...stored.metadata, uid: randomUUID() };
    this.jobs.set(nameOf(j), stored);
    return structuredClone(stored);
  }

  async getJob(name: string) {
    this.reads++;
    return structuredClone(this.jobs.get(name)) ?? null;
  }

  async listJobs(automationId: string) {
    this.reads++;
    return structuredClone(
      [...this.jobs.values()].filter((j) => idOf(j) === automationId),
    );
  }

  async listOwnerJobs(userId: string) {
    this.reads++;
    const owner = ownerLabel(userId);
    return structuredClone(
      [...this.jobs.values()].filter(
        (j) => j.metadata?.labels?.["open-cowork.dev/owner"] === owner,
      ),
    );
  }

  async deleteJob(
    name: string,
    propagationPolicy: "Background" | "Foreground" = "Background",
  ) {
    this.ops.push(`deleteJob ${name} ${propagationPolicy}`);
    const j = this.jobs.get(name);
    // A turn Job deleted Foreground stays listed, terminating, until `reap`: its pod may still run.
    if (
      propagationPolicy === "Foreground" &&
      j?.metadata?.labels?.["open-cowork.dev/turn-id"] !== undefined
    )
      j.metadata.deletionTimestamp = new Date();
    else this.jobs.delete(name);
    this.#collect();
  }

  /** The garbage collector finishing a Foreground delete: the pod is gone, and so is the Job. */
  reap(name: string) {
    this.jobs.delete(name);
  }

  async readLog(jobName: string, maxBytes: number) {
    this.reads++;
    return tailBytes(this.logs.get(jobName) ?? "", maxBytes);
  }

  async createClaim(claim: object) {
    const name = nameOf(claim);
    this.ops.push(`createClaim ${name}`);
    if (this.claims.has(name)) return;
    if (this.claimQuota !== undefined && this.claims.size >= this.claimQuota)
      throw new ClaimQuotaExceeded();
    this.claims.set(name, structuredClone(claim));
  }

  async deleteClaim(name: string) {
    this.ops.push(`deleteClaim ${name}`);
    this.claims.delete(name);
  }

  async deleteSecret(name: string) {
    this.ops.push(`deleteSecret ${name}`);
    this.secrets.delete(name);
  }

  async listManagedJobs() {
    this.reads++;
    return structuredClone(
      [...this.jobs.values()].filter(
        (j) =>
          j.metadata?.labels?.["app.kubernetes.io/managed-by"] ===
          "open-cowork",
      ),
    );
  }

  async listTurnJobs() {
    this.reads++;
    return structuredClone(
      [...this.jobs.values()].filter(
        (j) => j.metadata?.labels?.["open-cowork.dev/turn-id"] !== undefined,
      ),
    );
  }

  /** What the CronJob controller does on a schedule: a Job it owns, with the template's labels and annotations. */
  runScheduled(cronJobName: string): V1Job {
    const cj = this.cronJobs.get(cronJobName);
    if (cj === undefined) throw new Error(`no CronJob ${cronJobName}`);
    const t = cj.spec?.jobTemplate;
    const job: V1Job = {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: {
        name: `${cronJobName}-${++this.#runs}`,
        namespace: cj.metadata?.namespace,
        uid: randomUUID(),
        labels: { ...t?.metadata?.labels },
        annotations: { ...t?.metadata?.annotations },
        ownerReferences: [
          {
            apiVersion: "batch/v1",
            kind: "CronJob",
            name: cronJobName,
            uid: cj.metadata?.uid ?? "",
            controller: true,
          },
        ],
      },
      spec: structuredClone(t?.spec),
    };
    this.jobs.set(nameOf(job), job);
    return job;
  }
}
