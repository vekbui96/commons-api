import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import { createJobService, type JobService } from "./jobs";
import { parseCreateBody, type NewJob } from "./model";
import { sampleJob } from "./model.test";
import { createRunnerFiles, type RunFile } from "./runnerFiles";
import { createStore, migrateApp } from "./store";
import { structuredResume } from "./structure.test";

function memoryKv(db: DatabaseSync): AppKv {
  db.exec("CREATE TABLE IF NOT EXISTS app_kv (app_id TEXT, key TEXT, value TEXT, PRIMARY KEY (app_id, key))");
  const store = new Map<string, string>();
  return {
    get: <T>(key: string) => (store.has(key) ? (JSON.parse(store.get(key)!) as T) : undefined),
    set: (key, value) => void store.set(key, JSON.stringify(value)),
    delete: (key) => store.delete(key),
    keys: () => [...store.keys()].sort(),
  };
}

let root: string;
let clock: Date;
let starts: number;
let svc: JobService;
let store: ReturnType<typeof createStore>;
let budgetPath: string;
let logs: string[];

const setBudget = (verdict: string) =>
  writeFileSync(
    budgetPath,
    JSON.stringify({ schema: 1, verdict, generatedAt: clock.toISOString(), staleAfterMinutes: 1e6 }),
  );

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "resume-ai-"));
  for (const d of ["bin", "queue", "out"]) mkdirSync(path.join(root, d));
  writeFileSync(path.join(root, "bin", "run-job.ps1"), "# installed");
  writeFileSync(path.join(root, "bin", "config.json"), JSON.stringify({ dailyCap: 20 }));
  budgetPath = path.join(root, "plan-budget.json");
  clock = new Date("2026-12-02T12:00:00.000Z");
  setBudget("normal");
  starts = 0;
  logs = [];
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const kv = memoryKv(db);
  migrateApp(db, kv);
  store = createStore(db);
  svc = createJobService({
    store,
    kv,
    files: createRunnerFiles(root),
    budgetPath,
    startTask: () => void starts++,
    now: () => clock,
    log: (m) => void logs.push(m),
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
const jobs = (...over: Record<string, unknown>[]): NewJob[] => {
  const p = parseCreateBody({ jobs: over.map((o) => sampleJob(o)) });
  if (!p.ok) throw new Error(JSON.stringify(p));
  return p.value;
};

/** The one run file waiting in queue\ (as the runner would claim it). */
function claim(): RunFile {
  const files = readdirSync(path.join(root, "queue")).filter((f) => /^r_[a-z0-9]{12}\.json$/.test(f));
  expect(files).toHaveLength(1);
  const file = path.join(root, "queue", files[0]!);
  const run = JSON.parse(readFileSync(file, "utf8")) as RunFile;
  rmSync(file);
  return run;
}
/** Claims the waiting run, answers it like the runner, and ticks. */
function answerRun(output: unknown, outcome = "ok", started = true): RunFile {
  const run = claim();
  writeFileSync(
    path.join(root, "out", `${run.runId}.json`),
    JSON.stringify({
      version: 1,
      runId: run.runId,
      jobId: run.jobId,
      phase: run.phase,
      outcome,
      started,
      model: "claude-opus-5-5",
      durationMs: 5,
      turns: 2,
      usage: {},
      output,
    }),
  );
  svc.tick();
  return run;
}
const analysed = (questions: { topic: string; prompt: string; why: string }[] = []) => ({
  questions,
  notes: [],
});
const rewritten = (
  lines = ["Software Engineer, Acme Corp, 2021-2024"],
  extra: Record<string, unknown> = {},
) => ({
  sections: [{ id: "summary", heading: "Summary", lines }],
  changes: [{ sectionId: "summary", kind: "reworded", detail: "x", source: "resume" }],
  keywordsUsed: [{ keyword: "Node.js", sectionId: "summary" }],
  gapsRefused: [],
  questions: [],
  notes: [],
  ...extra,
});

describe("resume-tailor jobs", () => {
  it("runs one job at a time in FIFO order of original enqueue time, through every phase", () => {
    const [a, b] = svc.create(jobs({ company: "A" }, { company: "B" }));
    svc.tick();
    expect(starts).toBe(1);
    expect(svc.get(a!.id).state).toBe("analysing");
    expect(svc.get(b!.id)).toMatchObject({ state: "queued", queuePosition: 1 });

    // A's analyse adds one follow-up; A waits for answers, holding nothing; B starts at once
    const runA = answerRun(
      analysed([{ topic: "Kubernetes", prompt: "Have you used Kubernetes?", why: "plus" }]),
    );
    expect(runA.phase).toBe("analyse");
    expect((runA.input.gapQuestions as unknown[]).length).toBe(1);
    const jobA = svc.get(a!.id);
    expect(jobA.state).toBe("needs_answers");
    expect(jobA.questions.map((q) => `${q.id}:${q.origin}:${q.status}`)).toEqual([
      "q1:keyword:open",
      "q2:analyse:open",
    ]);
    expect(svc.get(b!.id).state).toBe("analysing");

    // Ve answers A (saved to context by default) while B runs; A re-queues
    svc.answer(
      a!.id,
      [
        { id: "q1", has: true, text: "Postgres at Acme", save: true },
        { id: "q2", has: false, text: "", save: false },
      ],
      false,
    );
    expect(svc.get(a!.id).state).toBe("queued");
    expect(svc.facts()).toHaveLength(1);
    expect(svc.facts()[0]).toMatchObject({
      key: "postgresql",
      has: true,
      text: "Postgres at Acme",
      sourceJobId: a!.id,
    });

    // B's analyse has no questions -> queued for rewrite; A was enqueued first, so A runs next
    answerRun(analysed([]));
    expect(svc.get(b!.id)).toMatchObject({ state: "queued", phase: "rewrite" });
    expect(svc.get(a!.id).state).toBe("rewriting");

    const rw = claim();
    expect(rw.jobId).toBe(a!.id);
    expect(rw.input).toMatchObject({ mode: "first", allowQuestions: true, previous: null, feedback: null });
    expect(rw.input.answers).toEqual([
      { id: "q1", topic: "PostgreSQL", has: true, text: "Postgres at Acme", source: `answer:q1` },
      { id: "q2", topic: "Kubernetes", has: false, text: "", source: "answer:q2" },
    ]);
    writeFileSync(
      path.join(root, "out", `${rw.runId}.json`),
      JSON.stringify({
        version: 1,
        runId: rw.runId,
        jobId: rw.jobId,
        phase: "rewrite",
        outcome: "ok",
        started: true,
        model: "claude-opus-5-5",
        durationMs: 1,
        turns: 2,
        usage: {},
        output: rewritten(["Software Engineer, Acme Corp, 2021-2024", "Led a team of 12"]),
      }),
    );
    svc.tick();
    const ready = svc.get(a!.id);
    expect(ready).toMatchObject({ state: "ready", currentVersion: 1 });
    expect(ready.versions).toHaveLength(1);
    const v1 = ready.versions[0]!;
    expect(v1).toMatchObject({ n: 1, kind: "rewrite", feedback: null, model: "claude-opus-5-5" });
    expect(v1.warnings.map((w) => `${w.kind}:${w.value}`)).toContain("unverified_number:12");
    expect(v1.result.gapsRefused).toContainEqual({ requirement: "Kubernetes", reason: "declined" });
    expect(v1.factsUsed.map((f) => f.topic)).toEqual(["PostgreSQL", "Kubernetes"]);
    expect(svc.get(b!.id).state).toBe("rewriting");
    expect(ready.history.map((h) => h.to)).toEqual([
      "queued",
      "analysing",
      "needs_answers",
      "queued",
      "rewriting",
      "ready",
    ]);
  });

  it("reuses saved context: matching gaps are not asked again, and only relevant facts go to the run", () => {
    const [first] = svc.create(jobs({}));
    svc.tick();
    answerRun(analysed());
    // q1 had no saved fact: the job asks it
    expect(svc.get(first!.id).state).toBe("needs_answers");
    svc.answer(first!.id, [{ id: "q1", has: true, text: "Postgres daily", save: true }], false);
    svc.tick();
    answerRun(rewritten());

    // a new job whose gap is an alias of the saved fact: pre-answered, never asked
    const [second] = svc.create(jobs({ questions: [{ topic: "Postgres", aliases: ["sql"] }] }));
    expect(svc.get(second!.id).questions[0]).toMatchObject({
      status: "context",
      answer: { text: "Postgres daily" },
    });
    svc.tick();
    const run = answerRun(analysed());
    expect((run.input.gapQuestions as unknown[]).length).toBe(0);
    // nothing left open: straight to rewrite, dispatched in the same tick
    expect(svc.get(second!.id)).toMatchObject({ state: "rewriting", phase: "rewrite" });
    const rw = claim();
    const factId = svc.facts()[0]!.id;
    expect(rw.input.answers).toEqual([
      { id: "q1", topic: "Postgres", has: true, text: "Postgres daily", source: `fact:${factId}` },
    ]);

    // override per job without saving: the fact stays as it was
    svc.cancel(second!.id);
    expect(svc.facts()[0]!.text).toBe("Postgres daily");
  });

  it("Rewrite now skips open questions, and skipped gaps are listed, never filled", () => {
    const [a] = svc.create(jobs({}));
    svc.tick();
    answerRun(analysed([{ topic: "Kubernetes", prompt: "?", why: "" }]));
    svc.answer(a!.id, [{ id: "q2", has: true, text: "k8s at Acme", save: false }], true);
    const j = svc.get(a!.id);
    expect(j.questions.map((q) => q.status)).toEqual(["skipped", "answered"]);
    expect(svc.facts()).toHaveLength(0);
    svc.tick();
    const rw = claim();
    expect(rw.input.skipped).toEqual(["PostgreSQL"]);
    writeFileSync(
      path.join(root, "out", `${rw.runId}.json`),
      JSON.stringify({
        version: 1,
        runId: rw.runId,
        jobId: rw.jobId,
        phase: "rewrite",
        outcome: "ok",
        started: true,
        model: "m",
        durationMs: 1,
        turns: 2,
        usage: {},
        output: rewritten(),
      }),
    );
    svc.tick();
    expect(svc.get(a!.id).versions[0]!.result.gapsRefused).toContainEqual({
      requirement: "PostgreSQL",
      reason: "skipped",
    });
  });

  it("feedback revises the current version, raises new facts as questions once, and keeps every version", () => {
    const [a] = svc.create(jobs({ questions: [] }));
    svc.tick();
    answerRun(analysed());
    svc.tick();
    answerRun(rewritten(["v1 line"]));
    expect(svc.get(a!.id).state).toBe("ready");

    svc.revise(a!.id, "revise", { text: "shorter, and I also led a team of 4", sections: ["summary"] });
    expect(svc.get(a!.id)).toMatchObject({ state: "queued", phase: "revise", revisions: 1 });
    svc.tick();
    // the revise run raises the stated fact as a question with a proposed answer
    const r1 = answerRun(
      rewritten(["ignored"], {
        questions: [
          {
            topic: "Team lead",
            prompt: "Did you lead a team of 4?",
            why: "feedback",
            proposedAnswer: "Yes, a team of 4",
          },
        ],
      }),
    );
    expect(r1.input).toMatchObject({
      mode: "revise",
      allowQuestions: true,
      feedback: { text: "shorter, and I also led a team of 4" },
    });
    expect((r1.input.previous as { lines: string[] }[])[0]!.lines).toEqual(["v1 line"]);
    const asked = svc.get(a!.id);
    expect(asked.state).toBe("needs_answers");
    expect(asked.versions).toHaveLength(1);
    expect(asked.questions.at(-1)).toMatchObject({
      origin: "feedback",
      proposedAnswer: "Yes, a team of 4",
      status: "open",
    });

    // Ve confirms; the same revise request re-runs, and may not ask again
    svc.answer(
      a!.id,
      [{ id: asked.questions.at(-1)!.id, has: true, text: "Led a team of 4", save: true }],
      false,
    );
    svc.tick();
    const r2 = answerRun(
      rewritten(["Led a team of 4"], {
        questions: [{ topic: "More", prompt: "?", why: "", proposedAnswer: "" }],
      }),
    );
    expect(r2.input).toMatchObject({ mode: "revise", allowQuestions: false });
    const v = svc.get(a!.id);
    expect(v).toMatchObject({ state: "ready", currentVersion: 2 });
    expect(v.versions[1]).toMatchObject({
      n: 2,
      kind: "revise",
      feedback: { text: "shorter, and I also led a team of 4" },
    });
    expect(v.versions[1]!.warnings).toEqual([]); // the confirmed answer is evidence

    // redo ignores earlier versions; versions compare and any can be current
    svc.revise(a!.id, "redo", null);
    svc.tick();
    const r3 = answerRun(rewritten(["fresh"]));
    expect(r3.input).toMatchObject({ mode: "redo", previous: null, feedback: null });
    expect(svc.diff(a!.id, 1, 3).sections[0]).toMatchObject({ id: "summary", change: "changed" });
    expect(svc.setCurrent(a!.id, 1).currentVersion).toBe(1);
    expect(() => svc.setCurrent(a!.id, 9)).toThrow("version_not_found");

    // deleting a fact never changes a finished version
    const before = JSON.stringify(svc.get(a!.id).versions);
    svc.deleteFact(svc.facts()[0]!.id);
    expect(JSON.stringify(svc.get(a!.id).versions)).toBe(before);
  });

  it("caps revisions per job (raisable) and refuses actions in the wrong state", () => {
    const [a] = svc.create(jobs({ questions: [] }));
    expect(() => svc.revise(a!.id, "revise", { text: "x", sections: [] })).toThrow("invalid_state");
    svc.patch(a!.id, { maxRevisions: 1 });
    svc.tick();
    answerRun(analysed());
    svc.tick();
    answerRun(rewritten());
    svc.revise(a!.id, "redo", null);
    svc.tick();
    answerRun(rewritten());
    expect(() => svc.revise(a!.id, "revise", { text: "y", sections: [] })).toThrow("revision_cap");
    svc.patch(a!.id, { maxRevisions: 2 });
    expect(svc.revise(a!.id, "revise", { text: "y", sections: [] }).state).toBe("queued");
  });

  it("keeps jobs queued with a reason on budget hold, at the daily cap, and without the runner", () => {
    svc.create(jobs({}));
    setBudget("hold");
    svc.tick();
    expect(starts).toBe(0);
    expect(svc.list({ archived: false }).jobs[0]).toMatchObject({
      state: "queued",
      waitReason: "budget_hold",
    });
    expect(svc.status()).toMatchObject({
      budget: { verdict: "hold" },
      model: null,
      waitReason: "budget_hold",
    });

    setBudget("no-opus");
    expect(svc.status().model).toBe("claude-sonnet-5-5");
    writeFileSync(path.join(root, "bin", "config.json"), JSON.stringify({ dailyCap: 1 }));
    svc.tick();
    answerRun(analysed([{ topic: "Go", prompt: "?", why: "" }]));
    svc.create(jobs({}));
    svc.tick();
    expect(svc.status()).toMatchObject({ today: { runs: 1, cap: 1 }, waitReason: "daily_cap" });
    const waiting = svc.list({ archived: false }).jobs.filter((j) => j.state === "needs_answers");
    expect(waiting.length).toBeGreaterThan(0);
    expect(svc.status().openQuestions).toBe(waiting.reduce((n, j) => n + j.openQuestions, 0));
    expect(svc.status().openQuestions).toBeGreaterThan(0);

    rmSync(path.join(root, "bin", "run-job.ps1"));
    svc.tick();
    expect(svc.status()).toMatchObject({ runner: { installed: false }, waitReason: "runner_not_installed" });
  });

  it("withdraws a run the task never picked up, and fails a job whose runs are lost twice", () => {
    const [a] = svc.create(jobs({}));
    svc.tick();
    advance(61_000);
    svc.tick();
    expect(svc.get(a!.id)).toMatchObject({ state: "queued", waitReason: "runner_unavailable" });
    expect(readdirSync(path.join(root, "queue"))).toEqual([]);
    advance(5 * 60_000 + 1);
    svc.tick();
    claim(); // the runner claims it and then dies
    advance(13 * 60_000);
    svc.tick();
    expect(svc.get(a!.id).state).toBe("analysing"); // retried once
    claim();
    advance(13 * 60_000);
    svc.tick();
    expect(svc.get(a!.id)).toMatchObject({ state: "failed", error: "runner_failed" });
    expect(svc.retry(a!.id).state).toBe("queued");
  });

  it("maps runner errors to failed, and cancels a running job through the marker", () => {
    const [a, b] = svc.create(jobs({}, {}));
    svc.tick();
    answerRun(null, "timeout");
    expect(svc.get(a!.id)).toMatchObject({ state: "failed", error: "timeout" });
    expect(svc.get(b!.id).state).toBe("analysing");
    const run = claim();
    svc.cancel(b!.id);
    expect(existsSync(path.join(root, "queue", `${run.runId}.cancel`))).toBe(true);
    expect(svc.get(b!.id).state).toBe("cancelled");
    writeFileSync(
      path.join(root, "out", `${run.runId}.json`),
      JSON.stringify({
        version: 1,
        runId: run.runId,
        jobId: b!.id,
        phase: "analyse",
        outcome: "cancelled",
        started: true,
        model: null,
        durationMs: 1,
        turns: 0,
        usage: {},
        output: null,
      }),
    );
    svc.tick();
    expect(svc.status().active).toBeNull();
    expect(svc.status().today.runs).toBe(2);
  });

  it("archives, then deletes archived jobs (with versions) after 90 days; delete is immediate", () => {
    const [a, b] = svc.create(jobs({ questions: [] }, { questions: [] }));
    svc.tick();
    answerRun(analysed()); // a: no questions -> rewrite, dispatched at once
    answerRun(rewritten()); // a ready -> b's analyse starts
    answerRun(analysed()); // b -> rewriting
    expect(svc.get(b!.id).state).toBe("rewriting");
    svc.done(a!.id);
    svc.archive(a!.id);
    expect(svc.list({ archived: false }).jobs.map((j) => j.id)).not.toContain(a!.id);
    expect(svc.list({ archived: true }).jobs.map((j) => j.id)).toContain(a!.id);
    advance(91 * 86_400_000);
    svc.tick();
    expect(() => svc.get(a!.id)).toThrow("not_found");
    expect(store.versions(a!.id)).toEqual([]);
    svc.remove(b!.id);
    expect(() => svc.get(b!.id)).toThrow("not_found");
  });

  it("sends structured sections to the model without the header, and keeps the version structured", () => {
    const resume = structuredResume();
    const exp = {
      id: "experience",
      heading: "Experience",
      entries: [
        {
          ref: "acme",
          heading: "Acme Corp | Software Engineer",
          dates: "2021-2024",
          bullets: ["Built Node.js services used by 3 teams"],
          groups: [{ name: "Platform", bullets: ["Ran the build"] }],
        },
      ],
    };
    const [a] = svc.create(jobs({ questions: [], resume, draft: { sections: [exp] } }));
    svc.tick();
    const analyse = answerRun(analysed());
    const sent = JSON.stringify(analyse.input);
    for (const v of [
      resume.header.email,
      resume.header.phone,
      resume.header.headline,
      resume.header.links[0]!,
    ])
      expect(sent).not.toContain(v);
    expect(analyse.input.draft).toEqual({ sections: [{ ...exp, intro: [], skills: [] }] });
    expect((analyse.input.resume as { roles: unknown[] }).roles[0]).toMatchObject({
      id: "acme",
      groups: ["Platform"],
    });
    svc.tick();
    const rewrite = claim();
    expect(JSON.stringify(rewrite.input)).not.toContain(resume.header.email);
    writeFileSync(
      path.join(root, "out", `${rewrite.runId}.json`),
      JSON.stringify({
        version: 1,
        runId: rewrite.runId,
        jobId: rewrite.jobId,
        phase: "rewrite",
        outcome: "ok",
        started: true,
        model: "claude-opus-5-5",
        durationMs: 5,
        turns: 2,
        usage: {},
        output: rewritten([], { sections: [{ ...exp, lines: [], intro: [], skills: [] }] }),
      }),
    );
    svc.tick();
    const job = svc.get(a!.id);
    expect(job.state).toBe("ready");
    const section = job.versions[0]!.result.sections[0]!;
    expect(section.kinds).toEqual(["entry", "dates", "bullet", "group", "bullet"]);
    expect(section.lines[0]).toBe("Acme Corp | Software Engineer");
    expect(job.versions[0]!.warnings).toEqual([]);
    expect(job.input.resume.header).toEqual(resume.header);
    // a revise gets the current version in the model's structured view
    svc.revise(a!.id, "revise", { text: "shorter", sections: ["experience"] });
    svc.tick();
    const revise = claim();
    expect((revise.input.previous as unknown[])[0]).toEqual({ ...exp, intro: [], skills: [] });
    const all = logs.join(" | ");
    for (const v of [resume.header.email, resume.header.phone, resume.header.name, resume.text])
      expect(all).not.toContain(v);
    expect(logs.length).toBeGreaterThan(0);
  });
});
