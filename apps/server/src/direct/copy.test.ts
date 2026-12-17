import { expect, test } from "vitest";
import { GOOGLE_TOOLS_PROMPT } from "../http/routes/me.js";
import { COPY } from "./copy.js";
import { DIRECT_TOOLS } from "./policy.js";

// The desktop labels a failure by these words in its message (client v0.18.81, error-attribution.ts).
const CLIENT_WORDS =
  /timeout|timed out|deadline|unauthori[sz]ed|forbidden|access[ _]denied|invalid[_ ]token|authentication required|insufficient[_ ]scope|internal[_ ]server[_ ]error|bad gateway|service unavailable|fetch failed|ENOTFOUND|\b40[13]\b|\b50\d\b|["\n]/i;
const CONNECTIONS = "https://cowork.example.com/connections";

test("direct_copy_is_safe_for_the_desktop", () => {
  const { notPermitted, notConnected, reconnect, scopeMissing, ...rest } = COPY;
  const { formats, invalidPayload, attachment, draftCreated, ...fixed } = rest;
  const all: string[] = [
    ...Object.values(fixed),
    ...Object.values(DIRECT_TOOLS).map((t) => notPermitted(t.what)),
    ...[notConnected, reconnect, scopeMissing].map((c) => c(CONNECTIONS)),
    formats("pdf, docx"),
    invalidPayload("to, subject"),
    attachment('a "b"\r\nc.pdf', COPY.trashed),
    draftCreated("draft-1", [{ name: 'a "b"\nc.pdf', size: 12 }]),
  ];
  for (const s of all) expect(s).not.toMatch(CLIENT_WORDS);
});

test("google_prompt_steers_to_the_transfer_tools", () => {
  for (const part of [
    "drive_pull_file",
    "drive_push_file",
    "drive_file_status",
    "openwork_drive_upload",
    "openwork_gmail_draft",
    "never put file content into tool arguments to move a file",
    "The organization's tool policy applies to both routes.",
    // The desktop offers "Always allow" only for a named account (client file-send-approval.ts).
    "Pass connectionId google-workspace",
  ])
    expect(GOOGLE_TOOLS_PROMPT).toContain(part);
  expect(GOOGLE_TOOLS_PROMPT).not.toContain("not available");
  expect(GOOGLE_TOOLS_PROMPT).not.toMatch(CLIENT_WORDS);
});
