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
  #runs = 0;

  async applySecret(s: V1Secret) {
    this.ops.push(`applySecret ${nameOf(s)}`);
    this.secrets.set(nameOf(s), structuredClone(s));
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
    return [...this.cronJobs.values()]
      .filter(
        (c) =>
          c.metadata?.labels?.["app.kubernetes.io/managed-by"] ===
          "open-cowork",
      )
      .map(nameOf);
  }

  async createJob(j: V1Job) {
    this.ops.push(`createJob ${nameOf(j)}`);
    this.jobs.set(nameOf(j), structuredClone(j));
    return structuredClone(j);
  }

  async listJobs(automationId: string) {
    return structuredClone(
      [...this.jobs.values()].filter((j) => idOf(j) === automationId),
    );
  }

  async listOwnerJobs(userId: string) {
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
    this.jobs.delete(name);
  }

  async readLog(jobName: string, maxBytes: number) {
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

  async listTurnJobs() {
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
