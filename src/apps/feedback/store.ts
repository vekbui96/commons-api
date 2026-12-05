/**
 * The app's own tables (prefix feedback_) and their append-only migrations.
 * The applied count is kept in the app's KV key `schemaVersion`.
 * Screenshots are files (see files.ts); the table keeps only their metadata.
 */
import type { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import {
  parseProposalDraft,
  type Area,
  type BatchKind,
  type BatchStatus,
  type ItemFields,
  type ProposalDraft,
  type ScreenshotMeta,
  type Viewport,
} from "./model";

export const APP_MIGRATIONS: readonly string[] = [
  // 1: batches, items (note and screenshot metadata), events (audit: ids and actions only).
  `CREATE TABLE feedback_batches (
     id            TEXT PRIMARY KEY,
     status        TEXT NOT NULL CHECK (status IN ('draft', 'submitted')),
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL,
     submitted_at  TEXT
   );
   CREATE TABLE feedback_items (
     id            TEXT PRIMARY KEY,
     batch_id      TEXT NOT NULL REFERENCES feedback_batches(id) ON DELETE CASCADE,
     position      INTEGER NOT NULL,
     note          TEXT NOT NULL,
     area_app      TEXT NOT NULL,
     area_part     TEXT,
     route         TEXT NOT NULL,
     viewport      TEXT NOT NULL CHECK (viewport IN ('desktop', 'mobile')),
     shot_bytes    INTEGER,
     shot_width    INTEGER,
     shot_height   INTEGER,
     shot_sha256   TEXT,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL
   );
   CREATE INDEX feedback_items_batch ON feedback_items (batch_id, position);
   CREATE TABLE feedback_events (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     batch_id    TEXT NOT NULL,
     item_id     TEXT,
     action      TEXT NOT NULL,
     at          TEXT NOT NULL,
     request_id  TEXT
   );
   CREATE INDEX feedback_events_batch ON feedback_events (batch_id);`,
  // 2: app proposals. Every existing batch is live feedback. `proposal` is the draft proposal
  // as JSON (app-proposal only). A sketch with no area keeps area_app = '' (read back as null).
  `ALTER TABLE feedback_batches ADD COLUMN kind TEXT NOT NULL DEFAULT 'feedback'
     CHECK (kind IN ('feedback', 'app-proposal'));
   ALTER TABLE feedback_batches ADD COLUMN proposal TEXT;`,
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

export interface Batch {
  id: string;
  kind: BatchKind;
  status: BatchStatus;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  /** app-proposal: the proposal so far (fields may be missing in a draft); feedback: null. */
  proposal: ProposalDraft | null;
}
export interface Item extends ItemFields {
  id: string;
  batchId: string;
  position: number;
  screenshot: ScreenshotMeta | null;
  createdAt: string;
  updatedAt: string;
}

interface BatchRow {
  id: string;
  kind: string;
  status: string;
  proposal: string | null;
  created_at: string;
  updated_at: string;
  submitted_at: string | null;
}
interface ItemRow {
  id: string;
  batch_id: string;
  position: number;
  note: string;
  area_app: string;
  area_part: string | null;
  route: string;
  viewport: string;
  shot_bytes: number | null;
  shot_width: number | null;
  shot_height: number | null;
  shot_sha256: string | null;
  created_at: string;
  updated_at: string;
}

/** The stored proposal JSON, re-validated on read; anything off reads as an empty draft. */
function readProposal(text: string | null): ProposalDraft {
  if (!text) return {};
  try {
    const p = parseProposalDraft(JSON.parse(text) as unknown);
    return p.ok ? p.value : {};
  } catch {
    return {};
  }
}

const toBatch = (r: BatchRow): Batch => {
  const kind: BatchKind = r.kind === "app-proposal" ? "app-proposal" : "feedback";
  return {
    id: r.id,
    kind,
    status: r.status === "submitted" ? "submitted" : "draft",
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    submittedAt: r.submitted_at,
    proposal: kind === "app-proposal" ? readProposal(r.proposal) : null,
  };
};

const toItem = (r: ItemRow): Item => {
  const area: Area | null = r.area_app ? { app: r.area_app, part: r.area_part } : null;
  return {
    id: r.id,
    batchId: r.batch_id,
    position: Number(r.position),
    note: r.note,
    area,
    route: r.route,
    viewport: r.viewport as Viewport,
    screenshot:
      r.shot_bytes === null || r.shot_sha256 === null
        ? null
        : {
            bytes: Number(r.shot_bytes),
            width: Number(r.shot_width),
            height: Number(r.shot_height),
            sha256: r.shot_sha256,
          },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
};

export function createStore(db: DatabaseSync) {
  const q = {
    batch: db.prepare("SELECT * FROM feedback_batches WHERE id = ?"),
    batches: db.prepare("SELECT * FROM feedback_batches ORDER BY created_at DESC, id LIMIT ?"),
    batchesByStatus: db.prepare(
      "SELECT * FROM feedback_batches WHERE status = ? ORDER BY created_at DESC, id LIMIT ?",
    ),
    countByStatus: db.prepare("SELECT COUNT(*) AS n FROM feedback_batches WHERE status = ?"),
    insertBatch: db.prepare(
      "INSERT INTO feedback_batches (id, kind, proposal, status, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?)",
    ),
    setProposal: db.prepare("UPDATE feedback_batches SET proposal = ?, updated_at = ? WHERE id = ?"),
    touchBatch: db.prepare("UPDATE feedback_batches SET updated_at = ? WHERE id = ?"),
    submitBatch: db.prepare(
      "UPDATE feedback_batches SET status = 'submitted', submitted_at = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
    ),
    deleteBatch: db.prepare("DELETE FROM feedback_batches WHERE id = ?"),
    deleteBatchItems: db.prepare("DELETE FROM feedback_items WHERE batch_id = ?"),
    items: db.prepare("SELECT * FROM feedback_items WHERE batch_id = ? ORDER BY position, id"),
    item: db.prepare("SELECT * FROM feedback_items WHERE id = ? AND batch_id = ?"),
    itemCount: db.prepare("SELECT COUNT(*) AS n FROM feedback_items WHERE batch_id = ?"),
    maxPosition: db.prepare("SELECT COALESCE(MAX(position), 0) AS n FROM feedback_items WHERE batch_id = ?"),
    insertItem: db.prepare(
      `INSERT INTO feedback_items (id, batch_id, position, note, area_app, area_part, route, viewport, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    updateItem: db.prepare(
      "UPDATE feedback_items SET note = ?, area_app = ?, area_part = ?, route = ?, viewport = ?, updated_at = ? WHERE id = ?",
    ),
    setShot: db.prepare(
      "UPDATE feedback_items SET shot_bytes = ?, shot_width = ?, shot_height = ?, shot_sha256 = ?, updated_at = ? WHERE id = ?",
    ),
    clearShot: db.prepare(
      "UPDATE feedback_items SET shot_bytes = NULL, shot_width = NULL, shot_height = NULL, shot_sha256 = NULL, updated_at = ? WHERE id = ?",
    ),
    deleteItem: db.prepare("DELETE FROM feedback_items WHERE id = ?"),
    event: db.prepare(
      "INSERT INTO feedback_events (batch_id, item_id, action, at, request_id) VALUES (?, ?, ?, ?, ?)",
    ),
  };
  const n = (row: unknown) => Number((row as { n: number | bigint } | undefined)?.n ?? 0);

  return {
    batch: (id: string): Batch | null => {
      const r = q.batch.get(id) as BatchRow | undefined;
      return r ? toBatch(r) : null;
    },
    batches: (status: BatchStatus | null, limit: number): Batch[] =>
      ((status ? q.batchesByStatus.all(status, limit) : q.batches.all(limit)) as unknown as BatchRow[]).map(
        toBatch,
      ),
    count: (status: BatchStatus) => n(q.countByStatus.get(status)),
    createBatch: (
      id: string,
      at: string,
      kind: BatchKind = "feedback",
      proposal: ProposalDraft | null = null,
    ) =>
      void q.insertBatch.run(
        id,
        kind,
        kind === "app-proposal" ? JSON.stringify(proposal ?? {}) : null,
        at,
        at,
      ),
    setProposal: (id: string, proposal: ProposalDraft, at: string) =>
      void q.setProposal.run(JSON.stringify(proposal), at, id),
    touch: (id: string, at: string) => void q.touchBatch.run(at, id),
    submit: (id: string, at: string) => Number(q.submitBatch.run(at, at, id).changes) === 1,
    deleteBatch: (id: string) => {
      q.deleteBatchItems.run(id);
      q.deleteBatch.run(id);
    },
    items: (batchId: string): Item[] => (q.items.all(batchId) as unknown as ItemRow[]).map(toItem),
    item: (batchId: string, id: string): Item | null => {
      const r = q.item.get(id, batchId) as ItemRow | undefined;
      return r ? toItem(r) : null;
    },
    itemCount: (batchId: string) => n(q.itemCount.get(batchId)),
    addItem: (id: string, batchId: string, f: ItemFields, at: string) =>
      void q.insertItem.run(
        id,
        batchId,
        n(q.maxPosition.get(batchId)) + 1,
        f.note,
        f.area?.app ?? "",
        f.area?.part ?? null,
        f.route,
        f.viewport,
        at,
        at,
      ),
    updateItem: (id: string, f: ItemFields, at: string) =>
      void q.updateItem.run(f.note, f.area?.app ?? "", f.area?.part ?? null, f.route, f.viewport, at, id),
    setShot: (id: string, s: ScreenshotMeta, at: string) =>
      void q.setShot.run(s.bytes, s.width, s.height, s.sha256, at, id),
    clearShot: (id: string, at: string) => void q.clearShot.run(at, id),
    deleteItem: (id: string) => void q.deleteItem.run(id),
    event: (batchId: string, itemId: string | null, action: string, at: string, requestId: string | null) =>
      void q.event.run(batchId, itemId, action, at, requestId),
  };
}

export type Store = ReturnType<typeof createStore>;
