/**
 * The app's own tables (prefix resume_tailor_) and their append-only migrations.
 * The applied count is kept in the app's KV key `schemaVersion`.
 */
import type { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import type {
  Fact,
  FactUse,
  Feedback,
  JobInput,
  JobState,
  Pending,
  Phase,
  Question,
  RunPhase,
  Section,
} from "./model";
import { withInputDefaults } from "./model";

export const APP_MIGRATIONS: readonly string[] = [
  // 1: jobs, versions, state history, saved facts, run metadata (no text).
  `CREATE TABLE resume_tailor_jobs (
     id              TEXT PRIMARY KEY,
     state           TEXT NOT NULL,
     phase           TEXT,
     company         TEXT NOT NULL,
     title           TEXT NOT NULL,
     input           TEXT NOT NULL,
     questions       TEXT NOT NULL,
     pending         TEXT,
     notes           TEXT NOT NULL DEFAULT '[]',
     current_version INTEGER,
     revisions       INTEGER NOT NULL DEFAULT 0,
     max_revisions   INTEGER NOT NULL,
     attempts        INTEGER NOT NULL DEFAULT 0,
     wait_reason     TEXT,
     error           TEXT,
     enqueued_at     TEXT NOT NULL,
     created_at      TEXT NOT NULL,
     updated_at      TEXT NOT NULL,
     archived_at     TEXT
   ) WITHOUT ROWID;
   CREATE INDEX resume_tailor_jobs_queue ON resume_tailor_jobs (state, enqueued_at, id);
   CREATE TABLE resume_tailor_versions (
     job_id     TEXT NOT NULL REFERENCES resume_tailor_jobs (id) ON DELETE CASCADE,
     n          INTEGER NOT NULL,
     kind       TEXT NOT NULL,
     feedback   TEXT,
     result     TEXT NOT NULL,
     warnings   TEXT NOT NULL,
     facts_used TEXT NOT NULL,
     model      TEXT NOT NULL,
     run_id     TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (job_id, n)
   ) WITHOUT ROWID;
   CREATE TABLE resume_tailor_events (
     id         INTEGER PRIMARY KEY,
     job_id     TEXT NOT NULL REFERENCES resume_tailor_jobs (id) ON DELETE CASCADE,
     at         TEXT NOT NULL,
     from_state TEXT,
     to_state   TEXT NOT NULL,
     note       TEXT NOT NULL
   );
   CREATE INDEX resume_tailor_events_job ON resume_tailor_events (job_id, id);
   CREATE TABLE resume_tailor_facts (
     id            TEXT PRIMARY KEY,
     topic         TEXT NOT NULL,
     key           TEXT NOT NULL UNIQUE,
     aliases       TEXT NOT NULL,
     has           INTEGER NOT NULL,
     text          TEXT NOT NULL,
     source_job_id TEXT,
     source_date   TEXT NOT NULL,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE TABLE resume_tailor_runs (
     id            TEXT PRIMARY KEY,
     job_id        TEXT NOT NULL,
     phase         TEXT NOT NULL,
     day           TEXT NOT NULL,
     dispatched_at TEXT NOT NULL,
     finished_at   TEXT,
     outcome       TEXT,
     counted       INTEGER NOT NULL DEFAULT 0,
     model         TEXT,
     duration_ms   INTEGER,
     turns         INTEGER,
     input_tokens  INTEGER,
     output_tokens INTEGER,
     cost_usd      REAL
   ) WITHOUT ROWID;
   CREATE INDEX resume_tailor_runs_day ON resume_tailor_runs (day);`,
];

export function migrateApp(db: DatabaseSync, kv: AppKv): number {
  const current = kv.get<number>("schemaVersion") ?? 0;
  for (let i = current; i < APP_MIGRATIONS.length; i++) {
    db.exec("BEGIN");
    try {
      db.exec(APP_MIGRATIONS[i]!);
      kv.set("schemaVersion", i + 1);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return kv.get<number>("schemaVersion") ?? 0;
}

export interface Job {
  id: string;
  state: JobState;
  /** What the job is queued for (or running). Null outside queued/analysing/rewriting. */
  phase: Phase | null;
  company: string;
  title: string;
  input: JobInput;
  questions: Question[];
  pending: Pending | null;
  notes: string[];
  currentVersion: number | null;
  revisions: number;
  maxRevisions: number;
  attempts: number;
  waitReason: string | null;
  error: string | null;
  enqueuedAt: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface RewriteResult {
  sections: Section[];
  changes: { sectionId: string; kind: string; detail: string; source: string }[];
  keywordsUsed: { keyword: string; sectionId: string }[];
  gapsRefused: { requirement: string; reason: string }[];
  notes: string[];
}
export interface Warning {
  kind: string;
  value: string;
  sectionId: string | null;
  note?: string;
}
export interface Version {
  n: number;
  kind: "rewrite" | "revise" | "redo";
  feedback: Feedback | null;
  result: RewriteResult;
  warnings: Warning[];
  factsUsed: FactUse[];
  model: string;
  runId: string;
  createdAt: string;
}
export interface JobEvent {
  at: string;
  from: string | null;
  to: string;
  note: string;
}
export interface Run {
  id: string;
  jobId: string;
  phase: RunPhase;
  day: string;
  dispatchedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  counted: boolean;
}

type Row = Record<string, string | number | null>;
const j = <T>(s: unknown): T => JSON.parse(String(s)) as T;

function toJob(r: Row): Job {
  return {
    id: String(r.id),
    state: r.state as JobState,
    phase: (r.phase as Phase | null) ?? null,
    company: String(r.company),
    title: String(r.title),
    input: withInputDefaults(j<JobInput>(r.input)),
    questions: j<Question[]>(r.questions),
    pending: r.pending ? j<Pending>(r.pending) : null,
    notes: j<string[]>(r.notes),
    currentVersion: r.current_version === null ? null : Number(r.current_version),
    revisions: Number(r.revisions),
    maxRevisions: Number(r.max_revisions),
    attempts: Number(r.attempts),
    waitReason: (r.wait_reason as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    enqueuedAt: String(r.enqueued_at),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    archivedAt: (r.archived_at as string | null) ?? null,
  };
}

function toFact(r: Row): Fact {
  return {
    id: String(r.id),
    topic: String(r.topic),
    key: String(r.key),
    aliases: j<string[]>(r.aliases),
    has: Number(r.has) === 1,
    text: String(r.text),
    sourceJobId: (r.source_job_id as string | null) ?? null,
    sourceDate: String(r.source_date),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function createStore(db: DatabaseSync) {
  const insertJob = db.prepare(
    `INSERT INTO resume_tailor_jobs (id, state, phase, company, title, input, questions, pending, notes,
       current_version, revisions, max_revisions, attempts, wait_reason, error, enqueued_at, created_at, updated_at, archived_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateJob = db.prepare(
    `UPDATE resume_tailor_jobs SET state = ?, phase = ?, company = ?, title = ?, questions = ?, pending = ?,
       notes = ?, current_version = ?, revisions = ?, max_revisions = ?, attempts = ?, wait_reason = ?, error = ?,
       enqueued_at = ?, updated_at = ?, archived_at = ? WHERE id = ?`,
  );
  const selectJob = db.prepare("SELECT * FROM resume_tailor_jobs WHERE id = ?");
  const params = (x: Job) =>
    [
      x.state,
      x.phase,
      x.company,
      x.title,
      JSON.stringify(x.questions),
      x.pending ? JSON.stringify(x.pending) : null,
      JSON.stringify(x.notes),
      x.currentVersion,
      x.revisions,
      x.maxRevisions,
      x.attempts,
      x.waitReason,
      x.error,
      x.enqueuedAt,
      x.updatedAt,
      x.archivedAt,
    ] as const;

  return {
    insertJob(x: Job) {
      insertJob.run(
        x.id,
        x.state,
        x.phase,
        x.company,
        x.title,
        JSON.stringify(x.input),
        JSON.stringify(x.questions),
        x.pending ? JSON.stringify(x.pending) : null,
        JSON.stringify(x.notes),
        x.currentVersion,
        x.revisions,
        x.maxRevisions,
        x.attempts,
        x.waitReason,
        x.error,
        x.enqueuedAt,
        x.createdAt,
        x.updatedAt,
        x.archivedAt,
      );
    },
    saveJob(x: Job) {
      updateJob.run(...params(x), x.id);
    },
    getJob(id: string): Job | null {
      const r = selectJob.get(id) as Row | undefined;
      return r ? toJob(r) : null;
    },
    listJobs({ archived }: { archived: boolean }): Job[] {
      const sql = archived
        ? "SELECT * FROM resume_tailor_jobs ORDER BY created_at DESC, id"
        : "SELECT * FROM resume_tailor_jobs WHERE state <> 'archived' ORDER BY created_at DESC, id";
      return (db.prepare(sql).all() as Row[]).map(toJob);
    },
    /** Queued jobs in FIFO order (original enqueue time, then id). */
    queuedJobs(): Job[] {
      return (
        db
          .prepare("SELECT * FROM resume_tailor_jobs WHERE state = 'queued' ORDER BY enqueued_at, id")
          .all() as Row[]
      ).map(toJob);
    },
    versionCounts(): Record<string, number> {
      const rows = db
        .prepare("SELECT job_id, COUNT(*) AS n FROM resume_tailor_versions GROUP BY job_id")
        .all() as Row[];
      return Object.fromEntries(rows.map((r) => [String(r.job_id), Number(r.n)]));
    },
    countsByState(): Record<string, number> {
      const rows = db
        .prepare("SELECT state, COUNT(*) AS n FROM resume_tailor_jobs GROUP BY state")
        .all() as Row[];
      return Object.fromEntries(rows.map((r) => [String(r.state), Number(r.n)]));
    },
    deleteJob(id: string): boolean {
      return db.prepare("DELETE FROM resume_tailor_jobs WHERE id = ?").run(id).changes > 0;
    },
    archivedBefore(iso: string): string[] {
      return (
        db
          .prepare("SELECT id FROM resume_tailor_jobs WHERE state = 'archived' AND archived_at < ?")
          .all(iso) as Row[]
      ).map((r) => String(r.id));
    },

    addEvent(jobId: string, at: string, from: string | null, to: string, note: string) {
      db.prepare(
        "INSERT INTO resume_tailor_events (job_id, at, from_state, to_state, note) VALUES (?, ?, ?, ?, ?)",
      ).run(jobId, at, from, to, note);
    },
    events(jobId: string): JobEvent[] {
      return (
        db
          .prepare(
            "SELECT at, from_state, to_state, note FROM resume_tailor_events WHERE job_id = ? ORDER BY id",
          )
          .all(jobId) as Row[]
      ).map((r) => ({
        at: String(r.at),
        from: (r.from_state as string | null) ?? null,
        to: String(r.to_state),
        note: String(r.note),
      }));
    },

    addVersion(jobId: string, v: Version) {
      db.prepare(
        `INSERT INTO resume_tailor_versions (job_id, n, kind, feedback, result, warnings, facts_used, model, run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        jobId,
        v.n,
        v.kind,
        v.feedback ? JSON.stringify(v.feedback) : null,
        JSON.stringify(v.result),
        JSON.stringify(v.warnings),
        JSON.stringify(v.factsUsed),
        v.model,
        v.runId,
        v.createdAt,
      );
    },
    versions(jobId: string): Version[] {
      return (
        db.prepare("SELECT * FROM resume_tailor_versions WHERE job_id = ? ORDER BY n").all(jobId) as Row[]
      ).map((r) => ({
        n: Number(r.n),
        kind: r.kind as Version["kind"],
        feedback: r.feedback ? j<Feedback>(r.feedback) : null,
        result: j<RewriteResult>(r.result),
        warnings: j<Warning[]>(r.warnings),
        factsUsed: j<FactUse[]>(r.facts_used),
        model: String(r.model),
        runId: String(r.run_id),
        createdAt: String(r.created_at),
      }));
    },

    facts(): Fact[] {
      return (
        db.prepare("SELECT * FROM resume_tailor_facts ORDER BY topic COLLATE NOCASE, id").all() as Row[]
      ).map(toFact);
    },
    getFact(id: string): Fact | null {
      const r = db.prepare("SELECT * FROM resume_tailor_facts WHERE id = ?").get(id) as Row | undefined;
      return r ? toFact(r) : null;
    },
    insertFact(f: Fact) {
      db.prepare(
        `INSERT INTO resume_tailor_facts (id, topic, key, aliases, has, text, source_job_id, source_date, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        f.id,
        f.topic,
        f.key,
        JSON.stringify(f.aliases),
        f.has ? 1 : 0,
        f.text,
        f.sourceJobId,
        f.sourceDate,
        f.createdAt,
        f.updatedAt,
      );
    },
    saveFact(f: Fact) {
      db.prepare(
        `UPDATE resume_tailor_facts SET topic = ?, key = ?, aliases = ?, has = ?, text = ?, source_job_id = ?,
           source_date = ?, updated_at = ? WHERE id = ?`,
      ).run(
        f.topic,
        f.key,
        JSON.stringify(f.aliases),
        f.has ? 1 : 0,
        f.text,
        f.sourceJobId,
        f.sourceDate,
        f.updatedAt,
        f.id,
      );
    },
    deleteFact(id: string): boolean {
      return db.prepare("DELETE FROM resume_tailor_facts WHERE id = ?").run(id).changes > 0;
    },

    insertRun(r: Run) {
      db.prepare(
        "INSERT INTO resume_tailor_runs (id, job_id, phase, day, dispatched_at, counted) VALUES (?, ?, ?, ?, ?, 0)",
      ).run(r.id, r.jobId, r.phase, r.day, r.dispatchedAt);
    },
    activeRun(): Run | null {
      const r = db
        .prepare("SELECT * FROM resume_tailor_runs WHERE finished_at IS NULL ORDER BY dispatched_at LIMIT 1")
        .get() as Row | undefined;
      return r
        ? {
            id: String(r.id),
            jobId: String(r.job_id),
            phase: r.phase as RunPhase,
            day: String(r.day),
            dispatchedAt: String(r.dispatched_at),
            finishedAt: null,
            outcome: null,
            counted: Number(r.counted) === 1,
          }
        : null;
    },
    finishRun(
      id: string,
      at: string,
      outcome: string,
      counted: boolean,
      meta: {
        model?: string;
        durationMs?: number;
        turns?: number;
        inputTokens?: number;
        outputTokens?: number;
        costUsd?: number;
      } = {},
    ) {
      db.prepare(
        `UPDATE resume_tailor_runs SET finished_at = ?, outcome = ?, counted = ?, model = ?, duration_ms = ?, turns = ?,
           input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?`,
      ).run(
        at,
        outcome,
        counted ? 1 : 0,
        meta.model ?? null,
        meta.durationMs ?? null,
        meta.turns ?? null,
        meta.inputTokens ?? null,
        meta.outputTokens ?? null,
        meta.costUsd ?? null,
        id,
      );
    },
    countedRuns(day: string): number {
      const r = db
        .prepare("SELECT COUNT(*) AS n FROM resume_tailor_runs WHERE day = ? AND counted = 1")
        .get(day) as Row;
      return Number(r.n);
    },
    pruneRuns(beforeIso: string) {
      db.prepare("DELETE FROM resume_tailor_runs WHERE finished_at IS NOT NULL AND dispatched_at < ?").run(
        beforeIso,
      );
    },
  };
}

export type Store = ReturnType<typeof createStore>;
