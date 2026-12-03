/**
 * Structured resume sections (contract: "resume-tailor", "Structured sections"). A section is
 * either plain (`lines` only, the original shape) or structured (`intro`, `skills`, `entries`);
 * for a structured section the API derives `lines` and `kinds` (one kind per line), so old
 * consumers keep reading `lines`. Pure: no database, no files.
 */
import { arr, InputError, isObj, str, strList } from "./input";

export type LineKind = "entry" | "dates" | "group" | "bullet" | "skills" | "paragraph";
export interface SkillLine {
  label: string;
  items: string[];
}
export interface EntryGroup {
  name: string;
  bullets: string[];
}
export interface Entry {
  /** The id of the resume entry (role, project or education) this is; "" when none. */
  ref: string;
  heading: string;
  dates: string;
  bullets: string[];
  groups: EntryGroup[];
}
export interface Section {
  id: string;
  heading: string;
  /** Always present: the section in reading order. Derived for structured sections. */
  lines: string[];
  /** Structured sections only (all four together): one kind per line of `lines`. */
  kinds?: LineKind[];
  intro?: string[];
  skills?: SkillLine[];
  entries?: Entry[];
}

export const STRUCT_LIMITS = {
  sectionLines: 200,
  intro: 60,
  skills: 40,
  skillLabel: 80,
  skillItems: 60,
  skillItem: 120,
  entries: 30,
  entryHeading: 300,
  dates: 200,
  bullets: 40,
  groups: 12,
  groupName: 120,
  line: 600,
} as const;

export const REF = /^[A-Za-z0-9_-]{1,40}$/;
const BULLET_MARK = /^[-•*▪●◦‣]\s+/;

export const isStructured = (s: Section): boolean => Array.isArray(s.kinds);

/** "- x" / "• x" -> "x" (entry and group bullets are stored without the marker). */
const bare = (s: string) => s.replace(BULLET_MARK, "").trim();

/** Builds the derived `lines` and `kinds` of a structured section. */
export function flatten(
  intro: readonly string[],
  skills: readonly SkillLine[],
  entries: readonly Entry[],
): { lines: string[]; kinds: LineKind[] } {
  const lines: string[] = [];
  const kinds: LineKind[] = [];
  const add = (line: string, kind: LineKind) => {
    lines.push(line);
    kinds.push(kind);
  };
  for (const t of intro) add(t, /^- /.test(t) ? "bullet" : "paragraph");
  for (const s of skills) add(`${s.label}: ${s.items.join(", ")}`, "skills");
  for (const e of entries) {
    if (e.heading) add(e.heading, "entry");
    if (e.dates) add(e.dates, "dates");
    for (const b of e.bullets) add(`- ${b}`, "bullet");
    for (const g of e.groups) {
      add(g.name, "group");
      for (const b of g.bullets) add(`- ${b}`, "bullet");
    }
  }
  return { lines, kinds };
}

export function structuredSection(
  id: string,
  heading: string,
  intro: string[],
  skills: SkillLine[],
  entries: Entry[],
): Section {
  const { lines, kinds } = flatten(intro, skills, entries);
  return { id, heading, lines, kinds, intro, skills, entries };
}

/** What the model sees of a section: structured ones without the derived lines and kinds. */
export function forModel(s: Section): Record<string, unknown> {
  if (!isStructured(s)) return { id: s.id, heading: s.heading, lines: s.lines };
  return { id: s.id, heading: s.heading, intro: s.intro, skills: s.skills, entries: s.entries };
}

// ---------------------------------------------------------------- client input (draft)

/** True when a client section uses the structured shape (any of intro, skills, entries given). */
const wantsStructure = (s: Record<string, unknown>) =>
  s.intro !== undefined || s.skills !== undefined || s.entries !== undefined;

function skillLines(v: unknown, field: string): SkillLine[] {
  return arr(v, field, STRUCT_LIMITS.skills).map((x, i) => {
    const f = `${field}[${i}]`;
    if (!isObj(x)) throw new InputError(400, "bad_request", f);
    return {
      label: str(x.label, `${f}.label`, STRUCT_LIMITS.skillLabel, { min: 1 }),
      items: strList(x.items, `${f}.items`, STRUCT_LIMITS.skillItems, STRUCT_LIMITS.skillItem),
    };
  });
}

function bullets(v: unknown, field: string): string[] {
  return strList(v, field, STRUCT_LIMITS.bullets, STRUCT_LIMITS.line)
    .map(bare)
    .filter((b) => b.length > 0);
}

