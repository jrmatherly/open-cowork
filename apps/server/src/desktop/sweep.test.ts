import { randomBytes } from "node:crypto";
import { mintToken, randomUserCode } from "@open-cowork/core";
import { expect, test } from "vitest";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { SWEEP_GRACE_MS, sweepExpired } from "./sweep.js";

forEachServerEngine("sweep", ({ deps, db, config, clock }) => {
  test("deletes device codes and grants expired longer than the grace", async () => {
    await seedUser(db, U1);
    const at = (msAgo: number) => new Date(clock.now() - msAgo);
    const code = async (expiresAt: Date) => {
      const userCode = randomUserCode();
      await db.kysely
        .insertInto("app.device_codes")
        .values({
          device_sha256: randomBytes(32),
          user_code: userCode,
          client_id: "openwork-desktop-device",
          expires_at: expiresAt,
        })
        .execute();
      return userCode;
    };
    const grant = async (expiresAt: Date, usedAt: Date | null) => {
      const { sha256 } = mintToken("grant");
      await db.kysely
        .insertInto("app.handoff_grants")
        .values({
          sha256,
          user_id: U1,
          org_id: config.org.id,
          desktop_scheme: "openwork",
          expires_at: expiresAt,
          used_at: usedAt,
        })
        .execute();
      return sha256;
    };
    const oldCode = await code(at(SWEEP_GRACE_MS + 1_000));
    const recentCode = await code(at(60_000));
    const liveCode = await code(at(-60_000));
    const oldUsed = await grant(at(SWEEP_GRACE_MS + 1_000), at(SWEEP_GRACE_MS));
    const oldUnused = await grant(at(SWEEP_GRACE_MS + 1_000), null);
    const recentUsed = await grant(at(60_000), at(90_000));
    const live = await grant(at(-60_000), null);

    await sweepExpired(deps);

    const codes = (
      await db.kysely
        .selectFrom("app.device_codes")
        .select("user_code")
        .execute()
    ).map((r) => r.user_code);
    expect(codes).not.toContain(oldCode);
    expect(codes).toEqual(expect.arrayContaining([recentCode, liveCode]));
    const grants = (
      await db.kysely
        .selectFrom("app.handoff_grants")
        .select("sha256")
        .execute()
    ).map((r) => Buffer.from(r.sha256).toString("hex"));
    const hex = (b: Buffer) => b.toString("hex");
    expect(grants).not.toContain(hex(oldUsed));
    expect(grants).not.toContain(hex(oldUnused));
    expect(grants).toEqual(
      expect.arrayContaining([hex(recentUsed), hex(live)]),
    );
  });

  test("expired sessions are deleted", async () => {
    await seedUser(db, U2);
    const at = (msAgo: number) => new Date(clock.now() - msAgo);
    const session = async (expiresAt: Date) => {
      const { sha256 } = mintToken("session");
      await db.kysely
        .insertInto("app.sessions_desktop")
        .values({
          sha256,
          user_id: U2,
          org_id: config.org.id,
          via: "workspace",
          expires_at: expiresAt,
        })
        .execute();
      return sha256.toString("hex");
    };
    const old = await session(at(SWEEP_GRACE_MS + 1_000));
    const recent = await session(at(60_000));
    const live = await session(at(-60_000));

    await sweepExpired(deps);

    const left = (
      await db.kysely
        .selectFrom("app.sessions_desktop")
        .select("sha256")
        .execute()
    ).map((r) => Buffer.from(r.sha256).toString("hex"));
    expect(left).not.toContain(old);
    expect(left).toEqual(expect.arrayContaining([recent, live]));
  });
});
