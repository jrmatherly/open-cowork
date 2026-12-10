import { UpstreamUnavailable } from "./errors.js";

/**
 * Rejects with `UpstreamUnavailable` once `ms` pass. The work goes on; each CPA
 * call has its own 2 s limit, and a key left with `pushed_at` null is finished
 * by the reconciler.
 */
export function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UpstreamUnavailable()), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
