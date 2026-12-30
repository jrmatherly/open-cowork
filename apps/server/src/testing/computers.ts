import { createHash, randomUUID } from "node:crypto";
import { COMPUTER_SHELL_RUNNER_CAPABILITY } from "@open-cowork/contract";
import type { Hono } from "hono";
import { ensureComputer } from "../computers/registry.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { listRunners } from "../desktop-runners/registry.js";
import { fakeRunner, STOCK_CAPABILITIES } from "./fake-runner.js";
import { createDesktopSessionRow, sessionRow } from "./identity.js";

/** What a Mac registers with once its sandbox works. */
export const SHELL_CAPABILITIES = [
  ...STOCK_CAPABILITIES,
  COMPUTER_SHELL_RUNNER_CAPABILITY,
];

/** One of `userId`'s Macs, signed in, reported and with a runner token; with `sharing`, it has said what it shares. `deps` and `app` have both switches on. */
export async function seedComputer(
  { deps, app }: { deps: ServerDeps; app: Hono<AppEnv> },
  userId: string,
  opts: {
    capabilities?: string[];
    platform?: "darwin" | "win32" | "linux";
    sharing?: { folders: string[]; writable?: string[]; sources: string[] };
  } = {},
): Promise<{
  id: string;
  runnerId: string;
  runnerRef: string;
  machineKey: string;
  /** Its sign-in's bearer. */
  session: string;
  bearer: string;
}> {
  const runnerRef = `mac-${randomUUID()}`;
  const { platform = "darwin" } = opts;
  const machineKey = createHash("sha256").update(runnerRef).digest("hex");
  const session = await createDesktopSessionRow(deps.db, userId);
  const { id } = await ensureComputer(
    deps,
    { userId, runnerRef },
    {
      label: `Mac ${runnerRef.slice(4, 8)}`,
      platform,
      appVersion: "0.18.82",
      sessionId: (await sessionRow(deps.db, session)).id,
      machineKey,
    },
  );
  const runner = fakeRunner(app, session);
  const minted = await runner.mint({
    runnerId: runnerRef,
    platform,
    capabilities: opts.capabilities ?? SHELL_CAPABILITIES,
  });
  if (minted.status !== 200) throw new Error(`mint answered ${minted.status}`);
  const row = (await listRunners(deps, userId)).find(
    (r) => r.runner_ref === runnerRef,
  );
  if (opts.sharing !== undefined) {
    const { folders, writable = [], sources } = opts.sharing;
    const r = await runner.call("PUT", "/v1/computer-runners/access", {
      choice: "allow",
      grants: sources.map((source) => ({
        source: { kind: "computer", id: source },
        folders,
        writableFolders: writable,
      })),
    });
    if (r.status !== 200) throw new Error(`access answered ${r.status}`);
  }
  return {
    id,
    runnerId: row?.id as string,
    runnerRef,
    machineKey,
    session,
    bearer: runner.token,
  };
}
