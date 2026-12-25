import { z } from "zod";
import { HttpError } from "../http/errors.js";
import { slidingWindow } from "../http/rate-limit.js";
import type { MemberTool } from "../member-tools/mcp.js";
import { QueryInput } from "./query.js";
import { type LiveRun, liveRunner, toolRules } from "./run.js";
import {
  ARTIFACT_HTML_MAX_BYTES,
  deleteOwnArtifact,
  publishArtifact,
  readOwnArtifact,
} from "./service.js";

const PUBLISH_PER_MINUTE = 10;
const PUBLISH_PER_DAY = 300;

const Title = z.string().trim().min(1).max(255);

const PublishInput = z.object({
  title: Title,
  html: z.string().min(1).max(ARTIFACT_HTML_MAX_BYTES),
  description: z.string().trim().max(2000).optional(),
  data: z.unknown().optional(),
  query: QueryInput.optional(),
});
const TitleInput = z.object({ title: Title });

// shortcut: in memory, per replica; two replicas allow twice the rate. Count from a table before running a second replica.
const limiters = new WeakMap<
  () => number,
  { minute: (key: string) => number; day: (key: string) => number }
>();
const limitersFor = (now: () => number) => {
  let l = limiters.get(now);
  if (l === undefined) {
    l = {
      minute: slidingWindow(now, PUBLISH_PER_MINUTE, 60_000),
      day: slidingWindow(now, PUBLISH_PER_DAY, 86_400_000),
    };
    limiters.set(now, l);
  }
  return l;
};

/** What the author's agent hears of the first run; never a result. */
function firstRun(run: LiveRun): string {
  if ("notice" in run) return `Its query did not run: ${run.notice}`;
  const errors = run.results.flatMap((r) => (r.ok ? [] : r.error));
  return errors.length === 0
    ? "Its query ran once and every tool answered."
    : `Its query ran once and ${errors.length} of ${run.results.length} calls failed: ${errors.join(" ")}`;
}

export const publishArtifactTool: MemberTool<typeof PublishInput> = {
  name: "publish_artifact",
  description:
    "Save a self-contained HTML page to the member's Artifacts page in OpenWork. Publishing the same title again replaces it. It is a snapshot unless you pass `query`. With `query`, up to 5 read-only organization tools run each time someone opens it, with that person's own connections. Name each tool as `<service>_<tool>`, with fixed arguments; {{today}}, {{today-7}} and {{today+7}} become dates. Only a chat in the OpenWork desktop app can pass `query`. The page reads `window.openworkLive.results`, one entry per call in order: {ok: true, data} or {ok: false, error}. Show the error text in that part of the page. Call each tool once yourself first to see its result; the answer here says which ones a live page may not call. Inline every script, style and image. The page cannot fetch or load anything from outside, so external URLs, CDNs, links and forms do not work. Optional `data` is a JSON value (an object or array), not a string containing JSON; the page's scripts read it as `window.openworkData`. Attach events with addEventListener; inline handlers such as onclick, and script elements the page creates, do not run, and neither does a script tag with a nonce of its own. Pass fetched text in `data`, never inside the HTML, and show it with textContent. Limits: 512 KiB of HTML, 256 KiB of data, 50 artifacts per member, 10 publishes a minute and 300 a day.",
  input: PublishInput,
  readOnly: false,
  clients: ["desktop", "cli", "workspace", "automation"],
  async run(deps, caller, args) {
    const { query } = args;
    if (query !== undefined && caller.kind !== "desktop")
      throw new HttpError(
        403,
        "forbidden",
        "Live artifacts can only be published from the OpenWork desktop app.",
      );
    const limit = limitersFor(deps.now);
    if (limit.minute(caller.userId) > 0)
      throw new HttpError(
        429,
        "rate_limited",
        "Too many artifacts published in the last minute. Wait a minute before publishing again.",
      );
    if (limit.day(caller.userId) > 0)
      throw new HttpError(
        429,
        "rate_limited",
        "The limit of 300 publishes in 24 hours is reached. Try again later.",
      );
    if (query !== undefined) {
      const { problem } = await toolRules(deps);
      const problems = query.calls.flatMap((c) => problem(c.tool) ?? []);
      if (problems.length > 0)
        throw new HttpError(400, "invalid_request", problems.join(" "));
    }
    const saved = await publishArtifact(deps, {
      ...args,
      userId: caller.userId,
      source: caller.kind === "automation" ? "scheduled" : "manual",
      isAdmin: caller.isAdmin,
    });
    const { title, replaced, unpinned } = saved;
    const said = unpinned
      ? `Replaced "${title}". It is no longer pinned for everyone, because ${caller.isAdmin ? "a pin covers one version of a live artifact" : "only an administrator's changes keep a pin"}.`
      : `${replaced ? "Replaced" : "Saved"} "${title}". Open Artifacts in OpenWork to view it.`;
    if (query === undefined)
      return saved.wasLive
        ? `${said} It was live and is now a snapshot, because no \`query\` was passed.`
        : said;
    const run = await liveRunner(deps)(caller.userId, {
      id: saved.id,
      revision_id: saved.revisionId,
      query,
    });
    return `${said} ${firstRun(run)}`;
  },
};

export const deleteArtifactTool: MemberTool<typeof TitleInput> = {
  name: "delete_artifact",
  description: "Delete one of the member's own artifacts by its title.",
  input: TitleInput,
  readOnly: false,
  clients: ["desktop", "cli", "workspace", "automation"],
  async run(deps, caller, { title }) {
    await deleteOwnArtifact(deps, caller.userId, title);
    return `Deleted "${title}".`;
  },
};

export const readArtifactTool: MemberTool<typeof TitleInput> = {
  name: "read_artifact",
  description:
    "Read one of the member's own artifacts by its title: the HTML page and the data last published under it. Read it before changing an artifact, then publish the same title with the whole new page. A live artifact also shows its `query`, which must be passed again or the page becomes a snapshot. Pages are usually small; a very large page may not fit your context.",
  input: TitleInput,
  readOnly: true,
  clients: ["desktop", "cli", "workspace", "automation"],
  async run(deps, caller, { title }) {
    const a = await readOwnArtifact(deps, caller.userId, title);
    return [
      `Title: ${a.title}`,
      `Description: ${a.description ?? "none"}`,
      "HTML:",
      a.html,
      "Data (JSON):",
      a.data ?? "none",
      ...(a.query === null ? [] : ["Query (JSON):", a.query]),
    ].join("\n");
  },
};
