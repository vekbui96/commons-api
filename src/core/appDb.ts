import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Shared feature: an app's own SQLite file, `<id>.db` next to commons.db. For data that must
 * not ride along with commons.db (which the hub copies offsite, unencrypted). The app runs its
 * own migrations inside it (PRAGMA user_version of that file). ":memory:" main database (tests)
 * gives in-memory app databases.
 */
export interface AppDbInfo {
  app: string;
  file: string;
  offsite: boolean;
}

export interface AppDbs {
  open(appId: string): DatabaseSync;
  /** The app databases opened so far, for health. */
  list(): (AppDbInfo & { db: DatabaseSync })[];
  closeAll(): void;
}

/** File names (e.g. "consulting.db") that have an offsite copy, from COMMONS_OFFSITE_DBS. */
export function offsiteFiles(env: NodeJS.ProcessEnv): Set<string> {
  return new Set(
    (env.COMMONS_OFFSITE_DBS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function createAppDbs(mainDbPath: string, env: NodeJS.ProcessEnv = process.env): AppDbs {
  const opened = new Map<string, { file: string; db: DatabaseSync }>();
  const offsite = offsiteFiles(env);
  return {
    open(appId) {
      const existing = opened.get(appId);
      if (existing) return existing.db;
      const fileName = `${appId}.db`;
      let db: DatabaseSync;
      if (mainDbPath === ":memory:") {
        db = new DatabaseSync(":memory:");
      } else {
        const dir = path.dirname(mainDbPath);
        mkdirSync(dir, { recursive: true });
        db = new DatabaseSync(path.join(dir, fileName));
        db.exec("PRAGMA journal_mode = WAL");
      }
      db.exec("PRAGMA foreign_keys = ON");
      db.exec("PRAGMA busy_timeout = 5000");
      opened.set(appId, { file: fileName, db });
      return db;
    },
    list() {
      return [...opened.entries()].map(([app, { file, db }]) => ({
        app,
        file,
        offsite: offsite.has(file.toLowerCase()),
        db,
      }));
    },
    closeAll() {
      for (const { db } of opened.values()) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      opened.clear();
    },
  };
}

/** Health warnings for app databases without an offsite copy. */
export function appDbWarnings(list: AppDbInfo[]): string[] {
  return list
    .filter((d) => !d.offsite)
    .map((d) => `${d.file} has no offsite copy (local nightly backups only)`);
}
