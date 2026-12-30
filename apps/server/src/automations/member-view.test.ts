import type { V1Job, V1JobCondition } from "@kubernetes/client-node";
import { accepts } from "@open-cowork/contract";
import { expect, test } from "vitest";
import { IN_CLOUD } from "../testing/automation-row.js";
import {
  detailOf,
  jobsByAutomation,
  latestJob,
  type MemberRow,
  revisionDigest,
  runOf,
} from "./member-view.js";

const ID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const NOW = Date.parse("2026-12-15T12:00:00Z");
const T = (iso: string) => new Date(iso);

const row = (over: Partial<MemberRow> = {}): MemberRow => ({
  id: ID,
  user_id: "user-1",
  org_id: "org-1",
  name: "daily-digest",
  title: "Daily digest",
  cron: "0 9 * * *",
  tz: "UTC",
  prompt: "Summarise my inbox",
  model: "m1",
  enabled: true,
  active_deadline_seconds: 900,
  status: "ok",
  status_reason: null,
  mcp_token_id: null,
  rendered_hash: "h",
  archived_at: null,
  created_at: T("2026-12-01T00:00:00Z"),
  updated_at: T("2026-12-02T00:00:00Z"),
  agent_id: null,
  ...IN_CLOUD,
  ...over,
});

const final = (type: string, reason?: string): V1JobCondition => ({
  type,
  status: "True",
  reason,
  lastTransitionTime: T("2026-12-15T09:10:00Z"),
});

const job = (
  name: string,
  o: {
    start?: string;
    created?: string;
    conditions?: V1JobCondition[];
    deleted?: string;
    manual?: boolean;
    automationId?: string;
  } = {},
): V1Job => ({
  metadata: {
    name,
    creationTimestamp: T(o.created ?? "2026-12-15T09:00:00Z"),
    deletionTimestamp: o.deleted ? T(o.deleted) : undefined,
    labels: { "open-cowork.dev/automation-id": o.automationId ?? ID },
    annotations: o.manual
      ? { "cronjob.kubernetes.io/instantiate": "manual" }
      : {},
  },
  spec: { activeDeadlineSeconds: 900, template: {} },
  status: {
    startTime: o.start === undefined ? undefined : T(o.start),
    conditions: o.conditions,
  },
});

const detail = (r: MemberRow, jobs: V1Job[] = []) => {
  const d = detailOf(r, jobs, NOW);
  if (d === null) throw new Error("detail is null");
  expect(accepts.automationDetail(d)).toBe(true);
  return d;
};

test("an_active_row_maps_to_a_valid_detail", () => {
  const d = detail(row());
  expect(d.automation.state).toBe("active");
  expect(d.automation.name).toBe("Daily digest");
  expect(d.automation.needsAttentionReason).toBeNull();
  expect(d.revision.schedule).toEqual({
    kind: "daily",
    timezone: "UTC",
    hour: 9,
    minute: 0,
  });
  expect(d.revision.model).toEqual({
    providerId: "lpr_ocw_llms",
    modelId: "m1",
    variant: null,
  });
  expect(d.revision.maximumRuntimeMs).toBe(900_000);
  expect(d.revision.version).toBe(1);
  expect(d.automation.currentRevisionId).toBe(d.revision.id);
  expect(d.automation.nextDueAt).toBe(Date.parse("2026-12-16T09:00:00Z"));
  expect(d.latestRun).toBeNull();
});

test("an_agent_routine_carries_its_agent_id", () => {
  const agentId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  expect(detail(row({ agent_id: agentId })).automation.agentId).toBe(agentId);
  expect(detail(row()).automation.agentId).toBeNull();
});

test("title_falls_back_to_the_slug", () => {
  expect(detail(row({ title: null })).automation.name).toBe("daily-digest");
});

test("a_disabled_row_is_inactive_with_no_next_run", () => {
  const d = detail(row({ enabled: false }));
  expect(d.automation.state).toBe("inactive");
  expect(d.automation.nextDueAt).toBeNull();
});

test("an_archived_row_is_archived_with_no_next_run", () => {
  const at = T("2026-12-10T00:00:00Z");
  for (const over of [
    { enabled: true },
    { enabled: false },
    { status: "invalid_model" as const },
  ]) {
    const d = detail(row({ archived_at: at, ...over }));
    expect(d.automation.state).toBe("archived");
    expect(d.automation.archivedAt).toBe(at.getTime());
    expect(d.automation.nextDueAt).toBeNull();
  }
});

test("each_status_maps_to_needs_attention", () => {
  for (const [status, code] of [
    ["invalid_model", "model_access_lost"],
    ["suspended_access", "owner_membership_lost"],
    ["suspended_no_key", "execution_runtime_unavailable"],
  ] as const) {
    const d = detail(row({ status }));
    expect(d.automation.state).toBe("needs_attention");
    expect(d.automation.needsAttentionReason?.code).toBe(code);
    expect(d.automation.needsAttentionReason?.occurredAt).toBe(
      row().updated_at.getTime(),
    );
    expect(d.automation.nextDueAt).toBeNull();
  }
});

