/**
 * Types, input validation, normalisation and fact matching for the resume-tailor
 * jobs. Pure: no database, no files. Contract: docs/api-contract.md, "App: resume-tailor".
 */
import { randomBytes } from "node:crypto";
import { arr, InputError, isObj, str, strList } from "./input";
import { parseClientSection, STRUCT_LIMITS, type Section, type SkillLine } from "./structure";

export { cleanText } from "./input";
export type { Entry, EntryGroup, LineKind, Section, SkillLine } from "./structure";

export type JobState =
  | "queued"
  | "analysing"
  | "needs_answers"
  | "rewriting"
  | "ready"
  | "done"
  | "archived"
  | "failed"
  | "cancelled";
export const JOB_STATES: readonly JobState[] = [
  "queued",
  "analysing",
  "needs_answers",
  "rewriting",
  "ready",
  "done",
  "archived",
  "failed",
  "cancelled",
];
export type Phase = "analyse" | "rewrite" | "revise" | "redo";
export type RunPhase = "analyse" | "rewrite";
export type QuestionOrigin = "keyword" | "analyse" | "rewrite" | "feedback";
export type QuestionStatus = "open" | "answered" | "skipped" | "context";

export interface Role {
  /** Entry id ("" when the client sent none); `entries[].ref` names it. */
  id: string;
  employer: string;
  title: string;
  dates: string;
  /** The role's bullet group names, verbatim. */
  groups: string[];
}
export interface Project {
  id: string;
  name: string;
  dates: string;
  groups: string[];
}
export interface Education {
  id: string;
  school: string;
  degree: string;
  dates: string;
  groups: string[];
}
/** Contact header. Private: stored and returned, never sent to the model, never logged. */
export interface ResumeHeader {
  name: string;
  headline: string;
  location: string;
  email: string;
  phone: string;
  links: string[];
}
export interface ResumeInput {
  text: string;
  roles: Role[];
  projects: Project[];
  education: Education[];
  skills: SkillLine[];
  header: ResumeHeader;
}
export interface JobInput {
  posting: string;
  resume: ResumeInput;
  keywords: { matched: string[]; missing: string[] };
  coverage: Record<string, unknown>;
  draft: { sections: Section[] };
}
export interface Answer {
  has: boolean;
  text: string;
}
export interface Question {
  id: string;
  topic: string;
  key: string;
  aliases: string[];
  prompt: string;
  why: string;
  origin: QuestionOrigin;
  status: QuestionStatus;
  answer: Answer | null;
  proposedAnswer: string | null;
  factId: string | null;
  /** True when the answer was saved to My context. */
  saved: boolean;
}
export interface Feedback {
  text: string;
  sections: string[];
}
/** The rewrite-type request a job is working on (absent while it is in analyse). */
export interface Pending {
  phase: "rewrite" | "revise" | "redo";
  feedback: Feedback | null;
  /** 1 once this request's run has raised questions; the next run may not. */
  questionRound: 0 | 1;
}
export interface Fact {
  id: string;
  topic: string;
  key: string;
  aliases: string[];
  has: boolean;
  text: string;
  sourceJobId: string | null;
  sourceDate: string;
  createdAt: string;
  updatedAt: string;
}
/** What a version (or a run) used: a snapshot, so later fact edits never change it. */
export interface FactUse {
  factId: string | null;
  questionId: string | null;
  topic: string;
  has: boolean;
  text: string;
  via: "context" | "answer";
}

export const LIMITS = {
  jobsPerCreate: 10,
  company: 120,
  title: 120,
  posting: 15000,
  postingMin: 30,
  resume: 20000,
  resumeMin: 30,
  roles: 30,
  roleField: 200,
  keywords: 200,
  keyword: 80,
  coverageJson: 4000,
  sections: 30,
  sectionLines: STRUCT_LIMITS.sectionLines,
  projects: 30,
  education: 20,
  links: 10,
  link: 300,
  line: 600,
  heading: 120,
  draftChars: 25000,
  questions: 40,
  topic: 120,
  prompt: 500,
  aliases: 20,
  answer: 2000,
  feedback: 4000,
  maxRevisionsCap: 50,
} as const;

