import { z } from "zod";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { COPY } from "./copy.js";
import type { DirectUse } from "./policy.js";

const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";
const TIMEOUT_MS = 90_000;

export const FILE_FIELDS =
  "id,name,mimeType,modifiedTime,webViewLink,size,md5Checksum,headRevisionId,version,parents,trashed";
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
  if (status === 416)
    return new HttpError(416, "invalid_range", COPY.invalidPayload("range"));
  if (status === 429 || status >= 500) return unavailable;
  if (status !== 403)
    return new HttpError(502, "google_api_error", COPY.unavailable);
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
      return new HttpError(403, "drive_access_denied", COPY.driveRefused);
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
  headers: Record<string, string> = {},
): Promise<Response> {
  let r: Response;
  try {
    r = await (deps.fetch ?? fetch)(url, {
      headers: { ...headers, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(503, "temporarily_unavailable", COPY.unavailable);
  }
  if (r.ok) return r;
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
    { range },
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
