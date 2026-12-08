import { afterEach, beforeAll, expect, test } from "vitest";
import { recordLogin } from "../identity/login.js";
import { member, sessionRow, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import {
  createDesktopSession,
  DESKTOP_SESSION_TTL_MS,
  type DesktopSession,
  resolveDesktopSession,
  revokeDesktopSession,
  SLIDE_AFTER_MS,
} from "./sessions.js";

forEachServerEngine(
  "desktop sessions",
  ({ deps, db, clock }) => {
    // sessions_desktop.user_id references app.users.
    beforeAll(async () => {
      await recordLogin(deps, member(U1));
    });
    afterEach(() => {
      deps.accessRevoked.length = 0;
    });

    test("create then resolve", async () => {
      const { token } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "device",
      });
      expect(token).toMatch(/^ocw_s_[A-Za-z0-9_-]{43}$/);
      expect(await resolveDesktopSession(deps, token)).toMatchObject({
        ok: true,
        session: { userId: U1 },
      });
    });

    test("sliding: a use after a day extends to now+30d; a use within the day writes nothing", async () => {
      const { token, expiresAt } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "device",
      });
      clock.advance(3_600_000);
      await resolveDesktopSession(deps, token);
      expect((await sessionRow(db, token)).expires_at).toEqual(expiresAt);
      clock.advance(SLIDE_AFTER_MS);
      await resolveDesktopSession(deps, token);
      expect((await sessionRow(db, token)).expires_at).toEqual(
        new Date(clock.now() + DESKTOP_SESSION_TTL_MS),
      );
    });

    test("expired and revoked codes", async () => {
      const a = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "device",
      });
      clock.advance(31 * 24 * 3_600_000);
      expect(await resolveDesktopSession(deps, a.token)).toEqual({
        ok: false,
        code: "session_expired",
      });
      const b = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "device",
      });
      const r = await resolveDesktopSession(deps, b.token);
      await revokeDesktopSession(
        deps,
        (r as { session: DesktopSession }).session.id,
      );
      expect(await resolveDesktopSession(deps, b.token)).toEqual({
        ok: false,
        code: "session_revoked",
      });
    });

    test("an unknown token is invalid_token", async () => {
      expect(
        await resolveDesktopSession(deps, `ocw_s_${"A".repeat(43)}`),
      ).toEqual({ ok: false, code: "invalid_token" });
      expect(await resolveDesktopSession(deps, "nope")).toEqual({
        ok: false,
        code: "invalid_token",
      });
    });
  },
  {
    idp: [U1, U2].map((sub) => ({
      sub,
      email: `${sub}@x.test`,
      name: sub,
      groups: ["cowork_users"],
    })),
  },
);
