// Copied from different-ai/openwork apps/server/src/extensions/drive-files.ts @ v0.18.81 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the Google describe parser is copied. Local stub: ApiError (from ../errors.js).
import { GOOGLE_DRIVE_PULL_MAX_BYTES } from "./google-drive-upload.js";

// new code: local stub; the contract only needs to know that the client threw.
class ApiError extends Error {
  constructor(_status: number, _code: string, message: string) {
    super(message);
  }
}

type DownloadInfo = {
  file: { id: string; driveId: string; name: string; mimeType: string; native: boolean; revision: string | null; md5Checksum: string | null; size: number | null; webViewLink: string | null; parents: string[] };
  download: { format: string | null; mimeType: string; extension: string | null; size: number | null; exported: boolean; maxBytes: number };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown) {
  return typeof value === "string" ? value : null;
}

function parseDownloadInfo(payload: Record<string, unknown>): DownloadInfo {
  const file = payload.file;
  const download = payload.download;
  if (!isRecord(file) || !isRecord(download) || typeof file.id !== "string" || typeof file.name !== "string" || typeof file.mimeType !== "string" || typeof download.mimeType !== "string") {
    throw new ApiError(502, "cloud_drive_failed", "OpenWork Cloud returned an invalid Drive file description.");
  }
  const size = typeof download.size === "number" && Number.isSafeInteger(download.size) ? download.size : null;
  return {
    file: {
      id: file.id, driveId: "", name: file.name, mimeType: file.mimeType, native: file.native === true,
      revision: stringOrNull(file.revision), md5Checksum: stringOrNull(file.md5Checksum),
      size: typeof file.size === "number" ? file.size : null, webViewLink: stringOrNull(file.webViewLink),
      parents: Array.isArray(file.parents) ? file.parents.filter((parent): parent is string => typeof parent === "string") : [],
    },
    download: {
      format: stringOrNull(download.format), mimeType: download.mimeType, extension: stringOrNull(download.extension), size,
      exported: download.exported === true,
      maxBytes: typeof download.maxBytes === "number" ? Math.min(download.maxBytes, GOOGLE_DRIVE_PULL_MAX_BYTES) : GOOGLE_DRIVE_PULL_MAX_BYTES,
    },
  };
}

// new code: the source keeps it private.
export { parseDownloadInfo };
