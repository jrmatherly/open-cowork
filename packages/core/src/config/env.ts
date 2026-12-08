// Copied from AI-OS-MultiUser packages/core/src/config/env.ts @ ff1417a8 (verbatim).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { readFileSync } from "node:fs";
import type { z } from "zod";

export class ConfigError extends Error {
  override name = "ConfigError";
  /** The fields that failed, such as ["certificate"], for a form to point at. */
  constructor(
    message: string,
    readonly fields: string[] = [],
  ) {
    super(message);
  }
}

/** Reads NAME, or the file NAME_FILE points at. An empty value counts as unset. */
export function readEnv(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const direct = env[name] || undefined;
  const file = env[`${name}_FILE`] || undefined;
  if (direct !== undefined && file !== undefined) {
    throw new ConfigError(`Set ${name} or ${name}_FILE, not both`);
  }
  if (file === undefined) return direct;
  try {
    return readFileSync(file, "utf8").trimEnd() || undefined;
  } catch {
    throw new ConfigError(`${name}_FILE cannot be read`);
  }
}

// Reads only the variables `s` names, so a variable outside it is never touched.
export function parse<S extends z.ZodObject>(
  s: S,
  env: NodeJS.ProcessEnv,
): z.output<S> {
  const raw = Object.fromEntries(
    Object.keys(s.shape).map((name) => [name, readEnv(name, env)]),
  );
  const result = s.safeParse(raw);
  if (!result.success) {
    // Built from variable names only, so no value reaches the message.
    const names = new Set(result.error.issues.map((i) => String(i.path[0])));
    throw new ConfigError(`Missing or invalid: ${[...names].join(", ")}`);
  }
  return result.data;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLocalhost(url: string): boolean {
  return URL.canParse(url) && LOCAL_HOSTS.has(new URL(url).hostname);
}

/** https anywhere, http only on a local host. */
export function isSecureUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol } = new URL(url);
  return protocol === "https:" || (protocol === "http:" && isLocalhost(url));
}
