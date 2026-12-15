import { randomUUID } from "node:crypto";
import { beforeAll, expect, test } from "vitest";
import { HttpError } from "../http/errors.js";
import { testAgents } from "../testing/agents.js";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";

forEachServerEngine("agent service", ({ db, config, clock }) => {
  beforeAll(async () => {
    await seedUser(db, U1);
    await seedUser(db, U2);
  });

  test("owned returns the caller's row, archived or not, and throws not_found for another owner, an unknown id and a non-UUID", async () => {
    // biome-ignore lint/style/noNonNullAssertion: testAgents wires agents.
    const s = testAgents({ db, config, now: clock.now }).deps.agents!.service;
    const a = await s.create({ name: "A", brief: "b" }, { userId: U1 });
    expect((await s.owned(a.agent.id, U1)).name).toBe("A");
    await s.archive(a.agent.id, { userId: U1 }, async () => {});
    expect((await s.owned(a.agent.id, U1)).archived_at).toBeInstanceOf(Date);
    for (const [id, user] of [
      [a.agent.id, U2],
      [randomUUID(), U1],
      ["x", U1],
    ] as const) {
      const e = await s.owned(id, user).catch((e: unknown) => e);
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(404);
      expect((e as HttpError).code).toBe("not_found");
    }
  });
});
