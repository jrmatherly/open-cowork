import { expect, test } from "vitest";
import { buildDraftMime, type DraftInput } from "./mime.js";

const text = (s: string) => new TextEncoder().encode(s);
const FILE = { name: "a.txt", type: "text/plain", bytes: text("abc") };
const DRAFT: DraftInput = {
  to: "ana@example.com",
  subject: "Report",
  body: "Hello",
  files: [FILE],
};
const build = (over: Partial<DraftInput> = {}) =>
  Buffer.from(buildDraftMime({ ...DRAFT, ...over }, "b1")).toString();
const named = (name: string) => build({ files: [{ ...FILE, name }] });
/** One header's value with its folds undone, as a mail reader sees it. */
const header = (mime: string, name: string) =>
  new RegExp(`^${name}: (.*)$`, "m")
    .exec(mime.replace(/\r\n(?=[ \t])/g, ""))?.[1]
    ?.trim();

test("ascii_draft_exact_bytes", () => {
  expect(build({ cc: "bo@example.com", bcc: "cy@example.com" })).toBe(
    [
      "To: ana@example.com",
      "Cc: bo@example.com",
      "Bcc: cy@example.com",
      "Subject: Report",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b1"',
      "",
      "--b1",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      "SGVsbG8=",
      "--b1",
      "Content-Type: text/plain",
      'Content-Disposition: attachment; filename="a.txt"',
      "Content-Transfer-Encoding: base64",
      "",
      "YWJj",
      "--b1--",
      "",
    ].join("\r\n"),
  );
});

test("non_ascii_subject_is_encoded_word", () => {
  expect(header(build({ subject: "Café" }), "Subject")).toBe(
    "=?UTF-8?B?Q2Fmw6k=?=",
  );
  // Sent raw, a reader would decode it.
  expect(header(build({ subject: "=?x?=" }), "Subject")).toBe(
    "=?UTF-8?B?PT94Pz0=?=",
  );
});

test("long_subject_is_split_into_short_words", () => {
  for (const subject of ["é🙂".repeat(300), "a".repeat(998)]) {
    const mime = build({ subject });
    const lines = /^Subject: ((?:.|\r\n )*)/m.exec(mime)?.[1]?.split("\r\n ");
    const words = (lines ?? []).map(
      (w) => /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(w)?.[1] ?? "",
    );
    for (const line of lines ?? []) expect(line.length).toBeLessThanOrEqual(75);
    // Each word decodes alone, so none may split a character.
    expect(words.map((w) => Buffer.from(w, "base64").toString()).join("")).toBe(
      subject,
    );
  }
});

test("body_lines_end_in_crlf", () => {
  const body = /charset=UTF-8\r\n.*\r\n\r\n(.*)\r\n/.exec(
    build({ body: "a\nb\r\nc" }),
  );
  expect(Buffer.from(body?.[1] ?? "", "base64").toString()).toBe("a\r\nb\r\nc");
});

test("a_plain_file_name_is_sent_as_it_is", () => {
  expect(header(named("Report (1), v2.pdf"), "Content-Disposition")).toBe(
    'attachment; filename="Report (1), v2.pdf"',
  );
});

test("filename_star_for_any_other_name", () => {
  // Alone: a reader that takes a plain fallback would show the wrong name.
  expect(header(named("Café (1)'*.pdf"), "Content-Disposition")).toBe(
    "attachment; filename*=UTF-8''Caf%C3%A9%20%281%29%27%2A.pdf",
  );
  expect(header(named('a"b\\c.txt'), "Content-Disposition")).toBe(
    "attachment; filename*=UTF-8''a%22b%5Cc.txt",
  );
  // Drive can hand over half of a surrogate pair, which encodeURIComponent refuses.
  expect(header(named("a\ud800"), "Content-Disposition")).toContain(
    "filename*=UTF-8''a%EF%BF%BD",
  );
});

