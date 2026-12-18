import { randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { sendNotification } from "./service.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const LIST = "/v1/notifications";
const claim = (id: string) => `/v1/notifications/${id}/desktop-claim`;
const from = (userId: string) => ({
  userId,
  clientKind: "automation" as const,
  subjectRef: null,
});

forEachServerEngine(
  "notification routes",
  ({ db, deps, clock, idp, app }) => {
    let bearer: string;
    let cookie: string;

    beforeAll(async () => {
      const signedIn = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (signedIn.cookie === null) throw new Error("U1 did not sign in");
      cookie = signedIn.cookie;
      await seedUser(db, U2);
      bearer = await createDesktopSessionRow(db, U1);
    });

    beforeEach(async () => {
      await db.kysely.deleteFrom("app.notifications").execute();
    });

    const get = (path: string) =>
      request(app, "GET", path, { host: PUBLIC, bearer });
    const post = (path: string, body?: unknown) =>
      request(app, "POST", path, { host: PUBLIC, bearer, body });

    test("the_list_answers_what_the_desktop_parses", async () => {
      const empty = await get(`${LIST}?limit=20`);
      expect(empty.status).toBe(200);
      expect(await json(empty)).toEqual({ notifications: [] });

      await sendNotification(deps, from(U1), { message: "Run finished." });
      const r = await get(`${LIST}?limit=20`);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.notificationList(body)).toBe(true);
      expect(body.notifications).toHaveLength(1);
    });

    test("an_odd_limit_is_treated_as_20", async () => {
      const now = clock.now();
      await db.kysely
        .insertInto("app.notifications")
        .values(
          Array.from({ length: 25 }, (_, i) => ({
            user_id: U1,
            title: `n${i}`,
            message: `n${i}`,
            dedupe: `d${i}`,
            source: "tool" as const,
            client_kind: "automation" as const,
            created_at: new Date(now - i * 1000),
          })),
        )
        .execute();
      const count = async (q: string) => {
        const r = await get(`${LIST}${q}`);
        expect(r.status).toBe(200);
        return (await json(r)).notifications.length;
      };
      for (const q of ["?limit=0", "?limit=abc", "?limit=1000", ""]) {
        expect([q, await count(q)]).toEqual([q, 20]);
      }
      expect(await count("?limit=21")).toBe(21);
      expect(await count("?limit=1")).toBe(1);
    });

    test("a_claim_answers_true_then_false", async () => {
      const { notification } = await sendNotification(deps, from(U1), {
        message: "Run finished.",
      });
      for (const claimed of [true, false]) {
        const r = await post(claim(notification.id));
        expect(r.status).toBe(200);
        const body = await json(r);
        expect(accepts.notificationClaim(body)).toBe(true);
        expect(body).toEqual({ claimed });
      }
      const list = await json(await get(LIST));
      expect(list.notifications[0].deliveries[0].status).toBe("sent");
    });

    test("claim_of_a_malformed_or_foreign_id_is_404", async () => {
      const { notification } = await sendNotification(deps, from(U2), {
        message: "Not yours.",
      });
      for (const id of ["x", "ntf_1", randomUUID(), notification.id]) {
        const r = await post(claim(id));
        expect([id, r.status]).toEqual([id, 404]);
        expect(await json(r)).toEqual({ error: "not_found" });
      }
    });

    test("both_routes_need_a_desktop_bearer", async () => {
      const id = randomUUID();
      for (const [method, path] of [
        ["GET", LIST],
        ["POST", claim(id)],
      ] as const) {
        for (const auth of [{}, { cookie }]) {
          const r = await request(app, method, path, { host: PUBLIC, ...auth });
          expect([method, path, r.status]).toEqual([method, path, 401]);
        }
      }
    });

    test("the_producer_routes_are_not_served", async () => {
      const marked = createApp(deps);
      marked.notFound((c) =>
        c.json({ error: "not_found" }, 404, { "x-unrouted": "1" }),
      );
      for (const [path, body] of [
        [LIST, { message: "Run finished." }],
        [`${LIST}/members`, { userIds: [U1], message: "Run finished." }],
      ] as const) {
        const r = await request(marked, "POST", path, {
          host: PUBLIC,
          bearer,
          body,
        });
        expect([path, r.status, r.headers.get("x-unrouted")]).toEqual([
          path,
          404,
          "1",
        ]);
        expect(await json(r)).toEqual({ error: "not_found" });
      }
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
