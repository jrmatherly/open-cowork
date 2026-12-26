import { z } from "zod";
import { storable } from "../agents/view.js";
import { ACCEPTED_CAPABILITIES, REQUIRED_CAPABILITIES } from "./tokens.js";

// What a computer sends, bounded as the client's own schemas are (packages/contract automations.ts). Unknown fields are dropped.
const text = (max: number) =>
  z.string().trim().min(1).max(max).refine(storable);
const Platform = z.enum(["darwin", "win32", "linux"]);

export const Registration = z.object({
  // Code points, as the database counts them; `max` counts UTF-16 units.
  runnerId: text(160).refine((s) => {
    const n = [...s].length;
    return n >= 8 && n <= 80;
  }),
  protocolVersion: z.literal(1),
  supportedExecutionTargets: z.array(z.literal("desktop")).length(1),
  capabilities: z
    .array(z.enum(ACCEPTED_CAPABILITIES))
    .max(8)
    .refine((has) => REQUIRED_CAPABILITIES.every((c) => has.includes(c)))
    .transform((has) => [...new Set(has)]),
  appVersion: text(80),
  platform: Platform,
  concurrency: z.int().min(1).max(4),
});
export type Registration = z.infer<typeof Registration>;

export const Inventory = z.object({
  computer: z.object({
    label: text(120),
    platform: Platform,
    appVersion: text(80),
  }),
  workspaces: z
    .array(
      z.object({
        workspaceId: text(240),
        name: text(120),
        active: z.boolean(),
        engine: z.enum(["v1", "v2"]),
        defaultModel: z
          .object({
            providerId: text(160),
            modelId: text(160),
            variant: text(60).optional(),
          })
          .nullable(),
        models: z
          .array(
            z.object({
              providerId: text(160),
              modelId: text(160),
              name: text(200),
            }),
          )
          .max(200),
      }),
    )
    .max(50),
});
export type Inventory = z.infer<typeof Inventory>;

/** We never offer `all`, so it counts as `created`, and the sessions it lists are not read. */
export const SessionReport = z
  .object({
    access: z.enum(["off", "created", "all"]),
    chosen: z.boolean().optional(),
  })
  .transform(({ access, chosen }) => ({
    access: access === "off" ? ("off" as const) : ("created" as const),
    chosen: chosen ?? null,
  }));
export type SessionReport = z.infer<typeof SessionReport>;
