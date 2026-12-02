import { describe, expect, it } from "vitest";
import {
  applyContext,
  diffSections,
  factMatches,
  normalizeKey,
  parseAnswersBody,
  parseCreateBody,
  parseFeedbackBody,
  relevantFacts,
  type Fact,
} from "./model";
import { postCheck } from "./postcheck";

export const sampleJob = (over: Record<string, unknown> = {}) => ({
  company: "Example Widgets",
  title: "Backend Engineer",
  posting: "We need TypeScript, Node.js and SQL. Kubernetes is a plus. 5+ years.",
  resume: {
    text: "Sam Example. Software Engineer at Acme Corp, 2021-2024. Built Node.js services used by 3 teams.",
    roles: [{ employer: "Acme Corp", title: "Software Engineer", dates: "2021-2024" }],
  },
  keywords: { matched: ["TypeScript", "Node.js"], missing: ["SQL", "Kubernetes"] },
  coverage: { score: 50 },
  draft: { sections: [{ id: "summary", heading: "Summary", lines: ["Software engineer."] }] },
  questions: [
    {
      topic: "PostgreSQL",
      key: "postgresql",
      aliases: ["postgres", "SQL"],
      prompt: "Have you used PostgreSQL?",
    },
  ],
  ...over,
});

const fact = (over: Partial<Fact> = {}): Fact => ({
  id: "f_aaaaaaaaaaaa",
  topic: "Postgres",
  key: "postgres",
  aliases: [],
  has: true,
  text: "3 years of PostgreSQL",
  sourceJobId: null,
  sourceDate: "2026-12-01T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...over,
});

describe("resume-tailor model", () => {
  it("validates a create body and numbers the keyword step's questions", () => {
    const p = parseCreateBody({ jobs: [sampleJob(), sampleJob({ company: "" })] });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.value).toHaveLength(2);
    expect(p.value[0]!.questions[0]).toMatchObject({
      id: "q1",
      key: "postgresql",
      aliases: ["postgres", "sql"],
      status: "open",
      origin: "keyword",
    });
    expect(parseCreateBody({ job: sampleJob() }).ok).toBe(true);
  });

  it("rejects bad or oversized input with the field", () => {
    expect(parseCreateBody({ jobs: [] })).toMatchObject({ ok: false, status: 400 });
    expect(parseCreateBody({ jobs: [sampleJob({ posting: "x".repeat(15001) })] })).toMatchObject({
      ok: false,
      status: 413,
      error: "input_too_large",
      field: "jobs[0].posting",
      max: 15000,
    });
    expect(parseCreateBody({ jobs: Array.from({ length: 11 }, () => sampleJob()) })).toMatchObject({
      status: 413,
    });
    expect(
      parseCreateBody({
        jobs: [sampleJob({ draft: { sections: [{ id: "a b", heading: "", lines: [] }] } })],
      }),
    ).toMatchObject({
      ok: false,
      field: "jobs[0].draft.sections[0].id",
    });
  });

  it("parses answers (save defaults to true) and feedback", () => {
    expect(parseAnswersBody({ answers: [{ id: "q1", has: true, text: "yes" }] })).toEqual({
      ok: true,
      value: { answers: [{ id: "q1", has: true, text: "yes", save: true }], rewrite: false },
    });
    expect(parseAnswersBody({ answers: [{ id: "q1", has: "yes" }] }).ok).toBe(false);
    expect(parseFeedbackBody({ text: "" }, { required: true }).ok).toBe(false);
    expect(parseFeedbackBody({}, { required: false })).toEqual({ ok: true, value: null });
    expect(parseFeedbackBody({ text: "shorter", sections: ["summary"] }, { required: true })).toEqual({
      ok: true,
      value: { text: "shorter", sections: ["summary"] },
    });
  });

  it("normalises keys and matches facts by key or alias", () => {
    expect(normalizeKey("  Node.JS  ")).toBe("node.js");
    expect(normalizeKey("C++ / C#")).toBe("c++ c#");
    expect(factMatches(fact(), "postgresql", ["postgres"])).toBe(true);
    expect(factMatches(fact({ aliases: ["postgresql"] }), "PostgreSQL", [])).toBe(true);
    expect(factMatches(fact(), "mysql", ["sql"])).toBe(false);
  });

  it("pre-answers open questions from saved context and picks only relevant facts", () => {
    const p = parseCreateBody({ job: sampleJob() });
    if (!p.ok) throw new Error("parse");
    const qs = p.value[0]!.questions;
    const facts = [fact(), fact({ id: "f_bbbbbbbbbbbb", topic: "Baking", key: "baking", text: "bread" })];
    expect(applyContext(qs, facts)).toBe(1);
    expect(qs[0]).toMatchObject({
      status: "context",
      factId: "f_aaaaaaaaaaaa",
      answer: { has: true, text: "3 years of PostgreSQL" },
    });
    expect(relevantFacts(facts, qs, { matched: [], missing: [] }).map((f) => f.id)).toEqual([
      "f_aaaaaaaaaaaa",
    ]);
    expect(relevantFacts(facts, [], { matched: ["Baking"], missing: [] }).map((f) => f.id)).toEqual([
      "f_bbbbbbbbbbbb",
    ]);
  });

  it("diffs versions by section", () => {
    const d = diffSections(
      [
        { id: "a", heading: "A", lines: ["1"] },
        { id: "b", heading: "B", lines: ["2"] },
        { id: "c", heading: "C", lines: ["3"] },
      ],
      [
        { id: "a", heading: "A", lines: ["1"] },
        { id: "b", heading: "B", lines: ["2!"] },
        { id: "d", heading: "D", lines: [] },
      ],
    );
    expect(d.map((x) => `${x.id}:${x.change}`)).toEqual(["a:same", "b:changed", "d:added", "c:removed"]);
  });
});

