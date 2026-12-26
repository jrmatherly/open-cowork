import { hashToken } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import { seedModelKey, seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import {
  findActiveMcpToken,
  MCP_TOKEN_TTL_MS,
  mintCliToken,
  mintDesktopToken,
  mintMcpToken,
  purgeDeadMcpTokens,
} from "./tokens.js";

const T0 = new Date("2026-12-08T12:00:00Z");
const BOTH = ["mcp:read", "mcp:write"] as const;

forEachServerEngine("mcp tokens", ({ db }) => {
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedModelKey(db, U1);
  });

  const rows = () =>
    db.kysely
      .selectFrom("app.mcp_tokens")
      .selectAll()
      .orderBy("created_at")
      .execute();

  test("mint_returns_prefixed_43_char_token_and_stores_only_hash", async () => {
    const { token, expiresAt } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: [...BOTH],
      now: T0,
    });
    expect(token).toMatch(/^ocw_m_[A-Za-z0-9_-]{43}$/);
    expect(expiresAt.getTime() - T0.getTime()).toBe(72 * 3600_000);
    expect(MCP_TOKEN_TTL_MS).toBe(72 * 3600_000);
    const [row] = await rows();
    expect(Buffer.from(row?.sha256 ?? []).equals(hashToken(token))).toBe(true);
    expect(row?.client_id).toBe("openwork-desktop");
    expect(JSON.stringify(row)).not.toContain(token);
  });

  test("find_returns_null_at_exact_expiry_and_after_revoke", async () => {
    const { token, tokenId, expiresAt } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "cli",
      subjectRef: null,
      scopes: [...BOTH],
      now: T0,
    });
    expect((await findActiveMcpToken(db, token, T0))?.id).toBe(tokenId);
    expect(
      await findActiveMcpToken(db, token, new Date(expiresAt.getTime() - 1)),
    ).not.toBeNull();
    expect(await findActiveMcpToken(db, token, expiresAt)).toBeNull();
    expect(await findActiveMcpToken(db, "ocw_m_short", T0)).toBeNull();
    await db.kysely
      .updateTable("app.mcp_tokens")
      .set({ revoked_at: T0 })
      .where("id", "=", tokenId)
      .execute();
    expect(await findActiveMcpToken(db, token, T0)).toBeNull();
  });

  test("a_page_credential_without_a_session_is_dead", async () => {
    const { token } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "app-host",
      subjectRef: null,
      scopes: ["mcp:read"],
      now: T0,
    });
    expect(await findActiveMcpToken(db, token, T0)).toBeNull();
  });

  test("cli_mint_leaves_earlier_cli_tokens_untouched", async () => {
    await mintCliToken(db, U1, T0);
    const later = new Date(T0.getTime() + 60_000);
    await mintCliToken(db, U1, later);
    const all = await rows();
    expect(all).toHaveLength(2);
    for (const r of all) {
      expect(r.client_kind).toBe("cli");
      expect(r.client_id).toBe("opencode-cli");
      expect(r.revoked_at).toBeNull();
      expect(r.expires_at.getTime() - r.created_at.getTime()).toBe(
        MCP_TOKEN_TTL_MS,
      );
    }
  });

  test("desktop_mint_stores_session_and_leaves_other_rows", async () => {
    await mintDesktopToken(db, U1, "A", [...BOTH], T0);
    await mintDesktopToken(db, U1, "B", [...BOTH], T0);
    await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: [...BOTH],
      now: T0,
    });
    const before = await rows();
    const minted = await mintDesktopToken(
      db,
      U1,
      "A",
      [...BOTH],
      new Date(T0.getTime() + 5_000),
    );
    const after = await rows();
    const fresh = after.find((r) => r.id === minted.tokenId);
    expect(fresh?.subject_ref).toBe("A");
    expect(fresh?.client_id).toBe("openwork-desktop");
    for (const b of before) {
      const a = after.find((r) => r.id === b.id);
      expect(a?.expires_at.getTime()).toBe(b.expires_at.getTime());
      expect(a?.revoked_at).toBeNull();
    }
  });
  test("purge_deletes_only_week_old_dead_tokens", async () => {
    const DAY = 86_400_000;
    const now = new Date("2026-12-20T00:00:00Z");
    const at = (d: number) => new Date(now.getTime() + d * DAY);
    const mint = async (o: { expires: Date; revoked?: Date }) => {
      const t = await mintMcpToken(db, {
        userId: U1,
        clientKind: "cli",
        subjectRef: null,
        scopes: [...BOTH],
        now: at(-30),
      });
      await db.kysely
        .updateTable("app.mcp_tokens")
        .set({ expires_at: o.expires, revoked_at: o.revoked ?? null })
        .where("id", "=", t.tokenId)
        .execute();
      return t.tokenId;
    };
    const gone = [
      await mint({ expires: at(-8) }),
      await mint({ expires: at(10), revoked: at(-8) }),
    ];
    const kept = [
      await mint({ expires: at(-6) }),
      await mint({ expires: at(10), revoked: at(-6) }),
      await mint({ expires: new Date(now.getTime() + 15 * 60_000) }),
      await mint({ expires: at(3) }),
    ];
    expect(await purgeDeadMcpTokens(db, now)).toBe(2);
    const ids = (await rows()).map((r) => r.id);
    for (const id of gone) expect(ids).not.toContain(id);
    for (const id of kept) expect(ids).toContain(id);
  });
});
