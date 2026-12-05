/**
 * The app's own tables and their append-only migrations. The id starts with a digit, so every
 * table name is quoted: "3d_studio_<name>". The applied count is the app's KV key `schemaVersion`.
 * Files (uploads, render outputs) live on disk (files.ts); the tables keep metadata.
 */
import type { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import type { Fix, ProjectState, Spec, StepKind, Values, WaitReason } from "./model";
import type { Param } from "./scad";
import type { BBox } from "./mesh";

const T = {
  projects: '"3d_studio_projects"',
  uploads: '"3d_studio_uploads"',
  versions: '"3d_studio_versions"',
  renders: '"3d_studio_renders"',
  presets: '"3d_studio_presets"',
  runs: '"3d_studio_runs"',
  events: '"3d_studio_events"',
};

export const APP_MIGRATIONS: readonly string[] = [
  // 1: projects (with their pipeline step as JSON), uploads, versions, renders, presets,
  // runs (runner metadata only) and events (audit: ids and actions only).
  `CREATE TABLE ${T.projects} (
     id                  TEXT PRIMARY KEY,
     name                TEXT NOT NULL,
     description         TEXT NOT NULL,
     state               TEXT NOT NULL,
     step                TEXT,
     error               TEXT,
     spec                TEXT,
     current_version_id  TEXT,
     created_at          TEXT NOT NULL,
     updated_at          TEXT NOT NULL
   );
   CREATE TABLE ${T.uploads} (
     id          TEXT PRIMARY KEY,
     project_id  TEXT NOT NULL REFERENCES ${T.projects}(id) ON DELETE CASCADE,
     mime_type   TEXT NOT NULL,
     bytes       INTEGER NOT NULL,
     width       INTEGER NOT NULL,
     height      INTEGER NOT NULL,
     sha256      TEXT NOT NULL,
     created_at  TEXT NOT NULL
   );
   CREATE INDEX "3d_studio_uploads_project" ON ${T.uploads} (project_id, created_at);
   CREATE TABLE ${T.versions} (
     id          TEXT PRIMARY KEY,
     project_id  TEXT NOT NULL REFERENCES ${T.projects}(id) ON DELETE CASCADE,
     n           INTEGER NOT NULL,
     origin      TEXT NOT NULL,
     round       INTEGER NOT NULL,
     parent_id   TEXT,
     note        TEXT,
     script      TEXT NOT NULL,
     params      TEXT NOT NULL,
     vals        TEXT NOT NULL,
     render_id   TEXT,
     review      TEXT,
     model       TEXT,
     notes       TEXT NOT NULL,
     created_at  TEXT NOT NULL
   );
   CREATE INDEX "3d_studio_versions_project" ON ${T.versions} (project_id, n);
   CREATE TABLE ${T.renders} (
     id           TEXT PRIMARY KEY,
     project_id   TEXT NOT NULL REFERENCES ${T.projects}(id) ON DELETE CASCADE,
     version_id   TEXT NOT NULL,
     cache_key    TEXT NOT NULL,
     vals         TEXT NOT NULL,
     defines      TEXT NOT NULL,
     status       TEXT NOT NULL,
     error        TEXT,
     message      TEXT,
     stats        TEXT,
     created_at   TEXT NOT NULL,
     started_at   TEXT,
     finished_at  TEXT
   );
   CREATE INDEX "3d_studio_renders_key" ON ${T.renders} (project_id, cache_key);
   CREATE INDEX "3d_studio_renders_status" ON ${T.renders} (status, created_at);
   CREATE TABLE ${T.presets} (
     id          TEXT PRIMARY KEY,
     project_id  TEXT NOT NULL REFERENCES ${T.projects}(id) ON DELETE CASCADE,
     name        TEXT NOT NULL,
     vals        TEXT NOT NULL,
     created_at  TEXT NOT NULL
   );
   CREATE TABLE ${T.runs} (
     id             TEXT PRIMARY KEY,
     project_id     TEXT NOT NULL,
     kind           TEXT NOT NULL,
     round          INTEGER NOT NULL,
     day            TEXT NOT NULL,
     dispatched_at  TEXT NOT NULL,
     finished_at    TEXT,
     outcome        TEXT,
     started        INTEGER NOT NULL DEFAULT 0,
     provider       TEXT,
     model          TEXT,
     duration_ms    INTEGER
   );
   CREATE INDEX "3d_studio_runs_day" ON ${T.runs} (day, kind);
   CREATE TABLE ${T.events} (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id  TEXT NOT NULL,
     action      TEXT NOT NULL,
     detail      TEXT NOT NULL,
     at          TEXT NOT NULL,
     request_id  TEXT
   );
   CREATE INDEX "3d_studio_events_project" ON ${T.events} (project_id);`,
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
  return APP_MIGRATIONS.length;
}

/** The pipeline's current step (internal; the API shows a subset). */
export interface Step {
  kind: StepKind;
  round: number;
  /** cad: what the new version will be. */
  origin: "ai" | "fix" | "refine";
  /** cad: the version it changes (fix/refine), else null. render/review: the version. */
  versionId: string | null;
  /** cad: fixes or Ve's note as text, else null. */
  fixes: string | null;
  queuedAt: string;
  startedAt: string | null;
  waitReason: WaitReason | null;
  runId: string | null;
  renderId: string | null;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  state: ProjectState;
  step: Step | null;
  error: string | null;
  spec: Spec | null;
  currentVersionId: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Upload {
  id: string;
  projectId: string;
  mimeType: string;
  bytes: number;
  width: number;
  height: number;
  sha256: string;
  createdAt: string;
}
export interface Review {
  status: "pending" | "pass" | "fix" | "skipped" | "failed";
  fixes: Fix[];
  notes: string;
  model: string | null;
}
export interface Version {
  id: string;
  projectId: string;
  n: number;
  origin: "ai" | "fix" | "refine" | "manual";
  round: number;
  parentId: string | null;
  note: string | null;
  script: string;
  params: Param[];
  values: Values;
  renderId: string | null;
  review: Review | null;
  model: string | null;
  notes: string;
  createdAt: string;
}
export type RenderStatus = "queued" | "rendering" | "ready" | "failed";
export interface RenderStats {
  triangles: number;
  bbox: BBox;
  renderMs: number;
  stlBytes: number;
  threemfBytes: number;
}
export interface Render {
  id: string;
  projectId: string;
  versionId: string;
  cacheKey: string;
  values: Values;
  defines: { name: string; value: string }[];
  status: RenderStatus;
  error: string | null;
  message: string | null;
  stats: RenderStats | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface Preset {
  id: string;
  projectId: string;
  name: string;
  values: Values;
  createdAt: string;
}
export interface Run {
  id: string;
  projectId: string;
  kind: StepKind;
  round: number;
  day: string;
  dispatchedAt: string;
  finishedAt: string | null;
  outcome: string | null;
}

type Row = Record<string, unknown>;
const j = <V>(v: unknown, fallback: V): V => {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as V;
  } catch {
    return fallback;
  }
};
const s = (v: unknown) => (typeof v === "string" ? v : null);
const n = (v: unknown) => Number(v ?? 0);

function toProject(r: Row): Project {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description),
    state: String(r.state) as ProjectState,
    step: j<Step | null>(r.step, null),
    error: s(r.error),
    spec: j<Spec | null>(r.spec, null),
    currentVersionId: s(r.current_version_id),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}
function toUpload(r: Row): Upload {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    mimeType: String(r.mime_type),
    bytes: n(r.bytes),
    width: n(r.width),
    height: n(r.height),
    sha256: String(r.sha256),
    createdAt: String(r.created_at),
  };
}
function toVersion(r: Row): Version {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    n: n(r.n),
    origin: String(r.origin) as Version["origin"],
    round: n(r.round),
    parentId: s(r.parent_id),
    note: s(r.note),
    script: String(r.script),
    params: j<Param[]>(r.params, []),
    values: j<Values>(r.vals, {}),
    renderId: s(r.render_id),
    review: j<Review | null>(r.review, null),
    model: s(r.model),
    notes: String(r.notes ?? ""),
    createdAt: String(r.created_at),
  };
}
function toRender(r: Row): Render {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    versionId: String(r.version_id),
    cacheKey: String(r.cache_key),
    values: j<Values>(r.vals, {}),
    defines: j<{ name: string; value: string }[]>(r.defines, []),
    status: String(r.status) as RenderStatus,
    error: s(r.error),
    message: s(r.message),
    stats: j<RenderStats | null>(r.stats, null),
    createdAt: String(r.created_at),
    startedAt: s(r.started_at),
    finishedAt: s(r.finished_at),
  };
}
function toPreset(r: Row): Preset {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    name: String(r.name),
    values: j<Values>(r.vals, {}),
    createdAt: String(r.created_at),
  };
}
function toRun(r: Row): Run {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    kind: String(r.kind) as StepKind,
    round: n(r.round),
    day: String(r.day),
    dispatchedAt: String(r.dispatched_at),
    finishedAt: s(r.finished_at),
    outcome: s(r.outcome),
  };
}

