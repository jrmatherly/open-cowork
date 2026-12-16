import { Hono } from "hono";
import type { AppEnv } from "../../deps.js";

const COPY = {
  "google-workspace":
    "Direct Drive and Gmail transfers are not available in this organization. Use the organization's google-drive tools instead (download_file_content to read a file, create_file to create one) and the google-gmail create_draft tool for drafts. Large files cannot be moved into or out of the workspace here. Nothing was uploaded, created or changed, so this needs no retry.",
  "microsoft-365":
    "Direct Microsoft 365 transfers are not available in this organization. Use the organization's MCP tools for Microsoft 365 if an administrator has connected them. Nothing was uploaded, created or changed, so this needs no retry.",
  slack:
    "Direct Slack uploads are not available in this organization. Use the organization's MCP tools for Slack if an administrator has connected them. Nothing was uploaded, created or changed, so this needs no retry.",
} as const;

/** The desktop's built-in transfer paths (MIT client v0.18.79), each refused with no session: the answer is fixed and reads no data. */
export const DIRECT_TRANSFER_PATHS = [
  "GET /v1/direct-downloads/google-workspace/drive-files/:id",
  "GET /v1/direct-downloads/google-workspace/drive-files/:id/content",
  "GET /v1/direct-downloads/microsoft-365/drive-files",
  "GET /v1/direct-downloads/microsoft-365/drive-files/content",
  "POST /v1/direct-uploads/google-workspace/drive-files",
  "POST /v1/direct-uploads/google-workspace/drive-upload-sessions",
  "POST /v1/direct-uploads/google-workspace/gmail-drafts",
  "POST /v1/direct-uploads/microsoft-365/drive-upload-sessions",
  "PUT /v1/direct-uploads/microsoft-365/drive-upload-sessions/content",
  "GET /v1/direct-uploads/microsoft-365/drive-upload-sessions/content",
  "POST /v1/direct-uploads/microsoft-365/mail-drafts",
  "POST /v1/direct-uploads/slack/files",
] as const;

export function directTransferRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  for (const entry of DIRECT_TRANSFER_PATHS) {
    const [method = "", path = ""] = entry.split(" ");
    const family = path.split("/")[3] as keyof typeof COPY;
    app.on(method, path, async (c) => {
      // Answering an unread multipart upload resets the connection for some clients (measured from Bun).
      await c.req.raw.body?.pipeTo(new WritableStream()).catch(() => undefined);
      // 409, not 404: the client turns a 404 on the upload-session path into a false size-limit message.
      return c.json(
        { error: "direct_transfer_unsupported", message: COPY[family] },
        409,
      );
    });
  }
  return app;
}
