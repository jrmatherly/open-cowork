// Upstream's web build (apps/app/vite.config.ts), plus three jobs: chunk names, the origin check and the licence file.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { mergeConfig } from "vite";
import base from "./vite.config";

const root = realpathSync(resolve(__dirname, "../.."));
const MIT_TREE = /^(apps\/app|packages\/[^/]+|node_modules)\//;
const patch = createHash("sha256").update(readFileSync(resolve(__dirname, "patch-web-ui.mjs"))).digest("hex");

const LICENCE_FILE = /(^|[._-])(licen[cs]es?|copying|notice|unlicense)([._-]|$)/i;

function licences(files: string[]): string {
  const packages = new Map<string, string[]>();
  for (const file of files) {
    const dir = file.match(/^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0];
    if (dir) packages.set(dir, [...(packages.get(dir) ?? []), file]);
  }
  const blocks = new Map<string, string>();
  for (const [dir, bundled] of packages) {
    const pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
    const key = `${pkg.name} ${pkg.version}`;
    if (blocks.has(key)) continue;
    // Any folder: a package can ship the licences of code it copied in (noVNC's pako).
    const texts = readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
      .filter((name) => !name.includes("node_modules/") && LICENCE_FILE.test(basename(name)) && !/\.(?:[cm]?[jt]s|map)$/.test(name))
      .filter((name) => statSync(join(root, dir, name)).isFile())
      .sort()
      .map((name) => `--- ${name}\n${readFileSync(join(root, dir, name), "utf8").trim()}`);
    // Some notices are only in a source file's first comment, which minifying drops (noVNC's des.js).
    const headers = bundled
      .map((file) => readFileSync(join(root, file), "utf8").match(/^\s*\/\*[^]*?\*\//)?.[0].trim() ?? "")
      .filter((comment) => /copyright/i.test(comment));
    const repository = pkg.repository?.url ?? pkg.repository ?? "none given";
    blocks.set(key, [
      key,
      `License: ${pkg.license ?? "none given"}`,
      `Repository: ${repository}`,
      "",
      [...texts, ...new Set(headers)].join("\n\n") || "The package ships no licence file.",
    ].join("\n"));
  }
  return [...blocks.values()].sort().join(`\n\n${"=".repeat(80)}\n\n`);
}

// Shared by the page's build and the separate build Vite runs for each web worker, which finishes first.
const files = new Set<string>();
const originCheck = {
  name: "ocw-origin-check",
  generateBundle(this: any) {
    // Files that CSS imports are not modules, only watched files. That list also holds glob patterns.
    const css = this.getWatchFiles().filter((file: string) => statSync(file, { throwIfNoEntry: false })?.isFile());
    const modules = [...this.getModuleIds()].filter((id: string) => id.startsWith("/")).map((id: string) => id.split("?")[0]);
    const found = [...new Set<string>([...modules, ...css])].map((file) => relative(root, file));
    const strangers = found.filter((file) => !MIT_TREE.test(file) || file.includes("node_modules/@openwork-ee/"));
    if (strangers.length) this.error(`module outside the MIT tree: ${strangers.slice(0, 20).join(", ")}`);
    for (const file of found) files.add(file);
  },
};

export default async (env: unknown) =>
  mergeConfig(await (base as Function)(env), {
    worker: { plugins: () => [originCheck] },
    plugins: [
      originCheck,
      {
        name: "ocw-web-ui",
        // patch-web-ui.mjs edits the entry chunk after this build. Its text goes into every chunk's name, so a browser never keeps an old edit.
        augmentChunkHash: () => patch,
        generateBundle(this: any) {
          console.log(`web-ui: ${files.size} files, all from the MIT tree, npm or our replacements`);
          this.emitFile({ type: "asset", fileName: "third-party-licenses.txt", source: licences([...files]) });
        },
      },
    ],
  });