export const DEFAULT_MAX_REVISIONS = 5;

export type Invalid = { ok: false; status: 400 | 413; error: string; field?: string; max?: number };
export type Parsed<T> = { ok: true; value: T } | Invalid;

const SECTION_ID = /^[A-Za-z0-9_-]{1,40}$/;
const QUESTION_ID = /^[A-Za-z0-9_-]{1,40}$/;

function sections(v: unknown, field: string, refs: ReadonlySet<string>): Section[] {
  if (!Array.isArray(v) || v.length === 0) throw new InputError(400, "bad_request", field);
  if (v.length > LIMITS.sections) throw new InputError(413, "input_too_large", field, LIMITS.sections);
  const seen = new Set<string>();
  let total = 0;
  const out = v.map((s, i) => {
    if (!isObj(s)) throw new InputError(400, "bad_request", `${field}[${i}]`);
    const id = str(s.id, `${field}[${i}].id`, 40, { min: 1 });
    if (!SECTION_ID.test(id) || seen.has(id)) throw new InputError(400, "bad_request", `${field}[${i}].id`);
    seen.add(id);
    const heading = str(s.heading, `${field}[${i}].heading`, LIMITS.heading, { optional: true });
    const section = parseClientSection(s, id, heading, `${field}[${i}]`, refs);
    total += heading.length + section.lines.reduce((n, l) => n + l.length, 0);
    return section;
  });
  if (total > LIMITS.draftChars) throw new InputError(413, "input_too_large", field, LIMITS.draftChars);
  return out;
}

const EMPTY_HEADER: ResumeHeader = { name: "", headline: "", location: "", email: "", phone: "", links: [] };

/** Fills the fields added after the first release, so jobs stored before them read like new ones. */
export function withInputDefaults(input: JobInput): JobInput {
  const r = (input.resume ?? {}) as Partial<ResumeInput>;
  const groups = (g: unknown) => (Array.isArray(g) ? (g as string[]) : []);
  return {
    ...input,
    resume: {
      text: r.text ?? "",
      roles: (r.roles ?? []).map((x) => ({ ...x, id: x.id ?? "", groups: groups(x.groups) })),
      projects: r.projects ?? [],
      education: r.education ?? [],
      skills: r.skills ?? [],
      header: { ...EMPTY_HEADER, ...(r.header ?? {}) },
    },
  };
}

function entryId(v: unknown, field: string, ids: Set<string>): string {
  const id = str(v, field, 40, { optional: true });
  if (!id) return "";
  if (!SECTION_ID.test(id) || ids.has(id)) throw new InputError(400, "bad_request", field);
  ids.add(id);
  return id;
}

