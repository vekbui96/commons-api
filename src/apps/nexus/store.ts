/**
 * nexus.db (the app's own file, ctx.ownDb()): devices, nonces, conversation turns and summaries, memory
 * facts, notes, tasks, the per-device outbox, device logs and settings. Migrations are append-only and
 * counted in this file's PRAGMA user_version.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_CHARACTER,
  DEFAULT_PREFS,
  type Character,
  type Prefs,
  type TaskKind,
  type TaskStatus,
} from "./model";

export const APP_MIGRATIONS: readonly string[] = [
  `CREATE TABLE nexus_devices (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     character_id TEXT NOT NULL,
     secret BLOB NOT NULL,
     created_at TEXT NOT NULL,
     revoked_at TEXT,
     last_seen_at TEXT
   );
   CREATE TABLE nexus_nonces (nonce TEXT PRIMARY KEY, device TEXT NOT NULL, at INTEGER NOT NULL);
   CREATE TABLE nexus_turns (
     device TEXT NOT NULL,
     turn TEXT NOT NULL,
     user_text TEXT NOT NULL,
     assistant_text TEXT NOT NULL,
     emotion TEXT,
     at TEXT NOT NULL,
     PRIMARY KEY (device, turn)
   );
   CREATE INDEX nexus_turns_at ON nexus_turns (device, at);
   CREATE TABLE nexus_summaries (device TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE nexus_facts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     key TEXT NOT NULL UNIQUE,
     text TEXT NOT NULL,
     device TEXT,
     at TEXT NOT NULL
   );
   CREATE TABLE nexus_notes (
     id TEXT PRIMARY KEY,
     device TEXT,
     text TEXT NOT NULL,
     tags TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE TABLE nexus_tasks (
     id TEXT PRIMARY KEY,
     device TEXT,
     kind TEXT NOT NULL,
     text TEXT NOT NULL,
     status TEXT NOT NULL,
     detail TEXT,
     result TEXT,
     answer TEXT,
     run_id TEXT,
     submitted_at TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     finished_at TEXT
   );
   CREATE INDEX nexus_tasks_status ON nexus_tasks (status, created_at);
   CREATE TABLE nexus_outbox (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     id TEXT NOT NULL UNIQUE,
     device TEXT NOT NULL,
     type TEXT NOT NULL,
     message TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     acked_at INTEGER
   );
   CREATE INDEX nexus_outbox_device ON nexus_outbox (device, acked_at, seq);
   CREATE TABLE nexus_device_logs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     device TEXT NOT NULL,
     level TEXT NOT NULL,
     msg TEXT NOT NULL,
     ctx TEXT,
     at INTEGER NOT NULL
   );
   CREATE INDEX nexus_device_logs_at ON nexus_device_logs (at);
   CREATE TABLE nexus_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
];

export function migrateApp(db: DatabaseSync) {
  const v = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  for (let i = v; i < APP_MIGRATIONS.length; i++) {
    db.exec("BEGIN");
    try {
      db.exec(APP_MIGRATIONS[i]!);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

export interface Device {
  id: string;
  name: string;
  character: string;
  createdAt: string;
  revokedAt: string | null;
  lastSeenAt: string | null;
}
export interface Turn {
  turn: string;
  device: string;
  user: string;
  assistant: string;
  emotion: string | null;
  at: string;
}
export interface Fact {
  id: number;
  text: string;
  device: string | null;
  at: string;
}
export interface Note {
  id: string;
  device: string | null;
  text: string;
  tags: string[];
  at: string;
}
export interface Task {
  id: string;
  device: string | null;
  kind: TaskKind;
  text: string;
  status: TaskStatus;
  detail: string | null;
  result: string | null;
  answer: string | null;
  runId: string | null;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
export interface OutboxItem {
  cursor: number;
  id: string;
  type: string;
  message: Record<string, unknown>;
  createdAt: number;
}
export interface DeviceLog {
  device: string;
  level: "warn" | "error";
  msg: string;
  at: number;
}

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));

const toDevice = (r: Row): Device => ({
  id: String(r.id),
  name: String(r.name),
  character: String(r.character_id),
  createdAt: String(r.created_at),
  revokedAt: s(r.revoked_at),
  lastSeenAt: s(r.last_seen_at),
});
const toTask = (r: Row): Task => ({
  id: String(r.id),
  device: s(r.device),
  kind: String(r.kind) as TaskKind,
  text: String(r.text),
  status: String(r.status) as TaskStatus,
  detail: s(r.detail),
  result: s(r.result),
  answer: s(r.answer),
  runId: s(r.run_id),
  submittedAt: s(r.submitted_at),
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
  finishedAt: s(r.finished_at),
});

export function createStore(db: DatabaseSync) {
  const get = <T>(key: string, fallback: T): T => {
    const r = db.prepare("SELECT value FROM nexus_settings WHERE key = ?").get(key) as Row | undefined;
    if (!r) return fallback;
    try {
      return { ...fallback, ...(JSON.parse(String(r.value)) as T) };
    } catch {
      return fallback;
    }
  };
  const put = (key: string, value: unknown) =>
    db
      .prepare(
        "INSERT INTO nexus_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, JSON.stringify(value));

  return {
    tx<T>(fn: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },

    // ------------------------------------------------------------ settings
    character: (): Character => {
      // Only the known fields: rows stored before 2026-12-17 still carry `voice`, which is dropped here.
      const c = get("character", DEFAULT_CHARACTER);
      return { id: c.id, name: c.name, persona: c.persona };
    },
    setCharacter: (c: Character) => put("character", c),
    prefs: (): Prefs => get("prefs", DEFAULT_PREFS),
    setPrefs: (p: Prefs) => put("prefs", p),
    /** The last hub health change key (overall + failing ids), so a restart does not resend it. */
    hubKey(): string | null {
      const r = db.prepare("SELECT value FROM nexus_settings WHERE key = 'hubKey'").get() as Row | undefined;
      return r ? String(JSON.parse(String(r.value))) : null;
    },
    setHubKey: (k: string) => put("hubKey", k),

    // ------------------------------------------------------------ devices
    devices(): Device[] {
      return (db.prepare("SELECT * FROM nexus_devices ORDER BY created_at").all() as Row[]).map(toDevice);
    },
    device(id: string): Device | null {
      const r = db.prepare("SELECT * FROM nexus_devices WHERE id = ?").get(id) as Row | undefined;
      return r ? toDevice(r) : null;
    },
    activeDevices(): Device[] {
      return (
        db.prepare("SELECT * FROM nexus_devices WHERE revoked_at IS NULL ORDER BY created_at").all() as Row[]
      ).map(toDevice);
    },
    sealedSecret(id: string): Buffer | null {
      const r = db.prepare("SELECT secret FROM nexus_devices WHERE id = ?").get(id) as Row | undefined;
      return r ? Buffer.from(r.secret as Uint8Array) : null;
    },
    addDevice(d: { id: string; name: string; character: string; secret: Buffer; at: string }) {
      db.prepare(
        "INSERT INTO nexus_devices (id, name, character_id, secret, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(d.id, d.name, d.character, d.secret, d.at);
    },
    revokeDevice(id: string, at: string): number {
      db.prepare("UPDATE nexus_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(at, id);
      // Nothing more will reach it: its pending messages go.
      return Number(
        db.prepare("DELETE FROM nexus_outbox WHERE device = ? AND acked_at IS NULL").run(id).changes,
      );
    },
    seen(id: string, at: string) {
      db.prepare("UPDATE nexus_devices SET last_seen_at = ? WHERE id = ?").run(at, id);
    },

    // ------------------------------------------------------------ nonces
    /** False when the nonce was used before (replay). */
    useNonce(nonce: string, device: string, atMs: number): boolean {
      const r = db
        .prepare(
          "INSERT INTO nexus_nonces (nonce, device, at) VALUES (?, ?, ?) ON CONFLICT(nonce) DO NOTHING",
        )
        .run(nonce, device, atMs);
      return Number(r.changes) === 1;
    },
    pruneNonces(beforeMs: number) {
      db.prepare("DELETE FROM nexus_nonces WHERE at < ?").run(beforeMs);
    },

    // ------------------------------------------------------------ turns, summary, facts
    /** False when the turn was already stored (idempotent). */
    addTurn(t: Turn): boolean {
      const r = db
        .prepare(
          `INSERT INTO nexus_turns (device, turn, user_text, assistant_text, emotion, at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(device, turn) DO NOTHING`,
        )
        .run(t.device, t.turn, t.user, t.assistant, t.emotion, t.at);
      return Number(r.changes) === 1;
    },
    turns(device: string | null, limit: number, before?: string): Turn[] {
      const where: string[] = [];
      const args: (string | number)[] = [];
      if (device) {
        where.push("device = ?");
        args.push(device);
      }
      if (before) {
        where.push("at < ?");
        args.push(before);
      }
      const rows = db
        .prepare(
          `SELECT * FROM nexus_turns ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, rowid DESC LIMIT ?`,
        )
        .all(...args, limit) as Row[];
      return rows.map((r) => ({
        turn: String(r.turn),
        device: String(r.device),
        user: String(r.user_text),
        assistant: String(r.assistant_text),
        emotion: s(r.emotion),
        at: String(r.at),
      }));
    },
    pruneTurns(beforeIso: string) {
      db.prepare("DELETE FROM nexus_turns WHERE at < ?").run(beforeIso);
    },
    summary(device: string): string {
      const r = db.prepare("SELECT summary FROM nexus_summaries WHERE device = ?").get(device) as
        Row | undefined;
      return r ? String(r.summary) : "";
    },
    setSummary(device: string, summary: string, at: string) {
      db.prepare(
        `INSERT INTO nexus_summaries (device, summary, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(device) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at`,
      ).run(device, summary, at);
    },
    /** True when added, false when a fact with the same key exists. */
    addFact(key: string, text: string, device: string | null, at: string): boolean {
      const r = db
        .prepare(
          "INSERT INTO nexus_facts (key, text, device, at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO NOTHING",
        )
        .run(key, text, device, at);
      return Number(r.changes) === 1;
    },
    facts(limit: number): Fact[] {
      return (db.prepare("SELECT * FROM nexus_facts ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map(
        (r) => ({
          id: Number(r.id),
          text: String(r.text),
          device: s(r.device),
          at: String(r.at),
        }),
      );
    },
    deleteFact(id: number): boolean {
      return Number(db.prepare("DELETE FROM nexus_facts WHERE id = ?").run(id).changes) === 1;
    },

    // ------------------------------------------------------------ notes
    note(id: string): Note | null {
      const r = db.prepare("SELECT * FROM nexus_notes WHERE id = ?").get(id) as Row | undefined;
      return r
        ? {
            id: String(r.id),
            device: s(r.device),
            text: String(r.text),
            tags: JSON.parse(String(r.tags)) as string[],
            at: String(r.at),
          }
        : null;
    },
    addNote(n: Note): boolean {
      const r = db
        .prepare(
          "INSERT INTO nexus_notes (id, device, text, tags, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
        )
        .run(n.id, n.device, n.text, JSON.stringify(n.tags), n.at);
      return Number(r.changes) === 1;
    },
    notes(limit: number, device?: string): Note[] {
      const rows = (
        device
          ? db
              .prepare("SELECT * FROM nexus_notes WHERE device = ? ORDER BY at DESC LIMIT ?")
              .all(device, limit)
          : db.prepare("SELECT * FROM nexus_notes ORDER BY at DESC LIMIT ?").all(limit)
      ) as Row[];
      return rows.map((r) => ({
        id: String(r.id),
        device: s(r.device),
        text: String(r.text),
        tags: JSON.parse(String(r.tags)) as string[],
        at: String(r.at),
      }));
    },
    deleteNote(id: string): boolean {
      return Number(db.prepare("DELETE FROM nexus_notes WHERE id = ?").run(id).changes) === 1;
    },

    // ------------------------------------------------------------ tasks
    task(id: string): Task | null {
      const r = db.prepare("SELECT * FROM nexus_tasks WHERE id = ?").get(id) as Row | undefined;
      return r ? toTask(r) : null;
    },
    addTask(t: { id: string; device: string | null; kind: TaskKind; text: string; at: string }) {
      db.prepare(
        `INSERT INTO nexus_tasks (id, device, kind, text, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
      ).run(t.id, t.device, t.kind, t.text, t.at, t.at);
    },
    tasks(limit: number, status?: TaskStatus): Task[] {
      const rows = (
        status
          ? db
              .prepare("SELECT * FROM nexus_tasks WHERE status = ? ORDER BY created_at DESC LIMIT ?")
              .all(status, limit)
          : db.prepare("SELECT * FROM nexus_tasks ORDER BY created_at DESC LIMIT ?").all(limit)
      ) as Row[];
      return rows.map(toTask);
    },
    /** Open tasks, oldest first (the scheduler's queue). */
    openTasks(): Task[] {
      return (
        db
          .prepare(
            "SELECT * FROM nexus_tasks WHERE status IN ('queued', 'waiting', 'running') ORDER BY created_at, id",
          )
          .all() as Row[]
      ).map(toTask);
    },
    updateTask(
      id: string,
      patch: Partial<
        Pick<Task, "status" | "detail" | "result" | "answer" | "runId" | "submittedAt" | "finishedAt">
      >,
      at: string,
    ) {
      const cols: Record<string, string> = {
        status: "status",
        detail: "detail",
        result: "result",
        answer: "answer",
        runId: "run_id",
        submittedAt: "submitted_at",
        finishedAt: "finished_at",
      };
      const sets: string[] = ["updated_at = ?"];
      const args: (string | null)[] = [at];
      for (const [k, v] of Object.entries(patch)) {
        sets.push(`${cols[k]} = ?`);
        args.push((v as string | null | undefined) ?? null);
      }
      db.prepare(`UPDATE nexus_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
    },
    /** Runs submitted on a local day (the app's daily cap). */
    submittedOn(dayPrefixes: { from: string; to: string }): number {
      const r = db
        .prepare("SELECT COUNT(*) AS n FROM nexus_tasks WHERE submitted_at >= ? AND submitted_at < ?")
        .get(dayPrefixes.from, dayPrefixes.to) as Row;
      return Number(r.n);
    },
    countTasks(): Record<string, number> {
      const rows = db.prepare("SELECT status, COUNT(*) AS n FROM nexus_tasks GROUP BY status").all() as Row[];
      return Object.fromEntries(rows.map((r) => [String(r.status), Number(r.n)]));
    },

    // ------------------------------------------------------------ outbox
    enqueue(
      device: string,
      id: string,
      type: string,
      message: Record<string, unknown>,
      atMs: number,
    ): OutboxItem {
      const r = db
        .prepare("INSERT INTO nexus_outbox (id, device, type, message, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, device, type, JSON.stringify(message), atMs);
      return { cursor: Number(r.lastInsertRowid), id, type, message, createdAt: atMs };
    },
    /** Drops the oldest unacked messages beyond `keep`; returns how many. */
    trimOutbox(device: string, keep: number): number {
      return Number(
        db
          .prepare(
            `DELETE FROM nexus_outbox WHERE device = ? AND acked_at IS NULL AND seq NOT IN
               (SELECT seq FROM nexus_outbox WHERE device = ? AND acked_at IS NULL ORDER BY seq DESC LIMIT ?)`,
          )
          .run(device, device, keep).changes,
      );
    },
    pending(device: string, after: number, limit: number): OutboxItem[] {
      return (
        db
          .prepare(
            "SELECT * FROM nexus_outbox WHERE device = ? AND acked_at IS NULL AND seq > ? ORDER BY seq LIMIT ?",
          )
          .all(device, after, limit) as Row[]
      ).map((r) => ({
        cursor: Number(r.seq),
        id: String(r.id),
        type: String(r.type),
        message: JSON.parse(String(r.message)) as Record<string, unknown>,
        createdAt: Number(r.created_at),
      }));
    },
    /** Marks ids delivered; returns the ids that were unknown for this device. */
    ack(device: string, ids: string[], atMs: number): { acked: number; unknown: string[] } {
      let acked = 0;
      const unknown: string[] = [];
      const find = db.prepare("SELECT acked_at FROM nexus_outbox WHERE device = ? AND id = ?");
      const mark = db.prepare(
        "UPDATE nexus_outbox SET acked_at = ? WHERE device = ? AND id = ? AND acked_at IS NULL",
      );
      for (const id of ids) {
        const row = find.get(device, id) as Row | undefined;
        if (!row) {
          unknown.push(id);
          continue;
        }
        acked += Number(mark.run(atMs, device, id).changes);
      }
      return { acked, unknown };
    },
    pendingCount(device?: string): number {
      const r = (
        device
          ? db
              .prepare("SELECT COUNT(*) AS n FROM nexus_outbox WHERE acked_at IS NULL AND device = ?")
              .get(device)
          : db.prepare("SELECT COUNT(*) AS n FROM nexus_outbox WHERE acked_at IS NULL").get()
      ) as Row;
      return Number(r.n);
    },
    /** Deletes acked messages older than `ackedBefore` and unacked ones older than `expireBefore`. */
    pruneOutbox(ackedBefore: number, expireBefore: number): { expired: number } {
      db.prepare("DELETE FROM nexus_outbox WHERE acked_at IS NOT NULL AND acked_at < ?").run(ackedBefore);
      const expired = Number(
        db.prepare("DELETE FROM nexus_outbox WHERE acked_at IS NULL AND created_at < ?").run(expireBefore)
          .changes,
      );
      return { expired };
    },

    // ------------------------------------------------------------ device logs
    addLogs(entries: (DeviceLog & { ctx: string | null })[]) {
      const ins = db.prepare(
        "INSERT INTO nexus_device_logs (device, level, msg, ctx, at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const e of entries) ins.run(e.device, e.level, e.msg, e.ctx, e.at);
    },
    logCounts(sinceMs: number): { device: string; level: string; n: number }[] {
      return (
        db
          .prepare(
            "SELECT device, level, COUNT(*) AS n FROM nexus_device_logs WHERE at >= ? GROUP BY device, level",
          )
          .all(sinceMs) as Row[]
      ).map((r) => ({ device: String(r.device), level: String(r.level), n: Number(r.n) }));
    },
    logs(limit: number, device?: string): (DeviceLog & { ctx: unknown })[] {
      const rows = (
        device
          ? db
              .prepare("SELECT * FROM nexus_device_logs WHERE device = ? ORDER BY id DESC LIMIT ?")
              .all(device, limit)
          : db.prepare("SELECT * FROM nexus_device_logs ORDER BY id DESC LIMIT ?").all(limit)
      ) as Row[];
      return rows.map((r) => ({
        device: String(r.device),
        level: String(r.level) as "warn" | "error",
        msg: String(r.msg),
        ctx: r.ctx === null ? null : (JSON.parse(String(r.ctx)) as unknown),
        at: Number(r.at),
      }));
    },
    pruneLogs(beforeMs: number) {
      db.prepare("DELETE FROM nexus_device_logs WHERE at < ?").run(beforeMs);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
