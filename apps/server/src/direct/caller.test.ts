import { beforeEach, expect, test } from "vitest";
import { mintCliToken, mintDesktopToken } from "../mcp/tokens.js";
import {
  seedDesktopSession,
  seedModelKey,
  seedUser,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { directCaller } from "./caller.js";
import { COPY } from "./copy.js";

forEachServerEngine("direct caller", ({ db, deps }) => {
  const desktop = async () =>
    mintDesktopToken(db, U1, await seedDesktopSession(db, U1), [
      "mcp:read",
      "mcp:write",
    ]);
  const ask = (token: string) => directCaller(deps, `Bearer ${token}`);
  const ended = {
    status: 401,
    code: "invalid_token",
    message: COPY.invalidToken,
  };

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
  });

  test("unknown_token_is_401", async () => {
    await expect(ask(`ocw_m_${"a".repeat(43)}`)).rejects.toMatchObject(ended);
    await expect(directCaller(deps, undefined)).rejects.toMatchObject(ended);
    const { token } = await desktop();
    await expect(directCaller(deps, `Basic ${token}`)).rejects.toMatchObject(
      ended,
    );
  });

  test("revoked_token_is_401", async () => {
    const { token, tokenId } = await desktop();
    await db.kysely
      .updateTable("app.mcp_tokens")
      .set({ revoked_at: new Date() })
      .where("id", "=", tokenId)
      .execute();
    await expect(ask(token)).rejects.toMatchObject(ended);
  });

  test("former_member_is_401", async () => {
    const { token } = await desktop();
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U1)
      .execute();
    await expect(ask(token)).rejects.toMatchObject(ended);
  });

  test("cli_token_is_desktop_only", async () => {
    await seedModelKey(db, U1);
    const { token } = await mintCliToken(db, U1);
    await expect(ask(token)).rejects.toMatchObject({
      status: 403,
      code: "desktop_only",
      message: COPY.desktopOnly,
    });
  });

  test("desktop_token_gives_its_user", async () => {
    const { token } = await desktop();
    expect(await ask(token)).toMatchObject({
      userId: U1,
      claims: { sub: U1, groups: ["cowork_users"] },
    });
  });
});
