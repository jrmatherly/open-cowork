import {
  type AuditEvent,
  appendAudit,
  sql,
  type Tx,
  withTx,
} from "@open-cowork/core";
import { beforeAll, expect, test } from "vitest";
import { ADMIN, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

forEachServerEngine(
  "admin audit",
  ({ app, idp, db }) => {
    let admin: string;
    let member: string;
    beforeAll(async () => {
      admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      member = (await runLogin(app, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
    });
    const call = (method: string, path: string, cookie = admin) =>
      request(app, method, path, { host: ADMIN, cookie });
    const get = async (path: string) => json(await call("GET", path));
    // The log is append-only and shared by every test, so each test uses its own action.
    const append = (action: string, actorSub: string | null, n = 1) =>
      withTx(db, async (t) => {
        for (let i = 0; i < n; i++) {
          const ev: AuditEvent = {
            actorSub,
            actorKind: actorSub === null ? "system" : "user",
            action,
            result: "ok",
          };
          await appendAudit(t, ev);
        }
      });
    // The table owner can still lift the trigger; the chain is what catches that.
    const bypassingTrigger = (q: (t: Tx) => Promise<unknown>) =>
      withTx(db, async (t) => {
        await sql`alter table app.audit_log disable trigger audit_append_only`.execute(
          t,
        );
        await q(t);
        await sql`alter table app.audit_log enable trigger audit_append_only`.execute(
          t,
        );
      });

    test("admin only, and there is no write route", async () => {
      expect((await call("GET", "/api/admin/audit", member)).status).toBe(403);
      expect(
        (await call("GET", "/api/admin/audit/verify", member)).status,
      ).toBe(403);
      expect((await call("POST", "/api/admin/audit")).status).toBe(404);
    });

    test("filters by action and actor", async () => {
      await append("audit_test.filter", U1);
      await append("audit_test.filter", U2);
      await append("audit_test.other", U1);
      const { rows, next } = await get(
        `/api/admin/audit?action=audit_test.filter&actor=${U1}`,
      );
      expect(next).toBeNull();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "audit_test.filter",
        actorSub: U1,
        actorKind: "user",
        ip: null,
        result: "ok",
      });
      expect(new Date(rows[0].ts).toISOString()).toBe(rows[0].ts);
      expect(Object.keys(rows[0]).sort()).toEqual([
        "action",
        "actorEmail",
        "actorKind",
        "actorSub",
        "error",
        "ip",
        "result",
        "seq",
        "targetEmail",
        "targetId",
        "targetLabel",
        "targetType",
        "ts",
      ]);
      // Empty filters are absent, as a form with blank fields sends them.
      const all = await get("/api/admin/audit?action=&actor=&limit=200");
      expect(
        all.rows.filter(
          (r: { action: string }) => r.action === "audit_test.filter",
        ),
      ).toHaveLength(2);
    });

    test("names actor and user target by email; an unknown sub is null", async () => {
      await withTx(db, async (t) => {
        await appendAudit(t, {
          actorSub: U1,
          actorKind: "user",
          action: "audit_test.email",
          targetType: "user",
          targetId: U2,
          result: "ok",
        });
        await appendAudit(t, {
          actorSub: "u-gone",
          actorKind: "user",
          action: "audit_test.email",
          targetType: "mcp_grant",
          targetId: U1,
          result: "ok",
        });
      });
      const { rows } = await get("/api/admin/audit?action=audit_test.email");
      expect(rows).toMatchObject([
        { actorSub: "u-gone", actorEmail: null, targetEmail: null },
        { actorEmail: `${U1}@x.test`, targetEmail: `${U2}@x.test` },
      ]);
    });

    test("a created user is named by the email in after; a failure by its code", async () => {
      await withTx(db, async (t) => {
        await appendAudit(t, {
          actorSub: U1,
          actorKind: "user",
          action: "audit_test.created",
          targetType: "user",
          after: { email: "new@x.test", username: "new", groups: [] },
          result: "ok",
        });
        await appendAudit(t, {
          actorSub: U1,
          actorKind: "user",
          action: "audit_test.created",
          targetType: "user",
          targetId: U2,
          after: { email: "stale@x.test", error: "upstream_unavailable" },
          result: "error",
        });
      });
      const { rows } = await get("/api/admin/audit?action=audit_test.created");
      expect(rows).toMatchObject([
        { targetEmail: `${U2}@x.test`, error: "upstream_unavailable" },
        { targetId: null, targetEmail: "new@x.test", error: null },
      ]);
    });

    test("labels an mcp_grant target by its subject, backend and tool", async () => {
      const grant = (g: Record<string, unknown>) => ({
        subjectType: "user",
        subject: null,
        backend: "github",
        tool: null,
        effect: "permit",
        actions: ["call"],
        ...g,
      });
      const ev = (e: Partial<AuditEvent>): AuditEvent => ({
        actorSub: U1,
        actorKind: "user",
        action: "audit_test.grant",
        targetType: "mcp_grant",
        targetId: "g-1",
        result: "ok",
        ...e,
      });
      // Appended oldest first; the route lists newest first.
      await withTx(db, async (t) => {
        for (const e of [
          ev({ after: grant({ subject: "ada@x.test", tool: "create_issue" }) }),
          ev({ before: grant({ subject: U2 }) }),
          ev({ after: grant({ subject: "u-gone" }) }),
          ev({ after: grant({ subjectType: "group", subject: "eng" }) }),
          ev({ after: grant({ subjectType: "all" }) }),
          ev({ before: grant({ subject: U2 }), after: { error: "not_found" } }),
          ev({ after: { error: "invalid_grant" } }),
          ev({ targetType: "user", targetId: U2, after: grant({}) }),
        ]) {
          await appendAudit(t, e);
        }
      });
      const { rows } = await get("/api/admin/audit?action=audit_test.grant");
      expect(rows.map((r: { targetLabel: unknown }) => r.targetLabel)).toEqual([
        null,
        null,
        `${U2}@x.test on github (all tools)`,
        "everyone on github (all tools)",
        "group eng on github (all tools)",
        "u-gone on github (all tools)",
        `${U2}@x.test on github (all tools)`,
        "ada@x.test on github / create_issue",
      ]);
    });

    test("labels a workspace target by its owner's email", async () => {
      await withTx(db, async (t) => {
        for (const targetId of [U2, "u-gone"]) {
          await appendAudit(t, {
            actorSub: null,
            actorKind: "system",
            action: "audit_test.workspace",
            targetType: "workspace",
            targetId,
            result: "ok",
          });
        }
      });
      const { rows } = await get(
        "/api/admin/audit?action=audit_test.workspace",
      );
      expect(rows.map((r: { targetLabel: unknown }) => r.targetLabel)).toEqual([
        "u-gone",
        `${U2}@x.test`,
      ]);
    });

    test("pages with before", async () => {
      await append("audit_test.page", U1, 3);
      const first = await get(
        "/api/admin/audit?action=audit_test.page&limit=2",
      );
      expect(first.rows).toHaveLength(2);
      const [a, b] = first.rows;
      expect(a.seq).toBeGreaterThan(b.seq);
      expect(first.next).toBe(b.seq);
      const second = await get(
        `/api/admin/audit?action=audit_test.page&limit=2&before=${first.next}`,
      );
      expect(second.rows).toHaveLength(1);
      expect(second.rows[0].seq).toBeLessThan(b.seq);
      expect(second.next).toBeNull();
    });

    test("limit capped at 200", async () => {
      await append("audit_test.bulk", null, 201);
      const { rows, next } = await get(
        "/api/admin/audit?action=audit_test.bulk&limit=500",
      );
      expect(rows).toHaveLength(200);
      expect(next).toBe(rows[199].seq);
      expect(rows[0]).toMatchObject({ actorSub: null, actorKind: "system" });
      const dflt = await get("/api/admin/audit?action=audit_test.bulk");
      expect(dflt.rows).toHaveLength(50);
      for (const bad of [
        "limit=0",
        "limit=x",
        "before=-1",
        "before=1.5",
        "action=%00",
        "actor=%00",
        `action=${"a".repeat(201)}`,
      ]) {
        const res = await call("GET", `/api/admin/audit?${bad}`);
        expect({
          bad,
          status: res.status,
          body: await json(res),
        }).toMatchObject({
          bad,
          status: 400,
          body: { error: "invalid_request" },
        });
      }
    });

    test("verify reports ok on clean chain", async () => {
      await append("audit_test.verify", U1);
      expect(await get("/api/admin/audit/verify")).toEqual({
        ok: true,
        brokenAt: null,
      });
    });

    test("verify reports brokenAt on a tampered row", async () => {
      await append("audit_test.tamper", U1);
      const [row] = (await get("/api/admin/audit?action=audit_test.tamper"))
        .rows;
      await bypassingTrigger((t) =>
        sql`update app.audit_log set action = 'audit_test.x' where seq = ${row.seq}`.execute(
          t,
        ),
      );
      try {
        expect(await get("/api/admin/audit/verify")).toEqual({
          ok: false,
          brokenAt: row.seq,
        });
      } finally {
        await bypassingTrigger((t) =>
          sql`update app.audit_log set action = 'audit_test.tamper' where seq = ${row.seq}`.execute(
            t,
          ),
        );
      }
      expect((await get("/api/admin/audit/verify")).ok).toBe(true);
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: "admin",
        groups: ["cowork_users", "cowork_admins"],
      },
      {
        sub: U2,
        email: `${U2}@x.test`,
        name: "member",
        groups: ["cowork_users"],
      },
    ],
  },
);
