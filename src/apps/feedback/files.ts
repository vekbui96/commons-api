/**
 * Files for live feedback:
 * - screenshots of every batch, private, under the API's data folder: `<dataDir>/<batchId>/<itemId>.png`;
 * - the spool the Commons loop reads: on submit, `<spool>/outbox/<batchId>/` with batch.json + PNGs,
 *   written into `<spool>/outbox/.tmp-<batchId>-<rand>/` first, then renamed (one atomic step);
 * - the loop's status files, read-only here: `<spool>/status/<batchId>.json`.
 *
 * The spool root and its subfolders are created by the deploy script with a protected ACL
 * (scripts/feedback-spool.ps1). This code never creates them: a folder made here would inherit
 * D:\services' read-for-everyone ACL.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BATCH_ID,
  LOOP_REASONS,
  LOOP_STATES,
  type BatchKind,
  type LoopReason,
  type LoopState,
  type Proposal,
  type ScreenshotMeta,
} from "./model";
import type { Batch, Item } from "./store";

export const DEFAULT_SPOOL_DIR = "D:\\services\\commons-feedback";
export const BATCH_SCHEMA = 1;
export const STATUS_SCHEMA = 1;
const MAX_STATUS_BYTES = 16 * 1024;
/** Longest loop note shown (the loop writes up to 200 characters). */
const NOTE_MAX = 200;
const REF = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#\d{1,9}$/;

export class SpoolError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

/**
 * One batch as the loop reads it (`batch.json`). `kind` names the file type (unchanged since schema 1,
 * readers check it); what the batch is goes in `batchKind` (absent in older files = "feedback").
 */
export interface BatchFile {
  schema: 1;
  kind: "commons-feedback-batch";
  batchKind: BatchKind;
  batchId: string;
  createdAt: string;
  submittedAt: string;
  /** app-proposal only: the complete proposal. */
  proposal?: Proposal;
  itemCount: number;
  items: {
    id: string;
    position: number;
    note: string;
    /** null for a sketch in an app-proposal batch. */
    area: { app: string; part: string | null } | null;
    route: string;
    viewport: string;
    screenshot: { file: string; bytes: number; width: number; height: number; sha256: string } | null;
    createdAt: string;
    updatedAt: string;
  }[];
}

export interface LoopStatus {
  state: LoopState;
  updatedAt: string;
  /** Plan or issue references the loop recorded, `owner/repo#n`. */
  refs: string[];
  /** Why the loop stopped (`rejected` / `failed`), or null. */
  reason: LoopReason | null;
  /** The loop's short note (ids and counts only; printable ASCII, up to 200 chars), or null. */
  note: string | null;
}

export function buildBatchFile(
  batch: Batch,
  items: Item[],
  submittedAt: string,
  proposal: Proposal | null = null,
): BatchFile {
  return {
    schema: BATCH_SCHEMA,
    kind: "commons-feedback-batch",
    batchKind: batch.kind,
    batchId: batch.id,
    createdAt: batch.createdAt,
    submittedAt,
    ...(batch.kind === "app-proposal" && proposal ? { proposal } : {}),
    itemCount: items.length,
    items: items.map((i) => ({
      id: i.id,
      position: i.position,
      note: i.note,
      area: i.area ? { app: i.area.app, part: i.area.part } : null,
      route: i.route,
      viewport: i.viewport,
      screenshot: i.screenshot ? { file: `${i.id}.png`, ...i.screenshot } : null,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
    })),
  };
}

/** Parses the loop's status file; anything off is ignored (null). */
export function parseLoopStatus(text: string, batchId: string): LoopStatus | null {
  try {
    const j = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    if (typeof j !== "object" || j === null || Array.isArray(j)) return null;
    const o = j as Record<string, unknown>;
    if (o.schema !== STATUS_SCHEMA || o.batchId !== batchId) return null;
    if (typeof o.state !== "string" || !(LOOP_STATES as readonly string[]).includes(o.state)) return null;
    if (typeof o.updatedAt !== "string" || Number.isNaN(Date.parse(o.updatedAt)) || o.updatedAt.length > 40)
      return null;
    const refs = Array.isArray(o.refs)
      ? o.refs.filter((r): r is string => typeof r === "string" && REF.test(r)).slice(0, 20)
      : [];
    // Optional extras: an unknown reason or a bad note is dropped, not the whole status.
    const reason =
      typeof o.reason === "string" && (LOOP_REASONS as readonly string[]).includes(o.reason)
        ? (o.reason as LoopReason)
        : null;
    let note: string | null = null;
    if (typeof o.note === "string") {
      const n = o.note.replace(/[^ -~]/g, " ").trim();
      note = n ? n.slice(0, NOTE_MAX) : null;
    }
    return { state: o.state as LoopState, updatedAt: o.updatedAt, refs, reason, note };
  } catch {
    return null;
  }
}

