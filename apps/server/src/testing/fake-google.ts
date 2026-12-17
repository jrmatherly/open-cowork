import { createHash, randomUUID } from "node:crypto";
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

export type FakeGmailMessage = {
  labelIds?: string[];
  headers: Record<string, string>;
};

/** A create with its bytes, as `uploadType=multipart` sends it: the JSON part and the media part. */
export type FakeCreate = {
  contentType: string;
  metadata: Record<string, unknown>;
  type: string;
  bytes: Buffer<ArrayBuffer>;
};

async function readRelated(req: Request): Promise<FakeCreate> {
  const contentType = req.headers.get("content-type") ?? "";
  const boundary = /^multipart\/related; boundary=(\S+)$/.exec(
    contentType,
  )?.[1];
  const bytes = Buffer.from(await req.arrayBuffer());
  if (req.headers.get("content-length") !== String(bytes.length))
    throw new Error("not the content-length of the upload");
  const body = bytes.toString("latin1");
  const [before, json, media, after] = `\r\n${body}`.split(`\r\n--${boundary}`);
  const part = (text = "") => {
    const end = text.indexOf("\r\n\r\n");
    return {
      type: /^\r\nContent-Type: (.*)$/.exec(text.slice(0, end))?.[1] ?? "",
      bytes: Buffer.from(text.slice(end + 4), "latin1"),
    };
  };
  if (before !== "" || after !== "--\r\n" || !part(json).type.includes("json"))
    throw new Error("not a multipart/related upload");
  return {
    contentType,
    metadata: JSON.parse(part(json).bytes.toString()),
    ...part(media),
  };
}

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

/** Google Drive over `files` and Gmail over `threads`; Drive answers with only the `fields` asked for, as the real one does. */
export function fakeGoogle(): {
  fetch: typeof globalThis.fetch;
  files: Map<string, FakeDriveFile>;
  /** Gmail conversations by id, oldest message first. */
  threads: Map<string, FakeGmailMessage[]>;
  /** Every file or draft created in one request. */
  created: FakeCreate[];
  seen: Seen[];
  /** Makes every later upload session answer this `Location` (none for null) instead of a valid one. */
  sessionLocation(value: string | null): void;
  /** Every later request whose path matches answers `status`, with `reason` as Google's. */
  fail(path: RegExp, status: number, reason?: string): void;
} {
  const files = new Map<string, FakeDriveFile>();
  const threads = new Map<string, FakeGmailMessage[]>();
  const created: FakeCreate[] = [];
  const failures: { path: RegExp; status: number; reason: string }[] = [];
  let location: string | null | undefined;
  const session = (path: string) => {
    const url = `https://www.googleapis.com${path}?uploadType=resumable&upload_id=${FAKE_UPLOAD_ID}`;
    const value = location === undefined ? url : location;
    return new Response(null, {
      headers: value === null ? {} : { location: value },
    });
  };
  const describe = (file: FakeDriveFile, fields = "id,name,mimeType") => {
    const { bytes, trashed = false, ...rest } = file;
    const size = file.size ?? bytes?.length;
    const all: Record<string, unknown> = {
      ...rest,
      trashed,
      webViewLink: `https://drive.example.test/${file.id}`,
      // Drive sends its int64 fields as strings.
      size: size === undefined ? undefined : String(size),
      md5Checksum: bytes && createHash("md5").update(bytes).digest("hex"),
    };
    return Object.fromEntries(fields.split(",").map((k) => [k, all[k]]));
  };
  const { fetch, seen } = fakeAs((app) => {
    app.use(async (c, next) => {
      const f = failures.find(({ path }) => path.test(c.req.path));
      return f === undefined ? next() : failure(f.status, f.reason);
    });
    app.post("/upload/drive/v3/files", async (c) => {
      if (c.req.query("uploadType") !== "multipart") return session(c.req.path);
      const upload = await readRelated(c.req.raw);
      created.push(upload);
      const file: FakeDriveFile = {
        id: `created-${randomUUID()}`,
        name: String(upload.metadata.name),
        mimeType: upload.type,
        bytes: new Uint8Array(upload.bytes),
        version: "1",
        parents: (upload.metadata.parents as string[]) ?? ["root"],
        modifiedTime: "2026-12-17T00:00:00.000Z",
      };
      files.set(file.id, file);
      return c.json(describe(file, c.req.query("fields")));
    });
    app.get("/gmail/v1/users/me/threads/:id", (c) => {
      const messages = threads.get(c.req.param("id"));
      if (messages === undefined) return failure(404, "notFound");
      const wanted = (c.req.queries("metadataHeaders") ?? []).map((n) =>
        n.toLowerCase(),
      );
      return c.json({
        id: c.req.param("id"),
        messages: messages.map(({ labelIds, headers }, i) => ({
          id: `m${i}`,
          labelIds,
          payload: {
            headers: Object.entries(headers)
              .filter(([name]) => wanted.includes(name.toLowerCase()))
              .map(([name, value]) => ({ name, value })),
          },
        })),
      });
    });
    app.post("/upload/gmail/v1/users/me/drafts", async (c) => {
      const draft = await readRelated(c.req.raw);
      const { threadId } = draft.metadata.message as { threadId?: string };
      if (threadId !== undefined && !threads.has(threadId))
        return failure(404, "notFound");
      created.push(draft);
      const id = randomUUID();
      return c.json({
        id: `draft-${id}`,
        message: { id: `message-${id}`, threadId: threadId ?? `thread-${id}` },
      });
    });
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
      if (c.req.query("alt") !== "media")
        return c.json(describe(file, c.req.query("fields")));
      const { bytes } = file;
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
    threads,
    created,
    seen,
    sessionLocation: (value) => {
      location = value;
    },
    fail: (path, status, reason = "backendError") =>
      void failures.push({ path, status, reason }),
  };
}
