/**
 * The job service: the state machine (create, answer, feedback, redo, versions,
 * done/archive/cancel/retry/delete), saved facts, and the scheduler that hands one
 * run at a time to the runner and applies its result. One run at a time across all
 * jobs, FIFO by the job's original enqueue time. No run ever waits on Ve: a job in
 * needs_answers, ready or done holds nothing.
 */
import type { AppKv } from "../../core";
import {
  applyContext,
  DEFAULT_MAX_REVISIONS,
  diffSections,
  factMatches,
  factUses,
  findFact,
  newId,
  normalizeKey,
  relevantFacts,
  type AnswerInput,
  type Fact,
  type FactUse,
  type Feedback,
  type JobState,
  type NewJob,
  type Pending,
  type Question,
  type QuestionOrigin,
  type RunPhase,
  type Section,
} from "./model";
import { postCheck } from "./postcheck";
import { forModel, parseModelSection } from "./structure";
import {
  modelFor,
  readBudget,
  readRunnerConfig,
  runnerInstalled,
  type RunFile,
  type RunnerFiles,
  type RunResult,
} from "./runnerFiles";
import type { Job, RewriteResult, Run, Store, Version, Warning } from "./store";

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface ServiceDeps {
  store: Store;
  kv: AppKv;
  files: RunnerFiles;
  budgetPath: string;
  startTask: () => void;
  now?: () => Date;
  log?: (msg: string) => void;
  archiveDays?: number;
  pickupMs?: number;
  lostMs?: number;
  backoffMs?: number;
}

const RUNNING: readonly JobState[] = ["analysing", "rewriting"];
const MAX_AI_QUESTIONS = 6;

/** Local calendar day, yyyy-mm-dd (the daily cap is per local day, like the runner's). */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function nextLocalMidnight(d: Date): string {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).toISOString();
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

interface AiQuestion {
  topic: string;
  prompt: string;
  why: string;
  proposedAnswer: string;
}
function parseAiQuestions(v: unknown): AiQuestion[] | null {
  if (!Array.isArray(v)) return null;
  const out: AiQuestion[] = [];
  for (const q of v) {
    if (!isObj(q) || !isStr(q.topic) || !isStr(q.prompt)) return null;
    out.push({
      topic: clip(q.topic.trim(), 120),
      prompt: clip(q.prompt.trim(), 500),
      why: isStr(q.why) ? clip(q.why.trim(), 500) : "",
      proposedAnswer: isStr(q.proposedAnswer) ? clip(q.proposedAnswer.trim(), 2000) : "",
    });
  }
  return out.filter((q) => q.topic && q.prompt);
}

export function parseAnalyseOutput(v: unknown): { questions: AiQuestion[]; notes: string[] } | null {
  if (!isObj(v)) return null;
  const questions = parseAiQuestions(v.questions);
  if (!questions || !strArr(v.notes ?? [])) return null;
  return {
    questions: questions.slice(0, MAX_AI_QUESTIONS),
    notes: ((v.notes as string[]) ?? []).map((n) => clip(n, 500)),
  };
}

export function parseRewriteOutput(v: unknown): (RewriteResult & { questions: AiQuestion[] }) | null {
  if (!isObj(v) || !Array.isArray(v.sections) || v.sections.length === 0) return null;
  const sections: Section[] = [];
  for (const s of v.sections) {
    const parsed = parseModelSection(s);
    if (!parsed) return null;
    sections.push(parsed);
  }
  const list = <T>(x: unknown, ok: (e: Record<string, unknown>) => T | null): T[] | null => {
    if (x === undefined) return [];
    if (!Array.isArray(x)) return null;
    const out: T[] = [];
    for (const e of x) {
      const r = isObj(e) ? ok(e) : null;
      if (r === null) return null;
      out.push(r);
    }
    return out;
  };
  const changes = list(v.changes, (e) =>
    isStr(e.sectionId) && isStr(e.kind) && isStr(e.detail)
      ? {
          sectionId: e.sectionId,
          kind: e.kind,
          detail: clip(e.detail, 1000),
          source: isStr(e.source) ? e.source : "resume",
        }
      : null,
  );
  const keywordsUsed = list(v.keywordsUsed, (e) =>
    isStr(e.keyword) && isStr(e.sectionId) ? { keyword: e.keyword, sectionId: e.sectionId } : null,
  );
  const gapsRefused = list(v.gapsRefused, (e) =>
    isStr(e.requirement) && isStr(e.reason)
      ? { requirement: clip(e.requirement, 300), reason: e.reason }
      : null,
  );
  const questions = v.questions === undefined ? [] : parseAiQuestions(v.questions);
  const notes = v.notes === undefined ? [] : strArr(v.notes) ? v.notes : null;
  if (!changes || !keywordsUsed || !gapsRefused || !questions || !notes) return null;
  return { sections, changes, keywordsUsed, gapsRefused, questions, notes: notes.map((n) => clip(n, 500)) };
}

