import { z } from "zod";
import { HttpError } from "../http/errors.js";
import { slidingWindow } from "../http/rate-limit.js";
import type { MemberTool } from "../member-tools/mcp.js";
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

export const publishArtifactTool: MemberTool<typeof PublishInput> = {
  name: "publish_artifact",
  description:
    "Save a self-contained HTML page to the member's Artifacts page in OpenWork. It is a snapshot, not live: it shows what you put in it until you publish the same title again, which replaces it. Inline every script, style and image. The page cannot fetch or load anything from outside, so external URLs, CDNs, links and forms do not work. Optional `data` is a JSON value (an object or array), not a string containing JSON; the page's scripts read it as `window.openworkData`. Attach events with addEventListener; inline handlers such as onclick, and script elements the page creates, do not run, and neither does a script tag with a nonce of its own. Pass fetched text in `data`, never inside the HTML, and show it with textContent. Limits: 512 KiB of HTML, 256 KiB of data, 50 artifacts per member, 10 publishes a minute and 300 a day.",
  input: PublishInput,
  readOnly: false,
  clients: ["desktop", "cli", "workspace", "automation"],
  async run(deps, caller, args) {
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
    const { title, replaced, unpinned } = await publishArtifact(deps, {
      ...args,
      userId: caller.userId,
      source: caller.kind === "automation" ? "scheduled" : "manual",
      isAdmin: caller.isAdmin,
    });
    if (unpinned)
      return `Replaced "${title}". It is no longer pinned for everyone, because only an administrator's changes keep a pin.`;
    return `${replaced ? "Replaced" : "Saved"} "${title}". Open Artifacts in OpenWork to view it.`;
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
    "Read one of the member's own artifacts by its title: the HTML page and the data last published under it. Read it before changing an artifact, then publish the same title with the whole new page. Pages are usually small; a very large page may not fit your context.",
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
    ].join("\n");
  },
};
