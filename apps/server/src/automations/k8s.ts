import {
  ApiException,
  type CoreV1Api,
  type KubeConfig,
  type KubernetesObject,
  type KubernetesObjectApi,
  PatchStrategy,
  type V1CronJob,
  type V1Job,
  type V1Secret,
} from "@kubernetes/client-node";
import { kubeApis } from "../k8s/client.js";
import { type ObjectApi, unless } from "../workspaces/kube.js";
import { CONTAINER, ownerLabel } from "./render.js";

export interface AutomationCluster {
  /** Server-side apply of the whole Secret as `open-cowork`, forced. */
  applySecret(s: V1Secret): Promise<void>;
  applyCronJob(c: V1CronJob): Promise<void>;
  getCronJob(name: string): Promise<V1CronJob | null>;
  /** The CronJob (Foreground, so its Jobs go first) and the Secret; NotFound is fine. */
  deleteAll(name: string): Promise<void>;
  /** Names of every CronJob open-cowork manages in the namespace. */
  listManagedCronJobs(): Promise<string[]>;
  /** The Job as the API server stored it. */
  createJob(j: V1Job): Promise<V1Job>;
  /** The Job by name, or null when it is gone. */
  getJob(name: string): Promise<V1Job | null>;
  listJobs(automationId: string): Promise<V1Job[]>;
  /** Every Job of every automation `userId` owns: one list call. */
  listOwnerJobs(userId: string): Promise<V1Job[]>;
  deleteJob(
    name: string,
    propagationPolicy?: "Background" | "Foreground",
  ): Promise<void>;
  /** The last `maxBytes` of the Job pod's `opencode` log; empty when no container has started. */
  readLog(jobName: string, maxBytes: number): Promise<string>;
  /**
   * Reads first, then creates and tolerates 409: quota admission runs before AlreadyExists.
   * A 403 whose body says "exceeded quota" is thrown as `ClaimQuotaExceeded`; any other error passes through.
   */
  createClaim(claim: object): Promise<void>;
  /** NotFound is fine. Claims are never listed: the Role has no list on them. */
  deleteClaim(name: string): Promise<void>;
  /** NotFound is fine. */
  deleteSecret(name: string): Promise<void>;
  /** Every Job open-cowork manages in the namespace (automation runs and turns): one list call. */
  listManagedJobs(): Promise<V1Job[]>;
  /** Every turn Job in the namespace: one list call. A Job being deleted Foreground stays listed until its pod is gone. */
  listTurnJobs(): Promise<V1Job[]>;
}

/** The storage quota refused a new claim. */
export class ClaimQuotaExceeded extends Error {
  constructor() {
    super("the storage quota refused the claim");
  }
}

export type AutomationObjectApi = ObjectApi & Pick<KubernetesObjectApi, "list">;
export type PodLogApi = Pick<CoreV1Api, "readNamespacedPodLog">;

type Kind = { apiVersion: string; kind: string };

const MANAGER = "open-cowork";
const CRONJOB = { apiVersion: "batch/v1", kind: "CronJob" };
const JOB = { apiVersion: "batch/v1", kind: "Job" };
const SECRET = { apiVersion: "v1", kind: "Secret" };
const CLAIM = { apiVersion: "v1", kind: "PersistentVolumeClaim" };

/** The last `n` bytes of `s`. */
export function tailBytes(s: string, n: number): string {
  const b = Buffer.from(s);
  return b.subarray(Math.max(0, b.length - n)).toString();
}

export class KubeAutomationCluster implements AutomationCluster {
  readonly #api: AutomationObjectApi;
  readonly #core: PodLogApi;
  readonly #ns: string;

  constructor(o: { api: AutomationObjectApi; core: PodLogApi; ns: string }) {
    this.#api = o.api;
    this.#core = o.core;
    this.#ns = o.ns;
  }

