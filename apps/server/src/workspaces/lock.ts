import { type Db, sql } from "@open-cowork/core";

// shortcut: the per-user lock is per process (so are tryWithUserLock's guard and stopStray's re-read); correct while P3 runs one replica, revisit before adding a second.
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

/**
 * `withUserLock`, unless a call for `userId` is queued or running: then null and `fn` never runs.
 * Synchronous, so no await can come between the check and the enqueue.
 */
export function tryWithUserLock<T>(
  userId: string,
  fn: () => Promise<T>,
): Promise<T> | null {
  return chains.has(userId) ? null : withUserLock(userId, fn);
}

/** Session advisory lock: one workspace admission at a time across replicas (roadmap ledger). */
const ADMISSION_LOCK = 7_301_007;

/**
 * One admission at a time: a promise chain for this process and, on Postgres, a blocking
 * session lock on one held connection for every replica. `fn` keeps using `db`'s pool.
 * PGlite holds no connection: its one session would block every query `fn` makes.
 */
export function admissionLock(db: Db): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  const locked = <T>(fn: () => Promise<T>): Promise<T> =>
    db.engine !== "postgres"
      ? fn()
      : db.kysely.connection().execute(async (conn) => {
          await sql`select pg_advisory_lock(${ADMISSION_LOCK})`.execute(conn);
          try {
            return await fn();
          } finally {
            await sql`select pg_advisory_unlock(${ADMISSION_LOCK})`.execute(
              conn,
            );
          }
        });
  return (fn) => {
    const run = chain.then(() => locked(fn));
    chain = run.catch(() => {});
    return run;
  };
}
