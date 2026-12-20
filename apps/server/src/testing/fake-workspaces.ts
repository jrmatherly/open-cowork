// Vitest-free, so the remote-session suites can share it.
import type {
  WorkspaceService,
  WorkspaceState,
} from "../workspaces/service.js";

/** `ensure`, `resume` and `status` answering as told; every member starts `suspended`. */
export function fakeWorkspaces(): Pick<
  WorkspaceService,
  "ensure" | "resume" | "status"
> & {
  /** What status and a settled ensure answer. */
  set(userId: string, s: WorkspaceState): void;
  /** Ensure stays pending until the returned release runs. */
  holdEnsure(): () => void;
  /** When set, ensure rejects with it. */
  ensureError: Error | undefined;
  /** "ensure <userId>", "resume <userId>", "status <userId>". */
  calls: string[];
} {
  const states = new Map<string, WorkspaceState>();
  let held: Promise<void> | undefined;
  const fake = {
    calls: [] as string[],
    ensureError: undefined as Error | undefined,
    set: (userId: string, s: WorkspaceState) => void states.set(userId, s),
    holdEnsure() {
      let release = () => {};
      held = new Promise((r) => {
        release = () => {
          held = undefined;
          r();
        };
      });
      return () => release();
    },
    async status(userId: string) {
      fake.calls.push(`status ${userId}`);
      return states.get(userId) ?? "suspended";
    },
    /** A suspended member starts; any other state answers as set. */
    async resume(userId: string) {
      fake.calls.push(`resume ${userId}`);
      const s = states.get(userId) ?? "suspended";
      return s === "suspended" ? "starting" : s;
    },
    async ensure(userId: string) {
      fake.calls.push(`ensure ${userId}`);
      await held;
      if (fake.ensureError !== undefined) throw fake.ensureError;
      return {
        slug: "slug",
        host: "host",
        state: states.get(userId) ?? "starting",
      };
    },
  };
  return fake;
}
