import {
  GOOGLE_DRIVE_CONVERTIBLE_MIME_TYPES,
  GOOGLE_DRIVE_EXPORT_FORMATS,
  GOOGLE_DRIVE_PULL_CHUNK_BYTES,
  GOOGLE_DRIVE_PULL_MAX_BYTES,
  GOOGLE_DRIVE_UPLOAD_MAX_BYTES,
} from "@open-cowork/contract";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { drainBody } from "../http/routes/direct-transfers.js";
import { type DirectCaller, directCaller } from "./caller.js";
import { COPY } from "./copy.js";
import {
  type DriveFile,
  driveCreateMultipart,
  driveExport,
  driveFile,
  driveMedia,
  driveOpenSession,
  EXPORT_MAX_BYTES,
  gmailCreateDraft,
  gmailThreadHeaders,
  revisionOf,
} from "./google.js";
import { buildDraftMime, MIME_TYPE, ONE_LINE, RECIPIENTS } from "./mime.js";
import {
  authorizeDirect,
  type DirectUse,
  directAudit,
  directAuditHourly,
  googleAccess,
} from "./policy.js";

export const FILE_ID = /^[A-Za-z0-9_-]{1,512}$/;

const sessionSchema = z
  .object({
    name: z.string().min(1).max(1024),
    size: z.number().int().min(1).max(GOOGLE_DRIVE_UPLOAD_MAX_BYTES),
    mimeType: z.string().max(255).regex(MIME_TYPE),
    folderId: z.string().regex(FILE_ID).optional(),
    fileId: z.string().regex(FILE_ID).optional(),
    baseRevision: z.string().min(1).max(512).optional(),
    convertTo: z.enum(GOOGLE_DRIVE_CONVERTIBLE_MIME_TYPES).optional(),
    connectionId: z.string().optional(),
  })
  .refine(
    (b) =>
      b.fileId === undefined ||
      (b.baseRevision !== undefined &&
        b.folderId === undefined &&
        b.convertTo === undefined),
    { path: ["fileId"] },
  );

/** The client's cap on the files of one request. */
export const DIRECT_FILES_MAX_BYTES = 4 * 1024 * 1024;
/** Room for the part headers and the `payload` field too. */
export const DIRECT_MULTIPART_MAX_BYTES = DIRECT_FILES_MAX_BYTES + 512 * 1024;
const DRAFT_BODY_MAX_BYTES = 256 * 1024;

const uploadSchema = z.object({
  file: z.instanceof(File),
  folderId: z.string().regex(FILE_ID).optional(),
  connectionId: z.string().optional(),
});
const draftFormSchema = z.object({
  // `parseBody` gives one file alone and several as an array.
  file: z.preprocess(
    (v) => [v].flat(),
    z
      .array(z.instanceof(File))
      .min(1)
      .max(10)
      .refine((files) => files.every((f) => ONE_LINE.test(f.name))),
  ),
  payload: z.string(),
});
const recipients = z.string().max(4000).regex(RECIPIENTS);
export const draftSchema = z.object({
  to: recipients.min(1),
  cc: recipients.optional(),
  bcc: recipients.optional(),
  subject: z.string().max(998).regex(ONE_LINE),
  body: z.string().refine((s) => Buffer.byteLength(s) <= DRAFT_BODY_MAX_BYTES),
  threadId: z
    .string()
    .regex(/^[A-Za-z0-9]{1,64}$/)
    .optional(),
  connectionId: z.string().optional(),
});

const invalidPayload = (fields: string) =>
  new HttpError(400, "invalid_payload", COPY.invalidPayload(fields));
const tooLarge = () =>
  new HttpError(413, "payload_too_large", COPY.tooLargeUpload);

/** `raw` as `schema` describes, or 400 naming the fields that failed, never their values; `whole` names the input itself. */
export function parseInput<T>(
  raw: unknown,
  schema: z.ZodType<T>,
  whole = "body",
): T {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  const fields = new Set(r.error.issues.map((i) => i.path[0] ?? whole));
  throw invalidPayload([...fields].join(", "));
}

/** `parseInput` of JSON text. */
function parsePayload<T>(
  text: string,
  schema: z.ZodType<T>,
  whole?: string,
): T {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalidPayload(whole ?? "body");
  }
  return parseInput(raw, schema, whole);
}

/** The files' total size, or 413 over the client's cap. */
function totalSize(files: File[]): number {
  const size = files.reduce((n, f) => n + f.size, 0);
  if (size > DIRECT_FILES_MAX_BYTES) throw tooLarge();
  return size;
}

const readFile = async (f: File) => ({
  name: f.name,
  type: f.type,
  bytes: new Uint8Array(await f.arrayBuffer()),
});

const multipartLimit = bodyLimit({
  maxSize: DIRECT_MULTIPART_MAX_BYTES,
  onError: () => {
    throw tooLarge();
  },
});