function resumeInput(resume: Record<string, unknown>, field: string): ResumeInput {
  const ids = new Set<string>();
  const f = (x: unknown, i: number, name: string) => {
    if (!isObj(x)) throw new InputError(400, "bad_request", `${field}.${name}[${i}]`);
    return x;
  };
  const groupNames = (v: unknown, at: string) => strList(v, at, LIMITS.roles, STRUCT_LIMITS.groupName);
  const roles = arr(resume.roles, `${field}.roles`, LIMITS.roles).map((x, i): Role => {
    const r = f(x, i, "roles");
    const at = `${field}.roles[${i}]`;
    return {
      id: entryId(r.id, `${at}.id`, ids),
      employer: str(r.employer, `${at}.employer`, LIMITS.roleField, { min: 1 }),
      title: str(r.title, `${at}.title`, LIMITS.roleField, { optional: true }),
      dates: str(r.dates, `${at}.dates`, LIMITS.roleField, { optional: true }),
      groups: groupNames(r.groups, `${at}.groups`),
    };
  });
  const projects = arr(resume.projects, `${field}.projects`, LIMITS.projects).map((x, i): Project => {
    const r = f(x, i, "projects");
    const at = `${field}.projects[${i}]`;
    return {
      id: entryId(r.id, `${at}.id`, ids),
      name: str(r.name, `${at}.name`, LIMITS.roleField, { min: 1 }),
      dates: str(r.dates, `${at}.dates`, LIMITS.roleField, { optional: true }),
      groups: groupNames(r.groups, `${at}.groups`),
    };
  });
  const education = arr(resume.education, `${field}.education`, LIMITS.education).map((x, i): Education => {
    const r = f(x, i, "education");
    const at = `${field}.education[${i}]`;
    return {
      id: entryId(r.id, `${at}.id`, ids),
      school: str(r.school, `${at}.school`, LIMITS.roleField, { min: 1 }),
      degree: str(r.degree, `${at}.degree`, LIMITS.roleField, { optional: true }),
      dates: str(r.dates, `${at}.dates`, LIMITS.roleField, { optional: true }),
      groups: groupNames(r.groups, `${at}.groups`),
    };
  });
  const skills = arr(resume.skills, `${field}.skills`, STRUCT_LIMITS.skills).map((x, i): SkillLine => {
    const r = f(x, i, "skills");
    const at = `${field}.skills[${i}]`;
    return {
      label: str(r.label, `${at}.label`, STRUCT_LIMITS.skillLabel, { min: 1 }),
      items: strList(r.items, `${at}.items`, STRUCT_LIMITS.skillItems, STRUCT_LIMITS.skillItem),
    };
  });
  let header = EMPTY_HEADER;
  if (resume.header !== undefined && resume.header !== null) {
    const h = resume.header;
    const at = `${field}.header`;
    if (!isObj(h)) throw new InputError(400, "bad_request", at);
    header = {
      name: str(h.name, `${at}.name`, 120, { optional: true }),
      headline: str(h.headline, `${at}.headline`, 200, { optional: true }),
      location: str(h.location, `${at}.location`, 120, { optional: true }),
      email: str(h.email, `${at}.email`, 200, { optional: true }),
      phone: str(h.phone, `${at}.phone`, 60, { optional: true }),
      links: strList(h.links, `${at}.links`, LIMITS.links, LIMITS.link),
    };
  }
  return {
    text: str(resume.text, `${field}.text`, LIMITS.resume, { min: LIMITS.resumeMin }),
    roles,
    projects,
    education,
    skills,
    header,
  };
}

/** The resume entry ids (roles, projects, education) that draft entries may reference. */
export function entryRefs(resume: ResumeInput): Set<string> {
  return new Set(
    [...resume.roles, ...resume.projects, ...resume.education].map((e) => e.id).filter((id) => id),
  );
}

/** Lowercase, trimmed, collapsed whitespace; keeps letters, digits, + # . and spaces. */
export function normalizeKey(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}+#. ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function newId(prefix: "j" | "f" | "r"): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(12);
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `${prefix}_${out}`;
}
export const isJobId = (s: string) => /^j_[a-z0-9]{12}$/.test(s);
export const isFactId = (s: string) => /^f_[a-z0-9]{12}$/.test(s);

function answer(v: unknown, field: string): Answer {
  if (!isObj(v) || typeof v.has !== "boolean") throw new InputError(400, "bad_request", field);
  return { has: v.has, text: str(v.text, `${field}.text`, LIMITS.answer, { optional: true }) };
}

export interface NewJob {
  company: string;
  title: string;
  input: JobInput;
  questions: Question[];
}

