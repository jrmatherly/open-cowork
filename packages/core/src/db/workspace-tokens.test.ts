import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { columnTypes, forEachEngine, insert } from "../testing/index.js";

forEachEngine("schema 0010 workspace tokens", ({ db }) => {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const sealed = () => ({
    openwork_token_enc: randomBytes(48),
    openwork_token_nonce: randomBytes(12),
    host_token_enc: randomBytes(48),
    host_token_nonce: randomBytes(12),
    token_key_id: "k1",
  });
  const row = (u: string, extra: Record<string, unknown> = {}) => ({
    user_id: u,
    slug: u.slice(0, 10),
    sandbox_name: `ws-${u.slice(0, 10)}`,
    mode: "creating",
    ...extra,
  });

  test("0010 adds the token columns; an _enc without its nonce fails; a 13-byte nonce fails", async () => {
    expect(await columnTypes(db, "app", "workspaces")).toMatchObject({
      mcp_token_id: "uuid",
      token_expires_at: "timestamp with time zone",
      openwork_token_enc: "bytea",
      openwork_token_nonce: "bytea",
      host_token_enc: "bytea",
      host_token_nonce: "bytea",
      token_key_id: "text",
    });
    await insert(db, "app.workspaces", row(await user()));
    await insert(db, "app.workspaces", row(await user(), sealed()));

    const cases: [Record<string, unknown>, RegExp][] = [
      [{ ...sealed(), openwork_token_nonce: null }, /workspaces_tokens_check/],
      [{ ...sealed(), host_token_enc: null }, /workspaces_tokens_check/],
      [{ ...sealed(), token_key_id: null }, /workspaces_tokens_check/],
      [
        { ...sealed(), openwork_token_nonce: randomBytes(13) },
        /workspaces_openwork_token_nonce_check/,
      ],
      [
        { ...sealed(), host_token_nonce: randomBytes(13) },
        /workspaces_host_token_nonce_check/,
      ],
      [{ ...sealed(), token_key_id: "key1" }, /workspaces_token_key_id_check/],
    ];
    for (const [extra, constraint] of cases) {
      await expect(
        insert(db, "app.workspaces", row(await user(), extra)),
      ).rejects.toThrow(constraint);
    }
  });

  test("0010 mcp_token_id is set null when its token row goes", async () => {
    const u = await user();
    const token = await db.kysely
      .insertInto("app.mcp_tokens")
      .values({
        sha256: randomBytes(32),
        user_id: u,
        client_kind: "workspace",
        client_id: `workspace:${u}`,
        subject_ref: u,
        expires_at: new Date(Date.now() + 3_600_000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await insert(db, "app.workspaces", row(u, { mcp_token_id: token.id }));
    await sql`delete from app.mcp_tokens where id = ${token.id}`.execute(
      db.kysely,
    );
    const r = await db.kysely
      .selectFrom("app.workspaces")
      .select("mcp_token_id")
      .where("user_id", "=", u)
      .executeTakeFirstOrThrow();
    expect(r.mcp_token_id).toBeNull();
  });
});
