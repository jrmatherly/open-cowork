import { expect, test } from "vitest";
import {
  accepts,
  GOOGLE_DRIVE_CONVERTIBLE_MIME_TYPES,
  GOOGLE_DRIVE_EXPORT_FORMATS,
  GOOGLE_DRIVE_PULL_CHUNK_BYTES,
  GOOGLE_DRIVE_PULL_MAX_BYTES,
  GOOGLE_DRIVE_UPLOAD_MAX_BYTES,
  isGoogleDriveUploadSessionUrl,
} from "./index.js";

const SHEET = "application/vnd.google-apps.spreadsheet";
const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const blob = {
  file: {
    id: "file_1",
    name: "report.pdf",
    mimeType: "application/pdf",
    native: false,
    revision: "7",
    md5Checksum: "0123456789abcdef0123456789abcdef",
    size: 1234,
    webViewLink: "https://drive.example.test/file_1",
    parents: ["folder_1"],
  },
  download: {
    format: null,
    mimeType: "application/pdf",
    extension: ".pdf",
    size: 1234,
    exported: false,
    maxBytes: GOOGLE_DRIVE_PULL_MAX_BYTES,
  },
};

const sheetExport = {
  file: {
    id: "sheet_1",
    name: "Budget",
    mimeType: SHEET,
    native: true,
    revision: "12",
    md5Checksum: null,
    size: null,
    webViewLink: "https://docs.example.test/sheet_1",
    parents: [],
  },
  download: {
    format: "xlsx",
    mimeType: XLSX,
    extension: ".xlsx",
    size: null,
    exported: true,
    maxBytes: GOOGLE_DRIVE_PULL_MAX_BYTES,
  },
};

test("drive_describe_accepts_blob_and_export_shapes", () => {
  expect(accepts.driveDescribe(blob)).toBe(true);
  expect(accepts.driveDescribe(sheetExport)).toBe(true);
});

test("drive_describe_rejects_missing_download", () => {
  expect(accepts.driveDescribe({ file: blob.file })).toBe(false);
  expect(accepts.driveDescribe(null)).toBe(false);
});

test.each([
  ["file", "revision", 7],
  ["file", "md5Checksum", 1],
  ["file", "webViewLink", undefined],
  ["download", "extension", 1],
  ["download", "size", "1234"],
  ["file", "native", undefined],
  ["file", "parents", "folder_1"],
  ["download", "format", 7],
  ["download", "exported", "true"],
  ["download", "maxBytes", undefined],
] as const)(
  "drive_describe_rejects_a_silently_changed_field: %s.%s",
  (part, key, value) => {
    const body = { ...blob, [part]: { ...blob[part], [key]: value } };
    expect(accepts.driveDescribe(body)).toBe(false);
  },
);

const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const session = (uploadUrl: string) => ({ uploadUrl, size: 10 });

test("upload_session_url_must_be_googles", () => {
  const query = "?uploadType=resumable&upload_id=x";
  for (const url of [`${UPLOAD}${query}`, `${UPLOAD}/abc_1${query}`]) {
    expect(isGoogleDriveUploadSessionUrl(url)).toBe(true);
    expect(accepts.driveUploadSession(session(url), 10)).toBe(true);
    expect(accepts.driveUploadSession(session(url), 11)).toBe(false);
  }
  for (const url of [
    `https://evil.example/upload/drive/v3/files${query}`,
    `${UPLOAD}?uploadType=resumable`,
    `${UPLOAD}?uploadType=multipart&upload_id=x`,
  ])
    expect(accepts.driveUploadSession(session(url), 10)).toBe(false);
});

test("upload_session_replaces_names_the_previous_revision", () => {
  const body = session(`${UPLOAD}/abc_1?uploadType=resumable&upload_id=x`);
  for (const previousRevision of ["7", null])
    expect(
      accepts.driveUploadSession(
        { ...body, replaces: { previousRevision } },
        10,
      ),
    ).toBe(true);
  for (const replaces of [null, {}, { previousRevision: 7 }])
    expect(accepts.driveUploadSession({ ...body, replaces }, 10)).toBe(false);
});

test("desktop_config_strict_rejects_bad_brand_url", () => {
  expect(accepts.desktopConfigStrict({ brandLogoUrl: "not a url" })).toBe(
    false,
  );
  // Only the full schema reads this field, so it tells that schema from desktopBrandFieldsSchema.
  expect(
    accepts.desktopConfigStrict({
      fileSendPermissions: {
        enabled: "yes",
        organizationId: "o",
        memberId: "m",
      },
    }),
  ).toBe(false);
  expect(
    accepts.desktopConfigStrict({
      connectEnabled: true,
      fileSendPermissions: {
        enabled: true,
        organizationId: "o",
        memberId: "m",
      },
    }),
  ).toBe(true);
});

test("transfer constants reach the package entry", () => {
  expect(GOOGLE_DRIVE_UPLOAD_MAX_BYTES).toBe(5 * 1024 ** 4);
  expect(GOOGLE_DRIVE_PULL_MAX_BYTES).toBe(250 * 1024 * 1024);
  expect(GOOGLE_DRIVE_PULL_CHUNK_BYTES).toBe(8 * 1024 * 1024);
  expect(GOOGLE_DRIVE_EXPORT_FORMATS[SHEET]?.xlsx).toEqual({
    mimeType: XLSX,
    extension: ".xlsx",
  });
  expect(GOOGLE_DRIVE_CONVERTIBLE_MIME_TYPES).toContain(SHEET);
});
