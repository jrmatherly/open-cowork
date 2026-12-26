import { randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { sql, withTx } from "@open-cowork/core";
import { forEachPostgresPair } from "@open-cowork/core/testing";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { seedUser } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import {
  claimNotification,
  DEDUPE_MS,
  KEEP_MS,
  listNotifications,
  sendNotification,
} from "./service.js";

const U1 = "u-notify-1";
const U2 = "u-notify-2";
const tool = (userId: string) => ({
  userId,
  clientKind: "automation" as const,
  subjectRef: "routine-7",
});
const MINUTE_TEXT =
  "Too many notifications in the last minute. Wait a minute before sending another.";
const DAY_TEXT =
  "The limit of 30 notifications in 24 hours is reached. Try again later.";

forEachServerEngine("notifications service", ({ db, deps, clock }) => {
  beforeAll(async () => {
    await seedUser(db, U1);
    await seedUser(db, U2);
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.notifications").execute();
  });

  const rows = (userId: string) =>
    db.kysely
      .selectFrom("app.notifications")
      .selectAll()
      .where("user_id", "=", userId)
      .execute();

  test("a_send_is_listed_in_the_client_shape", async () => {
    const sent = await sendNotification(deps, tool(U1), {
      message: "Build failed",
    });
    expect(sent.result).toBe("delivered");
    const notifications = await listNotifications(deps, U1, 20);
    expect(accepts.notificationList({ notifications })).toBe(true);
    expect(notifications).toEqual([
      {
        id: sent.notification.id,
        title: "Build failed",
        message: "Build failed",
        link: null,
        level: "interrupt",
        source: "tool",
        deliveries: [
          { destination: "desktop", status: "queued", reason: null },
        ],
        createdAt: new Date(clock.now()).toISOString(),
      },
    ]);
    const [row] = await rows(U1);
    expect(row).toMatchObject({
      client_kind: "automation",
      subject_ref: "routine-7",
      source: "tool",
    });
  });

  test("the_title_defaults_to_the_first_line_cut_to_120", async () => {
    const first = await sendNotification(deps, tool(U1), {
      message: "Build failed\nSee the log",
    });
    expect(first.notification.title).toBe("Build failed");
    const long = await sendNotification(deps, tool(U1), {
      message: `${"a".repeat(119)}😀😀\nmore`,
    });
    const title = long.notification.title;
    expect([...title]).toHaveLength(120);
    expect(title).toBe(`${"a".repeat(119)}😀`);
    expect(title.isWellFormed()).toBe(true);
    const explicit = await sendNotification(deps, tool(U1), {
      message: "Build failed\nSee the log",
      title: "CI",
    });
    expect(explicit.notification.title).toBe("CI");
  });

  test("a_duplicate_is_not_stored_again", async () => {
    const first = await sendNotification(deps, tool(U1), {
      message: "one",
      key: "build-main",
    });
    const sameKey = await sendNotification(deps, tool(U1), {
      message: "two",
      key: "build-main",
    });
    expect(sameKey).toEqual({
      result: "duplicate",
      notification: first.notification,
    });

    const plain = await sendNotification(deps, tool(U1), { message: "plain" });
    const samePlain = await sendNotification(deps, tool(U1), {
      message: "plain",
    });
    expect(samePlain.result).toBe("duplicate");
    expect(samePlain.notification.id).toBe(plain.notification.id);

    const otherKey = await sendNotification(deps, tool(U1), {
      message: "one",
      key: "build-dev",
    });
    expect(otherKey.result).toBe("delivered");
    expect(await rows(U1)).toHaveLength(3);

    clock.advance(DEDUPE_MS + 1);
    const again = await sendNotification(deps, tool(U1), {
      message: "two",
      key: "build-main",
    });
    expect(again.result).toBe("delivered");
    expect(again.notification.id).not.toBe(first.notification.id);
    expect(await rows(U1)).toHaveLength(4);
  });

  test("the_minute_and_day_caps_refuse_with_429", async () => {
    for (let i = 0; i < 10; i++) {
      await sendNotification(deps, tool(U1), { message: `m${i}` });
    }
    await expect(
      sendNotification(deps, tool(U1), { message: "m10" }),
    ).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
      message: MINUTE_TEXT,
    });
    expect(await rows(U1)).toHaveLength(10);
    expect(
      (await sendNotification(deps, tool(U1), { message: "m0" })).result,
    ).toBe("duplicate");
    expect(
      (await sendNotification(deps, tool(U2), { message: "m10" })).result,
    ).toBe("delivered");

    clock.advance(60_001);
    await sendNotification(deps, tool(U1), { message: "m10" });
    for (let i = 11; i < 30; i++) {
      clock.advance(600_000);
      await sendNotification(deps, tool(U1), { message: `m${i}` });
    }
    expect(await rows(U1)).toHaveLength(30);
    clock.advance(600_000);
    await expect(
      sendNotification(deps, tool(U1), { message: "m30" }),
    ).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
      message: DAY_TEXT,
    });
    expect(await rows(U1)).toHaveLength(30);
    expect(
      (await sendNotification(deps, tool(U1), { message: "m29" })).result,
    ).toBe("duplicate");
    expect(
      (await sendNotification(deps, tool(U2), { message: "m30" })).result,
    ).toBe("delivered");
  });

  test("a_notice_outside_the_quota_is_stored_and_deduplicated", async () => {
    for (let i = 0; i < 10; i++) {
      await sendNotification(deps, tool(U1), { message: `m${i}` });
    }
    const send = () =>
      sendNotification(
        deps,
        tool(U1),
        { message: "notice", key: "k" },
        { quota: false },
      );
    expect((await send()).result).toBe("delivered");
    expect((await send()).result).toBe("duplicate");
    expect((await listNotifications(deps, U1, 1))[0]?.message).toBe("notice");
  });

  test("old_rows_are_pruned_and_never_listed", async () => {
    const old = new Date(clock.now() - KEEP_MS - 1);
    const base = {
      title: "old",
      message: "old",
      dedupe: "k:old",
      source: "tool" as const,
      created_at: old,
    };
    await db.kysely
      .insertInto("app.notifications")
      .values([
        { ...base, user_id: U1 },
        { ...base, user_id: U2 },
      ])
      .execute();
    expect(await listNotifications(deps, U1, 20)).toEqual([]);
    expect(await rows(U1)).toHaveLength(1);

    await sendNotification(deps, tool(U1), { message: "new" });
    expect((await rows(U1)).map((r) => r.message)).toEqual(["new"]);
    expect(await rows(U2)).toHaveLength(1);
  });

  test("same_millisecond_sends_get_distinct_stamps", async () => {
    const first = await sendNotification(deps, tool(U1), {
      message: "same",
      key: "a",
    });
    const second = await sendNotification(deps, tool(U1), {
      message: "same",
      key: "b",
    });
    expect(Date.parse(second.notification.createdAt)).toBe(
      Date.parse(first.notification.createdAt) + 1,
    );
  });

  test("lists_newest_first_and_cuts_at_the_limit", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      if (i > 0) clock.advance(7_000);
      const sent = await sendNotification(deps, tool(U1), {
        message: `n${i}`,
      });
      ids.push(sent.notification.id);
    }
    const listed = await listNotifications(deps, U1, 20);
    expect(listed.map((n) => n.id)).toEqual(ids.slice(5).reverse());
    const stamps = listed.map((n) => n.createdAt);
    expect(stamps).toEqual([...stamps].sort().reverse());
    expect(await listNotifications(deps, U2, 20)).toEqual([]);
  });

  test("claim_marks_the_delivery_sent_once", async () => {
    const { notification } = await sendNotification(deps, tool(U1), {
      message: "claim me",
    });
    expect(await claimNotification(deps, U1, notification.id)).toBe(true);
    expect(await claimNotification(deps, U1, notification.id)).toBe(false);
    const [listed] = await listNotifications(deps, U1, 20);
    expect(listed?.deliveries).toEqual([
      { destination: "desktop", status: "sent", reason: null },
    ]);
  });

  test("claim_of_a_foreign_unknown_or_malformed_id_is_null", async () => {
    const { notification } = await sendNotification(deps, tool(U1), {
      message: "mine",
    });
    for (const id of [notification.id, randomUUID(), "x", "ntf_1"]) {
      expect(await claimNotification(deps, U2, id)).toBeNull();
    }
    expect(await claimNotification(deps, U1, randomUUID())).toBeNull();
    expect(await claimNotification(deps, U1, "x")).toBeNull();
    const [row] = await rows(U1);
    expect(row?.desktop_claimed_at).toBeNull();
  });
});

