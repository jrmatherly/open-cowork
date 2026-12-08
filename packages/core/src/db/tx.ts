// Copied from AI-OS-MultiUser packages/core/src/db/tx.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { sql, type Transaction } from "kysely";
import type { Db } from "./connect.js";
import type { Database } from "./schema.js";

export { sql };

export type Tx = Transaction<Database>;

// new code: one transaction on the Db's own handle; AI-OS's per-role withUser/withSystem are not carried over.
export function withTx<T>(db: Db, fn: (trx: Tx) => Promise<T>): Promise<T> {
  return db.kysely.transaction().execute(fn);
}