export function createJobService(deps: ServiceDeps) {
  const { store, kv, files } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((msg: string) => console.log(`${new Date().toISOString()} resume-tailor: ${msg}`));
  const archiveDays = deps.archiveDays ?? 90;
  const pickupMs = deps.pickupMs ?? 60_000;
  const lostMs = deps.lostMs ?? 12 * 60_000;
  const backoffMs = deps.backoffMs ?? 5 * 60_000;
  let ticking = false;
  let lastSweep = 0;

  const iso = () => now().toISOString();
  const bump = () => kv.set("changeSeq", (kv.get<number>("changeSeq") ?? 0) + 1);

  /** Saves a job, recording a state change (with a note, never text) when there is one. */
  function save(job: Job, from: JobState, note: string) {
    job.updatedAt = iso();
    store.saveJob(job);
    if (from !== job.state || note) store.addEvent(job.id, job.updatedAt, from, job.state, note);
    bump();
  }

  function mustGet(id: string): Job {
    const job = store.getJob(id);
    if (!job) throw new ServiceError(404, "not_found");
    return job;
  }
  function requireState(job: Job, allowed: readonly JobState[]) {
    if (!allowed.includes(job.state)) throw new ServiceError(409, "invalid_state", { state: job.state });
  }

  function queue(job: Job, phase: "analyse" | "rewrite" | "revise" | "redo") {
    job.state = "queued";
    job.phase = phase;
    job.error = null;
    job.waitReason = null;
  }

  // ------------------------------------------------------------ facts

  function upsertFact(q: Question, answer: { has: boolean; text: string }, jobId: string): string {
    const facts = store.facts();
    const at = iso();
    const existing = findFact(facts, q.key, q.aliases);
    if (existing) {
      const aliases = [
        ...new Set([...existing.aliases, ...q.aliases].filter((a) => a && a !== existing.key)),
      ];
      store.saveFact({
        ...existing,
        aliases,
        has: answer.has,
        text: answer.text,
        sourceJobId: jobId,
        sourceDate: at,
        updatedAt: at,
      });
      return existing.id;
    }
    const fact: Fact = {
      id: newId("f"),
      topic: q.topic,
      key: q.key || normalizeKey(q.topic),
      aliases: q.aliases.filter((a) => a && a !== q.key),
      has: answer.has,
      text: answer.text,
      sourceJobId: jobId,
      sourceDate: at,
      createdAt: at,
      updatedAt: at,
    };
    store.insertFact(fact);
    return fact.id;
  }

  function addQuestions(job: Job, qs: AiQuestion[], origin: QuestionOrigin): number {
    let added = 0;
    let n = job.questions.length;
    for (const q of qs) {
      const key = normalizeKey(q.topic);
      if (!key) continue;
      if (
        job.questions.some(
          (e) => factMatches({ key: e.key, aliases: e.aliases }, key, []) && e.status === "open",
        )
      )
        continue;
      if (
        origin === "analyse" &&
        job.questions.some((e) => factMatches({ key: e.key, aliases: e.aliases }, key, []))
      )
        continue;
      n++;
      job.questions.push({
        id: `q${n}`,
        topic: q.topic,
        key,
        aliases: [],
        prompt: q.prompt,
        why: q.why,
        origin,
        status: "open",
        answer: null,
        proposedAnswer: q.proposedAnswer || null,
        factId: null,
        saved: false,
      });
      added++;
    }
    return added;
  }

  // ------------------------------------------------------------ run files

  interface RunMemo {
    factsUsed: FactUse[];
    confirmed: string[];
  }

  function buildRun(job: Job, phase: RunPhase, runId: string): { file: RunFile; memo: RunMemo } {
    const facts = relevantFacts(store.facts(), job.questions, job.input.keywords);
    const answered = job.questions
      .filter((q) => (q.status === "answered" || q.status === "context") && q.answer)
      .map((q) => ({
        id: q.id,
        topic: q.topic,
        has: q.answer!.has,
        text: q.answer!.text,
        source: q.status === "context" && q.factId ? `fact:${q.factId}` : `answer:${q.id}`,
      }));
    const usedFactIds = new Set(job.questions.map((q) => q.factId).filter(Boolean));
    const factData = facts
      .filter((f) => !usedFactIds.has(f.id))
      .map((f) => ({ id: f.id, topic: f.topic, has: f.has, text: f.text }));
    const base = {
      company: job.company,
      title: job.title,
      posting: job.input.posting,
      // The contact header never goes to the model (private, and it writes no header).
      resume: {
        text: job.input.resume.text,
        roles: job.input.resume.roles,
        projects: job.input.resume.projects,
        education: job.input.resume.education,
        skills: job.input.resume.skills,
      },
      keywords: job.input.keywords,
      coverage: job.input.coverage,
      draft: { sections: job.input.draft.sections.map(forModel) },
      answers: answered,
      facts: factData,
    };
    let input: Record<string, unknown>;
    if (phase === "analyse") {
      input = {
        ...base,
        gapQuestions: job.questions
          .filter((q) => q.status === "open")
          .map((q) => ({ id: q.id, topic: q.topic, prompt: q.prompt })),
      };
    } else {
      const pending = job.pending ?? { phase: "rewrite", feedback: null, questionRound: 0 };
      const mode = pending.phase === "rewrite" ? "first" : pending.phase;
      const current =
        mode === "revise" && job.currentVersion
          ? store.versions(job.id).find((v) => v.n === job.currentVersion)
          : undefined;
      input = {
        ...base,
        mode,
        allowQuestions: pending.questionRound === 0,
        skipped: job.questions.filter((q) => q.status === "skipped").map((q) => q.topic),
        previous: current ? current.result.sections.map(forModel) : null,
        feedback: pending.feedback,
      };
    }
    const confirmed = [
      ...answered.map((a) => `${a.topic}: ${a.text}`),
      ...factData.map((f) => `${f.topic}: ${f.text}`),
    ];
    return {
      file: { version: 1, runId, jobId: job.id, phase, createdAt: iso(), input },
      memo: { factsUsed: factUses(job.questions, facts), confirmed },
    };
  }

  // ------------------------------------------------------------ scheduler

  function gate(at: Date): string | null {
    if (!runnerInstalled(files.root)) return "runner_not_installed";
    const backoff = kv.get<string>("backoffUntil");
    if (backoff && Date.parse(backoff) > at.getTime())
      return kv.get<string>("backoffReason") ?? "runner_unavailable";
    if (readBudget(deps.budgetPath, at).verdict === "hold") return "budget_hold";
    const cap = readRunnerConfig(files.root).dailyCap;
    if (store.countedRuns(localDay(at)) >= cap) return "daily_cap";
    return null;
  }

  function backoff(reason: string, ms = backoffMs) {
    kv.set("backoffUntil", new Date(now().getTime() + ms).toISOString());
    kv.set("backoffReason", reason);
  }

  function dispatchNext() {
    const queued = store.queuedJobs();
    if (queued.length === 0) return;
    const at = now();
    const reason = gate(at);
    for (const job of queued) {
      if (job.waitReason !== reason) {
        job.waitReason = reason;
        save(job, job.state, "");
      }
    }
    if (reason) return;
    const job = queued[0]!;
    const phase: RunPhase = job.phase === "analyse" ? "analyse" : "rewrite";
    const runId = newId("r");
    const { file, memo } = buildRun(job, phase, runId);
    try {
      files.writeRun(file);
    } catch (err) {
      log(`could not write run file for ${job.id}: ${(err as Error).message}`);
      backoff("runner_unavailable");
      return;
    }
    kv.set(`run:${runId}`, memo);
    store.insertRun({
      id: runId,
      jobId: job.id,
      phase,
      day: localDay(at),
      dispatchedAt: at.toISOString(),
      finishedAt: null,
      outcome: null,
      counted: false,
    });
    const from = job.state;
    job.state = phase === "analyse" ? "analysing" : "rewriting";
    job.waitReason = null;
    save(job, from, `run ${runId}`);
    log(`dispatched ${runId} (${phase}) for ${job.id}`);
    try {
      deps.startTask();
    } catch (err) {
      log(`could not start the runner task: ${(err as Error).message}`);
    }
  }

  function applyAnalyse(job: Job, output: unknown) {
    const parsed = parseAnalyseOutput(output);
    if (!parsed) return fail(job, "invalid_output");
    addQuestions(job, parsed.questions, "analyse");
    applyContext(job.questions, store.facts());
    job.notes = parsed.notes;
    const from = job.state;
    if (job.questions.some((q) => q.status === "open")) {
      job.state = "needs_answers";
      job.phase = null;
    } else {
      job.pending = { phase: "rewrite", feedback: null, questionRound: 0 };
      queue(job, "rewrite");
    }
    job.attempts = 0;
    save(job, from, "analysed");
  }

  function applyRewrite(job: Job, output: unknown, run: Run, model: string | null) {
    const parsed = parseRewriteOutput(output);
    if (!parsed) return fail(job, "invalid_output");
    const pending: Pending = job.pending ?? { phase: "rewrite", feedback: null, questionRound: 0 };
    const from = job.state;
    job.attempts = 0;
    if (parsed.questions.length > 0 && pending.questionRound === 0) {
      const origin: QuestionOrigin = pending.feedback?.text ? "feedback" : "rewrite";
      addQuestions(job, parsed.questions, origin);
      applyContext(job.questions, store.facts());
      job.pending = { ...pending, questionRound: 1 };
      if (job.questions.some((q) => q.status === "open")) {
        job.state = "needs_answers";
        job.phase = null;
        save(job, from, "new questions");
      } else {
        queue(job, pending.phase);
        save(job, from, "questions answered from context");
      }
      return;
    }
    const memo = kv.get<RunMemo>(`run:${run.id}`) ?? { factsUsed: [], confirmed: [] };
    const gaps = [...parsed.gapsRefused];
    const listed = (topic: string) =>
      gaps.some((g) => normalizeKey(g.requirement).includes(normalizeKey(topic)));
    for (const q of job.questions) {
      if (q.status === "skipped" && !listed(q.topic)) gaps.push({ requirement: q.topic, reason: "skipped" });
      if (
        (q.status === "answered" || q.status === "context") &&
        q.answer &&
        !q.answer.has &&
        !listed(q.topic)
      )
        gaps.push({ requirement: q.topic, reason: "declined" });
    }
    const result: RewriteResult = {
      sections: parsed.sections,
      changes: parsed.changes,
      keywordsUsed: parsed.keywordsUsed,
      gapsRefused: gaps,
      notes: parsed.notes,
    };
    const warnings: Warning[] = postCheck(result.sections, {
      resume: job.input.resume.text,
      roles: job.input.resume.roles,
      projects: job.input.resume.projects,
      education: job.input.resume.education,
      skills: job.input.resume.skills,
      header: job.input.resume.header,
      confirmed: memo.confirmed,
      posting: job.input.posting,
      feedback: pending.feedback?.text ?? "",
    });
    const n = store.versions(job.id).length + 1;
    const version: Version = {
      n,
      kind: pending.phase,
      feedback: pending.feedback,
      result,
      warnings,
      factsUsed: memo.factsUsed,
      model: model ?? "unknown",
      runId: run.id,
      createdAt: iso(),
    };
    store.addVersion(job.id, version);
    job.currentVersion = n;
    job.state = "ready";
    job.phase = null;
    job.pending = null;
    job.error = null;
    save(job, from, `v${n}`);
  }

  function fail(job: Job, error: string) {
    const from = job.state;
    job.state = "failed";
    job.error = error;
    save(job, from, error);
  }

  function ingest(run: Run, result: RunResult) {
    const at = iso();
    store.finishRun(run.id, at, result.outcome, result.started, {
      model: result.model ?? undefined,
      durationMs: result.durationMs,
      turns: result.turns,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      costUsd: result.usage.costUsdNotional,
    });
    log(`run ${run.id} (${run.phase}) for ${run.jobId}: ${result.outcome} in ${result.durationMs} ms`);
    const job = store.getJob(run.jobId);
    if (job && RUNNING.includes(job.state)) {
      switch (result.outcome) {
        case "ok":
          if (run.phase === "analyse") applyAnalyse(job, result.output);
          else applyRewrite(job, result.output, run, result.model);
          break;
        case "budget_hold":
        case "daily_cap": {
          const from = job.state;
          job.state = "queued";
          job.waitReason = result.outcome;
          save(job, from, result.outcome);
          backoff(result.outcome);
          break;
        }
        case "cancelled": {
          const from = job.state;
          job.state = "cancelled";
          save(job, from, "cancelled");
          break;
        }
        default:
          fail(job, result.outcome);
      }
    }
    kv.delete(`run:${run.id}`);
  }

  function checkActive(): boolean {
    const run = store.activeRun();
    if (!run) return false;
    const result = files.readResult(run.id);
    if (result) {
      ingest(run, result);
      files.removeResult(run.id);
      return false;
    }
    const age = now().getTime() - Date.parse(run.dispatchedAt);
    const job = store.getJob(run.jobId);
    if (age > pickupMs && files.withdraw(run.id)) {
      store.finishRun(run.id, iso(), "runner_unavailable", false);
      kv.delete(`run:${run.id}`);
      if (job && RUNNING.includes(job.state)) {
        const from = job.state;
        job.state = "queued";
        job.waitReason = "runner_unavailable";
        save(job, from, "runner did not pick up the run");
      }
      backoff("runner_unavailable");
      log(`run ${run.id} was not picked up within ${pickupMs} ms; withdrawn`);
      return false;
    }
    if (age > lostMs) {
      store.finishRun(run.id, iso(), "runner_lost", true);
      kv.delete(`run:${run.id}`);
      if (job && RUNNING.includes(job.state)) {
        job.attempts++;
        if (job.attempts >= 2) fail(job, "runner_failed");
        else {
          const from = job.state;
          job.state = "queued";
          save(job, from, "run lost; retrying");
        }
      }
      log(`run ${run.id} produced no result within ${lostMs} ms`);
      return false;
    }
    return true;
  }

  function sweep() {
    const t = now().getTime();
    if (t - lastSweep < 60 * 60_000) return;
    lastSweep = t;
    const cutoff = new Date(t - archiveDays * 86_400_000).toISOString();
    for (const id of store.archivedBefore(cutoff)) store.deleteJob(id);
    store.pruneRuns(new Date(t - 400 * 86_400_000).toISOString());
    files.sweep(t, 60 * 60_000, store.activeRun()?.id ?? null);
  }

  /** One scheduler step: apply a finished run, then dispatch the next job if allowed. */
  function tick() {
    if (ticking) return;
    ticking = true;
    try {
      sweep();
      if (checkActive()) return;
      if (store.activeRun()) return;
      dispatchNext();
    } catch (err) {
      log(`tick failed: ${(err as Error).message}`);
    } finally {
      ticking = false;
    }
  }

  // ------------------------------------------------------------ views

  function queuePositions(): Map<string, number> {
    return new Map(store.queuedJobs().map((j, i) => [j.id, i + 1]));
  }

  function summary(job: Job, positions: Map<string, number>, versions: number) {
    return {
      id: job.id,
      state: job.state,
      phase: job.phase,
      company: job.company,
      title: job.title,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      enqueuedAt: job.enqueuedAt,
      queuePosition: positions.get(job.id) ?? null,
      waitReason: job.state === "queued" ? job.waitReason : null,
      openQuestions: job.questions.filter((q) => q.status === "open").length,
      questions: job.questions.length,
      currentVersion: job.currentVersion,
      versions,
      revisions: job.revisions,
      maxRevisions: job.maxRevisions,
      error: job.error,
      archivedAt: job.archivedAt,
    };
  }

  function detail(job: Job) {
    const versions = store.versions(job.id);
    return {
      ...summary(job, queuePositions(), versions.length),
      input: job.input,
      questions: job.questions,
      notes: job.notes,
      pending: job.pending,
      versions,
      history: store.events(job.id),
    };
  }

  return {
    tick,

    status() {
      const at = now();
      const cfg = readRunnerConfig(files.root);
      const budget = readBudget(deps.budgetPath, at);
      const run = store.activeRun();
      const queued = store.queuedJobs();
      return {
        runner: { installed: runnerInstalled(files.root) },
        budget: { verdict: budget.verdict, reason: budget.reason },
        model: budget.verdict === "hold" ? null : modelFor(budget.verdict, cfg),
        today: { runs: store.countedRuns(localDay(at)), cap: cfg.dailyCap, resetsAt: nextLocalMidnight(at) },
        active: run ? { jobId: run.jobId, phase: run.phase, since: run.dispatchedAt } : null,
        queued: queued.length,
        waitReason: run ? null : queued.length ? gate(at) : null,
        counts: store.countsByState(),
        openQuestions: store
          .listJobs({ archived: false })
          .filter((j) => j.state === "needs_answers")
          .reduce((n, j) => n + j.questions.filter((q) => q.status === "open").length, 0),
        changeSeq: kv.get<number>("changeSeq") ?? 0,
      };
    },

    list({ archived, state }: { archived: boolean; state?: JobState }) {
      const positions = queuePositions();
      const vc = store.versionCounts();
      const jobs = store
        .listJobs({ archived: archived || state === "archived" })
        .filter((j) => !state || j.state === state)
        .map((j) => summary(j, positions, vc[j.id] ?? 0));
      return { jobs, counts: store.countsByState() };
    },

    get(id: string) {
      return detail(mustGet(id));
    },

    create(items: NewJob[]) {
      const facts = store.facts();
      const base = now().getTime();
      const created = items.map((item, i) => {
        const at = new Date(base + i).toISOString();
        const job: Job = {
          id: newId("j"),
          state: "queued",
          phase: "analyse",
          company: item.company,
          title: item.title,
          input: item.input,
          questions: item.questions,
          pending: null,
          notes: [],
          currentVersion: null,
          revisions: 0,
          maxRevisions: DEFAULT_MAX_REVISIONS,
          attempts: 0,
          waitReason: null,
          error: null,
          enqueuedAt: at,
          createdAt: at,
          updatedAt: at,
          archivedAt: null,
        };
        applyContext(job.questions, facts);
        store.insertJob(job);
        store.addEvent(job.id, at, null, "queued", "created");
        return job;
      });
      bump();
      const positions = queuePositions();
      return created.map((j) => summary(j, positions, 0));
    },

    patch(id: string, p: { company?: string; title?: string; maxRevisions?: number }) {
      const job = mustGet(id);
      if (p.company !== undefined) job.company = p.company;
      if (p.title !== undefined) job.title = p.title;
      if (p.maxRevisions !== undefined) job.maxRevisions = p.maxRevisions;
      save(job, job.state, "");
      return detail(job);
    },

    answer(id: string, answers: AnswerInput[], rewrite: boolean) {
      const job = mustGet(id);
      requireState(job, ["needs_answers", "ready", "done"]);
      if (rewrite && job.state !== "needs_answers")
        throw new ServiceError(409, "invalid_state", { state: job.state });
      for (const a of answers) {
        if (!job.questions.some((q) => q.id === a.id))
          throw new ServiceError(400, "bad_request", { field: `answers.${a.id}` });
      }
      for (const a of answers) {
        const q = job.questions.find((x) => x.id === a.id)!;
        q.answer = { has: a.has, text: a.text };
        q.status = "answered";
        q.saved = a.save;
        q.factId = a.save ? upsertFact(q, q.answer, job.id) : null;
      }
      if (answers.some((a) => a.save)) applyContext(job.questions, store.facts());
      const from = job.state;
      if (job.state === "needs_answers" && (rewrite || !job.questions.some((q) => q.status === "open"))) {
        for (const q of job.questions) if (q.status === "open") q.status = "skipped";
        const pending = job.pending ?? { phase: "rewrite", feedback: null, questionRound: 0 };
        job.pending = pending;
        queue(job, pending.phase);
      }
      save(job, from, answers.length ? `${answers.length} answered` : "rewrite now");
      return detail(job);
    },

    revise(id: string, kind: "revise" | "redo", feedback: Feedback | null) {
      const job = mustGet(id);
      requireState(job, ["ready", "done"]);
      if (job.revisions >= job.maxRevisions)
        throw new ServiceError(409, "revision_cap", {
          revisions: job.revisions,
          maxRevisions: job.maxRevisions,
        });
      job.revisions++;
      job.pending = { phase: kind, feedback, questionRound: 0 };
      const from = job.state;
      queue(job, kind);
      save(job, from, kind);
      return detail(job);
    },

    setCurrent(id: string, n: number) {
      const job = mustGet(id);
      if (!store.versions(id).some((v) => v.n === n)) throw new ServiceError(409, "version_not_found");
      job.currentVersion = n;
      save(job, job.state, `current v${n}`);
      return detail(job);
    },

    diff(id: string, from: number, to: number) {
      mustGet(id);
      const versions = store.versions(id);
      const a = versions.find((v) => v.n === from);
      const b = versions.find((v) => v.n === to);
      if (!a || !b) throw new ServiceError(409, "version_not_found");
      return { from, to, sections: diffSections(a.result.sections, b.result.sections) };
    },

    done(id: string) {
      const job = mustGet(id);
      requireState(job, ["ready"]);
      const from = job.state;
      job.state = "done";
      save(job, from, "");
      return detail(job);
    },

    archive(id: string) {
      const job = mustGet(id);
      requireState(job, ["ready", "done", "needs_answers", "failed", "cancelled"]);
      const from = job.state;
      job.state = "archived";
      job.phase = null;
      job.archivedAt = iso();
      save(job, from, "");
      return detail(job);
    },

    cancel(id: string) {
      const job = mustGet(id);
      requireState(job, ["queued", "analysing", "rewriting", "needs_answers"]);
      const run = store.activeRun();
      if (run && run.jobId === id) {
        if (files.withdraw(run.id)) {
          store.finishRun(run.id, iso(), "cancelled", false);
          kv.delete(`run:${run.id}`);
        } else files.requestCancel(run.id);
      }
      const from = job.state;
      job.state = "cancelled";
      job.waitReason = null;
      save(job, from, "");
      return detail(job);
    },

    retry(id: string) {
      const job = mustGet(id);
      requireState(job, ["failed"]);
      const from = job.state;
      job.attempts = 0;
      queue(job, job.pending ? job.pending.phase : "analyse");
      save(job, from, "retry");
      return detail(job);
    },

    remove(id: string) {
      mustGet(id);
      const run = store.activeRun();
      if (run && run.jobId === id) {
        if (files.withdraw(run.id)) {
          store.finishRun(run.id, iso(), "cancelled", false);
          kv.delete(`run:${run.id}`);
        } else files.requestCancel(run.id);
      }
      store.deleteJob(id);
      bump();
    },

    facts() {
      return store.facts();
    },

    /** Adds a fact by hand. A fact with the same key or an overlapping alias is a conflict (edit that one). */
    addFact(p: { topic: string; aliases: string[]; has: boolean; text: string }) {
      const key = normalizeKey(p.topic);
      const existing = findFact(store.facts(), key, p.aliases);
      if (existing) throw new ServiceError(409, "fact_conflict", { factId: existing.id });
      const at = iso();
      const fact: Fact = {
        id: newId("f"),
        topic: p.topic,
        key,
        aliases: [...new Set(p.aliases.filter((a) => a && a !== key))],
        has: p.has,
        text: p.text,
        sourceJobId: null,
        sourceDate: at,
        createdAt: at,
        updatedAt: at,
      };
      store.insertFact(fact);
      bump();
      return fact;
    },

    patchFact(id: string, p: { topic?: string; aliases?: string[]; has?: boolean; text?: string }) {
      const fact = store.getFact(id);
      if (!fact) throw new ServiceError(404, "not_found");
      const next: Fact = { ...fact, updatedAt: iso() };
      if (p.topic !== undefined && p.topic !== fact.topic) {
        next.topic = p.topic;
        const key = normalizeKey(p.topic);
        if (key !== fact.key) {
          const clash = store.facts().find((f) => f.id !== id && f.key === key);
          if (clash) throw new ServiceError(409, "fact_conflict", { field: "topic", factId: clash.id });
          next.aliases = [...new Set([...fact.aliases, fact.key])];
          next.key = key;
        }
      }
      if (p.aliases !== undefined) next.aliases = [...new Set(p.aliases.filter((a) => a && a !== next.key))];
      if (p.has !== undefined) next.has = p.has;
      if (p.text !== undefined) next.text = p.text;
      store.saveFact(next);
      bump();
      return next;
    },

    deleteFact(id: string) {
      if (!store.deleteFact(id)) throw new ServiceError(404, "not_found");
      bump();
    },
  };
}

export type JobService = ReturnType<typeof createJobService>;
