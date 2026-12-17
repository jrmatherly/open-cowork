import { createHash } from "node:crypto";
import { fakeAs, type Seen } from "./upstream.js";

export type FakeDriveFile = {
  id: string;
  name: string;
  mimeType: string;
  bytes?: Uint8Array<ArrayBuffer>;
  /** Stands in for `bytes.length`, for a file too large to hold. */
  size?: number;
  headRevisionId?: string;
  version: string;
  parents: string[];
  modifiedTime: string;
  trashed?: boolean;
};

/** Google's error body, as the Drive "Resolve errors" page shows it. */
const failure = (status: number, reason: string) =>
  Response.json(
    {
      error: {
        code: status,
        message: `google text ${reason}`,
        errors: [
          { domain: "global", reason, message: `google text ${reason}` },
        ],
      },
    },
    { status },
  );

/** In every session URL the fake gives, so a test can look for it where it must not be (F5). */
export const FAKE_UPLOAD_ID = "fake-upload-secret";

/** Google Drive over `files`; it answers with only the `fields` asked for, as Drive does. */
export function fakeGoogle(): {
  fetch: typeof globalThis.fetch;
  files: Map<string, FakeDriveFile>;
  seen: Seen[];
  /** Makes every later upload session answer this `Location` (none for null) instead of a valid one. */
  sessionLocation(value: string | null): void;
  /** Every later request whose path matches answers `status`, with `reason` as Google's. */
  fail(path: RegExp, status: number, reason?: string): void;
} {
  const files = new Map<string, FakeDriveFile>();
  const failures: { path: RegExp; status: number; reason: string }[] = [];
  let location: string | null | undefined;
  const session = (path: string) => {
    const url = `https://www.googleapis.com${path}?uploadType=resumable&upload_id=${FAKE_UPLOAD_ID}`;
    const value = location === undefined ? url : location;
    return new Response(null, {
      headers: value === null ? {} : { location: value },
    });
  };
  const { fetch, seen } = fakeAs((app) => {
    app.use(async (c, next) => {
      const f = failures.find(({ path }) => path.test(c.req.path));
      return f === undefined ? next() : failure(f.status, f.reason);
    });
    app.post("/upload/drive/v3/files", (c) => session(c.req.path));
    app.patch("/upload/drive/v3/files/:id", (c) =>
      files.has(c.req.param("id"))
        ? session(c.req.path)
        : failure(404, "notFound"),
    );
    app.get("/drive/v3/files/:id/export", (c) => {
      const file = files.get(c.req.param("id"));
      if (file === undefined) return failure(404, "notFound");
      const type = c.req.query("mimeType") ?? "";
      return c.body(`${file.id} as ${type}`, 200, { "content-type": type });
    });
    app.get("/drive/v3/files/:id", (c) => {
      const file = files.get(c.req.param("id"));
      if (file === undefined) return failure(404, "notFound");
      const { bytes, trashed = false, ...rest } = file;
      if (c.req.query("alt") !== "media") {
        const size = file.size ?? bytes?.length;
        const all: Record<string, unknown> = {
          ...rest,
          trashed,
          webViewLink: `https://drive.example.test/${file.id}`,
          // Drive sends its int64 fields as strings.
          size: size === undefined ? undefined : String(size),
          md5Checksum: bytes && createHash("md5").update(bytes).digest("hex"),
        };
        const fields = (c.req.query("fields") ?? "id,name,mimeType").split(",");
        return c.json(Object.fromEntries(fields.map((k) => [k, all[k]])));
      }
      if (bytes === undefined) return failure(403, "fileNotDownloadable");
      const range = /^bytes=(\d+)-(\d+)$/.exec(c.req.header("range") ?? "");
      if (range === null) return c.body(bytes);
      const start = Number(range[1]);
      if (start >= bytes.length)
        return failure(416, "requestedRangeNotSatisfiable");
      const end = Math.min(Number(range[2]), bytes.length - 1);
      return c.body(bytes.slice(start, end + 1), 206, {
        "content-type": file.mimeType,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
      });
    });
  });
  return {
    fetch,
    files,
    seen,
    sessionLocation: (value) => {
      location = value;
    },
    fail: (path, status, reason = "backendError") =>
      void failures.push({ path, status, reason }),
  };
}
