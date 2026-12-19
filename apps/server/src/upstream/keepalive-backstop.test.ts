import { expect, test, vi } from "vitest";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { runKeepAlive } from "./keepalive.js";

// The artifact backstop fails here, so the pass must still finish and say so.
vi.mock("../artifacts/service.js", async (load) => ({
  ...(await load<typeof import("../artifacts/service.js")>()),
  retireNonMemberArtifacts: async () => {
    throw new TypeError("boom");
  },
}));

forEachServerEngine("keep-alive artifact backstop", ({ db, config }) => {
  test("a_failed_artifact_backstop_does_not_stop_the_pass", async () => {
    const log = vi.fn();
    const deps = makeTestDeps({ db, config }, { log });
    const r = await runKeepAlive(deps, new Date());
    expect(r.artifactOwnersRetired).toBe(0);
    expect(log).toHaveBeenCalledWith(
      "error: keep-alive artifact backstop TypeError",
    );
  });
});
