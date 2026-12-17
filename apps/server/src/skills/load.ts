import {
  EMPTY_CATALOG,
  parseSkillArchive,
  SkillArchiveError,
  type SkillCatalog,
  type SkippedAgent,
} from "./catalog.js";

type Pin = { repo: string; commit: string; path: string };

const MAX_DOWNLOAD = 4 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_LOGGED_SKIPS = 20;

/** The GitHub and Gitea archive form; other hosts are not supported. */
export const archiveUrl = (repo: string, commit: string) =>
  `${repo.replace(/\.git$/, "")}/archive/${commit}.tar.gz`;

/** Fetches and parses the pinned commit's archive; throws past 4 MiB, on a non-2xx answer, or after 30 s. */
export async function loadSkillCatalog(
  pin: Pin,
  fetchImpl: typeof fetch,
): Promise<SkillCatalog> {
  const res = await fetchImpl(archiveUrl(pin.repo, pin.commit), {
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new SkillArchiveError(`archive answered ${res.status}`);
  }
  if (Number(res.headers.get("content-length")) > MAX_DOWNLOAD) {
    await res.body?.cancel();
    throw new SkillArchiveError("archive is over 4 MiB");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body !== null) {
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > MAX_DOWNLOAD) {
        await res.body.cancel().catch(() => {});
        throw new SkillArchiveError("archive is over 4 MiB");
      }
      chunks.push(chunk);
    }
  }
  return parseSkillArchive(Buffer.concat(chunks), pin);
}

/** File stems are percent-encoded, so one with a line break can't start a forged log line. */
function skippedLine(skipped: readonly SkippedAgent[]): string {
  const shown = skipped
    .slice(0, MAX_LOGGED_SKIPS)
    .map((s) => `${encodeURIComponent(s.name).slice(0, 64)} (${s.reason})`);
  const more = skipped.length - shown.length;
  if (more > 0) shown.push(`and ${more} more`);
  return `warn: org agents skipped: ${shown.join(", ")}`;
}

/**
 * Loads the catalog in the background and fails open: until a load succeeds,
 * `current()` is empty and a retry runs every `retryMs`.
 */
export function startSkillCatalog(
  d: { pin?: Pin; log: (line: string) => void; fetch?: typeof fetch },
  retryMs = 300_000,
): { current(): SkillCatalog; stop(): void } {
  let catalog = EMPTY_CATALOG;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const { pin, log } = d;
  const attempt = (p: Pin) => {
    loadSkillCatalog(p, d.fetch ?? fetch).then(
      (c) => {
        if (stopped) return;
        catalog = c;
        const at = p.commit.slice(0, 12);
        log(`org skills loaded: ${c.skills.length} skills at ${at}`);
        log(`org agents loaded: ${c.agents.length} agents at ${at}`);
        if (c.skippedAgents.length > 0) log(skippedLine(c.skippedAgents));
      },
      (e: unknown) => {
        if (stopped) return;
        log(
          `warn: org skills not loaded (${e instanceof Error ? e.name : "error"})`,
        );
        timer = setTimeout(() => attempt(p), retryMs);
        timer.unref();
      },
    );
  };
  if (pin !== undefined) attempt(pin);
  return {
    current: () => catalog,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
