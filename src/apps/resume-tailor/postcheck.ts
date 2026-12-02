/**
 * Deterministic fabrication check on a rewrite (no AI). Flags years, emails, URLs,
 * phone numbers and other numbers in the output that are not in the evidence
 * (resume, its roles, confirmed answers, the facts the run was given), and kept
 * roles whose employer, title or dates changed. The posting and the feedback are
 * NOT evidence; a value found only there is noted as such.
 */
import type { Role, Section } from "./model";
import type { Warning } from "./store";

export interface Evidence {
  resume: string;
  roles: readonly Role[];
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
  const take = (re: RegExp) => {
    const found = rest.match(re) ?? [];
    rest = rest.replace(re, " ");
    return found;
  };
  const emails = take(EMAIL).map((e) => e.toLowerCase());
  const urls = take(URL).map((u) => u.toLowerCase().replace(/[.,;]+$/, ""));
  const phones = take(PHONE).filter((p) => digits(p).length >= 10);
  // phones that were not long enough go back into the text as numbers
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
  const evidence = corpusOf([
    ev.resume,
    ...ev.roles.flatMap((r) => [r.employer, r.title, r.dates]),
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
  for (const r of ev.roles) {
    if (!all.includes(norm(r.employer))) continue; // the role was dropped: allowed
    const missing = [r.title, r.dates].filter((f) => f && !all.includes(norm(f)));
    if (missing.length)
      out.push({ kind: "role_changed", value: r.employer, sectionId: null, note: missing.join("; ") });
  }
  return out;
}
