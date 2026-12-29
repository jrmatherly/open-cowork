import { testConfig } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { computersEnabled } from "./enabled.js";

test("on_needs_both_switches", () => {
  for (const computers of [false, true])
    for (const desktopRunners of [false, true])
      expect(
        computersEnabled({
          config: { ...testConfig, computers, desktopRunners },
        }),
        `computers ${computers}, runners ${desktopRunners}`,
      ).toBe(computers && desktopRunners);
});
