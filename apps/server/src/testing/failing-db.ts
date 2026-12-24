import type { Db } from "@open-cowork/core";
import { vi } from "vitest";

/** A query that takes any clause and never settles, as behind a lock. */
const stalled: object = new Proxy(
  {},
  {
    get: (_, key) =>
      String(key).startsWith("execute")
        ? () => new Promise(() => {})
        : () => stalled,
  },
);
const throws = (): never => {
  throw new Error("secret detail");
};

/** A database whose reads of `table` answer with `read`. */
export const failing = (
  db: Db,
  table: string,
  read: () => object = throws,
): Db => ({
  ...db,
  kysely: new Proxy(db.kysely, {
    get(target, key) {
      if (key === "selectFrom")
        return (from: string) => {
          if (from.startsWith(table)) return read();
          return target.selectFrom(from as "app.users");
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }),
});

/** What `ask` answers two seconds after a read of `table` stalls. */
export async function answerWhenStalled<T>(
  db: Db,
  table: string,
  ask: (broken: Db) => Promise<T>,
): Promise<T> {
  const reached = Promise.withResolvers<void>();
  const broken = failing(db, table, () => {
    reached.resolve();
    return stalled;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const answer = ask(broken);
    // The answer itself, if a change means the table is never read: waiting on it would hang with the clock still faked.
    await Promise.race([reached.promise, answer]);
    await vi.advanceTimersByTimeAsync(2_000);
    return await answer;
  } finally {
    vi.useRealTimers();
  }
}
