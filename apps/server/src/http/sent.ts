import type { ServerResponse } from "node:http";
import type { Context } from "hono";

/** Undefined for an in-process request. */
const outgoingOf = (c: Context) =>
  (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;

export const readerLeft = (c: Context) => outgoingOf(c)?.destroyed === true;

/** Settles once the response is sent or dropped. A reader who takes longer than `ms` is cut off, after `onDeadline`. */
export const responseSent = (
  c: Context,
  ms: number,
  onDeadline: () => void,
): Promise<void> =>
  new Promise((done) => {
    const out = outgoingOf(c);
    // A reader that already left closes nothing more.
    if (out === undefined || out.destroyed) return done();
    const deadline = setTimeout(() => {
      onDeadline();
      out.destroy();
    }, ms);
    out.once("close", () => {
      clearTimeout(deadline);
      done();
    });
  });