function newJob(v: unknown, field: string): NewJob {
  if (!isObj(v)) throw new InputError(400, "bad_request", field);
  const resume = v.resume;
  if (!isObj(resume)) throw new InputError(400, "bad_request", `${field}.resume`);
  const resumeIn = resumeInput(resume, `${field}.resume`);
  const kw = v.keywords;
  if (!isObj(kw)) throw new InputError(400, "bad_request", `${field}.keywords`);
  let coverage: Record<string, unknown> = {};
  if (v.coverage !== undefined) {
    if (!isObj(v.coverage)) throw new InputError(400, "bad_request", `${field}.coverage`);
    if (JSON.stringify(v.coverage).length > LIMITS.coverageJson)
      throw new InputError(413, "input_too_large", `${field}.coverage`, LIMITS.coverageJson);
    coverage = v.coverage;
  }
  const draft = v.draft;
  if (!isObj(draft)) throw new InputError(400, "bad_request", `${field}.draft`);

  const input: JobInput = {
    posting: str(v.posting, `${field}.posting`, LIMITS.posting, { min: LIMITS.postingMin }),
    resume: resumeIn,
    keywords: {
      matched: strList(kw.matched, `${field}.keywords.matched`, LIMITS.keywords, LIMITS.keyword),
      missing: strList(kw.missing, `${field}.keywords.missing`, LIMITS.keywords, LIMITS.keyword),
    },
    coverage,
    draft: { sections: sections(draft.sections, `${field}.draft.sections`, entryRefs(resumeIn)) },
  };

  const qs = v.questions ?? [];
  if (!Array.isArray(qs)) throw new InputError(400, "bad_request", `${field}.questions`);
  if (qs.length > LIMITS.questions)
    throw new InputError(413, "input_too_large", `${field}.questions`, LIMITS.questions);
  const questions = qs.map((q, i): Question => {
    const f = `${field}.questions[${i}]`;
    if (!isObj(q)) throw new InputError(400, "bad_request", f);
    const topic = str(q.topic, `${f}.topic`, LIMITS.topic, { min: 1 });
    const key = normalizeKey(str(q.key, `${f}.key`, LIMITS.topic, { optional: true }) || topic);
    const ans = q.answer === undefined || q.answer === null ? null : answer(q.answer, `${f}.answer`);
    return {
      id: `q${i + 1}`,
      topic,
      key,
      aliases: strList(q.aliases, `${f}.aliases`, LIMITS.aliases, LIMITS.topic).map(normalizeKey),
      prompt:
        str(q.prompt, `${f}.prompt`, LIMITS.prompt, { optional: true }) ||
        `Do you have experience with ${topic}?`,
      why: "",
      origin: "keyword",
      status: ans ? "answered" : "open",
      answer: ans,
      proposedAnswer: null,
      factId: null,
      saved: false,
    };
  });

  return {
    company: str(v.company, `${field}.company`, LIMITS.company, { optional: true }),
    title: str(v.title, `${field}.title`, LIMITS.title, { optional: true }),
    input,
    questions,
  };
}

function wrap<T>(fn: () => T): Parsed<T> {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    if (err instanceof InputError) {
      const out: Invalid = { ok: false, status: err.status, error: err.code };
      if (err.field) out.field = err.field;
      if (err.max !== undefined) out.max = err.max;
      return out;
    }
    throw err;
  }
}

/** `POST /jobs` body: `{ jobs: [...] }` (1–10) or `{ job: {...} }`. */
export function parseCreateBody(body: unknown): Parsed<NewJob[]> {
  return wrap(() => {
    if (!isObj(body)) throw new InputError(400, "bad_request");
    const list = Array.isArray(body.jobs) ? body.jobs : body.job !== undefined ? [body.job] : null;
    if (!list || list.length === 0) throw new InputError(400, "bad_request", "jobs");
    if (list.length > LIMITS.jobsPerCreate)
      throw new InputError(413, "input_too_large", "jobs", LIMITS.jobsPerCreate);
    return list.map((j, i) => newJob(j, `jobs[${i}]`));
  });
}