/** How `file` is pulled, or the refusal; `format` is the one the client asked for. */
export function downloadOf(file: DriveFile, format: string | undefined) {
  if (file.trashed)
    throw new HttpError(409, "drive_file_trashed", COPY.trashed);
  const formats = GOOGLE_DRIVE_EXPORT_FORMATS[file.mimeType];
  if (formats !== undefined) {
    const names = Object.keys(formats);
    const name = names.find((n) => format === undefined || n === format);
    const found = name === undefined ? undefined : formats[name];
    if (name === undefined || found === undefined)
      throw new HttpError(
        400,
        "unsupported_format",
        COPY.formats(names.join(", ")),
      );
    return {
      format: name,
      mimeType: found.mimeType,
      extension: found.extension,
      size: null,
      exported: true,
      maxBytes: EXPORT_MAX_BYTES,
    };
  }
  if (file.mimeType.startsWith("application/vnd.google-apps."))
    throw new HttpError(400, "not_downloadable", COPY.notDownloadable);
  if (format !== undefined)
    throw new HttpError(400, "format_not_applicable", COPY.noConversion);
  if ((file.size ?? 0) > GOOGLE_DRIVE_PULL_MAX_BYTES)
    throw new HttpError(413, "file_too_large", COPY.tooLargePull);
  return {
    format: null,
    mimeType: file.mimeType,
    extension: null,
    size: file.size ?? null,
    exported: false,
    maxBytes: GOOGLE_DRIVE_PULL_MAX_BYTES,
  };
}

/** F8: content needs a range of at most one chunk, which bounds each request with no metadata call. */
function boundedRange(header: string | undefined): string {
  const m = /^bytes=(\d+)-(\d+)$/.exec(header ?? "");
  const start = Number(m?.[1]);
  const end = Number(m?.[2]);
  if (
    m === null ||
    end < start ||
    end - start + 1 > GOOGLE_DRIVE_PULL_CHUNK_BYTES ||
    end >= GOOGLE_DRIVE_PULL_MAX_BYTES
  )
    throw new HttpError(416, "invalid_range", COPY.invalidPayload("range"));
  return m[0];
}

/** Google's bytes as they arrive, with `headers`. */
const streamed = (r: Response, headers: Record<string, string>) =>
  new Response(r.body, {
    status: r.status,
    headers: { ...headers, "cache-control": "no-store, no-transform" },
  });

/** For after Google's success: the file or draft exists, so a failed audit is logged, as a 500 would invite a duplicate. */
export const auditCreated = (
  deps: ServerDeps,
  caller: DirectCaller,
  e: Parameters<typeof directAudit>[2],
) =>
  directAudit(deps, caller, e).catch((err: Error) =>
    deps.log(`direct: no audit row for ${e.action} ${e.targetId}: ${err.name}`),
  );

/** The headers that make a draft a reply in `threadId`; none without one. */
export async function replyHeaders(
  deps: ServerDeps,
  token: string,
  threadId: string | undefined,
) {
  if (threadId === undefined) return {};
  const thread = await gmailThreadHeaders(deps, token, threadId);
  return {
    inReplyTo: thread.messageId,
    references: `${thread.references ?? ""} ${thread.messageId}`.trim(),
  };
}

