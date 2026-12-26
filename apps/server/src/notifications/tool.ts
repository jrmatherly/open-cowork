import {
  NOTIFICATION_KEY_MAX,
  NOTIFICATION_MESSAGE_MAX,
  NOTIFICATION_TITLE_MAX,
} from "@open-cowork/contract";
import { z } from "zod";
import { storable } from "../agents/view.js";
import { HttpError } from "../http/errors.js";
import type { MemberTool } from "../member-tools/mcp.js";
import { sendNotification } from "./service.js";

const TEXT = "Text cannot contain a NUL character or broken Unicode.";

const NotifyInput = z.strictObject({
  message: z
    .string()
    .trim()
    .min(1)
    .max(NOTIFICATION_MESSAGE_MAX)
    .refine(storable, TEXT)
    .describe(
      "What happened and what, if anything, the member should do. Plain text; links are not clickable.",
    ),
  title: z
    .string()
    .trim()
    .min(1)
    .max(NOTIFICATION_TITLE_MAX)
    .refine(storable, TEXT)
    .optional()
    .describe(
      "Optional headline, up to 120 characters. Without it, the first line of the message is used.",
    ),
  // Stored as `k:<key>` text, so a NUL here would be a 500.
  key: z
    .string()
    .trim()
    .min(1)
    .max(NOTIFICATION_KEY_MAX)
    .refine(storable, TEXT)
    .optional()
    .describe(
      "Optional stable name for this notice, such as build-main. A second notice with the same key within a day is not sent again.",
    ),
});

export const notifyTool: MemberTool<typeof NotifyInput> = {
  name: "notify",
  description:
    "Send the member a short notification that appears in their OpenWork desktop app. Use it only when the member asked to be told, or when something needs their action and they may not be watching this conversation. Do not use it for routine progress.",
  input: NotifyInput,
  readOnly: false,
  clients: ["desktop", "cli", "workspace", "automation"],
  async run(deps, caller, args) {
    // `clients` already refuses them; this narrows the type.
    if (caller.kind === "artifact" || caller.kind === "app-host")
      throw new HttpError(403, "client_not_allowed");
    const { result } = await sendNotification(
      deps,
      {
        userId: caller.userId,
        clientKind: caller.kind,
        subjectRef: caller.subjectRef,
      },
      args,
    );
    return result === "delivered"
      ? "Sent to the member's OpenWork desktop app."
      : "The same notification was sent in the last day, so it was not sent again.";
  },
};
