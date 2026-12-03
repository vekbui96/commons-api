/**
 * Deterministic fabrication check on a rewrite (no AI). Flags years, emails, URLs,
 * phone numbers and other numbers in the output that are not in the evidence
 * (resume, its roles, confirmed answers, the facts the run was given), and kept
 * roles whose employer, title or dates changed. For structured sections it also checks each
 * entry against the resume entry its `ref` names (heading, dates and group names kept verbatim)
 * and flags entries that are not in the resume. The posting and the feedback are NOT evidence;
 * a value found only there is noted as such.
 */
import type { Education, Project, ResumeHeader, Section, SkillLine } from "./model";
import type { Warning } from "./store";

type EvRole = { employer: string; title: string; dates: string; id?: string; groups?: readonly string[] };

export interface Evidence {
  resume: string;
  roles: readonly EvRole[];
  projects?: readonly Project[];
  education?: readonly Education[];
  skills?: readonly SkillLine[];
  /** Ve's own contact header: evidence for emails, phones and links. */
  header?: ResumeHeader;
  /** Confirmed answers and the facts given to the run, as text. */
  confirmed: readonly string[];
  posting: string;
  feedback: string;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
const URL =
  /\b(?:https?:\/\/[^\s)]+|www\.[^\s)]+|(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|co|edu|gov|app|me|us|uk|ca|de)\b(?:\/[^\s)]*)?)/gi;
const PHONE = /\+?\d[\d\s().-]{7,}\d/g;
const YEAR = /\b(?:19|20)\d{2}\b/g;
const NUMBER = /\$?\d+(?:[.,]\d+)*(?:\s*%|\s*[kKmM]\b|x\b|\+)?/g;

const digits = (s: string) => s.replace(/\D/g, "");
const numberCore = (s: string) => s.replace(/[$,\s]/g, "").replace(/(?:%|[kKmM]|x|\+)$/, "");

interface Extracted {
  emails: string[];
  urls: string[];
  phones: string[];
  years: string[];
  numbers: string[];
}

function extract(text: string): Extracted {
  let rest = text;
  const take = (re: RegExp, keep: (m: string) => boolean = () => true) => {
    const found: string[] = [];
    rest = rest.replace(re, (m) => {
      if (!keep(m)) return m;
      found.push(m);
      return " ";
    });
    return found;
  };
  const emails = take(EMAIL).map((e) => e.toLowerCase());
  const urls = take(URL).map((u) => u.toLowerCase().replace(/[.,;]+$/, ""));
  // shorter digit runs (a date range like 2020-2024) stay in the text as years and numbers
  const phones = take(PHONE, (p) => digits(p).length >= 10);
  const years = take(YEAR);
  const numbers = (rest.match(NUMBER) ?? []).map(numberCore).filter((n) => n.length > 0);
  return { emails, urls, phones, years, numbers };
}

function corpusOf(texts: readonly string[]) {
  const text = norm(texts.join("\n"));
  const ex = extract(text);
  return {
    text,
    phones: new Set(ex.phones.map(digits)),
    years: new Set([...(text.match(YEAR) ?? [])]),
    numbers: new Set([...ex.numbers, ...ex.years]),
  };
}

