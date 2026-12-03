import { describe, expect, it } from "vitest";
import { parseCreateBody, withInputDefaults, type JobInput } from "./model";
import { sampleJob } from "./model.test";
import { postCheck } from "./postcheck";
import { forModel, parseModelSection, type Section } from "./structure";

/** A fictional structured resume, the shape commons-frontend sends for template input. */
export const structuredResume = () => ({
  text: "Sam Example. Acme Corp | Software Engineer, 2021-2024. Platform: built Node.js services used by 3 teams. Widget CLI, 2023. State University, BSc Computer Science, 2017-2021.",
  roles: [
    {
      id: "acme",
      employer: "Acme Corp",
      title: "Software Engineer",
      dates: "2021-2024",
      groups: ["Platform"],
    },
  ],
  projects: [{ id: "widget-cli", name: "Widget CLI", dates: "2023" }],
  education: [
    { id: "state-u", school: "State University", degree: "BSc Computer Science", dates: "2017-2021" },
  ],
  skills: [{ label: "Languages", items: ["TypeScript", "Go"] }],
  header: {
    name: "Sam Example",
    headline: "Backend engineer",
    location: "Springfield",
    email: "sam@example.test",
    phone: "+1 555 010 0199",
    links: ["https://example.test/sam"],
  },
});

const experience = () => ({
  id: "experience",
  heading: "Experience",
  entries: [
    {
      ref: "acme",
      heading: "Acme Corp | Software Engineer",
      dates: "2021-2024",
      bullets: ["- Led the move to TypeScript"],
      groups: [{ name: "Platform", bullets: ["Built Node.js services used by 3 teams"] }],
    },
  ],
});

const structuredJob = (sections: unknown[] = [experience()]) =>
  sampleJob({ resume: structuredResume(), draft: { sections } });

function create(job: Record<string, unknown>) {
  const p = parseCreateBody({ job });
  if (!p.ok) throw new Error(JSON.stringify(p));
  return p.value[0]!;
}

describe("resume-tailor structured sections", () => {
  it("accepts structured draft sections and derives lines and kinds", () => {
    const job = create(
      structuredJob([
        { id: "summary", heading: "Summary", intro: ["Backend engineer.", "- Ships things"] },
        { id: "skills", heading: "Skills", skills: [{ label: "Languages", items: ["TypeScript", "Go"] }] },
        experience(),
      ]),
    );
    const [summary, skills, exp] = job.input.draft.sections;
    expect(summary).toMatchObject({
      lines: ["Backend engineer.", "- Ships things"],
      kinds: ["paragraph", "bullet"],
      skills: [],
      entries: [],
    });
    expect(skills).toMatchObject({ lines: ["Languages: TypeScript, Go"], kinds: ["skills"] });
    expect(exp).toEqual({
      id: "experience",
      heading: "Experience",
      lines: [
        "Acme Corp | Software Engineer",
        "2021-2024",
        "- Led the move to TypeScript",
        "Platform",
        "- Built Node.js services used by 3 teams",
      ],
      kinds: ["entry", "dates", "bullet", "group", "bullet"],
      intro: [],
      skills: [],
      entries: [
        {
          ref: "acme",
          heading: "Acme Corp | Software Engineer",
          dates: "2021-2024",
          bullets: ["Led the move to TypeScript"],
          groups: [{ name: "Platform", bullets: ["Built Node.js services used by 3 teams"] }],
        },
      ],
    });
    expect(job.input.resume.roles[0]).toEqual(structuredResume().roles[0]);
    expect(job.input.resume.projects[0]).toEqual({
      id: "widget-cli",
      name: "Widget CLI",
      dates: "2023",
      groups: [],
    });
    expect(job.input.resume.education[0]?.degree).toBe("BSc Computer Science");
    expect(job.input.resume.header.email).toBe("sam@example.test");
  });

  it("keeps the old shape working and allows long sections without splitting them", () => {
    const old = create(sampleJob());
    expect(old.input.draft.sections[0]).toEqual({
      id: "summary",
      heading: "Summary",
      lines: ["Software engineer."],
    });
    expect(old.input.resume.roles[0]).toMatchObject({ id: "", groups: [] });
    expect(old.input.resume.header).toEqual({
      name: "",
      headline: "",
      location: "",
      email: "",
      phone: "",
      links: [],
    });
    const long = Array.from({ length: 150 }, (_, i) => `- Line ${i}`);
    expect(
      parseCreateBody({
        job: sampleJob({ draft: { sections: [{ id: "experience", heading: "Experience", lines: long }] } }),
      }).ok,
    ).toBe(true);
    const many = Array.from({ length: 25 }, (_, i) => ({
      ref: "",
      heading: `Project ${i}`,
      bullets: ["a", "b", "c", "d", "e"],
    }));
    const p = parseCreateBody({
      job: structuredJob([{ id: "experience", heading: "Experience", entries: many }]),
    });
    expect(p.ok && p.value[0]!.input.draft.sections[0]!.lines.length).toBe(150);
  });

  it("refuses unknown entry refs, duplicate entry ids and bad header fields with the field", () => {
    const badRef = experience();
    badRef.entries[0]!.ref = "nope";
    expect(parseCreateBody({ job: structuredJob([badRef]) })).toMatchObject({
      ok: false,
      field: "jobs[0].draft.sections[0].entries[0].ref",
    });
    const dup = structuredResume();
    dup.projects[0]!.id = "acme";
    expect(parseCreateBody({ job: sampleJob({ resume: dup }) })).toMatchObject({
      ok: false,
      field: "jobs[0].resume.projects[0].id",
    });
    const header = structuredResume();
    header.header.links = Array.from({ length: 11 }, () => "https://example.test");
    expect(parseCreateBody({ job: sampleJob({ resume: header }) })).toMatchObject({
      ok: false,
      status: 413,
      field: "jobs[0].resume.header.links",
    });
  });

  it("reads jobs stored before the structured fields with defaults", () => {
    const stored = {
      posting: "p",
      resume: { text: "t", roles: [{ employer: "Acme", title: "", dates: "" }] },
      keywords: { matched: [], missing: [] },
      coverage: {},
      draft: { sections: [{ id: "s", heading: "", lines: ["x"] }] },
    } as unknown as JobInput;
    const input = withInputDefaults(stored);
    expect(input.resume).toMatchObject({ projects: [], education: [], skills: [], header: { email: "" } });
    expect(input.resume.roles[0]).toEqual({ employer: "Acme", title: "", dates: "", id: "", groups: [] });
  });

  it("parses model sections: structured ones rebuild their lines, plain ones keep them", () => {
    const s = parseModelSection({ ...experience(), lines: ["ignored"], intro: [], skills: [] })!;
    expect(s.lines[0]).toBe("Acme Corp | Software Engineer");
    expect(s.kinds).toEqual(["entry", "dates", "bullet", "group", "bullet"]);
    expect(
      parseModelSection({ id: "a", heading: "A", lines: ["x"], intro: [], skills: [], entries: [] }),
    ).toEqual({
      id: "a",
      heading: "A",
      lines: ["x"],
    });
    expect(parseModelSection({ id: "a", heading: "A", entries: [{ heading: 3 }] })).toBeNull();
    expect(parseModelSection({ id: "a", heading: "A", lines: "x" })).toBeNull();
    expect(forModel(s)).toEqual({
      id: "experience",
      heading: "Experience",
      intro: [],
      skills: [],
      entries: s.entries,
    });
  });
});

