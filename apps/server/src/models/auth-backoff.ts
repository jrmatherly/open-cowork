import { CpaAuthFailed } from "./errors.js";

const WAIT_MS = 15 * 60_000;

/**
 * After the management key is refused once, at most one attempt per 15 minutes.
 * CPA bans an address after five failures, and the ban covers the HTTP API and
 * the usage stream alike, so every client of CPA shares one instance.
 */
export class AuthBackoff {
  private failedAt: number | null = null;
  constructor(
    private readonly o: { now: () => number; log: (line: string) => void },
  ) {}

  /** Throws instead of calling while the last failure is under 15 minutes old. */
  check(): void {
    if (this.failedAt !== null && this.o.now() - this.failedAt < WAIT_MS) {
      throw new CpaAuthFailed();
    }
  }

  failed(): CpaAuthFailed {
    this.failedAt = this.o.now();
    // Never the key.
    this.o.log(
      "warn: cpa_auth_failed; the management key was refused, retrying in 15 minutes",
    );
    return new CpaAuthFailed();
  }

  succeeded(): void {
    this.failedAt = null;
  }
}
