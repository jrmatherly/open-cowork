// Copied from AI-OS-MultiUser apps/server/src/deps.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import type { EventEmitter } from "node:events";
import type { Config, Db } from "@open-cowork/core";
import type { AgentService } from "./agents/service.js";
import type { TurnRunner } from "./agents/turns.js";
import type { Auth } from "./auth/auth.js";
import type { AutomationCluster } from "./automations/k8s.js";
import type { AutomationService } from "./automations/service.js";
import type { RunnerCaller } from "./desktop-runners/tokens.js";
import type { Principal } from "./http/principal.js";
import type { PocketIdAdmin } from "./identity/pocket-id.js";
import type { PolicyCluster } from "./mcp/policy/k8s.js";
import type { SkillCanary } from "./mcp/skill-canary.js";
import type { AuthBackoff } from "./models/auth-backoff.js";
import type { BillingClient, LlmKeyService } from "./models/llm-keys.js";
import type { RemoteSessions } from "./remote-sessions/service.js";
import type { SkillCatalog } from "./skills/catalog.js";
import type { WorkspaceService } from "./workspaces/service.js";

export type ServerDeps = {
  config: Config;
  db: Db;
  /** The public host's instance: cookies `__Host-ocw.*` (`ocw.*` on localhost). */
  auth: Auth;
  // new code: the admin host has its own Better Auth instance.
  /** The admin host's instance: cookies `__Host-ocw-admin.*` (`ocw-admin.*` on localhost). */
  adminAuth: Auth;
  log: (line: string) => void;
  now: () => number;
  // new code: P2's revocation handlers.
  /** Run in order after `endAccess` commits; one failing does not stop the next. */
  accessRevoked: Array<(userId: string) => Promise<void>>;
  // new code: set only when `config.mcp` is.
  /** Asks the vendors to revoke every ended connection that still waits for it. Never rejects. */
  revokeVendors?: () => Promise<void>;
  // new code: P2's Pocket ID admin API, for the directory sync.
  pocketId: PocketIdAdmin;
  // new code: P4's ToolHive client, set only when `config.mcp` is; without it the policy routes answer 503.
  policyCluster?: PolicyCluster;
  // new code: P4's outbound calls to upstream OAuth providers; tests inject a fake.
  fetch?: typeof fetch;
  // new code: P5's model keys and budgets, set only when `config.cpa` is.
  models?: {
    keys: LlmKeyService;
    billing: BillingClient;
    /** `key-changed` with `{userId, reason}` once a key lands in CPA (`created` by its creator, else `rotated`, including a key landed late) or is revoked. */
    events: EventEmitter;
    /** Model ids on offer as `key` sees them (any live key when omitted); see `makeOfferedModels`. */
    offeredModels: (key?: string) => Promise<string[]>;
    /** One per process: CPA bans an address after repeated management-key failures on HTTP or RESP. */
    authBackoff: AuthBackoff;
  };
  // new code: P7's per-user workspaces, set only when `config.workspaces` is and the in-cluster Kubernetes config loads.
  workspaces?: WorkspaceService;
  // new code: P8's automations, set only when `config.automations`, `config.mcp` and `models` are and the in-cluster Kubernetes config loads.
  automations?: { service: AutomationService; cluster: AutomationCluster };
  // new code: C2's personal agents, set only where `automations` is (S2).
  agents?: { service: AgentService; turns: TurnRunner };
  // new code: C3's remote sessions, set only where `workspaces`, `models` and the STS secret are; one instance for the loop, the routes and the tools.
  remoteSessions?: RemoteSessions;
  // new code: Phase B's org skills, loaded in the background; empty until a load succeeds.
  skills?: { current(): SkillCatalog };
  // new code: Phase B's check that vMCP serves members our catalog, set only with `config.mcp` and `policyCluster`.
  skillCanary?: SkillCanary;
};

// new code: P2's Principal, set by the require* middleware.
export type AppEnv = {
  // wsOwner: the user whose ws- host this request reached, set only by that host's dispatch.
  Bindings: { wsOwner?: string };
  // new code: `unrouted` is set when no route answered, so the log line can say so.
  Variables: {
    principal?: Principal;
    unrouted?: true;
    // new code: Wave 3 desktop runners. Set by requireRunner.
    runner?: RunnerCaller;
    // new code: Wave 3 desktop automations. When a work request came in, before its token was checked.
    arrivedAt?: Date;
  };
};
