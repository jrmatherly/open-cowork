import { randomUUID } from "node:crypto";
import pg from "pg";

const RUN = "OCW_TEST_DB_RUN";
const CONNECT_TIMEOUT_MS = 10_000;
// Every run holds this lock shared while it runs.
const RUNS_LOCK = 0x6f637772; // "ocwr"

/** `cowork_<run>_`: the prefix of every database `freshDatabase` makes in this run. */
export function runPrefix(): string {
  const run = process.env[RUN];
  if (!run || !/^[0-9a-f]{8}$/.test(run)) {
    throw new Error(`${RUN} is unset: run tests through vitest.base.ts`);
  }
  return `cowork_${run}_`;
}

/**
 * Vitest globalSetup (vitest.base.ts): gives the run an id, which workers
 * inherit. Each DROP DATABASE forces an immediate checkpoint that stalls the
 * server for seconds, so no run drops while another (a package under turbo)
 * still runs: the last run to end drops every run's test databases, killed
 * runs' included. A watch-mode run holds the lock until it exits, so every
 * run's databases wait for it.
 */
export default async function setup(): Promise<() => Promise<void>> {
  process.env[RUN] = randomUUID().slice(0, 8);
  // Not testEnv: a package without Postgres suites must not fail in CI here.
  const superUrl = process.env.TEST_PG_URL;
  if (!superUrl) return async () => {};
  // Advisory locks are per database: every run takes it in `postgres`, whatever
  // database TEST_PG_URL names, since the sweep sees the whole server.
  const lockUrl = new URL(superUrl);
  lockUrl.pathname = "/postgres";
  const client = new pg.Client({
    connectionString: lockUrl.toString(),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  // Idle all run: unheard, a dropped connection would exit the run. Losing it
  // also frees the lock, so a run ending meanwhile may sweep this run's databases.
  let lost = false;
  client.on("error", (err: Error & { code?: string }) => {
    lost = true;
    console.error(
      `test databases: lock connection lost (${err.code ?? "no code"})`,
    );
  });
  await client.connect();
  try {
    // Waits while another run's teardown sweeps.
    await client.query("select pg_advisory_lock_shared($1)", [RUNS_LOCK]);
  } catch (e) {
    await client.end();
    throw e;
  }
  return async () => {
    // A later run's teardown sweeps what this one leaves.
    if (lost) return;
    try {
      await client.query("select pg_advisory_unlock_shared($1)", [RUNS_LOCK]);
      const last = await client.query<{ ok: boolean }>(
        "select pg_try_advisory_lock($1) as ok",
        [RUNS_LOCK],
      );
      if (!last.rows[0]?.ok) return;
      const found = await client.query<{ datname: string }>(
        "select datname from pg_database where datname ~ '^cowork_[0-9a-f]{8}_[0-9a-f]{32}$'",
      );
      for (const { datname } of found.rows) {
        // A later run's sweep retries it; a leftover must not fail a green run.
        await client
          .query(`drop database if exists "${datname}" with (force)`)
          .catch((e: { code?: string }) =>
            console.error(
              `test databases: drop failed (${e.code ?? "no code"})`,
            ),
          );
      }
    } finally {
      await client.end();
    }
  };
}
