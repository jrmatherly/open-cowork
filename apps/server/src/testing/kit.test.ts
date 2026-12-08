import { expect, test } from "vitest";
import type { PocketIdAdmin } from "../identity/pocket-id.js";
import { forEachServerEngine } from "./kit.js";

forEachServerEngine("kit", ({ deps }) => {
  test("the default Pocket ID fails as a timeout", async () => {
    await expect(deps.pocketId.listUsers()).rejects.toMatchObject({
      status: "timeout",
    });
  });

  test("late() forwards writes to the target", () => {
    const pocketId: PocketIdAdmin = { listUsers: async () => [] };
    deps.pocketId = pocketId;
    // Reads go to the real deps, so this sees the write only if it reached them.
    expect(deps.pocketId).toBe(pocketId);
    expect({ ...deps }.pocketId).toBe(pocketId);
  });
});
