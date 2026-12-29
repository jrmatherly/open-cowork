import type { ServerDeps } from "../deps.js";

/** Whether members may run tools on their other computers (D94): a target takes work only as a desktop runner. */
export const computersEnabled = ({
  config,
}: Pick<ServerDeps, "config">): boolean =>
  config.computers && config.desktopRunners;
