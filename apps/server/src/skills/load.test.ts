import { gzipSync } from "node:zlib";
import { loadConfig } from "@open-cowork/core";
import { afterEach, expect, test, vi } from "vitest";
import { EMPTY_CATALOG, SkillArchiveError } from "./catalog.js";
import { archiveUrl, loadSkillCatalog, startSkillCatalog } from "./load.js";

const commit = "0123456789abcdef0123456789abcdef01234567";
const pin = {
  repo: "https://git.example.test/org/skills",
  commit,
  path: "skills",
};
const MiB = 1024 * 1024;

function block(name: string, size: number, type: string): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write(type, 156);
  h.write("ustar\0", 257);
  return h;
}

/** One skill, `alpha`, at `commit`. */
function archive(): Uint8Array {
  const comment = `comment=${commit}\n`;
  const pax = Buffer.from(`${comment.length + 3} ${comment}`);
  const md = Buffer.from("---\ndescription: A\n---\n");
  const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
  return gzipSync(
    Buffer.concat([
      block("pax_global_header", pax.length, "g"),
      pax,
      pad(pax.length),
      block(`skills-${commit}/skills/alpha/SKILL.md`, md.length, "0"),
      md,
      pad(md.length),
      Buffer.alloc(1024),
    ]),
  );
}

const fakeFetch = (...replies: (() => Response)[]) => {
  const calls: string[] = [];
  const f = (async (url: string | URL | Request) => {
    calls.push(String(url));
    const reply = replies[calls.length - 1];
    if (reply === undefined) throw new Error("unexpected fetch");
    return reply();
  }) as typeof fetch;
  return { f, calls };
};

afterEach(() => {
  vi.useRealTimers();
});

test("fetches_the_commit_archive", async () => {
  const { f, calls } = fakeFetch(() => new Response(archive()));
  const cat = await loadSkillCatalog(pin, f);
  expect(calls).toEqual([
    `https://git.example.test/org/skills/archive/${commit}.tar.gz`,
  ]);
  expect(cat.skills.map((s) => s.name)).toEqual(["alpha"]);
});

test("archive_url_drops_a_trailing_dot_git", () => {
  expect(archiveUrl("https://git.example.test/org/skills.git", commit)).toBe(
    `https://git.example.test/org/skills/archive/${commit}.tar.gz`,
  );
});

test("refuses_a_download_over_4_MiB", async () => {
  const declared = fakeFetch(
    () =>
      new Response(archive(), {
        headers: { "content-length": String(4 * MiB + 1) },
      }),
  );
  const over = new SkillArchiveError("archive is over 4 MiB");
  await expect(loadSkillCatalog(pin, declared.f)).rejects.toThrow(over);
  const body = new Uint8Array(4 * MiB + 1);
  // A stream body carries no content-length, so only the count can stop it.
  const stream = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(body);
          c.close();
        },
      }),
    );
  await expect(loadSkillCatalog(pin, fakeFetch(stream).f)).rejects.toThrow(
    over,
  );
  const lines: string[] = [];
  const s = startSkillCatalog({
    pin,
    log: (l) => lines.push(l),
    fetch: fakeFetch(stream).f,
  });
  await vi.waitFor(() =>
    expect(lines).toContain("warn: org skills not loaded (SkillArchiveError)"),
  );
  expect(s.current()).toEqual(EMPTY_CATALOG);
  s.stop();
});

test("workspaces_off_means_an_empty_catalog", () => {
  const config = loadConfig({
    PUBLIC_URL: "https://cowork.example.test",
    ADMIN_URL: "https://cowork-admin.example.test",
    DATABASE_URL: "postgres://u:p@db/cowork",
    AUTH_SECRETS: `1:${"s".repeat(32)}`,
    KEY_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 7).toString("base64")}`,
    POCKET_ID_ISSUER: "https://auth.example.test",
    POCKET_ID_CLIENT_SECRET: "cs",
    POCKET_ID_API_KEY: "ak",
    WORKSPACE_SKILLS_REPO: "https://git.example.test/org/skills.git",
    WORKSPACE_SKILLS_COMMIT: commit,
  });
  const { f, calls } = fakeFetch();
  const s = startSkillCatalog({
    pin: config.workspaces?.skills,
    log: () => {},
    fetch: f,
  });
  expect(calls).toEqual([]);
  expect(s.current()).toEqual(EMPTY_CATALOG);
  s.stop();
});

test("a_failed_load_leaves_the_catalog_empty_and_retries", async () => {
  vi.useFakeTimers();
  const retryMs = 60_000;
  const { f, calls } = fakeFetch(
    () => new Response("down", { status: 503 }),
    () => new Response(archive()),
  );
  const lines: string[] = [];
  const s = startSkillCatalog(
    { pin, log: (l) => lines.push(l), fetch: f },
    retryMs,
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(s.current()).toEqual(EMPTY_CATALOG);
  expect(lines).toEqual(["warn: org skills not loaded (SkillArchiveError)"]);
  await vi.advanceTimersByTimeAsync(retryMs - 1);
  expect(calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(s.current().skills.map((x) => x.name)).toEqual(["alpha"]);
  expect(lines[1]).toBe("org skills loaded: 1 skills at 0123456789ab");
  await vi.advanceTimersByTimeAsync(retryMs * 3);
  expect(calls).toHaveLength(2);
  s.stop();
});

test("no_pin_means_no_fetch", async () => {
  const { f, calls } = fakeFetch();
  const s = startSkillCatalog({ log: () => {}, fetch: f });
  await new Promise((r) => setTimeout(r, 10));
  expect(calls).toEqual([]);
  expect(s.current()).toBe(EMPTY_CATALOG);
  s.stop();
});
