import { randomUUID } from "node:crypto";
import { isGoogleDriveUploadSessionUrl } from "@open-cowork/contract";
import { z } from "zod";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { COPY } from "./copy.js";
import { mimeTypeOf } from "./mime.js";
import type { DirectUse } from "./policy.js";

const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOADS = "https://www.googleapis.com/upload/drive/v3/files";
const GMAIL = "https://gmail.googleapis.com";
const TIMEOUT_MS = 90_000;
const SLICE_BYTES = 64 * 1024;

/** What the client reads from Google's answer to a finished upload. */
const RECEIPT_FIELDS =
  "id,name,mimeType,modifiedTime,webViewLink,size,md5Checksum,headRevisionId,version";
export const FILE_FIELDS = `${RECEIPT_FIELDS},parents,trashed`;
/** Google's own limit on an export. */
export const EXPORT_MAX_BYTES = 10 * 1024 * 1024;

const driveFileSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  modifiedTime: z.string().optional(),
  webViewLink: z.string().optional(),
  // Drive sends its int64 fields as strings.
  size: z.coerce.number().int().optional(),
  md5Checksum: z.string().optional(),
  headRevisionId: z.string().optional(),
  version: z.string().optional(),
  parents: z.array(z.string()).optional(),
  trashed: z.boolean().optional(),
});
export type DriveFile = z.infer<typeof driveFileSchema>;

/** The revision the client keeps from a pull and sends back on a replace. */
export const revisionOf = (file: DriveFile): string | null =>
  file.headRevisionId ?? file.version ?? null;

/** Our answer to a refusal by Google; `reason` is the one its error body gives. */
export function googleFailure(
  deps: ServerDeps,
  status: number,
  reason: string | null,
  use: DirectUse,
): HttpError {
  const unavailable = new HttpError(
    503,
    "temporarily_unavailable",
    COPY.unavailable,
  );
  const reconnect = new HttpError(
    409,
    "google_reconnect_required",
    COPY.reconnect(`${new URL(deps.config.publicUrl).origin}/connections`),
  );
  if (status === 401) return reconnect;
  // F3: never a 404; the client turns one into a false size-limit message.
  if (status === 404)
    return use === "draft"
      ? new HttpError(409, "gmail_thread_not_found", COPY.threadNotFound)
      : new HttpError(409, "drive_file_not_found", COPY.notFound);
  if (status === 429 || status >= 500) return unavailable;
  // The client retries a pull only on this code: a 416 means the file shrank since it was described.
  if (status !== 403)
    return new HttpError(
      502,
      "google_api_error",
      status < 400 || status === 416 ? COPY.unavailable : COPY.googleRefused,
    );
  switch (reason) {
    case "userRateLimitExceeded":
    case "rateLimitExceeded":
    case "dailyLimitExceeded":
    case "sharingRateLimitExceeded":
      return unavailable;
    case "storageQuotaExceeded":
      return new HttpError(409, "drive_storage_full", COPY.storageFull);
    case "insufficientPermissions":
    case "ACCESS_TOKEN_SCOPE_INSUFFICIENT":
      return reconnect;
    case "accessNotConfigured":
    case "SERVICE_DISABLED":
      deps.log("direct: google api not enabled");
      return new HttpError(502, "google_api_error", COPY.googleUnavailable);
    case "exportSizeLimitExceeded":
      return new HttpError(413, "export_too_large", COPY.exportTooLarge);
    default:
      return use === "draft"
        ? new HttpError(403, "gmail_access_denied", COPY.gmailRefused)
        : new HttpError(403, "drive_access_denied", COPY.driveRefused);
  }
}

type GoogleError = {
  error?: { errors?: { reason?: string }[]; details?: { reason?: string }[] };
} | null;

async function callGoogle(
  deps: ServerDeps,
  token: string,
  url: string,
  use: DirectUse,
  init: {
    method?: "POST" | "PATCH";
    headers?: Record<string, string>;
    body?: string | ReadableStream<Uint8Array>;
    duplex?: "half";
  } = {},
  /** For a call that creates something: what a lost answer or a Google fault throws, since it may have been created. */
  unconfirmed?: HttpError,
): Promise<Response> {
  let r: Response;
  try {
    r = await (deps.fetch ?? fetch)(url, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw (
      unconfirmed ??
      new HttpError(503, "temporarily_unavailable", COPY.unavailable)
    );
  }
  if (r.ok) return r;
  if (unconfirmed && r.status >= 500) throw unconfirmed;
  const { error } = ((await r.json().catch(() => null)) as GoogleError) ?? {};
  const reason = error?.errors?.[0]?.reason ?? error?.details?.[0]?.reason;
  throw googleFailure(deps, r.status, reason ?? null, use);
}

export async function driveFile(
  deps: ServerDeps,
  token: string,
  fileId: string,
): Promise<DriveFile> {
  const r = await callGoogle(
    deps,
    token,
    `${DRIVE_FILES}/${fileId}?fields=${FILE_FIELDS}&supportsAllDrives=true`,
    "download",
  );
  const file = driveFileSchema.safeParse(await r.json().catch(() => null));
  if (!file.success) throw googleFailure(deps, r.status, null, "download");
  return file.data;
}

export function driveMedia(
  deps: ServerDeps,
  token: string,
  fileId: string,
  range: string,
): Promise<Response> {
  return callGoogle(
    deps,
    token,
    `${DRIVE_FILES}/${fileId}?alt=media&supportsAllDrives=true`,
    "download",
    { headers: { range } },
  );
}

/** `files.export` takes only `fileId` and `mimeType`, so no `supportsAllDrives`. */
export function driveExport(
  deps: ServerDeps,
  token: string,
  fileId: string,
  mimeType: string,
): Promise<Response> {
  return callGoogle(
    deps,
    token,
    `${DRIVE_FILES}/${fileId}/export?${new URLSearchParams({ mimeType })}`,
    "download",
  );
}

/** Opens a resumable session, replacing `fileId` when given, and returns the URL the desktop sends the bytes to. */
export async function driveOpenSession(
  deps: ServerDeps,
  token: string,
  s: {
    fileId?: string;
    metadata: Record<string, unknown>;
    mimeType: string;
    size: number;
  },
): Promise<string> {
  // A converted file has its own size, which the client would take for a failed upload.
  const fields =
    s.metadata.mimeType === undefined
      ? RECEIPT_FIELDS
      : RECEIPT_FIELDS.replace(",size,md5Checksum", "");
  const r = await callGoogle(
    deps,
    token,
    `${DRIVE_UPLOADS}${s.fileId === undefined ? "" : `/${s.fileId}`}?uploadType=resumable&supportsAllDrives=true&fields=${fields}`,
    s.fileId === undefined ? "create" : "replace",
    {
      method: s.fileId === undefined ? "POST" : "PATCH",
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": s.mimeType,
        "x-upload-content-length": String(s.size),
      },
      body: JSON.stringify(s.metadata),
    },
  );
  const url = r.headers.get("location") ?? "";
  // F5: the URL is a credential, so neither this error nor any log line names it.
  if (!isGoogleDriveUploadSessionUrl(url)) {
    deps.log("direct: google gave no usable upload session");
    throw new HttpError(502, "invalid_upload_session", COPY.unavailable);
  }
  return url;
}

