import { randomUUID } from "node:crypto";
import type { Db } from "@open-cowork/core";
import { testConfig } from "@open-cowork/core/testing";
import type { AutomationRow } from "../automations/schema.js";
import type { ServerDeps } from "../deps.js";

/** The deps with every switch desktop automations need, and an automation service no test here calls. */
export const withDesktopAutomations = (
  deps: ServerDeps,
  over: Partial<ServerDeps["config"]> = {},
): ServerDeps => ({
  ...deps,
  config: {
    ...deps.config,
    desktopRunners: true,
    desktopAutomations: true,
    ...over,
  },
  automations: {} as NonNullable<ServerDeps["automations"]>,
});

/** A daily 09:00 UTC automation of `userId` on the computer `runnerRef`. */
export async function seedDesktopAutomation(
  db: Db,
  userId: string,
  over: Partial<AutomationRow> & {
    title?: string;
    archived_at?: Date;
    created_at?: Date;
  } = {},
): Promise<AutomationRow> {
  const id = randomUUID();
  const org_id = testConfig.org.id;
  // A suite on a bare database has no organization yet.
  await db.kysely
    .insertInto("app.orgs")
    .values({ id: org_id, slug: org_id, name: "Org" })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return db.kysely
    .insertInto("app.automations")
    .values({
      id,
      org_id,
      user_id: userId,
      name: `a-${id.slice(0, 8)}`,
      title: "Morning brief",
      cron: "0 9 * * *",
      tz: "UTC",
      prompt: "Summarise my inbox",
      model: "m1",
      cronjob_name: `auto-${id}`,
      active_deadline_seconds: 3600,
      execution_target: "desktop",
      runner_ref: "desktop-runner-1",
      ...over,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}