test("the_revision_id_changes_only_with_content", () => {
  const base = detail(row()).revision;
  expect(base.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(base.digest).toBe(revisionDigest(row()));
  for (const over of [{ enabled: false }, { title: "Renamed" }])
    expect(detail(row(over)).revision.id).toBe(base.id);
  for (const over of [
    { prompt: "Other" },
    { cron: "0 10 * * *" },
    { tz: "Europe/London" },
    { model: "m2" },
    { active_deadline_seconds: 1200 },
  ]) {
    const r = detail(row(over)).revision;
    expect(r.id).not.toBe(base.id);
    expect(r.version).toBe(1);
  }
});

test("a_two_hour_deadline_shows_as_sixty_minutes", () => {
  expect(
    detail(row({ active_deadline_seconds: 7200 })).revision.maximumRuntimeMs,
  ).toBe(3_600_000);
});

test("a_row_the_client_cannot_express_is_null", () => {
  expect(detailOf(row({ cron: "*/30 9-17 * * 1-5" }), [], NOW)).toBeNull();
  expect(detailOf(row({ prompt: "   " }), [], NOW)).toBeNull();
});

test("runs_map_by_job_state", () => {
  const run = (j: V1Job) => {
    const r = runOf(row(), j);
    expect(accepts.automationRun({ run: r })).toBe(true);
    return r;
  };
  const start = "2026-12-15T09:00:05Z";

  const ok = run(job("j1", { start, conditions: [final("Complete")] }));
  expect(ok).toMatchObject({ status: "succeeded", error: null });
  expect(ok.finishedAt).toBe(Date.parse("2026-12-15T09:10:00Z"));

  const failed = run(
    job("j2", { start, conditions: [final("Failed", "BackoffLimitExceeded")] }),
  );
  expect(failed.status).toBe("failed");
  expect(failed.error?.code).toBe("execution_failed");
  expect(typeof failed.finishedAt).toBe("number");

  const late = run(
    job("j3", { start, conditions: [final("Failed", "DeadlineExceeded")] }),
  );
  expect(late.status).toBe("failed");
  expect(late.error).toEqual({
    code: "execution_timed_out",
    message: "The run passed its time limit of 15 minutes.",
    retryable: false,
  });
  const shortJob = job("j3b", {
    start,
    conditions: [final("Failed", "DeadlineExceeded")],
  });
  shortJob.spec = {
    ...shortJob.spec,
    activeDeadlineSeconds: 60,
  } as typeof shortJob.spec;
  expect(run(shortJob).error?.message).toBe(
    "The run passed its time limit of 1 minute.",
  );

  const running = run(job("j4", { start }));
  expect(running).toMatchObject({ status: "running", finishedAt: null });
  expect(running.attemptCount).toBe(1);

  const queued = run(job("j5"));
  expect(queued).toMatchObject({
    status: "running",
    attemptCount: 0,
    startedAt: null,
  });

  const deleted = "2026-12-15T09:05:00Z";
  const cancelled = run(job("j6", { start, deleted }));
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.error?.code).toBe("cancelled");
  expect(cancelled.finishedAt).toBe(Date.parse(deleted));
  const pruned = run(
    job("j6b", {
      start,
      deleted,
      conditions: [final("Failed", "BackoffLimitExceeded")],
    }),
  );
  expect(pruned.status).toBe("failed");
  expect(pruned.finishedAt).not.toBe(Date.parse(deleted));

  expect(run(job("j7", { manual: true })).trigger).toBe("manual");
  expect(queued.trigger).toBe("scheduled");
  expect(queued).toMatchObject({
    id: "j5",
    idempotencyKey: "j5",
    automationId: ID,
    revisionId: detail(row()).revision.id,
    modelId: "m1",
  });
});

test("latest_run_is_the_newest_job", () => {
  const a = job("a", { start: "2026-12-15T08:00:00Z" });
  const b = job("b", { start: "2026-12-15T10:00:00Z" });
  const c = job("c", { created: "2026-12-15T09:00:00Z" });
  expect(latestJob([a, b, c])?.metadata?.name).toBe("b");
  const d = job("d", { created: "2026-12-15T11:00:00Z" });
  expect(latestJob([a, b, c, d])?.metadata?.name).toBe("d");
  expect(latestJob([])).toBeUndefined();

  const det = detail(row(), [a, b, c]);
  expect(det.latestRun?.id).toBe("b");
  expect(det.automation.latestRunAt).toBe(Date.parse("2026-12-15T10:00:00Z"));
});

test("jobs_group_by_automation_label", () => {
  const m = jobsByAutomation([
    job("a"),
    job("b", { automationId: "other" }),
    job("c"),
  ]);
  expect(m.get(ID)?.map((j) => j.metadata?.name)).toEqual(["a", "c"]);
  expect(m.get("other")?.map((j) => j.metadata?.name)).toEqual(["b"]);
});

// The editor re-seeds when the id changes, so a release must not change it for a row nobody edited.
test("a_cloud_rows_digest_is_what_it_was_before_desktop_rows", () => {
  expect(revisionDigest(row())).toBe(
    "866d3d5eee5e300477c49134de72ee80da0ea2be66d0c83e18e9eb2de24a5cb1",
  );
  const desktop = { execution_target: "desktop", runner_ref: "r" } as const;
  const digests = [
    row(),
    row(desktop),
    row({ ...desktop, workspace_id: "ws_1" }),
    row({ ...desktop, model_variant: "high" }),
  ].map(revisionDigest);
  expect(new Set(digests).size).toBe(4);
});