/** Sends `metadata` and `media` in one request and returns what Google created; an answer without it is unconfirmed too. */
async function createWithMedia<T>(
  deps: ServerDeps,
  token: string,
  url: string,
  use: "create" | "draft",
  metadata: Record<string, unknown>,
  media: { type: string; bytes: Uint8Array },
  schema: z.ZodType<T>,
): Promise<T> {
  const unconfirmed =
    use === "draft"
      ? new HttpError(502, "gmail_draft_unconfirmed", COPY.draftUnconfirmed)
      : new HttpError(502, "drive_upload_unconfirmed", COPY.uploadUnconfirmed);
  const boundary = `ocw_${randomUUID()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${media.type}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const r = await callGoogle(
    deps,
    token,
    url,
    use,
    {
      method: "POST",
      headers: {
        "content-type": `multipart/related; boundary=${boundary}`,
        "content-length": String(
          head.length + media.bytes.length + tail.length,
        ),
      },
      // In slices: a whole buffer would be copied here and again by `fetch`, and 35 MiB three times over got the server OOM-killed.
      duplex: "half",
      body: ReadableStream.from(
        (function* () {
          yield head;
          for (let i = 0; i < media.bytes.length; i += SLICE_BYTES)
            yield media.bytes.subarray(i, i + SLICE_BYTES);
          yield tail;
        })(),
      ),
    },
    unconfirmed,
  );
  const created = schema.safeParse(await r.json().catch(() => null));
  if (!created.success) throw unconfirmed;
  return created.data;
}

export function driveCreateMultipart(
  deps: ServerDeps,
  token: string,
  f: { name: string; type: string; bytes: Uint8Array; folderId?: string },
): Promise<DriveFile> {
  return createWithMedia(
    deps,
    token,
    `${DRIVE_UPLOADS}?uploadType=multipart&supportsAllDrives=true&fields=${RECEIPT_FIELDS}`,
    "create",
    // No `mimeType`, which would ask Drive to convert the file.
    { name: f.name, ...(f.folderId && { parents: [f.folderId] }) },
    { type: mimeTypeOf(f.type), bytes: f.bytes },
    driveFileSchema,
  );
}

const threadSchema = z.object({
  messages: z.array(
    z.object({
      labelIds: z.array(z.string()).default([]),
      payload: z.object({
        headers: z
          .array(z.object({ name: z.string(), value: z.string() }))
          .default([]),
      }),
    }),
  ),
});

/** The ids a reply to the thread's last message names; an unsent draft in the thread is not one to reply to. */
export async function gmailThreadHeaders(
  deps: ServerDeps,
  token: string,
  threadId: string,
): Promise<{ messageId: string; references: string | null }> {
  const r = await callGoogle(
    deps,
    token,
    `${GMAIL}/gmail/v1/users/me/threads/${threadId}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`,
    "draft",
  );
  const thread = threadSchema.safeParse(await r.json().catch(() => null));
  const messages = thread.data?.messages ?? [];
  const last =
    messages.findLast((m) => !m.labelIds.includes("DRAFT")) ?? messages.at(-1);
  const header = (name: string) =>
    last?.payload.headers
      .find((h) => h.name.toLowerCase() === name)
      ?.value.replace(/\s+/g, " ")
      .trim() || null;
  const messageId = header("message-id");
  if (messageId === null) throw googleFailure(deps, r.status, null, "draft");
  return { messageId, references: header("references") };
}

const draftSchema = z.object({
  id: z.string(),
  message: z.object({ id: z.string(), threadId: z.string() }),
});

export async function gmailCreateDraft(
  deps: ServerDeps,
  token: string,
  mime: Uint8Array,
  threadId?: string,
): Promise<{ id: string; messageId: string; threadId: string }> {
  const { id, message } = await createWithMedia(
    deps,
    token,
    `${GMAIL}/upload/gmail/v1/users/me/drafts?uploadType=multipart`,
    "draft",
    { message: { threadId } },
    { type: "message/rfc822", bytes: mime },
    draftSchema,
  );
  return { id, messageId: message.id, threadId: message.threadId };
}
