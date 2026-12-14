import { type Tx, withTx } from "@open-cowork/core";
import type { Context } from "hono";
import { expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import type { Principal } from "../http/principal.js";
import { auditCount, ctxWith, lastAudit, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { adminWrite, auditedWrite } from "./audit-write.js";

const ADMIN_PRINCIPAL: Principal = {
  userId: U1,
  email: `${U1}@x.test`,
  name: U1,
  groups: ["cowork_admins", "cowork_users"],
  isAdmin: true,
  orgId: "org_cowork",
  via: "browser",
  sessionId: "s1",
};

/** A context as requireAdmin leaves it, from 1.2.3.4. */
function adminCtx(): Context<AppEnv> {
  const c = ctxWith("1.2.3.4") as Context<AppEnv>;
  c.set("principal", ADMIN_PRINCIPAL);
  return c;
}

const groupNamed = (t: Tx, name: string) =>
  t
    .selectFrom("app.groups")
    .select("name")
    .where("name", "=", name)
    .executeTakeFirst();

forEachServerEngine("adminWrite", ({ deps, db }) => {
  /** deps whose log lines land in the returned array. */
  const logged = (): [ServerDeps, string[]] => {
    const lines: string[] = [];
    return [{ ...deps, log: (l) => lines.push(l) }, lines];
  };

  test("adminWrite records actor, ip and result on success", async () => {
    const out = await adminWrite(
      deps,
      adminCtx(),
      {
        action: "admin.test.ok",
        targetType: "thing",
        targetId: "t1",
        before: { a: 1 },
        after: { a: 2 },
      },
      async () => 42,
    );
    expect(out).toBe(42);
    expect(await lastAudit(db)).toMatchObject({
      action: "admin.test.ok",
      actorSub: U1,
      actorKind: "user",
      targetType: "thing",
      targetId: "t1",
      before: { a: 1 },
      after: { a: 2 },
      ip: "1.2.3.4",
      result: "ok",
    });
  });

  test("adminWrite records an error row with the HttpError code and rethrows", async () => {
    await expect(
      adminWrite(deps, adminCtx(), { action: "admin.test.bad" }, async () => {
        throw new HttpError(409, "conflict_here");
      }),
    ).rejects.toMatchObject({ code: "conflict_here" });
    expect(await lastAudit(db)).toMatchObject({
      action: "admin.test.bad",
      actorSub: U1,
      ip: "1.2.3.4",
      result: "error",
      after: { error: "conflict_here" },
    });
    await expect(
      adminWrite(deps, adminCtx(), { action: "admin.test.boom" }, async () => {
        throw new Error("database said something private");
      }),
    ).rejects.toThrow("private");
    expect(await lastAudit(db)).toMatchObject({
      action: "admin.test.boom",
      result: "error",
      after: { error: "internal_error" },
    });
  });

  test("an error row keeps the intended after and adds the error", async () => {
    const fail = async () => {
      throw new HttpError(409, "name_taken");
    };
    const base = {
      actorSub: U1,
      actorKind: "user" as const,
      action: "admin.test.keep",
    };
    await expect(
      auditedWrite(
        deps,
        { ...base, after: { name: "daily", error: "spoof" } },
        fail,
      ),
    ).rejects.toMatchObject({ code: "name_taken" });
    expect((await lastAudit(db))?.after).toEqual({
      name: "daily",
      error: "name_taken",
    });
    await expect(
      auditedWrite(deps, { ...base, after: "text" }, fail),
    ).rejects.toMatchObject({
      code: "name_taken",
    });
    expect((await lastAudit(db))?.after).toEqual({ error: "name_taken" });
    await expect(
      auditedWrite(deps, { ...base, after: ["a"] }, fail),
    ).rejects.toMatchObject({ code: "name_taken" });
    expect((await lastAudit(db))?.after).toEqual({ error: "name_taken" });
    await expect(auditedWrite(deps, base, fail)).rejects.toMatchObject({
      code: "name_taken",
    });
    expect((await lastAudit(db))?.after).toEqual({ error: "name_taken" });
  });

  test("an unwritable intended after still leaves an error row", async () => {
    await expect(
      auditedWrite(
        deps,
        {
          actorSub: U1,
          actorKind: "user",
          action: "admin.test.bigafter",
          after: { n: 1n },
        },
        async () => {
          throw new HttpError(409, "name_taken");
        },
      ),
    ).rejects.toMatchObject({ code: "name_taken" });
    expect(await lastAudit(db)).toMatchObject({
      action: "admin.test.bigafter",
      result: "error",
    });
    expect((await lastAudit(db))?.after).toEqual({ error: "name_taken" });
  });

  test("adminWrite keeps fn's error when the error row cannot be written", async () => {
    const [d, lines] = logged();
    // A BigInt cannot be serialised, so the error row's own write throws.
    await expect(
      adminWrite(
        d,
        adminCtx(),
        { action: "admin.test.unwritable", before: { n: 1n } },
        async () => {
          throw new HttpError(409, "conflict_here");
        },
      ),
    ).rejects.toMatchObject({ code: "conflict_here" });
    expect(lines).toEqual(["audit_write_failed action=admin.test.unwritable"]);
  });

  test("adminWrite logs the line after commit", async () => {
    const before = await auditCount(db);
    // A count started from the log call sees the row only if the commit came first.
    const seen: Promise<number>[] = [];
    const okLines: string[] = [];
    const ok = {
      ...deps,
      log: (l: string) => {
        okLines.push(l);
        seen.push(auditCount(db));
      },
    };
    await adminWrite(ok, adminCtx(), { action: "admin.test.log" }, async () => {
      expect(okLines).toEqual([]);
    });
    expect(await Promise.all(seen)).toEqual([before + 1]);
    expect(okLines).toHaveLength(1);
    expect(JSON.parse(okLines[0] as string)).toMatchObject({
      action: "admin.test.log",
      result: "ok",
    });

    const [bad, badLines] = logged();
    await expect(
      adminWrite(bad, adminCtx(), { action: "admin.test.log" }, async () => {
        throw new HttpError(400, "nope");
      }),
    ).rejects.toThrow();
    expect(badLines).toHaveLength(1);
    expect(JSON.parse(badLines[0] as string)).toMatchObject({
      action: "admin.test.log",
      result: "error",
      after: { error: "nope" },
    });
  });

  test("adminWrite fn sees its own write through trx and the audit row lands in the same commit", async () => {
    const before = await auditCount(db);
    await adminWrite(
      deps,
      adminCtx(),
      { action: "admin.test.tx", targetId: "g-kept" },
      async (trx) => {
        await trx
          .insertInto("app.groups")
          .values({ name: "g-kept", friendly_name: "kept" })
          .execute();
        expect(await groupNamed(trx, "g-kept")).toBeDefined();
      },
    );
    expect(await withTx(db, (t) => groupNamed(t, "g-kept"))).toBeDefined();
    expect(await auditCount(db)).toBe(before + 1);
    expect(await lastAudit(db)).toMatchObject({
      action: "admin.test.tx",
      result: "ok",
    });

    await expect(
      adminWrite(
        deps,
        adminCtx(),
        { action: "admin.test.tx", targetId: "g-gone" },
        async (trx) => {
          await trx
            .insertInto("app.groups")
            .values({ name: "g-gone", friendly_name: "gone" })
            .execute();
          throw new HttpError(409, "late_failure");
        },
      ),
    ).rejects.toThrow();
    expect(await withTx(db, (t) => groupNamed(t, "g-gone"))).toBeUndefined();
    // Only the error row: the ok row rolled back with the insert.
    expect(await auditCount(db)).toBe(before + 2);
    expect(await lastAudit(db)).toMatchObject({
      action: "admin.test.tx",
      result: "error",
      after: { error: "late_failure" },
    });
  });
});
