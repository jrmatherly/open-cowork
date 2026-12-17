import { randomUUID } from "node:crypto";

/** Parameters allowed: a push sends back the type Drive reported, such as `text/html; charset=utf-8`. */
export const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+(?:;[ -~]*)?$/;
/** Printable ASCII, with a comma to fold at before a line gets too long. */
export const RECIPIENTS = /^[ -+\--~]{0,900}(?:,[ -+\--~]{0,900})*$/;
/** A value that stays on its own header line. */
export const ONE_LINE = /^[^\r\n]*$/;

/** 57 bytes are 76 base64 characters, the longest line MIME allows. */
const LINE_BYTES = 57;

export type DraftInput = {
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
  files: { name: string; type: string; bytes: Uint8Array }[];
};

export const mimeTypeOf = (type: string): string =>
  MIME_TYPE.test(type) ? type : "application/octet-stream";

function checked(value: string, pattern: RegExp): string {
  if (!pattern.test(value)) throw new Error("not a safe header value");
  return value;
}

const recipients = (value: string) =>
  checked(value, RECIPIENTS).replace(/, *(?=[^ ])/g, ",\r\n ");

/** As it is, or as RFC 2047 words of at most 75 characters: 11 characters are at most 44 bytes. */
const subjectOf = (value: string) =>
  /^[ -~]{0,900}$/.test(checked(value, ONE_LINE)) && !value.includes("=?")
    ? value
    : (value.match(/.{1,11}/gsu) ?? [])
        .map((s) => `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`)
        .join("\r\n ");

const percentEncoded = (s: string) =>
  encodeURIComponent(s).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** One form of the name only: given a plain fallback beside `filename*`, some mail readers show the fallback. */
function disposition(name: string): string {
  if (/^[ !#-[\]-~]{0,200}$/.test(checked(name, ONE_LINE)))
    return `attachment; filename="${name}"`;
  const whole = percentEncoded(name.toWellFormed());
  if (whole.length <= 900) return `attachment;\r\n filename*=UTF-8''${whole}`;
  // RFC 2231 continuations, as a line may have 998 characters.
  const parts = name.toWellFormed().match(/.{1,60}/gsu) ?? [];
  return [
    "attachment",
    ...parts.map(
      (p, i) =>
        `filename*${i}*=${i === 0 ? "UTF-8''" : ""}${percentEncoded(p)}`,
    ),
  ].join(";\r\n ");
}

/** A part inside a part must not be base64, so a mail reader would lose an attached `message/*` or `multipart/*`. */
const attachmentType = (type: string) =>
  /^(?:message|multipart)\//i.test(type)
    ? "application/octet-stream"
    : mimeTypeOf(type);

/** The draft as an RFC 822 message, written into one buffer of its exact size. Throws on a value that could start a new header. */
export function buildDraftMime(
  d: DraftInput,
  boundary = `ocw_${randomUUID()}`,
): Uint8Array {
  const part = (headers: string[], bytes: Uint8Array) => [
    [
      `--${boundary}`,
      ...headers,
      "Content-Transfer-Encoding: base64",
      "",
      "",
    ].join("\r\n"),
    bytes,
  ];
  const segments: (string | Uint8Array)[] = [
    [
      `To: ${recipients(d.to)}`,
      ...(d.cc ? [`Cc: ${recipients(d.cc)}`] : []),
      ...(d.bcc ? [`Bcc: ${recipients(d.bcc)}`] : []),
      `Subject: ${subjectOf(d.subject)}`,
      ...(d.inReplyTo
        ? [`In-Reply-To: ${checked(d.inReplyTo, ONE_LINE)}`]
        : []),
      ...(d.references
        ? [
            `References: ${checked(d.references, ONE_LINE).replace(/ +/g, "\r\n ")}`,
          ]
        : []),
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      "",
    ].join("\r\n"),
    // Base64 hides line ends from the mail servers that would otherwise fix them.
    ...part(
      ["Content-Type: text/plain; charset=UTF-8"],
      Buffer.from(d.body.replace(/\r?\n/g, "\r\n")),
    ),
    ...d.files.flatMap((f) =>
      part(
        [
          `Content-Type: ${attachmentType(f.type)}`,
          `Content-Disposition: ${disposition(f.name)}`,
        ],
        f.bytes,
      ),
    ),
    `--${boundary}--\r\n`,
  ];
  let size = 0;
  for (const s of segments)
    size +=
      typeof s === "string"
        ? Buffer.byteLength(s)
        : Math.ceil(s.length / 3) * 4 + Math.ceil(s.length / LINE_BYTES) * 2;
  const out = Buffer.allocUnsafe(size);
  let at = 0;
  for (const s of segments) {
    if (typeof s === "string") {
      at += out.write(s, at);
      continue;
    }
    const bytes = Buffer.from(s.buffer, s.byteOffset, s.length);
    for (let i = 0; i < bytes.length; i += LINE_BYTES)
      at += out.write(
        `${bytes.toString("base64", i, i + LINE_BYTES)}\r\n`,
        at,
        "latin1",
      );
  }
  return out;
}
