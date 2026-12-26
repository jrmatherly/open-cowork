type Subscriber = { onWake: () => void; onClose: () => void };

// shortcut: in memory, one replica; a second replica would miss wake-ups and results, falling back to the desktop's 60 s poll and the 30 s wait. Move to LISTEN/NOTIFY before running two.
const subscribers = new Map<string, Set<Subscriber>>();

function close(runnerId: string): void {
  const subs = subscribers.get(runnerId);
  // First, so a stream that unsubscribes as it closes finds nothing.
  subscribers.delete(runnerId);
  for (const s of subs ?? []) s.onClose();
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
    const sub = { onWake, onClose };
    const subs = subscribers.get(runnerId) ?? new Set();
    subscribers.set(runnerId, subs.add(sub));
    return () => {
      subs.delete(sub);
      if (subs.size === 0 && subscribers.get(runnerId) === subs)
        subscribers.delete(runnerId);
    };
  },
  close,
  closeAll(): void {
    for (const id of [...subscribers.keys()]) close(id);
  },
};