/** The desktop's built-in Drive transfers, with the member's own Google token. */
export function googleDirectRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const path = "/v1/direct-downloads/google-workspace/drive-files/:id";

  /** The checks both downloads share, in order: token, policy, input, Google connection. */
  async function download(c: Context<AppEnv>): Promise<{
    caller: DirectCaller;
    token: string;
    fileId: string;
    format: string | undefined;
  }> {
    const caller = await directCaller(deps, c.req.header("authorization"));
    await authorizeDirect(deps, caller, "download");
    const fileId = c.req.param("id") ?? "";
    if (!FILE_ID.test(fileId))
      throw new HttpError(
        400,
        "invalid_payload",
        COPY.invalidPayload("fileId"),
      );
    const token = await googleAccess(deps, caller, {
      connectionId: c.req.query("connectionId"),
    });
    return { caller, token, fileId, format: c.req.query("format") };
  }

  app.get(path, async (c) => {
    const { token, fileId, format } = await download(c);
    const file = await driveFile(deps, token, fileId);
    const how = downloadOf(file, format);
    return c.json({
      file: {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        native: how.exported,
        revision: revisionOf(file),
        md5Checksum: file.md5Checksum ?? null,
        size: file.size ?? null,
        webViewLink: file.webViewLink ?? null,
        parents: file.parents ?? [],
      },
      download: how,
    });
  });

  app.get(`${path}/content`, async (c) => {
    const { caller, token, fileId, format } = await download(c);
    const audit = () =>
      directAuditHourly(
        deps,
        caller,
        {
          action: "direct.download",
          targetType: "drive_file",
          targetId: fileId,
          after: { exported: format !== undefined, format: format ?? null },
        },
        "ok",
      );
    if (format !== undefined) {
      const how = downloadOf(await driveFile(deps, token, fileId), format);
      const r = await driveExport(deps, token, fileId, how.mimeType);
      await audit();
      return streamed(r, { "content-type": how.mimeType });
    }
    const range = boundedRange(c.req.header("range"));
    const r = await driveMedia(deps, token, fileId, range);
    await audit();
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
    };
    for (const name of ["content-length", "content-range"]) {
      const value = r.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    return streamed(r, headers);
  });

  /** The caller and their form. `parseBody` holds the form in memory, so token, policy and size come first; a refusal still reads the body, unkept. */
  async function multipart(c: Context<AppEnv>, use: DirectUse) {
    try {
      const caller = await directCaller(deps, c.req.header("authorization"));
      await authorizeDirect(deps, caller, use);
      await multipartLimit(c, async () => {});
      const form = await c.req.parseBody({ all: true }).catch(() => {
        throw invalidPayload("body");
      });
      return { caller, form };
    } finally {
      await drainBody(c);
    }
  }

  app.post("/v1/direct-uploads/google-workspace/drive-files", async (c) => {
    const { caller, form } = await multipart(c, "create");
    const { file, folderId, connectionId } = parseInput(form, uploadSchema);
    const size = totalSize([file]);
    const token = await googleAccess(deps, caller, { connectionId });
    const created = await driveCreateMultipart(deps, token, {
      ...(await readFile(file)),
      folderId,
    });
    await auditCreated(deps, caller, {
      action: "direct.upload",
      targetType: "drive_file",
      targetId: created.id,
      after: { size },
    });
    return c.json({
      ok: true,
      file: {
        id: created.id,
        name: created.name,
        mimeType: created.mimeType,
        webViewLink: created.webViewLink ?? null,
      },
    });
  });

  app.post("/v1/direct-uploads/google-workspace/gmail-drafts", async (c) => {
    const { caller, form } = await multipart(c, "draft");
    const { file, payload } = parseInput(form, draftFormSchema);
    const { threadId, connectionId, ...message } = parsePayload(
      payload,
      draftSchema,
      "payload",
    );
    const size = totalSize(file);
    const token = await googleAccess(deps, caller, { connectionId });
    const reply = await replyHeaders(deps, token, threadId);
    const mime = buildDraftMime({
      ...message,
      ...reply,
      files: await Promise.all(file.map(readFile)),
    });
    const draft = await gmailCreateDraft(deps, token, mime, threadId);
    await auditCreated(deps, caller, {
      action: "direct.draft",
      targetType: "gmail_draft",
      targetId: draft.id,
      after: { attachments: file.length, size },
    });
    return c.json({ ok: true, draft });
  });

  app.post(
    "/v1/direct-uploads/google-workspace/drive-upload-sessions",
    async (c) => {
      const caller = await directCaller(deps, c.req.header("authorization"));
      const body = parsePayload(await c.req.text(), sessionSchema);
      const { name, size, mimeType, folderId, fileId, convertTo } = body;
      const replacing = fileId !== undefined;
      await authorizeDirect(deps, caller, replacing ? "replace" : "create");
      const token = await googleAccess(deps, caller, {
        connectionId: body.connectionId,
        fullDrive: replacing,
      });
      if (replacing) {
        const file = await driveFile(deps, token, fileId);
        if (file.trashed)
          throw new HttpError(409, "drive_file_trashed", COPY.trashed);
        if (file.mimeType.startsWith("application/vnd.google-apps."))
          throw new HttpError(
            400,
            "native_file_replace_unsupported",
            COPY.nativeReplace,
          );
        const revision = revisionOf(file);
        if (revision !== body.baseRevision)
          throw new HttpError(409, "drive_conflict", COPY.conflict, {
            currentRevision: revision ?? "",
            modifiedTime: file.modifiedTime ?? "",
          });
      }
      const uploadUrl = await driveOpenSession(deps, token, {
        fileId,
        // Empty on a replace, so it never renames the file.
        metadata: replacing
          ? {}
          : {
              name,
              ...(folderId !== undefined && { parents: [folderId] }),
              ...(convertTo !== undefined && { mimeType: convertTo }),
            },
        mimeType,
        size,
      });
      const mode = replacing ? "replace" : convertTo ? "copy" : "create";
      await directAudit(deps, caller, {
        action: "direct.upload_session",
        targetType: "drive_file",
        targetId: fileId ?? null,
        after: { mode, size },
      });
      // F5: the only place the session URL goes.
      return c.json({
        uploadUrl,
        size,
        ...(replacing && {
          replaces: { previousRevision: body.baseRevision },
        }),
      });
    },
  );

  return app;
}
