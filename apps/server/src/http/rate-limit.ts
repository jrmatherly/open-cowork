// Past this many tracked clients, stale ones are swept so the map cannot grow without bound.
export const SWEEP_AT = 10_000;

/**
 * A sliding window per key. In memory, which holds because the server runs
 * as one replica. Returns the seconds to wait, or 0 when the hit is allowed.
 */
export function slidingWindow(
  now: () => number,
  limit: number,
  windowMs: number,
) {
  const hits = new Map<string, number[]>();
  return (key: string): number => {
    const t = now();
    if (hits.size > SWEEP_AT) {
      for (const [k, list] of hits) {
        if ((list.at(-1) ?? 0) <= t - windowMs) hits.delete(k);
      }
    }
    const recent = (hits.get(key) ?? []).filter((h) => h > t - windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      const oldest = recent[0] as number;
      return Math.max(1, Math.ceil((oldest + windowMs - t) / 1000));
    }
    recent.push(t);
    hits.set(key, recent);
    return 0;
  };
}