function entries(v: unknown, field: string, refs: ReadonlySet<string>): Entry[] {
  return arr(v, field, STRUCT_LIMITS.entries).map((x, i) => {
    const f = `${field}[${i}]`;
    if (!isObj(x)) throw new InputError(400, "bad_request", f);
    const ref = str(x.ref, `${f}.ref`, 40, { optional: true });
    if (ref && (!REF.test(ref) || !refs.has(ref))) throw new InputError(400, "bad_request", `${f}.ref`);
    return {
      ref,
      heading: str(x.heading, `${f}.heading`, STRUCT_LIMITS.entryHeading, { optional: true }),
      dates: str(x.dates, `${f}.dates`, STRUCT_LIMITS.dates, { optional: true }),
      bullets: bullets(x.bullets, `${f}.bullets`),
      groups: arr(x.groups, `${f}.groups`, STRUCT_LIMITS.groups).map((g, k) => {
        const gf = `${f}.groups[${k}]`;
        if (!isObj(g)) throw new InputError(400, "bad_request", gf);
        return {
          name: str(g.name, `${gf}.name`, STRUCT_LIMITS.groupName, { min: 1 }),
          bullets: bullets(g.bullets, `${gf}.bullets`),
        };
      }),
    };
  });
}

/**
 * One client section (draft or feedback target), id and heading already checked. Structured when
 * it has intro, skills or entries: then `lines` and `kinds` sent by the client are ignored and
 * rebuilt. `refs` are the resume's entry ids that `entries[].ref` may name.
 */
export function parseClientSection(
  s: Record<string, unknown>,
  id: string,
  heading: string,
  field: string,
  refs: ReadonlySet<string>,
): Section {
  if (!wantsStructure(s)) {
    const lines = strList(s.lines, `${field}.lines`, STRUCT_LIMITS.sectionLines, STRUCT_LIMITS.line);
    return { id, heading, lines };
  }
  const intro = strList(s.intro, `${field}.intro`, STRUCT_LIMITS.intro, STRUCT_LIMITS.line);
  const section = structuredSection(
    id,
    heading,
    intro,
    skillLines(s.skills, `${field}.skills`),
    entries(s.entries, `${field}.entries`, refs),
  );
  if (section.lines.length > STRUCT_LIMITS.sectionLines)
    throw new InputError(413, "input_too_large", `${field}.lines`, STRUCT_LIMITS.sectionLines);
  return section;
}

// ---------------------------------------------------------------- model output

const isStr = (v: unknown): v is string => typeof v === "string";
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
const clipList = (v: string[], items: number, len: number) =>
  v
    .slice(0, items)
    .map((x) => clip(x.trim(), len))
    .filter((x) => x.length > 0);

const bulletList = (v: string[] | undefined) =>
  clipList(v ?? [], STRUCT_LIMITS.bullets, 1000)
    .map(bare)
    .filter((b) => b.length > 0);

/**
 * One section from the model, or null when it is malformed. Structured when it returns a
 * non-empty intro, skills or entries (its `lines` are then ignored and rebuilt); otherwise plain.
 * Lenient on sizes (clips), strict on types. `ref` is kept as written: the post-check flags
 * entries that are not in the resume.
 */
export function parseModelSection(s: unknown): Section | null {
  if (!isObj(s) || !isStr(s.id) || !isStr(s.heading)) return null;
  const id = clip(s.id, 40);
  const heading = clip(s.heading, 120);
  for (const k of ["lines", "intro"] as const) if (s[k] !== undefined && !strArr(s[k])) return null;
  for (const k of ["skills", "entries"] as const) if (s[k] !== undefined && !Array.isArray(s[k])) return null;
  const skills: SkillLine[] = [];
  for (const x of (s.skills as unknown[] | undefined) ?? []) {
    if (!isObj(x) || !isStr(x.label) || !strArr(x.items)) return null;
    skills.push({
      label: clip(x.label.trim(), STRUCT_LIMITS.skillLabel),
      items: clipList(x.items, STRUCT_LIMITS.skillItems, STRUCT_LIMITS.skillItem),
    });
  }
  const list: Entry[] = [];
  for (const x of (s.entries as unknown[] | undefined) ?? []) {
    if (!isObj(x) || !isStr(x.heading)) return null;
    if (x.bullets !== undefined && !strArr(x.bullets)) return null;
    if (x.groups !== undefined && !Array.isArray(x.groups)) return null;
    const groups: EntryGroup[] = [];
    for (const g of (x.groups as unknown[] | undefined) ?? []) {
      if (!isObj(g) || !isStr(g.name) || (g.bullets !== undefined && !strArr(g.bullets))) return null;
      groups.push({
        name: clip(g.name.trim(), STRUCT_LIMITS.groupName),
        bullets: bulletList(g.bullets as string[] | undefined),
      });
    }
    list.push({
      ref: isStr(x.ref) ? clip(x.ref.trim(), 40) : "",
      heading: clip(x.heading.trim(), STRUCT_LIMITS.entryHeading),
      dates: isStr(x.dates) ? clip(x.dates.trim(), STRUCT_LIMITS.dates) : "",
      bullets: bulletList(x.bullets as string[] | undefined),
      groups: groups.slice(0, STRUCT_LIMITS.groups),
    });
  }
  const intro = clipList((s.intro as string[] | undefined) ?? [], STRUCT_LIMITS.intro, 1000);
  const entriesOut = list.slice(0, STRUCT_LIMITS.entries);
  if (intro.length || skills.length || entriesOut.length)
    return structuredSection(id, heading, intro, skills.slice(0, STRUCT_LIMITS.skills), entriesOut);
  return { id, heading, lines: ((s.lines as string[] | undefined) ?? []).map((l) => clip(l, 1000)) };
}
