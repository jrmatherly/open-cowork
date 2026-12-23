import { gzipSync } from "node:zlib";

export const archiveCommit = "0123456789abcdef0123456789abcdef01234567";
export const TOP = `skills-${archiveCommit}`;

export type ArchiveEntry = {
  path: string;
  data?: string | Uint8Array;
  type?: string;
};

export function block(name: string, size: number, type: string): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  return h;
}

function record(name: string, data: Uint8Array, type: string): Buffer[] {
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return [block(name, data.length, type), Buffer.from(data), pad];
}

/** A git-style archive: a pax global header naming the commit, then each entry under the top folder. */
export function tarGz(
  entries: ArchiveEntry[],
  commit = archiveCommit,
): Uint8Array {
  const comment = `comment=${commit}\n`;
  const paxLine = `${comment.length + 3} ${comment}`;
  const parts = [
    ...record("pax_global_header", Buffer.from(paxLine), "g"),
    ...entries.flatMap((e) =>
      record(
        `${TOP}/${e.path}`,
        typeof e.data === "string" || e.data === undefined
          ? Buffer.from(e.data ?? "")
          : e.data,
        e.type ?? "0",
      ),
    ),
    Buffer.alloc(1024),
  ];
  return gzipSync(Buffer.concat(parts));
}
