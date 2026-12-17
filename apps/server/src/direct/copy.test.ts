import { expect, test } from "vitest";
import { COPY } from "./copy.js";
import { DIRECT_TOOLS } from "./policy.js";

// The desktop labels a failure by these words in its message (client v0.18.81, error-attribution.ts).
const CLIENT_WORDS =
  /timeout|timed out|deadline|unauthori[sz]ed|forbidden|access[ _]denied|invalid[_ ]token|authentication required|insufficient[_ ]scope|internal[_ ]server[_ ]error|bad gateway|service unavailable|fetch failed|ENOTFOUND|\b40[13]\b|\b50\d\b|["\n]/i;
const CONNECTIONS = "https://cowork.example.com/connections";

test("direct_copy_is_safe_for_the_desktop", () => {
  const { notPermitted, notConnected, reconnect, scopeMissing, ...rest } = COPY;
  const { formats, invalidPayload, ...fixed } = rest;
  const all: string[] = [
    ...Object.values(fixed),
    ...Object.values(DIRECT_TOOLS).map((t) => notPermitted(t.what)),
    ...[notConnected, reconnect, scopeMissing].map((c) => c(CONNECTIONS)),
    formats("pdf, docx"),
    invalidPayload("to, subject"),
  ];
  for (const s of all) expect(s).not.toMatch(CLIENT_WORDS);
});
