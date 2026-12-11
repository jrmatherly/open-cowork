const chains = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier call for `userId` has settled, so a start never overlaps a stop (the pool.ts `stopping` idea). */
export function withUserLock<T>(
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const run = (chains.get(userId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(
    () => {},
    () => {},
  );
  chains.set(userId, tail);
  void tail.then(() => {
    if (chains.get(userId) === tail) chains.delete(userId);
  });
  return run;
}
