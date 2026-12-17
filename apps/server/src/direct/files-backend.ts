import { createHash } from "node:crypto";
import {
  GOOGLE_DRIVE_EXPORT_FORMATS,
  GOOGLE_DRIVE_PULL_CHUNK_BYTES,
} from "@open-cowork/contract";
import { z } from "zod";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { parsed, type Reply, text, toolsRpc } from "../mcp/helper-rpc.js";
import { type DirectCaller, directCaller } from "./caller.js";
import { COPY } from "./copy.js";
import {
  type DriveFile,
  driveExport,
  driveFile,
  driveMedia,
  gmailCreateDraft,
} from "./google.js";
import { buildDraftMime } from "./mime.js";
import { authorizeDirect, directAuditHourly, googleAccess } from "./policy.js";
import {
  auditCreated,
  downloadOf,
  draftSchema,
  FILE_ID,
  parseInput,
  replyHeaders,
} from "./routes.js";

/** The agent tool behind vMCP's `cowork-files` backend: Drive files into a Gmail draft, past the desktop's 4 MiB. */

export const COWORK_FILES_AUDIENCE = "urn:open-cowork:cowork-files";

/** Gmail's limit on the attachments of one message. */
const FILES_MAX_BYTES = 25 * 1024 * 1024;

const draft = draftSchema.shape;
// Strict, so a `cc` is refused instead of silently left out of the mail.
const inputSchema = z.strictObject({
  fileIds: z
    .array(z.string().regex(FILE_ID))
    .min(1)
    .max(10)
    .describe("Drive file ids, 25 MiB in all."),
  to: draft.to.describe("Recipients, separated by commas, in plain ASCII."),
  subject: draft.subject,
  body: draft.body.describe("Plain text."),
  threadId: draft.threadId.describe(
    "The Gmail conversation to reply in, if any.",
  ),
});

const { $schema: _, ...jsonSchema } = z.toJSONSchema(inputSchema, {
  io: "input",
});
const TOOL = {
  name: "gmail_draft_with_drive_files",
  description:
    "Create a Gmail draft with up to ten Google Drive files attached, 25 MiB in all. The files go from Drive to Gmail without passing through this chat. Google Docs, Sheets, Slides and Drawings are attached as PDF. Cc and Bcc are not supported. Nothing is sent: the member reviews the draft in Gmail.",
  inputSchema: jsonSchema,
  annotations: { readOnlyHint: false },
};

const tooLarge = () =>
  new HttpError(413, "payload_too_large", COPY.attachmentsTooLarge);
const incomplete = () =>
  new HttpError(502, "google_api_error", COPY.fileIncomplete);

/** Runs `work`; its refusal names the file, since one call has several. */
async function about<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    throw e instanceof HttpError
      ? new HttpError(e.status, e.code, COPY.attachment(name, e.message))
      : e;
  }
}

type Source = { file: DriveFile; name: string } & ReturnType<typeof downloadOf>;

/** What to attach for each id, or a refusal by type, trash or described size. */
async function describeFiles(
  deps: ServerDeps,
  token: string,
  ids: string[],
): Promise<Source[]> {
  const files = await Promise.all(
    ids.map((id) => about(id, () => driveFile(deps, token, id))),
  );
  let total = 0;
  return Promise.all(
    files.map((file) =>
      about(file.name, async () => {
        const native = GOOGLE_DRIVE_EXPORT_FORMATS[file.mimeType] !== undefined;
        // Drive's size for a native file is not the size of its PDF.
        if (!native) total += file.size ?? 0;
        if (total > FILES_MAX_BYTES) throw tooLarge();
        const how = downloadOf(file, native ? "pdf" : undefined);
        if (!native && how.size === null)
          throw new HttpError(400, "not_downloadable", COPY.notDownloadable);
        return { file, name: `${file.name}${how.extension ?? ""}`, ...how };
      }),
    ),
  );
}

