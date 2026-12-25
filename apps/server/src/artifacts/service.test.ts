import { createHash, randomUUID } from "node:crypto";
import { type Db, withTx } from "@open-cowork/core";
import { forEachPostgresPair, insert } from "@open-cowork/core/testing";
import {
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { auditCount, lastAuditOf, seedUser } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import {
  ARTIFACT_RETENTION_DAYS,
  deleteOwnArtifact,
  getArtifact,
  listArtifacts,
  publishArtifact,
  purgeRetiredArtifacts,
  readOwnArtifact,
  retireArtifact,
  retireMemberArtifacts,
  retireNonMemberArtifacts,
  setArtifactPinned,
} from "./service.js";

const U1 = "u-art-1";
const U2 = "u-art-2";
const ADM = "u-art-admin";
const member = (userId: string) => ({ userId, isAdmin: false });
const admin = { userId: ADM, isAdmin: true };
const PAGE = "<p>hi</p>";
const DAY = 86_400_000;
const LIMIT_TEXT =
  "You have reached the limit of 50 artifacts. Publish over an existing title or delete one.";
const UNSTORABLE_TEXT =
  "Remove the NUL and unpaired surrogate characters from the title, description and page.";
const notFound = (title: string) => ({
  status: 404,
  code: "artifact_not_found",
  message: `You have no artifact titled "${title}".`,
});

type Deps = Parameters<typeof publishArtifact>[0];
const publish = (
  deps: Deps,
  userId: string,
  title: string,
  extra: {
    html?: string;
    description?: string;
    data?: unknown;
    isAdmin?: boolean;
    source?: "manual" | "scheduled";
  } = {},
) =>
  publishArtifact(deps, {
    userId,
    title,
    html: PAGE,
    source: "manual",
    isAdmin: userId === ADM,
    ...extra,
  });

const rowsOf = (db: Db, ownerId: string) =>
  db.kysely
    .selectFrom("app.artifacts")
    .selectAll()
    .where("owner_id", "=", ownerId)
    .execute();
const liveOf = async (db: Db, ownerId: string) =>
  (await rowsOf(db, ownerId)).filter((r) => r.retired_at === null);

/** `n` live rows written straight to the table. */
async function seedLive(db: Db, ownerId: string, n: number) {
  for (let i = 0; i < n; i++) {
    await insert(db, "app.artifacts", {
      id: randomUUID(),
      owner_id: ownerId,
      title: `seed${i}`,
      html: PAGE,
      revision_id: randomUUID(),
      source: "manual",
    });
  }
}

forEachServerEngine("artifacts service", ({ db, deps, clock }) => {
  beforeAll(async () => {
    for (const id of [U1, U2, ADM]) await seedUser(db, id);
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.artifacts").execute();
  });

  test("publish_creates_then_replaces_by_title", async () => {
    const first = await publish(deps, U1, "Sales ");
    expect(first).toMatchObject({ title: "Sales", replaced: false });
    const [before] = await rowsOf(db, U1);
    clock.advance(1_000);
    const second = await publish(deps, U1, "sales");
    const rows = await rowsOf(db, U1);
    expect(second).toEqual({
      id: first.id,
      title: "sales",
      revisionId: rows[0]?.revision_id,
      replaced: true,
      unpinned: false,
      wasLive: false,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toBe("sales");
    expect(rows[0]?.revision_id).not.toBe(before?.revision_id);
    expect(rows[0]?.updated_at.getTime()).toBe(clock.now());
    expect(rows[0]?.created_at.getTime()).toBe(before?.created_at.getTime());
  });

  test("the_51st_live_artifact_is_refused", { timeout: 60_000 }, async () => {
    await seedLive(db, U1, 49);
    await publish(deps, U1, "fiftieth");
    await expect(publish(deps, U1, "fifty-first")).rejects.toMatchObject({
      status: 409,
      code: "artifact_limit_reached",
      message: LIMIT_TEXT,
    });
    expect(await liveOf(db, U1)).toHaveLength(50);
  });

  test("a_replace_at_the_cap_works", { timeout: 60_000 }, async () => {
    await seedLive(db, U1, 50);
    expect((await publish(deps, U1, "SEED3")).replaced).toBe(true);
    expect(await liveOf(db, U1)).toHaveLength(50);
  });

  test("html_is_measured_in_bytes", async () => {
    await expect(
      publish(deps, U1, "wide", { html: "é".repeat(300_000) }),
    ).rejects.toMatchObject({ status: 413, code: "artifact_too_large" });
    expect(
      (await publish(deps, U1, "full", { html: "a".repeat(524_288) })).replaced,
    ).toBe(false);
  });

  test("data_over_256_kib_is_refused", async () => {
    await expect(
      publish(deps, U1, "big", { data: "x".repeat(256 * 1024) }),
    ).rejects.toMatchObject({ status: 413, code: "artifact_too_large" });
    expect(await rowsOf(db, U1)).toHaveLength(0);
  });

  test("data_nested_too_deeply_is_a_400_not_a_500", async () => {
    const audits = await auditCount(db);
    let data: unknown = 1;
    for (let i = 0; i < 10_000; i++) data = [data];
    await expect(publish(deps, U1, "deep", { data })).rejects.toMatchObject({
      status: 400,
      code: "invalid_request",
      message: "The data is nested too deeply. Flatten it and publish again.",
    });
    expect(await rowsOf(db, U1)).toHaveLength(0);
    expect(await auditCount(db)).toBe(audits);
  });

  test("pages_with_any_html_and_head_tags_are_published", async () => {
    for (const [i, html] of [
      "<script>1</script><html></html>",
      '<head a=">">',
      "<html x='>'><head></head></html>",
      '<head x"=">',
      "<html>\u00a0<head></head></html>",
      "\u00a0<html><head></head></html>",
      '<html lang="en"><head data-x="1"></head></html>',
    ].entries()) {
      expect((await publish(deps, U1, `ok${i}`, { html })).replaced, html).toBe(
        false,
      );
    }
  });

  test("a_retired_title_can_be_published_again", async () => {
    const first = await publish(deps, U1, "t");
    await deleteOwnArtifact(deps, U1, "t");
    const again = await publish(deps, U1, "t");
    expect(again.replaced).toBe(false);
    expect(again.id).not.toBe(first.id);
  });

  test("retire_keeps_at_most_50_retired_rows", {
    timeout: 60_000,
  }, async () => {
    let t = clock.now();
    const ticking = { db, log: () => {}, now: () => t++ };
    for (let i = 1; i <= 60; i++) {
      await publish(ticking, U1, `t${i}`);
      await deleteOwnArtifact(ticking, U1, `t${i}`);
    }
    const rows = await rowsOf(db, U1);
    expect(rows).toHaveLength(50);
    expect(rows.every((r) => r.retired_at !== null)).toBe(true);
    const titles = new Set(rows.map((r) => r.title));
    for (let i = 1; i <= 10; i++) expect(titles.has(`t${i}`)).toBe(false);
    expect(titles.has("t11")).toBe(true);
  });

  test("a_member_sees_own_and_pinned_only", async () => {
    const mine = await publish(deps, U1, "mine");
    const board = await publish(deps, ADM, "board");
    expect(await getArtifact(deps, U2, board.id)).toBeNull();
    await setArtifactPinned(deps, admin, board.id, true);
    const listed = await listArtifacts(deps, U2);
    expect(listed.map((r) => r.id)).toEqual([board.id]);
    expect(listed[0]).not.toHaveProperty("html");
    expect(listed[0]).not.toHaveProperty("data");
    expect(await getArtifact(deps, U2, mine.id)).toBeNull();
    expect((await getArtifact(deps, U2, board.id))?.html).toBe(PAGE);
    expect((await listArtifacts(deps, U1)).map((r) => r.id).sort()).toEqual(
      [mine.id, board.id].sort(),
    );
  });

  test("an_admin_does_not_see_unpinned_artifacts_of_others", async () => {
    const mine = await publish(deps, U1, "mine");
    expect(await listArtifacts(deps, ADM)).toEqual([]);
    expect(await getArtifact(deps, ADM, mine.id)).toBeNull();
    await expect(retireArtifact(deps, admin, mine.id)).rejects.toMatchObject({
      status: 404,
      code: "artifact_not_found",
    });
  });

  test("retire_clears_the_pin_and_hides_the_row", async () => {
    const board = await publish(deps, ADM, "board");
    await setArtifactPinned(deps, admin, board.id, true);
    await expect(
      retireArtifact(deps, member(U2), board.id),
    ).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      message: "Only the artifact's owner or an administrator can delete it.",
    });
    await retireArtifact(deps, admin, board.id);
    const [row] = await rowsOf(db, ADM);
    expect(row?.retired_at?.getTime()).toBe(clock.now());
    expect(row?.on_dashboard).toBe(false);
    expect(await listArtifacts(deps, U2)).toEqual([]);
    expect(await getArtifact(deps, ADM, board.id)).toBeNull();
    await expect(retireArtifact(deps, admin, board.id)).rejects.toMatchObject({
      status: 404,
    });
  });

  test("delete_artifact_of_a_pinned_title_unpins_it", async () => {
    const board = await publish(deps, ADM, "Board");
    await setArtifactPinned(deps, admin, board.id, true);
    await deleteOwnArtifact(deps, ADM, " board");
    const [row] = await rowsOf(db, ADM);
    expect(row?.retired_at).not.toBeNull();
    expect(row?.on_dashboard).toBe(false);
    await expect(deleteOwnArtifact(deps, ADM, "Board")).rejects.toMatchObject(
      notFound("Board"),
    );
  });

  test("read_own_artifact_by_title_only", async () => {
    await publish(deps, U1, "Sales", { data: { n: 1 } });
    const read = await readOwnArtifact(deps, U1, " SALES");
    expect(read.html).toBe(PAGE);
    expect(read.data).toBe('{"n":1}');
    await expect(readOwnArtifact(deps, U2, "Sales")).rejects.toMatchObject(
      notFound("Sales"),
    );
    const board = await publish(deps, ADM, "Board");
    await setArtifactPinned(deps, admin, board.id, true);
    await expect(readOwnArtifact(deps, U2, "Board")).rejects.toMatchObject(
      notFound("Board"),
    );
    await publish(deps, U1, "Old");
    await deleteOwnArtifact(deps, U1, "Old");
    await expect(readOwnArtifact(deps, U1, "Old")).rejects.toMatchObject(
      notFound("Old"),
    );
  });

  test("unstorable_text_is_a_400_not_a_500", async () => {
    const audits = await auditCount(db);
    for (const bad of ["\u0000", "a\ud800b"]) {
      for (const input of [
        { title: bad },
        { title: "ok", description: bad },
        { title: "ok", html: bad },
      ]) {
        await expect(
          publishArtifact(deps, {
            userId: U1,
            html: PAGE,
            source: "manual",
            isAdmin: false,
            ...input,
          }),
        ).rejects.toMatchObject({
          status: 400,
          code: "invalid_request",
          message: UNSTORABLE_TEXT,
        });
      }
      await expect(readOwnArtifact(deps, U1, bad)).rejects.toMatchObject({
        status: 404,
      });
      await expect(deleteOwnArtifact(deps, U1, bad)).rejects.toMatchObject({
        status: 404,
      });
    }
    expect(await rowsOf(db, U1)).toHaveLength(0);
    expect(await auditCount(db)).toBe(audits);

    const data = { t: "a\u0000b", s: "a\ud800b" };
    await publish(deps, U1, "odd", { data });
    const read = await readOwnArtifact(deps, U1, "odd");
    expect(JSON.parse(read.data ?? "null")).toEqual(data);
  });

  test("a_revoked_members_pinned_artifact_leaves_everyone_else_lists", async () => {
    const board = await publish(deps, ADM, "board");
    await publish(deps, ADM, "other");
    await setArtifactPinned(deps, admin, board.id, true);
    expect((await listArtifacts(deps, U2)).map((r) => r.id)).toEqual([
      board.id,
    ]);
    const audits = await auditCount(db);
    await retireMemberArtifacts(deps, ADM);
    expect(await listArtifacts(deps, U2)).toEqual([]);
    const rows = await rowsOf(db, ADM);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.retired_at !== null && !r.on_dashboard)).toBe(
      true,
    );
    expect(await auditCount(db)).toBe(audits + 1);
    expect(await lastAuditOf(db, "artifact.retire")).toMatchObject({
      actorSub: null,
      actorKind: "system",
      after: { reason: "access_ended" },
    });
    await retireMemberArtifacts(deps, U2);
    expect(await auditCount(db)).toBe(audits + 1);
  });

  test("the_backstop_retires_only_non_members", async () => {
    const [off, out] = [randomUUID(), randomUUID()];
    await seedUser(db, off, { status: "disabled" });
    await seedUser(db, out, { groups: ["cowork_admins"] });
    onTestFinished(async () => {
      await db.kysely
        .deleteFrom("app.users")
        .where("id", "in", [off, out])
        .execute();
    });
    const pinned = await publish(deps, off, "board", { isAdmin: true });
    await setArtifactPinned(
      deps,
      { userId: off, isAdmin: true },
      pinned.id,
      true,
    );
    await publish(deps, out, "notes");
    await publish(deps, U1, "mine");
    await publish(deps, ADM, "theirs");
    const audits = await auditCount(db);
    expect(await retireNonMemberArtifacts(deps, "cowork_users")).toBe(2);
    for (const owner of [off, out]) {
      const rows = await rowsOf(db, owner);
      expect(rows.every((r) => r.retired_at !== null && !r.on_dashboard)).toBe(
        true,
      );
    }
    expect((await liveOf(db, U1)).map((r) => r.title)).toEqual(["mine"]);
    expect((await liveOf(db, ADM)).map((r) => r.title)).toEqual(["theirs"]);
    expect(await auditCount(db)).toBe(audits + 2);
    expect(await lastAuditOf(db, "artifact.retire")).toMatchObject({
      after: { reason: "access_ended" },
    });
  });

  test("a_failing_owner_does_not_stop_the_backstop", async () => {
    const owners = [randomUUID(), randomUUID()];
    for (const id of owners) await seedUser(db, id, { status: "disabled" });
    onTestFinished(async () => {
      await db.kysely
        .deleteFrom("app.users")
        .where("id", "in", owners)
        .execute();
    });
    for (const id of owners) await publish(deps, id, "page");
    let failed = false;
    const log = vi.fn((line: string) => {
      if (!failed && line.includes("artifact.retire")) {
        failed = true;
        throw new TypeError("log down");
      }
    });
    expect(
      await retireNonMemberArtifacts({ ...deps, log }, "cowork_users"),
    ).toBe(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(
        /^error: artifact backstop [0-9a-f-]{36} TypeError$/,
      ),
    );
    for (const id of owners) expect(await liveOf(db, id)).toEqual([]);
  });

  test("a_replaced_pinned_artifact_stays_pinned", async () => {
    const board = await publish(deps, ADM, "Board");
    await setArtifactPinned(deps, admin, board.id, true);
    expect((await publish(deps, ADM, "board")).id).toBe(board.id);
    const [row] = await rowsOf(db, ADM);
    expect(row?.on_dashboard).toBe(true);
  });

  test("a_non_admin_replace_of_a_pinned_artifact_unpins_it", async () => {
    const board = await publish(deps, U1, "board", { isAdmin: true });
    await setArtifactPinned(
      deps,
      { userId: U1, isAdmin: true },
      board.id,
      true,
    );
    const out = await publish(deps, U1, "board", { isAdmin: false });
    expect(out).toMatchObject({ id: board.id, replaced: true, unpinned: true });
    const [row] = await rowsOf(db, U1);
    expect(row?.on_dashboard).toBe(false);
    expect((await lastAuditOf(db, "artifact.publish"))?.after).toMatchObject({
      unpinned: true,
    });
    expect((await listArtifacts(deps, U1)).map((r) => r.id)).toEqual([
      board.id,
    ]);
    expect(await listArtifacts(deps, U2)).toEqual([]);
    expect(await listArtifacts(deps, ADM)).toEqual([]);
  });

  test("an_admin_replace_keeps_the_pin", async () => {
    const board = await publish(deps, ADM, "board");
    await setArtifactPinned(deps, admin, board.id, true);
    const out = await publish(deps, ADM, "board", { source: "scheduled" });
    expect(out).toMatchObject({ replaced: true, unpinned: false });
    const [row] = await rowsOf(db, ADM);
    expect(row?.on_dashboard).toBe(true);
    expect(
      (await lastAuditOf(db, "artifact.publish"))?.after,
    ).not.toHaveProperty("unpinned");
  });

  test("a_non_admin_replace_of_an_unpinned_artifact_writes_no_unpinned_key", async () => {
    await publish(deps, U1, "notes");
    const out = await publish(deps, U1, "notes");
    expect(out).toMatchObject({ replaced: true, unpinned: false });
    expect(
      (await lastAuditOf(db, "artifact.publish"))?.after,
    ).not.toHaveProperty("unpinned");
  });

  test("a_member_cannot_pin", async () => {
    const mine = await publish(deps, U1, "mine");
    await expect(
      setArtifactPinned(deps, member(U1), mine.id, true),
    ).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      message: "Only administrators can pin artifacts.",
    });
  });

  test("an_admin_cannot_pin_what_they_cannot_see", async () => {
    const mine = await publish(deps, U1, "mine");
    await expect(
      setArtifactPinned(deps, admin, mine.id, true),
    ).rejects.toMatchObject({ status: 404, code: "artifact_not_found" });
    const [row] = await rowsOf(db, U1);
    expect(row?.on_dashboard).toBe(false);
  });

  test("a_non_uuid_id_is_not_found", async () => {
    expect(await getArtifact(deps, U1, "x")).toBeNull();
  });

  test("each_write_is_audited_without_the_html", async () => {
    const a = await publish(deps, ADM, "A", { data: { secret: 1 } });
    await setArtifactPinned(deps, admin, a.id, true);
    await setArtifactPinned(deps, admin, a.id, false);
    await retireArtifact(deps, admin, a.id);
    const html = "<p>Bé</p>";
    const b = await publish(deps, ADM, "B", { html });
    await deleteOwnArtifact(deps, ADM, "B");
    for (const action of [
      "artifact.publish",
      "artifact.pin",
      "artifact.unpin",
      "artifact.retire",
      "artifact.delete",
    ]) {
      const row = await lastAuditOf(db, action);
      expect(row).toMatchObject({
        actorSub: ADM,
        actorKind: "user",
        targetType: "artifact",
        result: "ok",
      });
      expect(row?.after).not.toHaveProperty("html");
      expect(row?.after).not.toHaveProperty("data");
    }
    expect((await lastAuditOf(db, "artifact.retire"))?.targetId).toBe(a.id);
    expect((await lastAuditOf(db, "artifact.delete"))?.targetId).toBe(b.id);
    expect((await lastAuditOf(db, "artifact.publish"))?.after).toEqual({
      title: "B",
      replaced: false,
      htmlBytes: 10,
      htmlSha256: createHash("sha256").update(html).digest("hex"),
      source: "manual",
    });
  });

  test("two_publishes_of_one_new_title_make_one_artifact", async () => {
    const audits = await auditCount(db);
    const results = await Promise.all([
      publish(deps, U1, "same"),
      publish(deps, U1, "same"),
    ]);
    expect(await liveOf(db, U1)).toHaveLength(1);
    expect(results.map((r) => r.replaced).sort()).toEqual([false, true]);
    expect(await auditCount(db)).toBe(audits + 2);
  });

  test("a_delete_before_a_publish_makes_a_new_artifact", async () => {
    const first = await publish(deps, U1, "t");
    await deleteOwnArtifact(deps, U1, "t");
    const again = await publish(deps, U1, "t");
    expect(again).toMatchObject({ replaced: false });
    expect(again.id).not.toBe(first.id);
  });

  test("purge_deletes_rows_retired_over_30_days_ago_only", async () => {
    const now = clock.now();
    for (const [title, retired] of [
      ["old", new Date(now - ARTIFACT_RETENTION_DAYS * DAY - 1)],
      ["recent", new Date(now - (ARTIFACT_RETENTION_DAYS - 1) * DAY)],
      ["live", null],
    ] as const) {
      await insert(db, "app.artifacts", {
        id: randomUUID(),
        owner_id: U1,
        title,
        html: PAGE,
        revision_id: randomUUID(),
        source: "manual",
        retired_at: retired,
      });
    }
    expect(await purgeRetiredArtifacts(db, new Date(now))).toBe(1);
    expect((await rowsOf(db, U1)).map((r) => r.title).sort()).toEqual([
      "live",
      "recent",
    ]);
  });
});

