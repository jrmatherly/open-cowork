import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const script = fileURLToPath(new URL("../scripts/drift.mjs", import.meta.url));
const source = process.env.OPENWORK_SRC;

// Needs a clone of different-ai/openwork at the pinned commit, so it runs only when one is named.
test.skipIf(!source)(
  "copied bodies match the OpenWork source at the named lines",
  () => {
    const run = spawnSync(process.execPath, [script, source ?? ""], {
      encoding: "utf8",
    });
    expect({ status: run.status, output: run.stdout + run.stderr }).toEqual({
      status: 0,
      output: expect.stringContaining("0 differences"),
    });
  },
);
