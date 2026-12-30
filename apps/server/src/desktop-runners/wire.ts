import { z } from "zod";
import { storable } from "../agents/view.js";
import { MAX_INT4 } from "../http/version-param.js";
import { ACCEPTED_CAPABILITIES, REQUIRED_CAPABILITIES } from "./tokens.js";

// What a computer sends, bounded as the client's own schemas are (packages/contract automations.ts). Unknown fields are dropped.
const text = (max: number) =>
  z.string().trim().min(1).max(max).refine(storable);
const Platform = z.enum(["darwin", "win32", "linux"]);

const registrationOf = (accepted: readonly string[]) =>
  z.object({
    // Code points, as the database counts them; `max` counts UTF-16 units.
    runnerId: text(160).refine((s) => {
      const n = [...s].length;
      return n >= 8 && n <= 80;
    }),
    protocolVersion: z.literal(1),
    supportedExecutionTargets: z.array(z.literal("desktop")).length(1),
    capabilities: z
      .array(z.enum(accepted))
      .max(8)
      .refine((has) => REQUIRED_CAPABILITIES.every((c) => has.includes(c)))
      .transform((has) => [...new Set(has)]),
    appVersion: text(80),
    platform: Platform,
    concurrency: z.int().min(1).max(4),
  });
export const Registration = registrationOf(ACCEPTED_CAPABILITIES);
export type Registration = z.infer<typeof Registration>;
/** A desktop with automations on adds a capability the session route still refuses, as it always did. */
export const AutomationRegistration = registrationOf([
  ...ACCEPTED_CAPABILITIES,
  "model_attention_v1",
]);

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

const ComputerError = z.object({ code: z.string(), message: z.string() });

/** What a computer says of a command it claimed. Its own words are clipped where they are stored, not refused. */
export const CommandComplete = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("delivered"),
    sessionId: text(240),
    workspaceId: text(240),
  }),
  z.object({ status: z.literal("failed"), error: ComputerError }),
]);
export type CommandComplete = z.infer<typeof CommandComplete>;

const Pending = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("permission"),
    requestId: text(240),
    title: z.string(),
    detail: z.string(),
    command: z.string().optional(),
  }),
  z.object({
    kind: z.literal("question"),
    requestId: text(240),
    questions: z
      .array(
        z.object({
          header: z.string(),
          question: z.string(),
          options: z.array(
            z.object({ label: z.string(), description: z.string() }),
          ),
          multiple: z.boolean(),
          custom: z.boolean(),
        }),
      )
      .min(1),
  }),
]);

/** A task's state on its computer. The transcript it may carry as `tail` is dropped unread. */
export const Progress = z.object({
  status: z.enum(["running", "waiting", "idle", "error"]),
  waitingFor: z.enum(["permission", "question"]).nullish(),
  finalText: z.string().optional(),
  error: ComputerError.nullish(),
  messageCount: z.int().min(0).max(MAX_INT4).optional(),
  latestStep: z.string().nullish(),
  pending: Pending.nullish(),
  observedAt: z.int().min(0),
});
export type Progress = z.infer<typeof Progress>;

// Relayed to the member's app as it came, so only what the app can't do without is checked.
const ReadResult = z
  .looseObject({
    title: z.string().max(240).nullable(),
    status: z.enum(["running", "waiting", "idle", "error"]),
    waitingFor: z.enum(["permission", "question"]).nullable(),
    lastError: ComputerError.nullable(),
    messageCount: z.int().min(0),
    from: z.enum(["start", "end"]),
    messages: z
      .array(z.looseObject({ id: z.string(), text: z.string() }))
      .max(100),
    nextCursor: z.string().max(160).nullable(),
  })
  // Our callers tell a refusal by this key.
  .refine((r) => !("error" in r));

/** What a computer says of a follow-up it claimed. */
export const RequestComplete = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("done"),
    outcome: z.discriminatedUnion("action", [
      z.object({ action: z.literal("read"), result: ReadResult }),
      z.object({
        action: z.literal("send"),
        result: z.object({
          messageId: text(160).nullable(),
          alreadyPresent: z.boolean(),
        }),
      }),
      z.object({
        action: z.literal("stop"),
        result: z.object({
          stopped: z.boolean(),
          reason: z.literal("different_turn").nullable(),
        }),
      }),
      z.object({
        action: z.literal("answer"),
        result: z.object({
          requestId: z.string().max(240),
          alreadyAnswered: z.boolean(),
        }),
      }),
    ]),
  }),
  z.object({ status: z.literal("failed"), error: ComputerError }),
]);
export type RequestComplete = z.infer<typeof RequestComplete>;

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
