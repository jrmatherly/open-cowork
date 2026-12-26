import { HttpError } from "./errors.js";

/** The most a PostgreSQL integer holds. */
export const MAX_INT4 = 2_147_483_647;

/** A `:version` path segment as an int4 id; anything else is 404, since Postgres refuses a larger bind with a 500. */
export function versionParam(raw: string | undefined): number {
  const v = /^[1-9][0-9]{0,9}$/.test(raw ?? "") ? Number(raw) : 0;
  if (v === 0 || v > MAX_INT4) throw new HttpError(404, "not_found");
  return v;
}
