import { afterEach, expect, test, vi } from "vitest";
import { forEachPostgresPair } from "../testing/index.js";
import { sql, withTx } from "./tx.js";

forEachPostgresPair(
  "a dropped connection on PostgreSQL",
  ({ a, b }) => {
    const uncaught = vi.fn();
    afterEach(() => {
      process.off("uncaughtException", uncaught);
      vi.restoreAllMocks();
    });

    const backend = sql<{ pid: number }>`select pg_backend_pid() as pid`;
    const pidOf = (r: { rows: { pid: number }[] }) => r.rows[0]?.pid;

    test("a_transaction_survives_the_loss_of_its_connection", async () => {
      process.on("uncaughtException", uncaught);
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const tx = withTx(a, async (trx) => {
        const pid = pidOf(await backend.execute(trx));
        await sql`select pg_terminate_backend(${pid})`.execute(b.kysely);
        // No query is running here, as while a vendor answers.
        await vi.waitFor(() => expect(logged).toHaveBeenCalled());
        await expect(sql`select 1`.execute(trx)).rejects.toThrow();
      });
      await expect(tx).rejects.toThrow();
      expect((await sql`select 1`.execute(a.kysely)).rows).toHaveLength(1);
      expect(uncaught).not.toHaveBeenCalled();
      expect(logged.mock.calls).toEqual([
        ["database: connection lost (57P01)"],
      ]);
    });

    test("an_idle_connection_that_drops_is_logged_once", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const pid = pidOf(await backend.execute(a.kysely));
      await sql`select pg_terminate_backend(${pid})`.execute(b.kysely);
      await vi.waitFor(() => expect(logged).toHaveBeenCalled());
      expect(pidOf(await backend.execute(a.kysely))).not.toBe(pid);
      expect(logged.mock.calls).toEqual([
        ["database: connection lost (57P01)"],
      ]);
    });
  },
  { migrate: false },
);