export function postCheck(sections: readonly Section[], ev: Evidence): Warning[] {
  const h = ev.header;
  const evidence = corpusOf([
    ev.resume,
    ...ev.roles.flatMap((r) => [r.employer, r.title, r.dates, ...(r.groups ?? [])]),
    ...(ev.projects ?? []).flatMap((p) => [p.name, p.dates, ...p.groups]),
    ...(ev.education ?? []).flatMap((e) => [e.school, e.degree, e.dates, ...e.groups]),
    ...(ev.skills ?? []).flatMap((k) => [k.label, ...k.items]),
    ...(h ? [h.name, h.headline, h.location, h.email, h.phone, ...h.links] : []),
    ...ev.confirmed,
  ]);
  const posting = corpusOf([ev.posting]);
  const feedback = corpusOf([ev.feedback]);
  const out: Warning[] = [];
  const seen = new Set<string>();
  const flag = (
    kind: string,
    value: string,
    sectionId: string,
    check: (c: ReturnType<typeof corpusOf>) => boolean,
  ) => {
    if (check(evidence)) return;
    const k = `${kind}|${value}|${sectionId}`;
    if (seen.has(k)) return;
    seen.add(k);
    const w: Warning = { kind, value, sectionId };
    if (check(posting)) w.note = "only in the posting";
    else if (ev.feedback && check(feedback)) w.note = "only in your feedback";
    out.push(w);
  };

  for (const s of sections) {
    for (const line of [s.heading, ...s.lines]) {
      const ex = extract(norm(line));
      for (const e of ex.emails) flag("unverified_email", e, s.id, (c) => c.text.includes(e));
      for (const u of ex.urls) {
        const bare = u
          .replace(/^https?:\/\//, "")
          .replace(/^www\./, "")
          .replace(/\/$/, "");
        flag("unverified_url", u, s.id, (c) => c.text.includes(bare));
      }
      for (const p of ex.phones) flag("unverified_phone", p.trim(), s.id, (c) => c.phones.has(digits(p)));
      for (const y of ex.years) flag("unverified_year", y, s.id, (c) => c.years.has(y));
      for (const n of ex.numbers) flag("unverified_number", n, s.id, (c) => c.numbers.has(n));
    }
  }

  const all = norm(sections.flatMap((s) => [s.heading, ...s.lines]).join("\n"));
  const referenced = entryChecks(sections, ev, out);
  for (const r of ev.roles) {
    if (r.id && referenced.has(r.id)) continue; // checked entry by entry
    if (!all.includes(norm(r.employer))) continue; // the role was dropped: allowed
    const missing = [r.title, r.dates].filter((f) => f && !all.includes(norm(f)));
    if (missing.length)
      out.push({ kind: "role_changed", value: r.employer, sectionId: null, note: missing.join("; ") });
  }
  return out;
}

interface Known {
  label: string;
  parts: string[];
  dates: string;
  groups: readonly string[];
}

/** Entry-level checks for structured sections. Returns the resume entry ids the output references. */
function entryChecks(sections: readonly Section[], ev: Evidence, out: Warning[]): Set<string> {
  const known = new Map<string, Known>();
  const add = (id: string | undefined, k: Known) => {
    if (id) known.set(id, k);
  };
  for (const r of ev.roles)
    add(r.id, { label: r.employer, parts: [r.employer, r.title], dates: r.dates, groups: r.groups ?? [] });
  for (const p of ev.projects ?? [])
    add(p.id, { label: p.name, parts: [p.name], dates: p.dates, groups: p.groups });
  for (const e of ev.education ?? [])
    add(e.id, { label: e.school, parts: [e.school, e.degree], dates: e.dates, groups: e.groups });
  const labels = [
    ...ev.roles.map((r) => r.employer),
    ...(ev.projects ?? []).map((p) => p.name),
    ...(ev.education ?? []).map((e) => e.school),
  ]
    .map(norm)
    .filter(Boolean);
  const referenced = new Set<string>();
  for (const s of sections) {
    for (const e of s.entries ?? []) {
      const k = e.ref ? known.get(e.ref) : undefined;
      const heading = norm(e.heading);
      if (!k) {
        if (heading && !labels.some((l) => heading.includes(l)))
          out.push({ kind: "entry_unknown", value: e.heading, sectionId: s.id, note: "not in the resume" });
        continue;
      }
      referenced.add(e.ref);
      const problems: string[] = [];
      const lost = k.parts.filter((p) => p && !heading.includes(norm(p)));
      if (lost.length) problems.push(`heading: ${lost.join(", ")}`);
      if (norm(e.dates) !== norm(k.dates)) problems.push(`dates: ${k.dates || "none"}`);
      const groups = new Set(k.groups.map(norm));
      for (const g of e.groups) if (!groups.has(norm(g.name))) problems.push(`group: ${g.name}`);
      if (problems.length)
        out.push({ kind: "entry_changed", value: k.label, sectionId: s.id, note: problems.join("; ") });
    }
  }
  return referenced;
}
