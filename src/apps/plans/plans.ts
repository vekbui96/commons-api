/**
 * Plans: which tracked files are plans, their frontmatter, titles and open questions, and the
 * safe file reader (tracked, markdown/yaml only, no traversal, no symlinks, size cap).
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export const STATUSES = ["idea", "approved", "in-progress", "done", "parked"] as const;
export type Status = (typeof STATUSES)[number];
export const MAX_BYTES = 512 * 1024;
export const SLUG = /^[A-Za-z0-9._-]{1,120}$/;
const SEGMENT = /^[A-Za-z0-9._ -]+$/;
const NOT_PLANS = new Set(["readme.md", "claude.md"]);

export interface PlanSummary {
  slug: string;
  path: string;
  kind: "folder" | "file";
  title: string;
  date: string | null;
  status: Status | null;
  phase: string | null;
  updated: string | null;
  openQuestions: number;
  docs: number;
}

export type Frontmatter = Record<string, string | number | boolean>;

export class FileError extends Error {
  constructor(
    readonly status: 404 | 413,
    readonly code: "not_found" | "file_too_large",
  ) {
    super(code);
  }
}

/** A repo-relative path we may serve: "/"-separated, no "..", no drive, no backslash. */
export function safeRelPath(p: string, ext: RegExp = /\.md$/i): boolean {
  if (!p || p.length > 300 || p.includes("\\") || p.startsWith("/") || p.includes("\0")) return false;
  if (!ext.test(p)) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".." && SEGMENT.test(seg));
}

/**
 * Reads a tracked file under root. Refuses (404) anything not tracked, not allowed, missing,
 * a symlink, or resolving outside root; over MAX_BYTES is 413.
 */
export function readTracked(root: string, tracked: Set<string>, rel: string, ext?: RegExp): string {
  if (!safeRelPath(rel, ext) || !tracked.has(rel)) throw new FileError(404, "not_found");
  const full = path.join(root, ...rel.split("/"));
  let st;
  try {
    st = lstatSync(full);
  } catch {
    throw new FileError(404, "not_found");
  }
  if (!st.isFile() || st.isSymbolicLink()) throw new FileError(404, "not_found");
  let real: string;
  let realRoot: string;
  try {
    real = realpathSync(full);
    realRoot = realpathSync(root);
  } catch {
    throw new FileError(404, "not_found");
  }
  const relReal = path.relative(realRoot, real);
  if (!relReal || relReal.startsWith("..") || path.isAbsolute(relReal)) throw new FileError(404, "not_found");
  if (st.size > MAX_BYTES) throw new FileError(413, "file_too_large");
  const buf = readFileSync(full);
  if (buf.length > MAX_BYTES) throw new FileError(413, "file_too_large");
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

/** Splits `---\n...\n---` frontmatter off. Invalid YAML gives {} (never an error). */
export function splitFrontmatter(text: string): { frontmatter: Frontmatter; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { frontmatter: {}, body: text };
  const body = text.slice(m[0].length);
  let parsed: unknown;
  try {
    parsed = parseYaml(m[1]!);
  } catch {
    return { frontmatter: {}, body };
  }
  const frontmatter: Frontmatter = {};
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") frontmatter[k] = v;
      else if (v instanceof Date) frontmatter[k] = v.toISOString().slice(0, 10);
    }
  }
  return { frontmatter, body };
}

export function firstHeading(body: string): string | null {
  const m = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body);
  return m ? m[1]!.trim() : null;
}

/** List items under the first heading containing "open question", up to the next heading of the same or higher level. */
export function countOpenQuestions(body: string): number {
  const lines = body.split(/\r?\n/);
  let level = 0;
  let count = 0;
  let inFence = false;
  for (const line of lines) {
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (h) {
      const l = h[1]!.length;
      if (level) {
        if (l <= level) break;
        continue;
      }
      if (/open question/i.test(h[2]!)) level = l;
      continue;
    }
    if (level && /^([-*+]|\d+[.)])[ \t]+\S/.test(line)) count++;
  }
  return count;
}

const DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function summarize(
  slug: string,
  rel: string,
  kind: "folder" | "file",
  text: string,
  docs: number,
): PlanSummary {
  const { frontmatter: fm, body } = splitFrontmatter(text);
  const status =
    typeof fm.status === "string" && (STATUSES as readonly string[]).includes(fm.status)
      ? (fm.status as Status)
      : null;
  const title = (typeof fm.title === "string" && fm.title.trim()) || firstHeading(body) || slug;
  const phase = fm.phase === undefined || typeof fm.phase === "boolean" ? null : String(fm.phase);
  const updated = typeof fm.updated === "string" && DATE.test(fm.updated) ? fm.updated : null;
  return {
    slug,
    path: rel,
    kind,
    title,
    date: DATE_PREFIX.exec(slug)?.[1] ?? null,
    status,
    phase,
    updated,
    openQuestions: countOpenQuestions(body),
    docs,
  };
}

/** The plans among the tracked files: top-level folders with README.md, and top-level .md files. */
export function findPlans(
  tracked: Set<string>,
): { slug: string; path: string; kind: "folder" | "file"; docs: string[] }[] {
  const out: { slug: string; path: string; kind: "folder" | "file"; docs: string[] }[] = [];
  const folders = new Map<string, string[]>();
  for (const p of tracked) {
    if (!safeRelPath(p)) continue;
    const parts = p.split("/");
    if (parts.length === 1) {
      if (NOT_PLANS.has(p.toLowerCase())) continue;
      const slug = p.replace(/\.md$/i, "");
      if (SLUG.test(slug)) out.push({ slug, path: p, kind: "file", docs: [] });
      continue;
    }
    const list = folders.get(parts[0]!) ?? [];
    list.push(p);
    folders.set(parts[0]!, list);
  }
  for (const [folder, files] of folders) {
    const readme = `${folder}/README.md`;
    if (!SLUG.test(folder) || !files.includes(readme) || folder === "system") continue;
    out.push({ slug: folder, path: readme, kind: "folder", docs: files.filter((f) => f !== readme).sort() });
  }
  return out;
}

export function sortPlans(plans: PlanSummary[]): PlanSummary[] {
  return plans.sort((a, b) => {
    if (a.date !== b.date) {
      if (a.date === null) return 1;
      if (b.date === null) return -1;
      return b.date.localeCompare(a.date);
    }
    return a.slug.localeCompare(b.slug);
  });
}
