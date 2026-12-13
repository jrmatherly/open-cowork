import { readdirSync, readFileSync } from "node:fs";

export { accepts, isSessionEnding, SESSION_ENDING_CODES } from "./accepts.js";
export type {
  GatewayUsageBucket,
  GatewayUsageStatus,
} from "./openwork-client/gateway-usage-limits.js";
export { parseDenAuthDeepLink } from "./openwork-client/links.js";
export {
  connectionNeedsReconnect,
  connectPollOutcome,
} from "./openwork-client/mcp-connections.js";

// Read at runtime so src/ (tests) and dist/ (consumers) share the one fixtures/ folder.
const dir = new URL("../fixtures/", import.meta.url);

/** Example response bodies the server must emit, keyed by file stem. */
export const fixtures: Readonly<Record<string, unknown>> = Object.fromEntries(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => [
      f.slice(0, -".json".length),
      JSON.parse(readFileSync(new URL(f, dir), "utf8")),
    ]),
);