describe("resume-tailor post-check on structured sections", () => {
  const ev = () => {
    const r = create(structuredJob()).input.resume;
    return {
      resume: r.text,
      roles: r.roles,
      projects: r.projects,
      education: r.education,
      skills: r.skills,
      header: r.header,
      confirmed: [],
      posting: "We want 10 years of Kubernetes",
      feedback: "",
    };
  };
  const section = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Section =>
    parseModelSection({
      id: "experience",
      heading: "Experience",
      entries: [{ ...experience().entries[0], ...over }],
      ...extra,
    })!;

  it("passes an entry kept verbatim, and header values as evidence", () => {
    const contact = parseModelSection({
      id: "contact",
      heading: "",
      lines: ["sam@example.test | +1 555 010 0199 | https://example.test/sam"],
    })!;
    expect(postCheck([section(), contact], ev())).toEqual([]);
  });

  it("flags changed headings, dates and group names, and entries not in the resume", () => {
    const w = postCheck(
      [
        section({
          heading: "Acme Corp | Senior Software Engineer",
          dates: "2020-2024",
          groups: [{ name: "Leadership", bullets: ["x"] }],
        }),
      ],
      ev(),
    );
    expect(w).toContainEqual({
      kind: "entry_changed",
      value: "Acme Corp",
      sectionId: "experience",
      note: "dates: 2021-2024; group: Leadership",
    });
    expect(w).toContainEqual(expect.objectContaining({ kind: "unverified_year", value: "2020" }));
    const renamed = postCheck([section({ heading: "Acme Corp | Staff Engineer" })], ev());
    expect(renamed).toContainEqual(
      expect.objectContaining({ kind: "entry_changed", note: "heading: Software Engineer" }),
    );
    // no duplicate role_changed for a role checked entry by entry
    expect(renamed.some((x) => x.kind === "role_changed")).toBe(false);
    const invented = postCheck(
      [section({ ref: "", heading: "Globex | Principal Engineer", dates: "" })],
      ev(),
    );
    expect(invented).toContainEqual({
      kind: "entry_unknown",
      value: "Globex | Principal Engineer",
      sectionId: "experience",
      note: "not in the resume",
    });
  });

  it("still flags invented numbers inside structured bullets", () => {
    const w = postCheck([section({ bullets: ["Cut costs by 40%"] })], ev());
    expect(w).toContainEqual(expect.objectContaining({ kind: "unverified_number", value: "40" }));
  });
});