forEachPostgresPair("notifications service on PostgreSQL", ({ a, b }) => {
  beforeEach(async () => {
    await seedUser(a, U1);
  });

  test("parallel_sends_respect_the_cap", async () => {
    const now = () => Date.now();
    const sends = Array.from({ length: 12 }, (_, i) =>
      sendNotification({ db: i % 2 === 0 ? a : b, now }, tool(U1), {
        message: `p${i}`,
      }),
    );
    const settled = await Promise.allSettled(sends);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(10);
    const n = await a.kysely
      .selectFrom("app.notifications")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow();
    expect(Number(n.n)).toBe(10);
  });

  test("only_one_of_two_claims_wins", async () => {
    const now = () => Date.now();
    const { notification } = await sendNotification({ db: a, now }, tool(U1), {
      message: "race",
    });
    const results = await Promise.all([
      claimNotification({ db: a, now }, U1, notification.id),
      claimNotification({ db: b, now }, U1, notification.id),
    ]);
    expect(results.sort()).toEqual([false, true]);
  });

  test("now_is_read_after_the_lock", async () => {
    const spy = vi.fn(() => Date.now());
    let send: Promise<unknown> | undefined;
    try {
      await withTx(a, async (trx) => {
        await sql`select pg_advisory_xact_lock(hashtext('notifications.send'), hashtext(${U1}))`.execute(
          trx,
        );
        send = sendNotification({ db: b, now: spy }, tool(U1), {
          message: "late",
        });
        await new Promise((r) => setTimeout(r, 200));
        expect(spy).not.toHaveBeenCalled();
      });
    } finally {
      // Settle the send inside this test, so a red run reports the real failure.
      await send?.catch(() => {});
    }
    await send;
    expect(spy).toHaveBeenCalled();
  });
});
