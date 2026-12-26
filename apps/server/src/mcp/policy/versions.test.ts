import { createHash } from "node:crypto";
import { ApiException } from "@kubernetes/client-node";
import { sql } from "@open-cowork/core";
import { forEachPostgresPair } from "@open-cowork/core/testing";
import { beforeEach, expect, test } from "vitest";
import { lastAuditOf } from "../../testing/identity.js";
import { forEachServerEngine } from "../../testing/kit.js";
import {
  ARTIFACT_READ_ONLY,
  compilePolicy,
  HELPER_BACKEND_ID,
} from "../cedar/compile.js";
import type {
  ClusterBackend,
  PolicyCluster,
  PolicyClusterStatus,
} from "./k8s.js";
import {
  ATLASSIAN_ENRICHED_FORBIDS,
  applyPolicyVersion,
  artifactForbidIsLive,
  createPolicyVersion,
  listPolicyVersions,
  markInterruptedApplies,
  POLICY_APPLY_LOCK,
  sortsBeforeAppBackend,
  startPolicyApply,
  syncMcpBackends,
} from "./versions.js";

type Outcome = "ok" | "stuck" | "invalid";

/** A cluster whose rollout for the n-th apply ends as `script(n)`; `hold` keeps it pending until `release()`. */
function fakeCluster(
  script: (n: number) => Outcome = () => "ok",
  backends: ClusterBackend[] = [],
) {
  const bodies: { policies: string[] }[] = [];
  let held = false;
  let status: PolicyClusterStatus = {
    generation: 0,
    observedGeneration: 0,
    valid: null,
    configHash: null,
    vmcpAuthzConfigHash: null,
    rolloutComplete: true,
  };
  const cluster: PolicyCluster & {
    bodies: typeof bodies;
    hold(): void;
    release(): void;
  } = {
    bodies,
    hold: () => {
      held = true;
    },
    release: () => {
      held = false;
    },
    async apply({ policies }) {
      bodies.push({ policies });
      const n = bodies.length;
      const hash = createHash("sha256")
        .update(policies.join("\n"))
        .digest("hex");
      const outcome = script(n);
      status = {
        generation: n,
        observedGeneration: n,
        valid: outcome !== "invalid",
        ...(outcome === "invalid" && { message: "empty policy list" }),
        configHash: hash,
        vmcpAuthzConfigHash:
          outcome === "ok" ? hash : status.vmcpAuthzConfigHash,
        rolloutComplete: outcome === "ok",
      };
      return { generation: n };
    },
    async readStatus() {
      return held
        ? { ...status, rolloutComplete: false, vmcpAuthzConfigHash: null }
        : status;
    },
    async listBackends() {
      return backends;
    },
  };
  return cluster;
}

const APP_VIEW = { backend: "apps-stub", uri: "ui://apps-stub/view.html" };

test("sorts_before_app_backend_lists_unvetted_earlier_backends", () => {
  const ids = ["zz-late", "apps-stub", "b-later", "0-apps-decoy"];
  expect(sortsBeforeAppBackend(ids, [APP_VIEW])).toEqual(["0-apps-decoy"]);
  expect(sortsBeforeAppBackend(ids, [])).toEqual([]);
  expect(sortsBeforeAppBackend(["0-apps-decoy"], [APP_VIEW])).toEqual([]);
  // Two vetted backends: the later one is the one at risk, and neither is listed.
  expect(
    sortsBeforeAppBackend(ids, [
      APP_VIEW,
      { backend: "zz-late", uri: "ui://zz-late/v.html" },
    ]),
  ).toEqual(["0-apps-decoy", "b-later"]);
  // Our own helper always sorts first, so listing it would warn on every publish.
  expect(
    sortsBeforeAppBackend([HELPER_BACKEND_ID, "apps-stub"], [APP_VIEW]),
  ).toEqual([]);
});

/** What a Kubernetes call rejects with when its client timeout fires. */
const timedOut = () => new DOMException("t", "TimeoutError");

/** Instant polls: each sleep moves the fake clock on, unless `frozen`, which only yields (a held rollout then never times out). */
function fastTime(frozen = false) {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      if (!frozen) t += ms;
      await new Promise((r) => setImmediate(r));
    },
  };
}