export interface AnswerInput {
  id: string;
  has: boolean;
  text: string;
  save: boolean;
}
export function parseAnswersBody(body: unknown): Parsed<{ answers: AnswerInput[]; rewrite: boolean }> {
  return wrap(() => {
    if (!isObj(body)) throw new InputError(400, "bad_request");
    const raw = body.answers ?? [];
    if (!Array.isArray(raw)) throw new InputError(400, "bad_request", "answers");
    if (raw.length > LIMITS.questions)
      throw new InputError(413, "input_too_large", "answers", LIMITS.questions);
    const answers = raw.map((a, i) => {
      const f = `answers[${i}]`;
      if (!isObj(a) || typeof a.id !== "string" || !QUESTION_ID.test(a.id))
        throw new InputError(400, "bad_request", f);
      if (typeof a.has !== "boolean") throw new InputError(400, "bad_request", `${f}.has`);
      if (a.save !== undefined && typeof a.save !== "boolean")
        throw new InputError(400, "bad_request", `${f}.save`);
      return {
        id: a.id,
        has: a.has,
        text: str(a.text, `${f}.text`, LIMITS.answer, { optional: true }),
        save: a.save !== false,
      };
    });
    if (body.rewrite !== undefined && typeof body.rewrite !== "boolean")
      throw new InputError(400, "bad_request", "rewrite");
    return { answers, rewrite: body.rewrite === true };
  });
}

export function parseFeedbackBody(
  body: unknown,
  { required }: { required: boolean },
): Parsed<Feedback | null> {
  return wrap(() => {
    if (body === undefined || body === null) body = {};
    if (!isObj(body)) throw new InputError(400, "bad_request");
    const text = str(body.text, "text", LIMITS.feedback, { optional: true });
    if (required && !text) throw new InputError(400, "bad_request", "text");
    const secs = strList(body.sections, "sections", LIMITS.sections, 40);
    if (secs.some((s) => !SECTION_ID.test(s))) throw new InputError(400, "bad_request", "sections");
    if (!text && secs.length === 0) return null;
    return { text, sections: secs };
  });
}

export function parseJobPatch(
  body: unknown,
): Parsed<{ company?: string; title?: string; maxRevisions?: number }> {
  return wrap(() => {
    if (!isObj(body)) throw new InputError(400, "bad_request");
    const out: { company?: string; title?: string; maxRevisions?: number } = {};
    if (body.company !== undefined) out.company = str(body.company, "company", LIMITS.company);
    if (body.title !== undefined) out.title = str(body.title, "title", LIMITS.title);
    if (body.maxRevisions !== undefined) {
      const n = body.maxRevisions;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > LIMITS.maxRevisionsCap)
        throw new InputError(400, "bad_request", "maxRevisions");
      out.maxRevisions = n;
    }
    if (Object.keys(out).length === 0) throw new InputError(400, "bad_request");
    return out;
  });
}

export function parseFactPatch(
  body: unknown,
): Parsed<{ topic?: string; aliases?: string[]; has?: boolean; text?: string }> {
  return wrap(() => {
    if (!isObj(body)) throw new InputError(400, "bad_request");
    const out: { topic?: string; aliases?: string[]; has?: boolean; text?: string } = {};
    if (body.topic !== undefined) out.topic = str(body.topic, "topic", LIMITS.topic, { min: 1 });
    if (body.aliases !== undefined)
      out.aliases = strList(body.aliases, "aliases", LIMITS.aliases, LIMITS.topic).map(normalizeKey);
    if (body.has !== undefined) {
      if (typeof body.has !== "boolean") throw new InputError(400, "bad_request", "has");
      out.has = body.has;
    }
    if (body.text !== undefined) out.text = str(body.text, "text", LIMITS.answer);
    if (Object.keys(out).length === 0) throw new InputError(400, "bad_request");
    return out;
  });
}

/** `POST /facts` body: a fact Ve adds to My context by hand. */
export function parseFactCreate(
  body: unknown,
): Parsed<{ topic: string; aliases: string[]; has: boolean; text: string }> {
  return wrap(() => {
    if (!isObj(body)) throw new InputError(400, "bad_request");
    const topic = str(body.topic, "topic", LIMITS.topic, { min: 1 });
    if (!normalizeKey(topic)) throw new InputError(400, "bad_request", "topic");
    if (typeof body.has !== "boolean") throw new InputError(400, "bad_request", "has");
    return {
      topic,
      aliases: strList(body.aliases, "aliases", LIMITS.aliases, LIMITS.topic).map(normalizeKey),
      has: body.has,
      text: str(body.text, "text", LIMITS.answer, { optional: true }),
    };
  });
}

