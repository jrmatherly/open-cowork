// Copied from AI-OS-MultiUser packages/core/src/audit/audit.test.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { expect, test, vi } from "vitest";
import { sql, type Tx, withTx } from "../db/tx.js";
import { forEachEngine } from "../testing/index.js";
import { appendAudit, listAudit, verifyAuditChain } from "./audit.js";

// new code: tests use our event shape and one database role; AI-OS's RLS, team and sink tests are dropped.
forEachEngine("audit", ({ db }) => {
  const count = async () =>
    Number(
      (
        await sql<{
          n: number;
        }>`select count(*)::int as n from app.audit_log`.execute(db.kysely)
      ).rows[0]?.n,
    );
  // The table owner can still lift the trigger; the chain is what catches that.
  const asOwnerBypassingTrigger = (q: (t: Tx) => Promise<unknown>) =>
    withTx(db, async (t) => {
      await sql`alter table app.audit_log disable trigger audit_append_only`.execute(
        t,
      );
      await q(t);
      await sql`alter table app.audit_log enable trigger audit_append_only`.execute(
        t,
      );
    });

  test("chain verifies and detects tampering", async () => {
    await withTx(db, (t) =>
      appendAudit(t, {
        actorSub: "u1",
        actorKind: "user",
        action: "test.a",
        result: "ok",
      }),
    );
    await withTx(db, (t) =>
      appendAudit(t, {
        actorSub: null,
        actorKind: "system",
        action: "test.b",
        result: "ok",
      }),
    );
    expect(await verifyAuditChain(db)).toEqual({ ok: true });

    await asOwnerBypassingTrigger((t) =>
      sql`update app.audit_log set action = 'test.x' where seq = 2`.execute(t),
    );
    try {
      expect(await verifyAuditChain(db)).toEqual({ ok: false, seq: 2 });
    } finally {
      await asOwnerBypassingTrigger((t) =>
        sql`update app.audit_log set action = 'test.b' where seq = 2`.execute(
          t,
        ),
      );
    }
    expect(await verifyAuditChain(db)).toEqual({ ok: true });
  });

  test("audit_log refuses update and delete", async () => {
    await expect(
      withTx(db, (t) => sql`update app.audit_log set action='x'`.execute(t)),
    ).rejects.toThrow(/append-only/);
    await expect(
      withTx(db, (t) => sql`delete from app.audit_log`.execute(t)),
    ).rejects.toThrow(/append-only/);
    expect(await count()).toBe(2);
  });

  test("a rolled-back transaction leaves no row", async () => {
    const before = await count();
    await expect(
      withTx(db, async (t) => {
        await appendAudit(t, {
          actorSub: "u1",
          actorKind: "user",
          action: "test.rolled-back",
          result: "ok",
        });
        throw new Error("caller failed after appending");
      }),
    ).rejects.toThrow(/caller failed/);
    expect(await count()).toBe(before);
    expect(
      await listAudit(db, { limit: 200, action: "test.rolled-back" }),
    ).toEqual([]);
    expect(await verifyAuditChain(db)).toEqual({ ok: true });
  });

  test("every field round-trips and the chain still verifies", async () => {
    const log = vi.fn();
    await withTx(db, (t) =>
      appendAudit(
        t,
        {
          actorSub: "u2",
          actorKind: "bot",
          action: "test.full",
          targetType: "user",
          targetId: "u3",
          before: { z: 1, a: [1, { y: "b", x: null }] },
          after: { status: "disabled" },
          ip: "10.0.0.7",
          result: "denied",
        },
        log,
      ),
    );
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]?.[0])).toMatchObject({
      action: "test.full",
      seq: 3,
    });
    const [row] = await listAudit(db, { limit: 1, action: "test.full" });
    expect(row).toMatchObject({
      seq: 3,
      actorSub: "u2",
      actorKind: "bot",
      action: "test.full",
      targetType: "user",
      targetId: "u3",
      before: { z: 1, a: [1, { y: "b", x: null }] },
      after: { status: "disabled" },
      ip: "10.0.0.7",
      result: "denied",
    });
    expect(row?.ts).toBeInstanceOf(Date);
    expect(row?.hash).toHaveLength(32);
    expect(row?.prevHash).toHaveLength(32);
    expect(await verifyAuditChain(db)).toEqual({ ok: true });
  });

  test("listAudit pages newest first and filters by action and actor", async () => {
    await withTx(db, async (t) => {
      for (const actorSub of ["p1", "p2", "p1"]) {
        await appendAudit(t, {
          actorSub,
          actorKind: "user",
          action: "test.page",
          result: "ok",
        });
      }
    });
    const all = await listAudit(db, { limit: 200 });
    expect(all.map((r) => r.seq)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(
      (await listAudit(db, { limit: 2, beforeSeq: 5 })).map((r) => r.seq),
    ).toEqual([4, 3]);
    expect(
      (
        await listAudit(db, { limit: 200, action: "test.page", actorSub: "p1" })
      ).map((r) => r.seq),
    ).toEqual([6, 4]);
    expect((await listAudit(db, { limit: 0 })).length).toBe(1);
    expect((await listAudit(db, { limit: 500 })).length).toBe(6);
  });
});
