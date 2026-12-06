/**
 * Reads the paths in a checkout's `.git/index` (the git-tracked files), without running git: the
 * service account does not own D:\projects\plans, so git would refuse it (safe.directory), and a
 * pure reader cannot be tricked by repo config. Supports index versions 2, 3 and 4.
 * A gitignored file is never in the index unless someone force-added it.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

export class IndexError extends Error {}

/** Parses the index bytes into the list of tracked paths ("/"-separated, repo-relative). */
export function parseIndex(buf: Buffer): string[] {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "DIRC") throw new IndexError("not a git index");
  const version = buf.readUInt32BE(4);
  if (version < 2 || version > 4) throw new IndexError(`unsupported index version ${version}`);
  const count = buf.readUInt32BE(8);
  const paths: string[] = [];
  let pos = 12;
  let previous: Buffer = Buffer.alloc(0);
  for (let i = 0; i < count; i++) {
    const start = pos;
    if (pos + 62 > buf.length) throw new IndexError("truncated index");
    const flags = buf.readUInt16BE(pos + 60);
    pos += 62;
    if (version >= 3 && flags & 0x4000) pos += 2; // extended flags
    let name: Buffer;
    if (version === 4) {
      // varint: bytes to drop from the end of the previous path, then a NUL-terminated suffix
      let strip = 0;
      let byte = buf[pos++]!;
      strip = byte & 0x7f;
      while (byte & 0x80) {
        byte = buf[pos++]!;
        strip = ((strip + 1) << 7) | (byte & 0x7f);
      }
      const end = buf.indexOf(0, pos);
      if (end < 0) throw new IndexError("truncated index");
      if (strip > previous.length) throw new IndexError("bad path compression");
      name = Buffer.concat([previous.subarray(0, previous.length - strip), buf.subarray(pos, end)]);
      pos = end + 1;
    } else {
      const end = buf.indexOf(0, pos);
      if (end < 0) throw new IndexError("truncated index");
      name = buf.subarray(pos, end);
      // entries are padded with 1-8 NULs to a multiple of 8 bytes
      const len = end - start;
      pos = start + Math.ceil((len + 1) / 8) * 8;
    }
    previous = name;
    paths.push(name.toString("utf8"));
  }
  return paths;
}

interface Cached {
  file: string;
  mtimeMs: number;
  size: number;
  paths: Set<string>;
}

/** Tracked paths of the checkout at `root()`, cached by the index file's mtime + size. */
export function createTrackedFiles(root: () => string) {
  let cache: Cached | null = null;
  return function tracked(): Set<string> {
    const file = path.join(root(), ".git", "index");
    const st = statSync(file); // throws when there is no checkout: the caller answers 503
    if (cache && cache.file === file && cache.mtimeMs === st.mtimeMs && cache.size === st.size)
      return cache.paths;
    const paths = new Set(parseIndex(readFileSync(file)));
    cache = { file, mtimeMs: st.mtimeMs, size: st.size, paths };
    return paths;
  };
}