// ---------------------------------------------------------------- facts

const keySet = (key: string, aliases: readonly string[]) =>
  new Set([normalizeKey(key), ...aliases.map(normalizeKey)].filter(Boolean));

/** A fact matches when the normalised keys are equal or the alias sets intersect. */
export function factMatches(
  fact: Pick<Fact, "key" | "aliases">,
  key: string,
  aliases: readonly string[],
): boolean {
  const a = keySet(fact.key, fact.aliases);
  for (const k of keySet(key, aliases)) if (a.has(k)) return true;
  return false;
}

export function findFact(facts: readonly Fact[], key: string, aliases: readonly string[]): Fact | undefined {
  return facts.find((f) => factMatches(f, key, aliases));
}

/** Open questions a saved fact covers become `context` answers. Returns how many changed. */
export function applyContext(questions: Question[], facts: readonly Fact[]): number {
  let n = 0;
  for (const q of questions) {
    if (q.status !== "open") continue;
    const f = findFact(facts, q.key, q.aliases);
    if (!f) continue;
    q.status = "context";
    q.answer = { has: f.has, text: f.text };
    q.factId = f.id;
    n++;
  }
  return n;
}

/** Facts relevant to a job: matching any question or keyword. At most `max`. */
export function relevantFacts(
  facts: readonly Fact[],
  questions: readonly Question[],
  keywords: JobInput["keywords"],
  max = 40,
): Fact[] {
  const probes: [string, readonly string[]][] = [
    ...questions.map((q): [string, readonly string[]] => [q.key, q.aliases]),
    ...[...keywords.matched, ...keywords.missing].map((k): [string, readonly string[]] => [k, []]),
  ];
  return facts.filter((f) => probes.some(([k, a]) => factMatches(f, k, a))).slice(0, max);
}

/** Snapshot of the answers and facts a run uses. */
export function factUses(questions: readonly Question[], facts: readonly Fact[]): FactUse[] {
  const out: FactUse[] = [];
  const seenFacts = new Set<string>();
  for (const q of questions) {
    if ((q.status === "answered" || q.status === "context") && q.answer) {
      out.push({
        factId: q.factId,
        questionId: q.id,
        topic: q.topic,
        has: q.answer.has,
        text: q.answer.text,
        via: q.status === "context" ? "context" : "answer",
      });
      if (q.factId) seenFacts.add(q.factId);
    }
  }
  for (const f of facts) {
    if (seenFacts.has(f.id)) continue;
    out.push({ factId: f.id, questionId: null, topic: f.topic, has: f.has, text: f.text, via: "context" });
  }
  return out;
}

// ---------------------------------------------------------------- versions

export type SectionChange = "added" | "removed" | "changed" | "same";
export interface SectionDiff {
  id: string;
  change: SectionChange;
  from: Section | null;
  to: Section | null;
}

/** Section-level diff by section id, in the `to` order followed by removed ones. */
export function diffSections(from: readonly Section[], to: readonly Section[]): SectionDiff[] {
  const a = new Map(from.map((s) => [s.id, s]));
  const out: SectionDiff[] = to.map((s) => {
    const old = a.get(s.id) ?? null;
    if (!old) return { id: s.id, change: "added", from: null, to: s };
    const same = old.heading === s.heading && JSON.stringify(old.lines) === JSON.stringify(s.lines);
    return { id: s.id, change: same ? "same" : "changed", from: old, to: s };
  });
  const toIds = new Set(to.map((s) => s.id));
  for (const s of from) if (!toIds.has(s.id)) out.push({ id: s.id, change: "removed", from: s, to: null });
  return out;
}
