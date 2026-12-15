import { EventEmitter } from "node:events";
import type { ServerDeps } from "../deps.js";
import { AuthBackoff } from "./auth-backoff.js";
import {
  type BillingClient,
  type CpaKeysPort,
  LlmKeyService,
  SeatGate,
} from "./llm-keys.js";
import { makeOfferedModels } from "./offered.js";

/** The models service set; also registers the key revoke for when a user's access ends. */
export function buildModels(
  deps: ServerDeps,
  ports: { cpa: CpaKeysPort; billing: BillingClient; backoff?: AuthBackoff },
): NonNullable<ServerDeps["models"]> {
  const events = new EventEmitter();
  const keys = new LlmKeyService({
    db: deps.db,
    keyring: deps.config.keyring,
    cpa: ports.cpa,
    billing: ports.billing,
    seatGate: new SeatGate(),
    events,
    log: deps.log,
    now: deps.now,
    d7Decision: deps.config.cpa?.d7Decision ?? null,
    userKeyRoute: deps.config.cpa?.userKeyRoute ?? null,
    serviceKeyRoute: deps.config.cpa?.serviceKeyRoute ?? null,
  });
  const revokeModelKeyOnAccessEnd = (userId: string) =>
    keys.revoke(userId, { kind: "system" });
  deps.accessRevoked.push(revokeModelKeyOnAccessEnd);
  const offeredModels = makeOfferedModels({
    ...ports,
    keys,
    db: deps.db,
    now: deps.now,
  });
  const authBackoff =
    ports.backoff ?? new AuthBackoff({ now: deps.now, log: deps.log });
  return { keys, billing: ports.billing, events, offeredModels, authBackoff };
}