describe("resume-tailor post-check", () => {
  const ev = {
    resume:
      "Sam. Engineer at Acme Corp 2021-2024. sam@example.com, +1 555 010 0199, example.com/sam. Cut costs 20%.",
    roles: [{ employer: "Acme Corp", title: "Engineer", dates: "2021-2024" }],
    confirmed: ["PostgreSQL: 3 years"],
    posting: "5+ years required. Team of 8.",
    feedback: "I also led a team of 4",
  };
  it("passes values found in the evidence", () => {
    const w = postCheck(
      [
        {
          id: "s",
          heading: "Experience",
          lines: [
            "Engineer, Acme Corp, 2021-2024",
            "Cut costs 20%",
            "3 years of PostgreSQL",
            "sam@example.com · example.com/sam · +1 555 010 0199",
          ],
        },
      ],
      ev,
    );
    expect(w).toEqual([]);
  });
  it("flags invented years, numbers, emails, URLs and phones, noting posting/feedback-only values", () => {
    const w = postCheck(
      [
        {
          id: "s",
          heading: "Experience",
          lines: [
            "Engineer, Acme Corp, 2021-2024",
            "Since 2019, 5+ years",
            "Led a team of 4",
            "me@other.com, other.io, +1 555 999 0000",
          ],
        },
      ],
      ev,
    );
    const kinds = w.map((x) => `${x.kind}:${x.value}${x.note ? `:${x.note}` : ""}`);
    expect(kinds).toContain("unverified_year:2019");
    expect(kinds).toContain("unverified_number:5:only in the posting");
    expect(kinds).toContain("unverified_number:4:only in your feedback");
    expect(kinds).toContain("unverified_email:me@other.com");
    expect(kinds).toContain("unverified_url:other.io");
    expect(kinds.some((k) => k.startsWith("unverified_phone"))).toBe(true);
  });
  it("flags a kept role whose title or dates changed, not a dropped one", () => {
    expect(
      postCheck([{ id: "s", heading: "", lines: ["Senior Engineer, Acme Corp, 2020-2024"] }], ev).find(
        (x) => x.kind === "role_changed",
      ),
    ).toMatchObject({
      value: "Acme Corp",
    });
    expect(postCheck([{ id: "s", heading: "", lines: ["Skills: PostgreSQL"] }], ev)).toEqual([]);
  });
});