forEachServerEngine("mcp policy versions", ({ db }) => {
  const grant = (backend: string, extra: Record<string, unknown> = {}) =>
    db.kysely
      .insertInto("app.mcp_grants")
      .values({
        subject_type: "group",
        subject: "eng",
        backend,
        effect: "permit",
        actions: ["call", "read"],
        created_by: "admin",
        ...extra,
      })
      .execute();
  const backend = (id: string) =>
    db.kysely
      .insertInto("app.mcp_backends")
      .values({ id, kind: "entry", cr_name: id, title: id })
      .execute();
  const row = (version: number) =>
    db.kysely
      .selectFrom("app.mcp_policy_versions")
      .selectAll()
      .where("version", "=", version)
      .executeTakeFirstOrThrow();

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
    await db.kysely.deleteFrom("app.mcp_grants").execute();
    await db.kysely.deleteFrom("app.mcp_backends").execute();
    await backend("context7");
  });

  test("apply_marks_applied_only_after_hash_match_and_rollout", async () => {
    await grant("context7");
    const { version, changed } = await createPolicyVersion(db, "admin");
    expect(changed).toBe(true);
    expect((await row(version)).status).toBe("draft");
    let polls = 0;
    const cluster = fakeCluster();
    const real = cluster.readStatus;
    cluster.readStatus = async () => {
      polls += 1;
      const s = await real();
      return polls < 3 ? { ...s, rolloutComplete: false } : s;
    };
    expect(
      await applyPolicyVersion(db, cluster, version, "admin", fastTime()),
    ).toBe("applied");
    expect(polls).toBe(3);
    const r = await row(version);
    expect(r.status).toBe("applied");
    expect(r.applied_at).not.toBeNull();
    // The seed's 11, the context7 block forbid, the grant.
    expect(cluster.bodies[0]?.policies).toHaveLength(13);
  });

  test("publish_adds_a_block_forbid_per_synced_backend_never_the_helper", async () => {
    await backend("github");
    await backend(HELPER_BACKEND_ID);
    const { version } = await createPolicyVersion(db, "admin");
    const ids = (await row(version)).cedar_text
      .split("\n")
      .map((p) => /^@id\("([^"]+)"\)/.exec(p)?.[1])
      .filter((id) => id?.startsWith("agent-block"));
    expect(ids).toEqual([
      "agent-block-tool",
      "agent-block-backend-context7",
      "agent-block-backend-github",
    ]);
  });

  test("create_policy_version_includes_app_ui_reads", async () => {
    await syncMcpBackends(
      db,
      fakeCluster(undefined, [
        {
          id: "apps-stub",
          kind: "MCPServerEntry",
          crName: "apps-stub",
          title: "Apps",
        },
      ]),
    );
    const { version } = await createPolicyVersion(db, "admin", [APP_VIEW]);
    expect((await row(version)).cedar_text).toContain(
      '@id("app-ui-read-apps-stub")',
    );
    await applyPolicyVersion(db, fakeCluster(), version, "admin", fastTime());
    expect(await createPolicyVersion(db, "admin", [APP_VIEW])).toMatchObject({
      changed: false,
    });
    expect(await createPolicyVersion(db, "admin", [])).toMatchObject({
      changed: true,
    });
  });

  test("apply_rolls_back_when_vmcp_rollout_fails", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    const cluster = fakeCluster((n) => (n === 2 ? "stuck" : "ok"));
    expect(await applyPolicyVersion(db, cluster, v1, "admin", fastTime())).toBe(
      "applied",
    );
    await grant("context7", { subject: "ops" });
    const v2 = (await createPolicyVersion(db, "admin")).version;
    expect(await applyPolicyVersion(db, cluster, v2, "admin", fastTime())).toBe(
      "rolled_back",
    );
    const r2 = await row(v2);
    expect(r2.status).toBe("invalid");
    expect(r2.error).toMatch(/^rollout_timeout:/);
    expect((await row(v1)).status).toBe("applied");
    expect(cluster.bodies).toHaveLength(3);
    expect(cluster.bodies[2]).toEqual(cluster.bodies[0]);
  });

  test("a_failed_version_stays_pending_until_the_old_policy_is_back", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    const cluster = fakeCluster((n) => (n === 2 ? "stuck" : "ok"));
    await applyPolicyVersion(db, cluster, v1, "admin", fastTime());
    // Older than live artifacts, as a rollback to an earlier release's version is.
    const old = await db.kysely
      .insertInto("app.mcp_policy_versions")
      .values({
        cedar_text: compilePolicy([], []).text.replace(
          `${ARTIFACT_READ_ONLY}\n`,
          "",
        ),
        sha256: Buffer.alloc(32),
        status: "pending",
        created_by: "admin",
        created_at: new Date(0),
      })
      .returning("version")
      .executeTakeFirstOrThrow();
    const seen: unknown[] = [];
    const time = fastTime();
    const sleep = async (ms: number) => {
      seen.push([cluster.bodies.length, await artifactForbidIsLive(db)]);
      await time.sleep(ms);
    };
    const real = cluster.apply;
    cluster.apply = async (body) => {
      seen.push([cluster.bodies.length, await artifactForbidIsLive(db)]);
      return real(body);
    };
    expect(
      await applyPolicyVersion(db, cluster, old.version, "admin", {
        ...time,
        sleep,
      }),
    ).toBe("rolled_back");
    // The restore starts while vMCP may still run the old text.
    expect(seen.at(-1)).toEqual([2, false]);
    expect(seen.every((s) => (s as unknown[])[1] === false)).toBe(true);
    expect((await row(old.version)).status).toBe("invalid");
    expect(await artifactForbidIsLive(db)).toBe(true);
  });

  test("apply_rolls_back_on_invalid_condition", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    const cluster = fakeCluster((n) => (n === 2 ? "invalid" : "ok"));
    await applyPolicyVersion(db, cluster, v1, "admin", fastTime());
    await grant("context7", { subject: "ops" });
    const v2 = (await createPolicyVersion(db, "admin")).version;
    expect(await applyPolicyVersion(db, cluster, v2, "admin", fastTime())).toBe(
      "rolled_back",
    );
    const r2 = await row(v2);
    expect(r2.status).toBe("invalid");
    expect(r2.error).toBe("invalid_condition: empty policy list");
  });

  test("apply_marks_unknown_when_rollback_also_times_out", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    const cluster = fakeCluster((n) => (n === 1 ? "ok" : "stuck"));
    await applyPolicyVersion(db, cluster, v1, "admin", fastTime());
    await grant("context7", { subject: "ops" });
    const v2 = (await createPolicyVersion(db, "admin")).version;
    expect(await applyPolicyVersion(db, cluster, v2, "admin", fastTime())).toBe(
      "unknown",
    );
    // vMCP may still run it, so it is not settled as invalid.
    expect(await row(v2)).toMatchObject({
      status: "unknown",
      error: expect.stringMatching(/^rollout_timeout:/),
    });
  });

  test("an_unknown_version_without_the_forbid_stops_live_runs_until_a_confirmed_publish", async () => {
    await grant("context7");
    const cluster = fakeCluster();
    await publish(cluster);
    expect(await artifactForbidIsLive(db)).toBe(true);
    const unknown = async (applied_at: Date | null) =>
      (
        await db.kysely
          .insertInto("app.mcp_policy_versions")
          .values({
            cedar_text: "older",
            sha256: Buffer.alloc(32),
            status: "unknown",
            error: "interrupted",
            created_by: "admin",
            applied_at,
          })
          .returning("version")
          .executeTakeFirstOrThrow()
      ).version;
    const ran = await unknown(new Date(0));
    const never = await unknown(null);
    expect(await artifactForbidIsLive(db)).toBe(false);
    // The grants have not changed, but what vMCP runs is not known, so it applies again.
    expect((await publish(cluster)).status).toBe("applied");
    expect((await row(ran)).status).toBe("superseded");
    // It was never confirmed as applied, so the portal must not offer it for a rollback.
    expect(await row(never)).toMatchObject({
      status: "invalid",
      error: "interrupted",
    });
    expect(await artifactForbidIsLive(db)).toBe(true);
  });

  test("a_confirmed_restore_settles_older_unknown_versions", async () => {
    await grant("context7");
    const cluster = fakeCluster((n) => (n === 2 ? "stuck" : "ok"));
    await publish(cluster);
    await db.kysely
      .insertInto("app.mcp_policy_versions")
      .values({
        cedar_text: "older",
        sha256: Buffer.alloc(32),
        status: "unknown",
        created_by: "admin",
      })
      .execute();
    await grant("context7", { subject: "ops" });
    expect((await publish(cluster)).status).toBe("rolled_back");
    expect(await artifactForbidIsLive(db)).toBe(true);
  });

  test("apply_first_publish_failure_restores_seed", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    const cluster = fakeCluster((n) => (n === 1 ? "stuck" : "ok"));
    expect(await applyPolicyVersion(db, cluster, v1, "admin", fastTime())).toBe(
      "rolled_back",
    );
    expect((await row(v1)).status).toBe("invalid");
    expect(cluster.bodies.at(-1)?.policies).toEqual(
      compilePolicy([], []).policies,
    );
  });

  const publish = async (cluster: PolicyCluster) => {
    const r = await startPolicyApply(
      db,
      cluster,
      { kind: "publish", actorSub: "admin" },
      fastTime(),
    );
    if (!r.started) throw new Error("not started");
    return { version: r.versionId, status: await r.done };
  };

  test("a status read that times out rolls back, even if the next read would pass", async () => {
    await grant("context7");
    const cluster = fakeCluster();
    await publish(cluster);
    const real = cluster.readStatus;
    let failed = false;
    cluster.readStatus = async () => {
      if (failed) return real();
      failed = true;
      throw timedOut();
    };
    await grant("context7", { subject: "ops" });
    const v2 = await publish(cluster);
    expect(v2.status).toBe("rolled_back");
    expect(await row(v2.version)).toMatchObject({
      status: "invalid",
      error: "status_read_failed: TimeoutError",
    });
    expect(cluster.bodies).toHaveLength(3);
    expect(cluster.bodies[2]).toEqual(cluster.bodies[0]);
  });

  test("a 403 on the status read is recorded as HTTP 403", async () => {
    await grant("context7");
    const cluster = fakeCluster();
    await publish(cluster);
    const real = cluster.readStatus;
    let failed = false;
    cluster.readStatus = async () => {
      if (failed) return real();
      failed = true;
      throw new ApiException(
        403,
        "Unsuccessful HTTP Request",
        { message: "secret-body" },
        { authorization: "secret-header" },
      );
    };
    await grant("context7", { subject: "ops" });
    const v2 = await publish(cluster);
    expect(v2.status).toBe("rolled_back");
    expect((await row(v2.version))?.error).toBe("status_read_failed: HTTP 403");
  });

  test("status reads that keep timing out leave the version and the apply unknown", async () => {
    await grant("context7");
    const cluster = fakeCluster();
    await publish(cluster);
    cluster.readStatus = () => Promise.reject(timedOut());
    await grant("context7", { subject: "ops" });
    const v2 = await publish(cluster);
    expect(v2.status).toBe("unknown");
    expect(await row(v2.version)).toMatchObject({
      status: "unknown",
      error: "status_read_failed: TimeoutError",
    });
    expect(cluster.bodies).toHaveLength(3);
  });

  test("an apply that times out is unknown and is not rolled back", async () => {
    await grant("context7");
    const cluster = fakeCluster();
    await publish(cluster);
    let applies = 0;
    cluster.apply = async () => {
      applies += 1;
      throw timedOut();
    };
    await grant("context7", { subject: "ops" });
    const v2 = await publish(cluster);
    expect(v2.status).toBe("unknown");
    expect(await row(v2.version)).toMatchObject({
      status: "unknown",
      error: "apply_failed",
    });
    expect(applies).toBe(1);
  });

  test("apply_refuses_cedar_that_does_not_parse", async () => {
    const bad = await db.kysely
      .insertInto("app.mcp_policy_versions")
      .values({
        cedar_text: "permit(",
        sha256: Buffer.alloc(32),
        status: "draft",
        created_by: "admin",
      })
      .returning("version")
      .executeTakeFirstOrThrow();
    const cluster = fakeCluster();
    expect(
      await applyPolicyVersion(db, cluster, bad.version, "admin", fastTime()),
    ).toBe("invalid");
    expect(cluster.bodies).toHaveLength(0);
  });

  test("publish_skips_when_sha_unchanged", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    await applyPolicyVersion(db, fakeCluster(), v1, "admin", fastTime());
    expect(await createPolicyVersion(db, "admin")).toMatchObject({
      version: v1,
      changed: false,
    });
    const r = await startPolicyApply(
      db,
      fakeCluster(),
      { kind: "publish", actorSub: "admin" },
      fastTime(),
    );
    expect(r).toEqual({
      started: false,
      reason: "unchanged",
      versionId: v1,
      sortsBeforeHelper: [],
      sortsBeforeAppBackend: [],
    });
  });

  test("publish_refuses_grant_for_unknown_backend", async () => {
    await grant("nope");
    await expect(
      startPolicyApply(
        db,
        fakeCluster(),
        { kind: "publish", actorSub: "admin" },
        fastTime(),
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "unknown_backend",
    });
    expect(await listPolicyVersions(db)).toHaveLength(0);
    // The lock was released: the next publish starts.
    await db.kysely.deleteFrom("app.mcp_grants").execute();
    await grant("context7");
    const r = await startPolicyApply(
      db,
      fakeCluster(),
      { kind: "publish", actorSub: "admin" },
      fastTime(),
    );
    expect(r.started).toBe(true);
    if (r.started) expect(await r.done).toBe("applied");
  });

  test("apply_warns_but_proceeds_when_a_backend_sorts_before_the_helper", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    const listed = (id: string): ClusterBackend => ({
      id,
      kind: "MCPServerEntry",
      crName: id,
      title: id,
    });
    const early = fakeCluster(undefined, [
      listed(HELPER_BACKEND_ID),
      listed("0-a"),
      listed("context7"),
    ]);
    const r = await startPolicyApply(
      db,
      early,
      { kind: "rollback", version: v1, actorSub: "admin" },
      fastTime(),
    );
    expect(r.sortsBeforeHelper).toEqual(["0-a"]);
    expect(r.started).toBe(true);
    if (r.started) expect(await r.done).toBe("applied");
    expect((await row(v1)).status).toBe("applied");
    // The helper itself and letter-first names are fine.
    const fine = await startPolicyApply(
      db,
      fakeCluster(undefined, [listed(HELPER_BACKEND_ID), listed("context7")]),
      { kind: "rollback", version: v1, actorSub: "admin" },
      fastTime(),
    );
    expect(fine.sortsBeforeHelper).toEqual([]);
    expect(fine.started).toBe(true);
    if (fine.started) expect(await fine.done).toBe("applied");
  });

  test("apply_proceeds_when_the_backend_list_cannot_be_read", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    const cluster = fakeCluster();
    cluster.listBackends = () => Promise.reject(new Error("forbidden"));
    const r = await startPolicyApply(
      db,
      cluster,
      { kind: "rollback", version: v1, actorSub: "admin" },
      fastTime(),
    );
    expect(r.sortsBeforeHelper).toBeNull();
    expect(r.sortsBeforeAppBackend).toEqual([]);
    expect(r.started).toBe(true);
    if (r.started) expect(await r.done).toBe("applied");
    expect((await row(v1)).status).toBe("applied");
    const vetted = await startPolicyApply(
      db,
      cluster,
      { kind: "publish", actorSub: "admin", appResources: [APP_VIEW] },
      fastTime(),
    );
    expect(vetted.sortsBeforeAppBackend).toBeNull();
    if (vetted.started) await vetted.done;
  });

  test("start_publish_marks_pending_then_resolves_done", async () => {
    await grant("context7");
    const cluster = fakeCluster();
    const r = await startPolicyApply(
      db,
      cluster,
      { kind: "publish", actorSub: "admin" },
      fastTime(),
    );
    if (!r.started) throw new Error("not started");
    expect(await r.done).toBe("applied");
    expect((await row(r.versionId)).status).toBe("applied");
    expect((await lastAuditOf(db, "mcp.policy.applied"))?.targetId).toBe(
      String(r.versionId),
    );
  });

  test("rollback_applies_an_older_version", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    const cluster = fakeCluster();
    await applyPolicyVersion(db, cluster, v1, "admin", fastTime());
    await grant("context7", { subject: "ops" });
    const v2 = (await createPolicyVersion(db, "admin")).version;
    await applyPolicyVersion(db, cluster, v2, "admin", fastTime());
    expect((await row(v1)).status).toBe("superseded");
    const r = await startPolicyApply(
      db,
      cluster,
      { kind: "rollback", version: v1, actorSub: "admin" },
      fastTime(),
    );
    if (!r.started) throw new Error("not started");
    expect(await r.done).toBe("applied");
    expect((await row(v1)).status).toBe("applied");
    expect((await row(v2)).status).toBe("rolled_back");
  });

  test("startup_marks_interrupted_pending_unknown", async () => {
    const v = await db.kysely
      .insertInto("app.mcp_policy_versions")
      .values({
        cedar_text: compilePolicy([], []).text,
        sha256: Buffer.alloc(32),
        status: "pending",
        created_by: "admin",
      })
      .returning("version")
      .executeTakeFirstOrThrow();
    expect(await markInterruptedApplies(db)).toBe(1);
    const r = await row(v.version);
    expect(r.status).toBe("unknown");
    expect(r.error).toBe("interrupted");
  });

  test("list_versions_newest_first", async () => {
    await grant("context7");
    const v1 = (await createPolicyVersion(db, "admin")).version;
    await grant("context7", { subject: "ops" });
    const v2 = (await createPolicyVersion(db, "admin")).version;
    const list = await listPolicyVersions(db);
    expect(list.map((v) => v.version)).toEqual([v2, v1]);
    expect(list[0]).toMatchObject({
      status: "draft",
      error: null,
      createdBy: "admin",
      appliedAt: null,
    });
    expect(list[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(list[0]?.cedarText).toContain("grant-");
  });

  test("sync_backends_upserts_ids_and_titles_from_group_status", async () => {
    const cluster = fakeCluster(undefined, [
      {
        id: "deepwiki",
        kind: "MCPServerEntry",
        crName: "deepwiki",
        title: "DeepWiki",
      },
      {
        id: "yardstick",
        kind: "MCPServer",
        crName: "yardstick",
        title: "yardstick",
      },
      { id: "rp", kind: "MCPRemoteProxy", crName: "rp", title: "Proxy" },
    ]);
    expect(await syncMcpBackends(db, cluster)).toBe(3);
    const rows = await db.kysely
      .selectFrom("app.mcp_backends")
      .select(["id", "kind", "title"])
      .orderBy("id")
      .execute();
    // context7 is gone from the group, so its row goes too (a grant on it then fails unknown_backend).
    expect(rows).toEqual([
      { id: "deepwiki", kind: "entry", title: "DeepWiki" },
      { id: "rp", kind: "remote", title: "Proxy" },
      { id: "yardstick", kind: "server", title: "yardstick" },
    ]);
  });

  test("sync_skips_openwork_helper", async () => {
    await backend("0-openwork-helper");
    const cluster = fakeCluster(undefined, [
      {
        id: "0-openwork-helper",
        kind: "MCPServerEntry",
        crName: "0-openwork-helper",
        title: "0-openwork-helper",
      },
    ]);
    await syncMcpBackends(db, cluster);
    const ids = (
      await db.kysely.selectFrom("app.mcp_backends").select("id").execute()
    ).map((r) => r.id);
    expect(ids).not.toContain("0-openwork-helper");
    await grant("0-openwork-helper");
    await expect(createPolicyVersion(db, "admin")).rejects.toMatchObject({
      status: 400,
      code: "unknown_backend",
    });
  });

  test("sync_seeds_atlassian_enriched_forbids_once", async () => {
    const forbids = () =>
      db.kysely
        .selectFrom("app.mcp_grants")
        .selectAll()
        .where("backend", "=", "atlassian")
        .where("effect", "=", "forbid")
        .execute();
    await syncMcpBackends(db, fakeCluster(undefined, []));
    expect(await forbids()).toHaveLength(0);
    const atl = fakeCluster(undefined, [
      {
        id: "atlassian",
        kind: "MCPServerEntry",
        crName: "atlassian",
        title: "Atlassian",
      },
    ]);
    await syncMcpBackends(db, atl);
    const rows = await forbids();
    expect(rows.map((r) => r.tool).sort()).toEqual(
      ATLASSIAN_ENRICHED_FORBIDS.map((g) => g.tool).sort(),
    );
    expect(
      rows.every((r) => r.created_by === "system" && r.subject_type === "all"),
    ).toBe(true);
    expect((await lastAuditOf(db, "mcp.grant.added"))?.actorKind).toBe(
      "system",
    );
    await syncMcpBackends(db, atl);
    expect(await forbids()).toHaveLength(4);
  });
});