  #ref(kind: Kind, name: string) {
    return { ...kind, metadata: { name, namespace: this.#ns } };
  }

  async #apply(obj: object) {
    await this.#api.patch(
      obj as KubernetesObject,
      undefined,
      undefined,
      MANAGER,
      true,
      PatchStrategy.ServerSideApply,
    );
  }

  async #list<T extends KubernetesObject>(
    kind: Kind,
    labelSelector: string,
  ): Promise<T[]> {
    const r = await this.#api.list<T>(
      kind.apiVersion,
      kind.kind,
      this.#ns,
      undefined,
      undefined,
      undefined,
      undefined,
      labelSelector,
    );
    return r.items;
  }

  #delete(kind: Kind, name: string, propagationPolicy?: string) {
    return unless(
      404,
      this.#api.delete(
        this.#ref(kind, name),
        undefined,
        undefined,
        undefined,
        undefined,
        propagationPolicy,
      ),
    );
  }

  applySecret(s: V1Secret) {
    return this.#apply(s);
  }

  applyCronJob(c: V1CronJob) {
    return this.#apply(c);
  }

  getCronJob(name: string) {
    return unless(404, this.#api.read<V1CronJob>(this.#ref(CRONJOB, name)));
  }

  async deleteAll(name: string) {
    await this.#delete(CRONJOB, name, "Foreground");
    await this.#delete(SECRET, name);
  }

  async listManagedCronJobs() {
    const items = await this.#list<V1CronJob>(
      CRONJOB,
      `app.kubernetes.io/managed-by=${MANAGER}`,
    );
    return items.flatMap((c) => c.metadata?.name ?? []);
  }

  async createJob(j: V1Job) {
    return (await this.#api.create(j as KubernetesObject)) as V1Job;
  }

  getJob(name: string) {
    return unless(404, this.#api.read<V1Job>(this.#ref(JOB, name)));
  }

  listJobs(automationId: string) {
    return this.#list<V1Job>(
      JOB,
      `open-cowork.dev/automation-id=${automationId}`,
    );
  }

  listOwnerJobs(userId: string) {
    return this.#list<V1Job>(
      JOB,
      `open-cowork.dev/owner=${ownerLabel(userId)}`,
    );
  }

  /** batch/v1 orphans a Job's pods by default; Foreground (a cancel) keeps the Job listed until its pod is gone. */
  async deleteJob(
    name: string,
    propagationPolicy: "Background" | "Foreground" = "Background",
  ) {
    await this.#delete(JOB, name, propagationPolicy);
  }

  async readLog(jobName: string, maxBytes: number) {
    const pods = await this.#list(
      { apiVersion: "v1", kind: "Pod" },
      `batch.kubernetes.io/job-name=${jobName}`,
    );
    // The list is by name; an evicted pod's replacement is the newest.
    const name = pods
      .map((p) => p.metadata)
      .sort(
        (a, b) =>
          new Date(a?.creationTimestamp ?? 0).getTime() -
          new Date(b?.creationTimestamp ?? 0).getTime(),
      )
      .at(-1)?.name;
    if (name === undefined) return "";
    // 400 while the container is still waiting to start; 404 if the pod went after the list.
    const log = await unless(
      404,
      unless(
        400,
        this.#core.readNamespacedPodLog({
          name,
          namespace: this.#ns,
          container: CONTAINER,
          // limitBytes keeps the first bytes of this window, so the window stays small enough that it rarely bites.
          tailLines: 500,
          limitBytes: 1 << 20,
        }),
      ),
    );
    return tailBytes(log ?? "", maxBytes);
  }

  async createClaim(claim: object) {
    if (
      (await unless(
        404,
        this.#api.read(claim as Parameters<ObjectApi["read"]>[0]),
      )) !== null
    )
      return;
    try {
      await unless(409, this.#api.create(claim as KubernetesObject));
    } catch (e) {
      if (
        e instanceof ApiException &&
        e.code === 403 &&
        JSON.stringify(e.body).includes("exceeded quota")
      )
        throw new ClaimQuotaExceeded();
      throw e;
    }
  }

  async deleteClaim(name: string) {
    await this.#delete(CLAIM, name);
  }

  async deleteSecret(name: string) {
    await this.#delete(SECRET, name);
  }

  listManagedJobs() {
    return this.#list<V1Job>(JOB, `app.kubernetes.io/managed-by=${MANAGER}`);
  }

  listTurnJobs() {
    return this.#list<V1Job>(JOB, "open-cowork.dev/turn-id");
  }
}

/** The in-cluster client; open-cowork's Role in the automations namespace allows these calls. */
export function kubeAutomationCluster(
  kc: KubeConfig,
  ns: string,
): KubeAutomationCluster {
  const { objects, core } = kubeApis(kc);
  return new KubeAutomationCluster({ api: objects, core, ns });
}
