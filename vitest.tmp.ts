// Copied from AI-OS-MultiUser vitest.tmp.ts @ ff1417a8 (verbatim).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * One temp folder per run, removed when the run ends, so a test that leaves
 * its files behind costs nothing. The name is short: a Unix socket path holds
 * about 100 bytes, and tests put sockets under it.
 */
export default function setup(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "at-"));
  // os.tmpdir() reads TMPDIR, and TEMP or TMP on Windows; workers inherit them.
  for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = dir;
  return () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows refuses a file something still holds open. A leftover folder must not fail a green run.
    }
  };
}
