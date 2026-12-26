import type { RequestComplete } from "./wire.js";

type Subscriber = { onWake: () => void; onClose: () => void };

// shortcut: in memory, one replica; a second replica would miss wake-ups and results, falling back to the desktop's 60 s poll and the 30 s wait. Move to LISTEN/NOTIFY before running two.
const subscribers = new Map<string, Set<Subscriber>>();

type Outcome = RequestComplete | "timeout" | "closed" | "stopping";
/** Calls waiting for a computer's answer, by request id. */
const waiting = new Map<
  string,
  { runnerId: string; end: (o: Outcome) => void }
>();
let stopped = false;

function close(runnerId: string): void {
  const subs = subscribers.get(runnerId);
  // First, so a stream that unsubscribes as it closes finds nothing.
  subscribers.delete(runnerId);
  for (const s of subs ?? []) s.onClose();
  for (const w of [...waiting.values()])
    if (w.runnerId === runnerId) w.end("closed");
}

/** Tells a runner's open event streams about new work, and ends them when the runner is revoked. */
export const runnerHub = {
  notify(runnerId: string): void {
    for (const s of [...(subscribers.get(runnerId) ?? [])]) s.onWake();
  },
  /** Returns its unsubscribe, which does not call `onClose`. */
  subscribe(
    runnerId: string,
    onWake: () => void,
    onClose: () => void,
  ): () => void {
    if (stopped) {
      onClose();
      return () => {};
    }
    const sub = { onWake, onClose };
    const subs = subscribers.get(runnerId) ?? new Set();
    subscribers.set(runnerId, subs.add(sub));
    return () => {
      subs.delete(sub);
      if (subs.size === 0 && subscribers.get(runnerId) === subs)
        subscribers.delete(runnerId);
    };
  },
  /** The computer's answer to a request; "closed" when its runner ends first, "stopping" when this server does. */
  waitFor(runnerId: string, requestId: string, ms: number): Promise<Outcome> {
    if (stopped) return Promise.resolve("stopping");
    return new Promise((resolve) => {
      const end = (o: Outcome) => {
        clearTimeout(timer);
        waiting.delete(requestId);
        resolve(o);
      };
      const timer = setTimeout(end, ms, "timeout");
      waiting.set(requestId, { runnerId, end });
    });
  },
  /** Hands the answer to the waiting call, if it still waits. */
  settle(requestId: string, outcome: RequestComplete | "closed"): void {
    waiting.get(requestId)?.end(outcome);
  },
  close,
  /** For the server's shutdown: ends every stream and wait, and each that a request under way still opens. */
  stop(): void {
    stopped = true;
    for (const w of [...waiting.values()]) w.end("stopping");
    for (const id of [...subscribers.keys()]) close(id);
  },
};
