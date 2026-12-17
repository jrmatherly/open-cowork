import {
  GOOGLE_DRIVE_CONVERTIBLE_MIME_TYPES,
  GOOGLE_DRIVE_EXPORT_FORMATS,
  GOOGLE_DRIVE_PULL_CHUNK_BYTES,
  GOOGLE_DRIVE_PULL_MAX_BYTES,
  GOOGLE_DRIVE_UPLOAD_MAX_BYTES,
} from "@open-cowork/contract";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { type DirectCaller, directCaller } from "./caller.js";
import { COPY } from "./copy.js";
import {
  type DriveFile,
  driveExport,
  driveFile,
  driveMedia,
  driveOpenSession,
  EXPORT_MAX_BYTES,
  revisionOf,
} from "./google.js";
import {
  authorizeDirect,
  directAudit,
  directAuditHourly,
  googleAccess,
} from "./policy.js";

const FILE_ID = /^[A-Za-z0-9_-]{1,512}$/;
/** Parameters allowed: a push sends back the type Drive reported, such as `text/html; charset=utf-8`. */
export const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+(?:;[ -~]*)?$/;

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

/** `text` as the JSON `schema` describes, or 400 naming the fields that failed, never their values. */
function parsePayload<T>(text: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_payload", COPY.invalidPayload("body"));
  }
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  const fields = new Set(r.error.issues.map((i) => i.path[0] ?? "body"));
  throw new HttpError(
    400,
    "invalid_payload",
    COPY.invalidPayload([...fields].join(", ")),
  );
}

/** How `file` is pulled, or the refusal; `format` is the one the client asked for. */
function downloadOf(file: DriveFile, format: string | undefined) {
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
