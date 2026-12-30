import type { AutomationRow } from "../automations/schema.js";
import type { ServerDeps } from "../deps.js";
import {
  listRunners,
  plainRef,
  type RunnerRow,
} from "../desktop-runners/registry.js";
import { HttpError } from "../http/errors.js";
import type { Principal } from "../http/principal.js";

export const desktopAutomationsOn = (
  deps: Pick<ServerDeps, "config" | "automations">,
): boolean =>
  deps.config.desktopAutomations &&
  deps.config.desktopRunners &&
  deps.automations !== undefined;

/** The computer a desktop session speaks for: the one it connected and saw last. */
export async function callerRunner(
  deps: Pick<ServerDeps, "db">,
  p: Principal,
): Promise<RunnerRow> {
  const runner = (await listRunners(deps, p.userId)).find(
    (r) => p.via === "desktop" && r.session_id === p.sessionId,
  );
  if (runner === undefined)
    throw new HttpError(
      409,
      "computer_not_connected",
      "OpenWork on this computer isn't connected yet. Wait a minute, then try again.",
    );
  return runner;
}

/** D93: only the computer a desktop row belongs to may change or start it. A script in the browser workspace or a session on another Mac could otherwise run anything there. */
export async function requireOwnComputer(
  deps: ServerDeps,
  p: Principal,
  a: Pick<AutomationRow, "execution_target" | "runner_ref">,
): Promise<void> {
  if (a.execution_target !== "desktop") return;
  if (!desktopAutomationsOn(deps))
    throw new HttpError(
      400,
      "invalid_request",
      "Desktop automations aren't available on this server.",
    );
  if (
    p.via !== "desktop" ||
    plainRef(deps, (await callerRunner(deps, p)).runner_ref) !== a.runner_ref
  )
    throw new HttpError(
      409,
      "other_computer",
      "This automation runs on another computer. Change it in OpenWork there, or move it to the cloud.",
    );
}
