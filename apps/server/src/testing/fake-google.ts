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

/** Google Drive over `files`; it answers with only the `fields` asked for, as Drive does. */
export function fakeGoogle(): {
  fetch: typeof globalThis.fetch;
  files: Map<string, FakeDriveFile>;
  seen: Seen[];
  /** Every later request whose path matches answers `status`, with `reason` as Google's. */
  fail(path: RegExp, status: number, reason?: string): void;
} {
  const files = new Map<string, FakeDriveFile>();
  const failures: { path: RegExp; status: number; reason: string }[] = [];
  const { fetch, seen } = fakeAs((app) => {
    app.use(async (c, next) => {
      const f = failures.find(({ path }) => path.test(c.req.path));
      return f === undefined ? next() : failure(f.status, f.reason);
    });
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
    fail: (path, status, reason = "backendError") =>
      void failures.push({ path, status, reason }),
  };
}
