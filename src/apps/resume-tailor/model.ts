/**
 * Types, input validation, normalisation and fact matching for the resume-tailor
 * jobs. Pure: no database, no files. Contract: docs/api-contract.md, "App: resume-tailor".
 */
import { randomBytes } from "node:crypto";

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

export interface Section {
  id: string;
  heading: string;
  lines: string[];
}
export interface Role {
  employer: string;
  title: string;
  dates: string;
}
export interface JobInput {
  posting: string;
  resume: { text: string; roles: Role[] };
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
  sectionLines: 60,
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

class InputError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    readonly field?: string,
    readonly max?: number,
  ) {
    super(code);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Removes control characters except tab and newline; normalises line ends. */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function str(v: unknown, field: string, max: number, { min = 0, optional = false } = {}): string {
  if (v === undefined || v === null) {
    if (optional) return "";
    throw new InputError(400, "bad_request", field);
  }
  if (typeof v !== "string") throw new InputError(400, "bad_request", field);
  const s = cleanText(v).trim();
  if (s.length > max) throw new InputError(413, "input_too_large", field, max);
  if (s.length < min) throw new InputError(400, "bad_request", field);
  return s;
}

function strList(v: unknown, field: string, maxItems: number, maxLen: number): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new InputError(400, "bad_request", field);
  if (v.length > maxItems) throw new InputError(413, "input_too_large", field, maxItems);
  return v.map((x, i) => str(x, `${field}[${i}]`, maxLen, { min: 1 }));
}

const SECTION_ID = /^[A-Za-z0-9_-]{1,40}$/;
const QUESTION_ID = /^[A-Za-z0-9_-]{1,40}$/;

function sections(v: unknown, field: string): Section[] {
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
    const lines = strList(s.lines, `${field}[${i}].lines`, LIMITS.sectionLines, LIMITS.line);
    total += heading.length + lines.reduce((n, l) => n + l.length, 0);
    return { id, heading, lines };
  });
  if (total > LIMITS.draftChars) throw new InputError(413, "input_too_large", field, LIMITS.draftChars);
  return out;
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
  let roles: Role[] = [];
  if (resume.roles !== undefined) {
    if (!Array.isArray(resume.roles)) throw new InputError(400, "bad_request", `${field}.resume.roles`);
    if (resume.roles.length > LIMITS.roles)
      throw new InputError(413, "input_too_large", `${field}.resume.roles`, LIMITS.roles);
    roles = resume.roles.map((r, i) => {
      const f = `${field}.resume.roles[${i}]`;
      if (!isObj(r)) throw new InputError(400, "bad_request", f);
      return {
        employer: str(r.employer, `${f}.employer`, LIMITS.roleField, { min: 1 }),
        title: str(r.title, `${f}.title`, LIMITS.roleField, { optional: true }),
        dates: str(r.dates, `${f}.dates`, LIMITS.roleField, { optional: true }),
      };
    });
  }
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
    resume: {
      text: str(resume.text, `${field}.resume.text`, LIMITS.resume, { min: LIMITS.resumeMin }),
      roles,
    },
    keywords: {
      matched: strList(kw.matched, `${field}.keywords.matched`, LIMITS.keywords, LIMITS.keyword),
      missing: strList(kw.missing, `${field}.keywords.missing`, LIMITS.keywords, LIMITS.keyword),
    },
    coverage,
    draft: { sections: sections(draft.sections, `${field}.draft.sections`) },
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