export function createFeedbackFiles(opts: { dataDir: string; spoolDir: string }) {
  const { dataDir, spoolDir } = opts;
  const outbox = path.join(spoolDir, "outbox");
  const processed = path.join(spoolDir, "processed");
  const statusDir = path.join(spoolDir, "status");

  const shotPath = (batchId: string, itemId: string) => path.join(dataDir, batchId, `${itemId}.png`);

  function saveShot(batchId: string, itemId: string, png: Buffer, size: { width: number; height: number }) {
    const dir = path.join(dataDir, batchId);
    mkdirSync(dir, { recursive: true });
    const file = shotPath(batchId, itemId);
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, png);
    renameSync(tmp, file);
    const meta: ScreenshotMeta = {
      bytes: png.length,
      width: size.width,
      height: size.height,
      sha256: createHash("sha256").update(png).digest("hex"),
    };
    return meta;
  }

  function readShot(batchId: string, itemId: string): Buffer | null {
    try {
      return readFileSync(shotPath(batchId, itemId));
    } catch {
      return null;
    }
  }

  function removeShot(batchId: string, itemId: string) {
    rmSync(shotPath(batchId, itemId), { force: true });
  }

  function removeBatchShots(batchId: string) {
    if (!BATCH_ID.test(batchId)) return;
    rmSync(path.join(dataDir, batchId), { recursive: true, force: true });
  }

  const spoolReady = () => existsSync(outbox);

  /** Where a submitted batch sits in the spool now. */
  function location(batchId: string): "outbox" | "processed" | "missing" {
    if (existsSync(path.join(outbox, batchId, "batch.json"))) return "outbox";
    if (existsSync(path.join(processed, batchId))) return "processed";
    return "missing";
  }

  /**
   * Writes the batch to `outbox/<batchId>/` atomically. Idempotent: if the folder is already
   * there (or already processed) with this batch's batch.json, nothing is written again.
   * Returns the total bytes written.
   */
  function spool(file: BatchFile): number {
    if (!spoolReady()) throw new SpoolError(503, "spool_not_ready");
    const final = path.join(outbox, file.batchId);
    for (const dir of [final, path.join(processed, file.batchId)]) {
      if (!existsSync(dir)) continue;
      try {
        const prev = JSON.parse(readFileSync(path.join(dir, "batch.json"), "utf8")) as { batchId?: unknown };
        if (prev.batchId === file.batchId) return 0;
      } catch {
        /* fall through */
      }
      throw new SpoolError(409, "spool_conflict");
    }
    const tmp = path.join(outbox, `.tmp-${file.batchId}-${randomBytes(4).toString("hex")}`);
    let bytes = 0;
    try {
      mkdirSync(tmp);
      for (const item of file.items) {
        if (!item.screenshot) continue;
        const src = shotPath(file.batchId, item.id);
        if (!existsSync(src) || statSync(src).size !== item.screenshot.bytes)
          throw new SpoolError(500, "screenshot_missing");
        // Read + write, not copyFile: the copy must take the spool's inherited ACL, not the data folder's.
        writeFileSync(path.join(tmp, item.screenshot.file), readFileSync(src));
        bytes += item.screenshot.bytes;
      }
      const json = JSON.stringify(file, null, 2) + "\n";
      writeFileSync(path.join(tmp, "batch.json"), json, "utf8");
      bytes += Buffer.byteLength(json);
      renameSync(tmp, final);
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      if (err instanceof SpoolError) throw err;
      throw new SpoolError(500, "spool_write_failed");
    }
    return bytes;
  }

  function loopStatus(batchId: string): LoopStatus | null {
    if (!BATCH_ID.test(batchId)) return null;
    const file = path.join(statusDir, `${batchId}.json`);
    try {
      if (statSync(file).size > MAX_STATUS_BYTES) return null;
      return parseLoopStatus(readFileSync(file, "utf8"), batchId);
    } catch {
      return null;
    }
  }

  return {
    dataDir,
    spoolDir,
    saveShot,
    readShot,
    removeShot,
    removeBatchShots,
    spoolReady,
    location,
    spool,
    loopStatus,
  };
}

export type FeedbackFiles = ReturnType<typeof createFeedbackFiles>;
