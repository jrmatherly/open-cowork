import { afterEach, beforeAll, expect, test } from "vitest";
import { recordLogin } from "../identity/login.js";
import {
  findActiveMcpToken,
  MCP_SCOPES,
  mintAppHostToken,
  mintDesktopToken,
} from "../mcp/tokens.js";
import { member, sessionRow, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import {
  createDesktopSession,
  DESKTOP_SESSION_TTL_MS,
  type DesktopSession,
  resolveDesktopSession,
  revokeDesktopSession,
  SLIDE_AFTER_MS,
  WORKSPACE_SESSION_MAX_MS,
  WORKSPACE_SESSION_TTL_MS,
  WORKSPACE_SLIDE_AFTER_MS,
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

    // The desktop keeps both tokens over a sign-out, and asks for new ones only when the main one is refused.
    test("signing out ends that session's MCP tokens and no other's", async () => {
      const now = new Date(clock.now());
      const signIn = async () => {
        const { token, expiresAt } = await createDesktopSession(deps, {
          userId: U1,
          orgId: "org_cowork",
          via: "handoff",
        });
        const { id } = await sessionRow(db, token);
        const main = await mintDesktopToken(db, U1, id, [...MCP_SCOPES], now);
        const page = await mintAppHostToken(db, U1, id, expiresAt, now);
        const live = () =>
          Promise.all(
            [main, page].map(
              async (t) =>
                (await findActiveMcpToken(db, t.token, now)) !== null,
            ),
          );
        return { id, live };
      };
      const here = await signIn();
      const elsewhere = await signIn();
      expect(await here.live()).toEqual([true, true]);
      await revokeDesktopSession(deps, here.id);
      expect(await here.live()).toEqual([false, false]);
      expect(await elsewhere.live()).toEqual([true, true]);
    });

    test("workspace sessions slide by the hour to 12 h and stop at 7 d", async () => {
      const created = clock.now();
      const { token, expiresAt } = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "workspace",
      });
      expect(expiresAt).toEqual(new Date(created + WORKSPACE_SESSION_TTL_MS));

      clock.advance(30 * 60_000);
      await resolveDesktopSession(deps, token, U1);
      expect((await sessionRow(db, token)).expires_at).toEqual(expiresAt);
      clock.advance(WORKSPACE_SLIDE_AFTER_MS);
      expect(await resolveDesktopSession(deps, token, U1)).toMatchObject({
        ok: true,
        session: { via: "workspace" },
      });
      expect((await sessionRow(db, token)).expires_at).toEqual(
        new Date(clock.now() + WORKSPACE_SESSION_TTL_MS),
      );
      // Off its owner's host it is refused and not extended.
      const slid = (await sessionRow(db, token)).expires_at;
      clock.advance(2 * WORKSPACE_SLIDE_AFTER_MS);
      for (const owner of [undefined, U2]) {
        expect(await resolveDesktopSession(deps, token, owner)).toEqual({
          ok: false,
          code: "invalid_token",
        });
      }
      expect((await sessionRow(db, token)).expires_at).toEqual(slid);
      // Used every 6 h, it lives to its 7-day cap and no further.
      while (clock.now() < created + WORKSPACE_SESSION_MAX_MS - 6 * 3_600_000) {
        clock.advance(6 * 3_600_000);
        expect((await resolveDesktopSession(deps, token, U1)).ok).toBe(true);
      }
      expect((await sessionRow(db, token)).expires_at.getTime()).toBe(
        created + WORKSPACE_SESSION_MAX_MS,
      );
      clock.advance(6 * 3_600_000);
      expect(await resolveDesktopSession(deps, token, U1)).toEqual({
        ok: false,
        code: "session_expired",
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
