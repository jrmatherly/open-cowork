import type { Tx } from "@open-cowork/core";

/** The end of a cancelled run, in our words. */
export const CANCELLED = {
  status: "cancelled",
  error_code: "cancelled",
  error_message: "The run was cancelled.",
} as const;

/** Cancels an automation's queued run at once, and with `running` asks its computer to stop the one in progress. */
export async function stopRuns(
  t: Tx,
  automationId: string,
  now: Date,
  { running }: { running: boolean },
): Promise<void> {
  await t
    .updateTable("app.desktop_automation_runs")
    .set({ ...CANCELLED, finished_at: now })
    .where("automation_id", "=", automationId)
    .where("status", "=", "queued")
    .execute();
  if (running)
    await t
      .updateTable("app.desktop_automation_runs")
      .set({ cancel_requested_at: now })
      .where("automation_id", "=", automationId)
      .where("status", "=", "running")
      .where("cancel_requested_at", "is", null)
      .execute();
}
