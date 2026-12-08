// Copied from AI-OS-MultiUser apps/server/src/deps.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import type { Config, Db } from "@open-cowork/core";
import type { Auth } from "./auth/auth.js";

export type ServerDeps = {
  config: Config;
  db: Db;
  auth: Auth;
  log: (line: string) => void;
  now: () => number;
};

// new code: P2 replaces `unknown` with its Principal.
export type AppEnv = { Variables: { principal?: unknown } };