test("a_long_file_name_is_split_over_lines", () => {
  for (const name of [`${"報告🙂".repeat(90)}.pdf`, "a".repeat(2000)]) {
    const mime = named(name);
    for (const line of mime.split("\r\n"))
      expect(line.length).toBeLessThanOrEqual(998);
    const parts = [
      ...(header(mime, "Content-Disposition") ?? "").matchAll(
        /; filename\*(\d+)\*=(?:UTF-8'')?([^;]*)/g,
      ),
    ];
    expect(parts.map((p) => Number(p[1]))).toEqual(parts.map((_, i) => i));
    // Each part decodes alone, so none may split a character.
    expect(parts.map((p) => decodeURIComponent(p[2] ?? "")).join("")).toBe(
      name,
    );
  }
});

test("base64_lines_at_most_76", () => {
  // Either side of a full 57-byte line, and a view that starts inside its buffer.
  const all = new Uint8Array(1000).map((_, i) => (i * 7) % 251);
  for (const size of [0, 1, 56, 57, 58, 114, 997]) {
    const bytes = all.subarray(3, 3 + size);
    const mime = build({ files: [{ ...FILE, bytes }] });
    const part = mime.slice(
      mime.lastIndexOf("\r\n\r\n") + 4,
      mime.lastIndexOf("--b1--"),
    );
    for (const line of part.split("\r\n"))
      expect(line.length).toBeLessThanOrEqual(76);
    expect(Buffer.from(part, "base64").equals(bytes)).toBe(true);
    expect(mime.endsWith("--b1--\r\n")).toBe(true);
  }
});

test("header_values_with_crlf_throw", () => {
  for (const end of ["\r", "\n", "\r\n"]) {
    const bad = `x${end}Bcc: eve@example.com`;
    for (const over of [
      { to: bad },
      { cc: bad },
      { bcc: bad },
      { subject: bad },
      { inReplyTo: bad },
      { references: bad },
      { files: [{ ...FILE, name: bad }] },
    ])
      expect(() => build(over)).toThrow();
  }
});

test("bad_file_type_becomes_octet_stream", () => {
  for (const type of [
    "",
    "text",
    "text/plain\r\nX: y",
    "text/plain; a=é",
    // Mail readers lose these when they are base64.
    "message/rfc822",
    "Multipart/mixed; boundary=zz",
  ])
    expect(build({ files: [{ ...FILE, type }] })).toContain(
      "\r\nContent-Type: application/octet-stream\r\n",
    );
  expect(build({ files: [{ ...FILE, type: "text/csv; a=b" }] })).toContain(
    "\r\nContent-Type: text/csv; a=b\r\n",
  );
});

test("non_ascii_recipient_throws", () => {
  for (const field of ["to", "cc", "bcc"])
    expect(() => build({ [field]: "José <jose@example.com>" })).toThrow();
});

test("long_recipient_list_is_folded", () => {
  const to = Array.from(
    { length: 120 },
    (_, i) => `person${String(i).padStart(3, "0")}@example.com`,
  ).join(", ");
  expect(to.length).toBeGreaterThan(2500);
  const mime = build({ to });
  for (const line of mime.split("\r\n"))
    expect(line.length).toBeLessThanOrEqual(998);
  expect(header(mime, "To")).toBe(to);
  // Nothing to fold at.
  expect(() => build({ to: "a".repeat(3000) })).toThrow();
});

test("reply_headers_are_written", () => {
  const references = Array.from({ length: 120 }, (_, i) => `<id${i}@x.test>`);
  const mime = build({
    inReplyTo: "<last@x.test>",
    references: references.join(" "),
  });
  expect(header(mime, "In-Reply-To")).toBe("<last@x.test>");
  expect(header(mime, "References")).toBe(references.join(" "));
  for (const line of mime.split("\r\n"))
    expect(line.length).toBeLessThanOrEqual(998);
});
