/**
 * The home app's OWN file, home.db (ctx.ownDb()), never commons.db: device names, rooms and the audit
 * log must not ride along with commons.db's unencrypted offsite copy. Opened lazily, so an unused,
 * unconfigured app creates no file. Migrations are append-only, counted in that file's user_version.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Device, Room } from "./model";

export const APP_MIGRATIONS: readonly string[] = [
  // 1: audit log of every action request; the last-known state (one row).
  `CREATE TABLE home_audit (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     at          TEXT NOT NULL,
     who         TEXT NOT NULL,
     device_id   TEXT NOT NULL,
     action      TEXT NOT NULL,
     params      TEXT,
     result      TEXT NOT NULL,
     ha_status   INTEGER,
     request_id  TEXT
   );
   CREATE TABLE home_cache (
     id        INTEGER PRIMARY KEY CHECK (id = 1),
     saved_at  TEXT NOT NULL,
     body      TEXT NOT NULL
   );`,
];

/** Audit rows kept (oldest pruned). */
export const AUDIT_KEEP = 10_000;

export function migrateApp(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  for (let i = current; i < APP_MIGRATIONS.length; i++) {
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
  return APP_MIGRATIONS.length;
}

export interface AuditInput {
  at: string;
  who: string;
  deviceId: string;
  action: string;
  params: Record<string, string | number> | null;
  result: string;
  haStatus: number | null;
  requestId: string | null;
}
export interface AuditEntry extends AuditInput {
  id: number;
}

interface AuditRow {
  id: number | bigint;
  at: string;
  who: string;
  device_id: string;
  action: string;
  params: string | null;
  result: string;
  ha_status: number | bigint | null;
  request_id: string | null;
}

/** What the cache row holds: enough to answer GET /devices while HA is away. */
export interface CachedState {
  devices: Device[];
  rooms: Room[];
  temperatureUnit: string | null;
  lastSeen: string | null;
  updatedAt: string;
}

export interface HomeStore {
  audit(entry: AuditInput): void;
  recent(limit: number): AuditEntry[];
  saveCache(state: CachedState): void;
  loadCache(): CachedState | null;
}

export function createStore(open: () => DatabaseSync): HomeStore {
  let db: DatabaseSync | null = null;
  let inserts = 0;
  const get = () => {
    if (!db) {
      db = open();
      migrateApp(db);
    }
    return db;
  };
  return {
    audit(e) {
      const d = get();
      d.prepare(
        `INSERT INTO home_audit (at, who, device_id, action, params, result, ha_status, request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        e.at,
        e.who,
        e.deviceId.slice(0, 120),
        e.action.slice(0, 60),
        e.params ? JSON.stringify(e.params) : null,
        e.result,
        e.haStatus,
        e.requestId,
      );
      if (++inserts % 100 === 0)
        d.prepare("DELETE FROM home_audit WHERE id <= (SELECT MAX(id) FROM home_audit) - ?").run(AUDIT_KEEP);
    },
    recent(limit) {
      const rows = get().prepare("SELECT * FROM home_audit ORDER BY id DESC LIMIT ?").all(limit) as unknown[];
      return (rows as AuditRow[]).map((r) => ({
        id: Number(r.id),
        at: r.at,
        who: r.who,
        deviceId: r.device_id,
        action: r.action,
        params: r.params ? (JSON.parse(r.params) as Record<string, string | number>) : null,
        result: r.result,
        haStatus: r.ha_status === null ? null : Number(r.ha_status),
        requestId: r.request_id,
      }));
    },
    saveCache(state) {
      get()
        .prepare(
          `INSERT INTO home_cache (id, saved_at, body) VALUES (1, ?, ?)
           ON CONFLICT (id) DO UPDATE SET saved_at = excluded.saved_at, body = excluded.body`,
        )
        .run(new Date().toISOString(), JSON.stringify(state));
    },
    loadCache() {
      const row = get().prepare("SELECT body FROM home_cache WHERE id = 1").get() as
        { body: string } | undefined;
      if (!row) return null;
      try {
        const parsed = JSON.parse(row.body) as CachedState;
        return Array.isArray(parsed.devices) && Array.isArray(parsed.rooms) ? parsed : null;
      } catch {
        return null;
      }
    },
  };
}