// One connection with re-entrant locks on PGlite proves nothing here.
forEachPostgresPair("mcp policy versions on PostgreSQL", ({ a, b }) => {
  const seed = async (...subjects: string[]) => {
    await a.kysely
      .insertInto("app.mcp_backends")
      .values({ id: "context7", kind: "entry", cr_name: "c", title: "c" })
      .execute();
    for (const subject of subjects) await grant(subject);
  };
  const grant = (subject: string) =>
    a.kysely
      .insertInto("app.mcp_grants")
      .values({
        subject_type: "group",
        subject,
        backend: "context7",
        effect: "permit",
        actions: ["call"],
        created_by: "admin",
      })
      .execute();

  test("concurrent_publish_is_409", async () => {
    await seed("eng");
    const held = fakeCluster();
    held.hold();
    const first = await startPolicyApply(
      a,
      held,
      { kind: "publish", actorSub: "admin" },
      fastTime(true),
    );
    expect(first.started).toBe(true);
    expect(
      await startPolicyApply(
        b,
        fakeCluster(),
        { kind: "publish", actorSub: "admin" },
        fastTime(),
      ),
    ).toEqual({
      started: false,
      reason: "publish_in_progress",
      sortsBeforeHelper: [],
      sortsBeforeAppBackend: [],
    });
    held.release();
    if (first.started) expect(await first.done).toBe("applied");
    await grant("ops");
    const third = await startPolicyApply(
      b,
      fakeCluster(),
      { kind: "publish", actorSub: "admin" },
      fastTime(),
    );
    expect(third.started).toBe(true);
    if (third.started) await third.done;
  }, 30_000);

  test("the_apply_lock_is_free_when_done_resolves", async () => {
    await seed("eng");
    const first = await startPolicyApply(
      a,
      fakeCluster(),
      { kind: "publish", actorSub: "admin" },
      fastTime(),
    );
    if (!first.started) throw new Error("not started");
    expect(await first.done).toBe("applied");
    const held = await sql<{ n: number }>`
      select count(*)::int as n from pg_locks
      where locktype = 'advisory' and objid = ${POLICY_APPLY_LOCK} and granted
        and database = (select oid from pg_database where datname = current_database())`.execute(
      b.kysely,
    );
    expect(held.rows[0]?.n).toBe(0);
  }, 30_000);

  test("a publish whose status read times out releases the apply lock", async () => {
    await seed("eng");
    const hung = {
      ...fakeCluster(),
      readStatus: () => Promise.reject(timedOut()),
    };
    const first = await startPolicyApply(
      a,
      hung,
      { kind: "publish", actorSub: "admin" },
      fastTime(),
    );
    if (!first.started) throw new Error("not started");
    expect(await first.done).toBe("unknown");
    await grant("ops");
    const next = await startPolicyApply(
      b,
      fakeCluster(),
      { kind: "publish", actorSub: "admin" },
      fastTime(),
    );
    expect(next.started).toBe(true);
    if (next.started) expect(await next.done).toBe("applied");
  }, 30_000);
});