export function createStore(db: DatabaseSync) {
  const one = (sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).get(...args) as Row | undefined;
  const all = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as Row[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

  return {
    // projects
    project(id: string): Project | null {
      const r = one(`SELECT * FROM ${T.projects} WHERE id = ?`, id);
      return r ? toProject(r) : null;
    },
    projects(limit = 200): Project[] {
      return all(`SELECT * FROM ${T.projects} ORDER BY updated_at DESC LIMIT ?`, limit).map(toProject);
    },
    projectCount(): number {
      return n(one(`SELECT COUNT(*) AS c FROM ${T.projects}`)?.c);
    },
    insertProject(p: Project) {
      run(
        `INSERT INTO ${T.projects} (id, name, description, state, step, error, spec, current_version_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        p.id,
        p.name,
        p.description,
        p.state,
        json(p.step),
        p.error,
        json(p.spec),
        p.currentVersionId,
        p.createdAt,
        p.updatedAt,
      );
    },
    saveProject(p: Project) {
      run(
        `UPDATE ${T.projects} SET name = ?, description = ?, state = ?, step = ?, error = ?, spec = ?,
           current_version_id = ?, updated_at = ? WHERE id = ?`,
        p.name,
        p.description,
        p.state,
        json(p.step),
        p.error,
        json(p.spec),
        p.currentVersionId,
        p.updatedAt,
        p.id,
      );
    },
    deleteProject(id: string) {
      run(`DELETE FROM ${T.projects} WHERE id = ?`, id);
    },
    /** Projects whose step waits for an AI run (spec, cad, review) and has none yet, oldest first. */
    waitingAi(): Project[] {
      return all(
        `SELECT * FROM ${T.projects} WHERE step IS NOT NULL AND state IN ('reading', 'modelling', 'reviewing')
           AND json_extract(step, '$.kind') IN ('spec', 'cad', 'review')
           AND json_extract(step, '$.runId') IS NULL
         ORDER BY json_extract(step, '$.queuedAt'), id`,
      ).map(toProject);
    },

    // uploads
    uploads(projectId: string): Upload[] {
      return all(`SELECT * FROM ${T.uploads} WHERE project_id = ? ORDER BY created_at, id`, projectId).map(
        toUpload,
      );
    },
    upload(projectId: string, id: string): Upload | null {
      const r = one(`SELECT * FROM ${T.uploads} WHERE project_id = ? AND id = ?`, projectId, id);
      return r ? toUpload(r) : null;
    },
    insertUpload(u: Upload) {
      run(
        `INSERT INTO ${T.uploads} (id, project_id, mime_type, bytes, width, height, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        u.id,
        u.projectId,
        u.mimeType,
        u.bytes,
        u.width,
        u.height,
        u.sha256,
        u.createdAt,
      );
    },
    deleteUpload(id: string) {
      run(`DELETE FROM ${T.uploads} WHERE id = ?`, id);
    },

    // versions
    versions(projectId: string): Version[] {
      return all(`SELECT * FROM ${T.versions} WHERE project_id = ? ORDER BY n`, projectId).map(toVersion);
    },
    version(id: string): Version | null {
      const r = one(`SELECT * FROM ${T.versions} WHERE id = ?`, id);
      return r ? toVersion(r) : null;
    },
    nextVersionN(projectId: string): number {
      return n(one(`SELECT MAX(n) AS m FROM ${T.versions} WHERE project_id = ?`, projectId)?.m) + 1;
    },
    versionCount(projectId: string): number {
      return n(one(`SELECT COUNT(*) AS c FROM ${T.versions} WHERE project_id = ?`, projectId)?.c);
    },
    insertVersion(v: Version) {
      run(
        `INSERT INTO ${T.versions} (id, project_id, n, origin, round, parent_id, note, script, params, vals, render_id, review, model, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        v.id,
        v.projectId,
        v.n,
        v.origin,
        v.round,
        v.parentId,
        v.note,
        v.script,
        JSON.stringify(v.params),
        JSON.stringify(v.values),
        v.renderId,
        json(v.review),
        v.model,
        v.notes,
        v.createdAt,
      );
    },
    setVersionRender(id: string, renderId: string, values: Values) {
      run(
        `UPDATE ${T.versions} SET render_id = ?, vals = ? WHERE id = ?`,
        renderId,
        JSON.stringify(values),
        id,
      );
    },
    setReview(id: string, review: Review | null) {
      run(`UPDATE ${T.versions} SET review = ? WHERE id = ?`, json(review), id);
    },

    // renders
    render(id: string): Render | null {
      const r = one(`SELECT * FROM ${T.renders} WHERE id = ?`, id);
      return r ? toRender(r) : null;
    },
    renderByKey(projectId: string, key: string): Render | null {
      const r = one(
        `SELECT * FROM ${T.renders} WHERE project_id = ? AND cache_key = ? AND status != 'failed' ORDER BY created_at DESC LIMIT 1`,
        projectId,
        key,
      );
      return r ? toRender(r) : null;
    },
    insertRender(x: Render) {
      run(
        `INSERT INTO ${T.renders} (id, project_id, version_id, cache_key, vals, defines, status, error, message, stats, created_at, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        x.id,
        x.projectId,
        x.versionId,
        x.cacheKey,
        JSON.stringify(x.values),
        JSON.stringify(x.defines),
        x.status,
        x.error,
        x.message,
        json(x.stats),
        x.createdAt,
        x.startedAt,
        x.finishedAt,
      );
    },
    saveRender(x: Render) {
      run(
        `UPDATE ${T.renders} SET status = ?, error = ?, message = ?, stats = ?, started_at = ?, finished_at = ? WHERE id = ?`,
        x.status,
        x.error,
        x.message,
        json(x.stats),
        x.startedAt,
        x.finishedAt,
        x.id,
      );
    },
    queuedRenders(): Render[] {
      return all(`SELECT * FROM ${T.renders} WHERE status = 'queued' ORDER BY created_at, id`).map(toRender);
    },
    activeRender(): Render | null {
      const r = one(`SELECT * FROM ${T.renders} WHERE status = 'rendering' ORDER BY started_at LIMIT 1`);
      return r ? toRender(r) : null;
    },
    renderIds(projectId: string): string[] {
      return all(`SELECT id FROM ${T.renders} WHERE project_id = ?`, projectId).map((r) => String(r.id));
    },

    // presets
    presets(projectId: string): Preset[] {
      return all(`SELECT * FROM ${T.presets} WHERE project_id = ? ORDER BY created_at, id`, projectId).map(
        toPreset,
      );
    },
    preset(id: string): Preset | null {
      const r = one(`SELECT * FROM ${T.presets} WHERE id = ?`, id);
      return r ? toPreset(r) : null;
    },
    insertPreset(p: Preset) {
      run(
        `INSERT INTO ${T.presets} (id, project_id, name, vals, created_at) VALUES (?, ?, ?, ?, ?)`,
        p.id,
        p.projectId,
        p.name,
        JSON.stringify(p.values),
        p.createdAt,
      );
    },
    deletePreset(id: string) {
      run(`DELETE FROM ${T.presets} WHERE id = ?`, id);
    },

    // runs (metadata only)
    insertRun(r: Run) {
      run(
        `INSERT INTO ${T.runs} (id, project_id, kind, round, day, dispatched_at) VALUES (?, ?, ?, ?, ?, ?)`,
        r.id,
        r.projectId,
        r.kind,
        r.round,
        r.day,
        r.dispatchedAt,
      );
    },
    finishRun(
      id: string,
      at: string,
      outcome: string,
      meta: { started?: boolean; provider?: string | null; model?: string | null; durationMs?: number } = {},
    ) {
      run(
        `UPDATE ${T.runs} SET finished_at = ?, outcome = ?, started = ?, provider = ?, model = ?, duration_ms = ? WHERE id = ?`,
        at,
        outcome,
        meta.started ? 1 : 0,
        meta.provider ?? null,
        meta.model ?? null,
        meta.durationMs ?? null,
        id,
      );
    },
    activeRun(): Run | null {
      const r = one(`SELECT * FROM ${T.runs} WHERE finished_at IS NULL ORDER BY dispatched_at LIMIT 1`);
      return r ? toRun(r) : null;
    },
    runsToday(day: string): Record<"spec" | "cad" | "review", number> {
      const out = { spec: 0, cad: 0, review: 0 };
      for (const r of all(
        `SELECT kind, COUNT(*) AS c FROM ${T.runs} WHERE day = ? AND started = 1 GROUP BY kind`,
        day,
      )) {
        const k = String(r.kind);
        if (k === "spec" || k === "cad" || k === "review") out[k] = n(r.c);
      }
      return out;
    },
    pruneRuns(before: string) {
      run(`DELETE FROM ${T.runs} WHERE dispatched_at < ? AND finished_at IS NOT NULL`, before);
    },

    // audit
    event(projectId: string, action: string, detail: string, at: string, requestId: string | null) {
      run(
        `INSERT INTO ${T.events} (project_id, action, detail, at, request_id) VALUES (?, ?, ?, ?, ?)`,
        projectId,
        action,
        detail,
        at,
        requestId,
      );
    },
    events(projectId: string): { action: string; detail: string; at: string }[] {
      return all(
        `SELECT action, detail, at FROM ${T.events} WHERE project_id = ? ORDER BY id`,
        projectId,
      ).map((r) => ({
        action: String(r.action),
        detail: String(r.detail),
        at: String(r.at),
      }));
    },
  };
}

export type Store = ReturnType<typeof createStore>;
