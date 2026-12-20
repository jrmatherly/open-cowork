import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";

forEachEngine("schema 0021 member requests", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const request = async (
    user_id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await db.kysely
      .insertInto("app.member_requests")
      .values({
        id,
        kind: "usage_reset",
        user_id,
        status: "pending",
        subject: "ocw-day",
        reason: "Out of budget",
        detail: JSON.stringify({ timeframe: "daily" }),
        expires_at: new Date(Date.now() + 3_600_000),
        created_at: new Date(),
        ...extra,
      })
      .execute();
    return id;
  };
  const rows = (user_id: string) =>
    db.kysely
      .selectFrom("app.member_requests")
      .selectAll()
      .where("user_id", "=", user_id)
      .execute();

  test("a_second_pending_request_for_one_member_conflicts", async () => {
    const u = await user();
    await request(u);
    await expect(request(u, { subject: "ocw-week" })).rejects.toMatchObject({
      code: "23505",
    });
  });

  test("a_reviewed_request_frees_the_pending_slot", async () => {
    const [u, admin] = [await user(), await user()];
    const first = await request(u);
    await db.kysely
      .updateTable("app.member_requests")
      .set({ status: "denied", reviewed_by: admin, reviewed_at: new Date() })
      .where("id", "=", first)
      .execute();
    await request(u, { subject: "ocw-week" });
    expect((await rows(u)).map((r) => r.status).sort()).toEqual([
      "denied",
      "pending",
    ]);
  });

  test("an_unknown_kind_or_status_is_refused", async () => {
    const u = await user();
    for (const extra of [
      { kind: "connector_access" },
      { status: "declined" },
      { subject: "" },
      { subject: "x".repeat(65) },
      { reason: "" },
      { reason: "x".repeat(2001) },
    ])
      await expect(request(u, extra)).rejects.toMatchObject({ code: "23514" });
  });

  test("an_approved_row_needs_reviewed_at", async () => {
    const u = await user();
    await expect(request(u, { status: "approved" })).rejects.toMatchObject({
      code: "23514",
    });
    await expect(
      request(u, { status: "pending", reviewed_at: new Date() }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(request(u, { status: "denied" })).rejects.toMatchObject({
      code: "23514",
    });
    await expect(
      request(u, { status: "expired", reviewed_at: new Date() }),
    ).rejects.toMatchObject({ code: "23514" });
    await request(u, { status: "approved", reviewed_at: new Date() });
  });

  test("deleting_the_member_deletes_the_rows", async () => {
    const u = await user();
    await request(u);
    await request(u, { status: "expired" });
    await sql`delete from app.users where id = ${u}`.execute(db.kysely);
    expect(await rows(u)).toEqual([]);
  });

  test("deleting_the_reviewer_keeps_the_row", async () => {
    const [u, admin] = [await user(), await user()];
    await request(u, {
      status: "approved",
      reviewed_by: admin,
      reviewed_at: new Date(),
    });
    await sql`delete from app.users where id = ${admin}`.execute(db.kysely);
    const [row] = await rows(u);
    expect(row).toMatchObject({
      status: "approved",
      reviewed_by: null,
      detail: { timeframe: "daily" },
    });
    expect(row?.reviewed_at).toBeInstanceOf(Date);
  });
});