/** Reads every file whole into one buffer of the cap's size, which bounds the memory they take. */
async function readFiles(
  deps: ServerDeps,
  google: ServerDeps,
  caller: DirectCaller,
  token: string,
  sources: Source[],
) {
  const buffer = Buffer.allocUnsafe(FILES_MAX_BYTES);
  let at = 0;
  const read = async (r: Response) => {
    try {
      for await (const chunk of r.body ?? []) {
        if (at + chunk.length > buffer.length) throw tooLarge();
        buffer.set(chunk, at);
        at += chunk.length;
      }
    } catch (e) {
      throw e instanceof HttpError ? e : incomplete();
    }
  };
  const files = [];
  for (const { file, name, ...how } of sources) {
    const start = at;
    const audit = () =>
      directAuditHourly(
        deps,
        caller,
        {
          action: "direct.download",
          targetType: "drive_file",
          targetId: file.id,
          after: { exported: how.exported, format: how.format },
        },
        "ok",
      );
    await about(name, async () => {
      if (how.size === null) {
        const r = await driveExport(google, token, file.id, how.mimeType);
        await audit();
        return read(r);
      }
      // F8: content needs a range of at most one chunk; an empty file has none to name.
      for (let n = 0; n < how.size; n += GOOGLE_DRIVE_PULL_CHUNK_BYTES) {
        const end = Math.min(n + GOOGLE_DRIVE_PULL_CHUNK_BYTES, how.size) - 1;
        const r = await driveMedia(google, token, file.id, `bytes=${n}-${end}`);
        if (n === 0) await audit();
        await read(r);
      }
      const bytes = buffer.subarray(start, at);
      // The checksum also catches a file that changed between two ranges.
      if (
        bytes.length !== how.size ||
        (file.md5Checksum !== undefined &&
          createHash("md5").update(bytes).digest("hex") !== file.md5Checksum)
      )
        throw incomplete();
    });
    files.push({
      name: name.replace(/[\r\n]+/g, " "),
      type: how.mimeType,
      bytes: buffer.subarray(start, at),
    });
  }
  return files;
}

async function createDraft(
  deps: ServerDeps,
  authorization: string | undefined,
  input: z.infer<typeof inputSchema>,
  signal: AbortSignal,
): Promise<string> {
  const { fileIds, threadId, ...message } = input;
  const caller = await directCaller(deps, authorization);
  await authorizeDirect(deps, caller, "download");
  await authorizeDirect(deps, caller, "draft");
  const token = await googleAccess(deps, caller, {});
  // vMCP gives up after its own timeout and the model may ask again, so Google's calls end with the caller: no second draft, and the tool is free.
  const google: ServerDeps = {
    ...deps,
    fetch: (url, init) =>
      (deps.fetch ?? fetch)(url, {
        ...init,
        signal: AbortSignal.any([
          signal,
          ...(init?.signal ? [init.signal] : []),
        ]),
      }),
  };
  const sources = await describeFiles(google, token, fileIds);
  const reply = await replyHeaders(google, token, threadId);
  // Its own function, so nothing holds the files' bytes while the message is sent.
  const build = async () => {
    const files = await readFiles(deps, google, caller, token, sources);
    return {
      mime: buildDraftMime({ ...message, ...reply, files }),
      attached: files.map((f) => ({ name: f.name, size: f.bytes.length })),
    };
  };
  const { mime, attached } = await build();
  const { id } = await gmailCreateDraft(google, token, mime, threadId);
  await auditCreated(deps, caller, {
    action: "direct.draft",
    targetType: "gmail_draft",
    targetId: id,
    after: {
      attachments: attached.length,
      size: attached.reduce((n, f) => n + f.size, 0),
      fileIds,
    },
  });
  return COPY.draftCreated(id, attached);
}

// shortcut: one draft at a time in this process, since each holds its files several times over; a streamed MIME in a resumable upload would lift it.
let busy = false;

async function callTool(
  deps: ServerDeps,
  authorization: string | undefined,
  raw: unknown,
  signal: AbortSignal,
) {
  try {
    const args = parsed(raw);
    const input = parseInput(
      args.ok ? args.value : undefined,
      inputSchema,
      "arguments",
    );
    if (busy) throw new HttpError(409, "busy", COPY.busy);
    busy = true;
    try {
      return text(await createDraft(deps, authorization, input, signal));
    } finally {
      busy = false;
    }
  } catch (e) {
    // A plain 500 has no text for the model; the internal app logs it.
    if (e instanceof HttpError && e.status !== 500)
      return text(e.message, true);
    throw e;
  }
}

/** The stateless JSON-RPC at `/mcp/cowork-files`. */
export const coworkFilesRpc = (
  deps: ServerDeps,
  authorization: string | undefined,
  body: unknown,
  signal: AbortSignal,
): Promise<Reply> =>
  toolsRpc("open-cowork-files", [TOOL], body, (_, args) =>
    callTool(deps, authorization, args, signal),
  );