forEachPostgresPair("artifacts service on PostgreSQL", ({ a, b }) => {
  beforeEach(async () => {
    await seedUser(a, U1);
  });
  const on = (i: number) => ({
    db: i % 2 === 0 ? a : b,
    now: () => Date.now(),
    log: () => {},
  });

  test("parallel_publishes_of_one_title_make_one_row", async () => {
    const settled = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => publish(on(i), U1, "same")),
    );
    expect(settled.every((s) => s.status === "fulfilled")).toBe(true);
    expect(await liveOf(a, U1)).toHaveLength(1);
  });

  test("a_pin_that_lands_during_a_live_replace_is_reported_as_dropped", async () => {
    const { id } = await publish(on(0), U1, "raced");
    let replacing: ReturnType<typeof publishArtifact> | undefined;
    await withTx(a, async (t) => {
      await t
        .updateTable("app.artifacts")
        .set({ on_dashboard: true })
        .where("id", "=", id)
        .execute();
      replacing = publishArtifact(on(1), {
        userId: U1,
        title: "raced",
        html: "<p>new</p>",
        query: { timeZone: "UTC", calls: [{ tool: "a_b", arguments: {} }] },
        source: "manual",
        isAdmin: true,
      });
      // Long enough for the replace to reach the row this transaction holds.
      await new Promise((r) => setTimeout(r, 300));
    });
    expect((await replacing)?.unpinned).toBe(true);
  }, 20_000);

  test("parallel_publishes_at_the_cap_stay_at_50", async () => {
    await seedLive(a, U1, 48);
    const settled = await Promise.allSettled(
      Array.from({ length: 4 }, (_, i) => publish(on(i), U1, `new${i}`)),
    );
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(2);
    const refused = settled.filter((s) => s.status === "rejected");
    expect(refused).toHaveLength(2);
    for (const r of refused) {
      expect(r.reason).toMatchObject({
        status: 409,
        code: "artifact_limit_reached",
      });
    }
    expect(await liveOf(a, U1)).toHaveLength(50);
  });
});
