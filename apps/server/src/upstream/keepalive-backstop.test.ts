import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { seedUser } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { createStartTicket } from "./connections-route.js";
import { runKeepAlive } from "./keepalive.js";
import { seedProviders } from "./providers.js";

// The artifact backstop fails here, so the pass must still finish and say so.
vi.mock("../artifacts/service.js", async (load) => ({
  ...(await load<typeof import("../artifacts/service.js")>()),
  retireNonMemberArtifacts: async () => {
    throw new TypeError("boom");
  },
}));

forEachServerEngine("keep-alive artifact backstop", ({ db, config }) => {
  test("a_failed_artifact_backstop_does_not_stop_the_pass", async () => {
    const now = new Date();
    const user = randomUUID();
    await seedUser(db, user);
    await seedProviders(db, config);
    await createStartTicket(
      db,
      user,
      "linear",
      "https://cowork.example.test/cb",
      new Date(now.getTime() - 2 * 86_400_000),
    );
    const log = vi.fn();
    const deps = makeTestDeps({ db, config }, { log });
    const r = await runKeepAlive(deps, now);
    expect(r.artifactOwnersRetired).toBe(0);
    expect(log).toHaveBeenCalledWith(
      "error: keep-alive artifact backstop TypeError",
    );
    // A step after the backstop still ran.
    expect(r.statesPurged).toBe(1);
  });
});
