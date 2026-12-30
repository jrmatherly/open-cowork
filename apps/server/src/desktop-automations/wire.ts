import { z } from "zod";

// What a computer says of a run it claimed. A refused report ends the run or loses its result, so only what we act on is
// checked: free text is clipped where it is stored, and what has the wrong shape is dropped.
const Text = z.string().nullable().catch(null);

export const Heartbeat = z.object({ attempt: z.int() });

export const RunEvent = z
  .object({
    type: z.string(),
    payload: z.record(z.string(), z.unknown()),
  })
  .nullable()
  .catch(null);
export type RunEvent = z.infer<typeof RunEvent>;

export const RunResult = z.object({
  status: z.enum(["succeeded", "failed", "cancelled"]),
  sessionId: Text,
  workspaceId: Text,
  resultSummary: Text,
  usage: z
    .object({ inputTokens: z.unknown(), outputTokens: z.unknown() })
    .catch({ inputTokens: null, outputTokens: null }),
  error: z.object({ code: Text, message: Text }).nullable().catch(null),
});
export type RunResult = z.infer<typeof RunResult>;
