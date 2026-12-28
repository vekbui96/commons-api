/**
 * The app's own tables (prefix todo_) and their append-only migrations.
 * The applied count is kept in the app's KV key `schemaVersion`.
 */
import type { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import {
  dayBefore,
  dayBit,
  fromMask,
  LIMITS,
  toMask,
  type ItemCreate,
  type ItemPatch,
  type RepeatCreate,
  type RepeatPatch,
} from "./model";

export const APP_MIGRATIONS: readonly string[] = [
  // 1: items; repeats with their rules by start day (so an edit never changes earlier days) and ticks.
  `CREATE TABLE todo_items (
     id          TEXT PRIMARY KEY,
     text        TEXT NOT NULL,
     day         TEXT NOT NULL,
     position    INTEGER NOT NULL,
     done_day    TEXT,
     done_at     TEXT,
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     deleted_at  TEXT,
     CHECK ((done_day IS NULL) = (done_at IS NULL))
   );
   CREATE INDEX todo_items_day ON todo_items (day, position);
   CREATE INDEX todo_items_done ON todo_items (done_day) WHERE done_day IS NOT NULL;
   CREATE INDEX todo_items_deleted ON todo_items (deleted_at) WHERE deleted_at IS NOT NULL;
   CREATE TABLE todo_repeats (
     id          TEXT PRIMARY KEY,
     start_day   TEXT NOT NULL,
     end_day     TEXT,
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL,
     deleted_at  TEXT
   );
   CREATE TABLE todo_repeat_rules (
     repeat_id   TEXT NOT NULL REFERENCES todo_repeats(id) ON DELETE CASCADE,
     from_day    TEXT NOT NULL,
     text        TEXT NOT NULL,
     weekdays    INTEGER NOT NULL CHECK (weekdays BETWEEN 1 AND 127),
     PRIMARY KEY (repeat_id, from_day)
   ) WITHOUT ROWID;
   CREATE TABLE todo_repeat_done (
     repeat_id   TEXT NOT NULL REFERENCES todo_repeats(id) ON DELETE CASCADE,
     day         TEXT NOT NULL,
     done_at     TEXT NOT NULL,
     PRIMARY KEY (repeat_id, day)
   ) WITHOUT ROWID;`,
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

export interface Item {
  id: string;
  text: string;
  day: string;
  done: boolean;
  doneDay: string | null;
  doneAt: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}
export interface Repeat {
  id: string;
  text: string;
  weekdays: number[];
  startDay: string;
  endDay: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}
export interface Occurrence {
  repeatId: string;
  text: string;
  day: string;
  due: boolean;
  done: boolean;
  doneAt: string | null;
}

interface ItemRow {
  id: string;
  text: string;
  day: string;
  done_day: string | null;
  done_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}
interface RepeatRow {
  id: string;
  text: string;
  weekdays: number;
  from_day: string;
  start_day: string;
  end_day: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}
interface OccurrenceRow {
  id: string;
  text: string;
  due: number;
  done_at: string | null;
}

const toItem = (r: ItemRow): Item => ({
  id: r.id,
  text: r.text,
  day: r.day,
  done: r.done_day !== null,
  doneDay: r.done_day,
  doneAt: r.done_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
});
const toRepeat = (r: RepeatRow): Repeat => ({
  id: r.id,
  text: r.text,
  weekdays: fromMask(Number(r.weekdays)),
  startDay: r.start_day,
  endDay: r.end_day,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
});
const toOccurrence = (day: string, r: OccurrenceRow): Occurrence => ({
  repeatId: r.id,
  text: r.text,
  day,
  due: Number(r.due) === 1,
  done: r.done_at !== null,
  doneAt: r.done_at,
});

export function createStore(db: DatabaseSync) {
  // Every repeat with the rule in force on :day (the newest one from that day or earlier) and its tick.
  // `due` also needs the day to be no later than the end and on one of the rule's weekdays.
  const occurrences = `
    SELECT * FROM (
      SELECT r.id, u.text, r.created_at, d.done_at,
             (r.end_day IS NULL OR r.end_day >= :day) AND (u.weekdays & :bit) != 0 AS due
        FROM todo_repeats r
        JOIN todo_repeat_rules u ON u.repeat_id = r.id
         AND u.from_day = (SELECT MAX(from_day) FROM todo_repeat_rules WHERE repeat_id = r.id AND from_day <= :day)
        LEFT JOIN todo_repeat_done d ON d.repeat_id = r.id AND d.day = :day
       WHERE r.deleted_at IS NULL)`;
  const repeatWithRule = `
    SELECT r.*, u.text, u.weekdays, u.from_day
      FROM todo_repeats r
      JOIN todo_repeat_rules u ON u.repeat_id = r.id
       AND u.from_day = (SELECT MAX(from_day) FROM todo_repeat_rules WHERE repeat_id = r.id)`;
  const q = {
    item: db.prepare("SELECT * FROM todo_items WHERE id = ?"),
    open: db.prepare(
      "SELECT * FROM todo_items WHERE day = ? AND done_day IS NULL AND deleted_at IS NULL ORDER BY position, created_at, id",
    ),
    done: db.prepare(
      "SELECT * FROM todo_items WHERE done_day = ? AND deleted_at IS NULL ORDER BY done_at, created_at, id",
    ),
    leftover: db.prepare(
      `SELECT * FROM todo_items WHERE day < ? AND done_day IS NULL AND deleted_at IS NULL
        ORDER BY day, position, created_at, id`,
    ),
    openInDay: db.prepare(
      "SELECT COUNT(*) AS n FROM todo_items WHERE day = ? AND done_day IS NULL AND deleted_at IS NULL",
    ),
    openInAll: db.prepare(
      "SELECT COUNT(*) AS n FROM todo_items WHERE done_day IS NULL AND deleted_at IS NULL",
    ),
    position: db.prepare("SELECT position AS n FROM todo_items WHERE id = ?"),
    nextPosition: db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS n FROM todo_items WHERE day = ?"),
    insertItem: db.prepare(
      "INSERT INTO todo_items (id, text, day, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    updateItem: db.prepare(
      "UPDATE todo_items SET text = ?, day = ?, position = ?, done_day = ?, done_at = ?, updated_at = ? WHERE id = ?",
    ),
    setPosition: db.prepare("UPDATE todo_items SET position = ? WHERE id = ?"),
    deleteItem: db.prepare("UPDATE todo_items SET deleted_at = ? WHERE id = ?"),
    purgeItems: db.prepare("DELETE FROM todo_items WHERE deleted_at < ?"),

    repeat: db.prepare(`${repeatWithRule} WHERE r.id = ?`),
    repeats: db.prepare(`${repeatWithRule} WHERE r.deleted_at IS NULL ORDER BY r.created_at, r.id`),
    countRepeats: db.prepare("SELECT COUNT(*) AS n FROM todo_repeats WHERE deleted_at IS NULL"),
    insertRepeat: db.prepare(
      "INSERT INTO todo_repeats (id, start_day, end_day, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ),
    putRule: db.prepare(
      `INSERT INTO todo_repeat_rules (repeat_id, from_day, text, weekdays) VALUES (?, ?, ?, ?)
       ON CONFLICT (repeat_id, from_day) DO UPDATE SET text = excluded.text, weekdays = excluded.weekdays`,
    ),
    updateRepeat: db.prepare("UPDATE todo_repeats SET end_day = ?, updated_at = ? WHERE id = ?"),
    deleteRepeat: db.prepare("UPDATE todo_repeats SET deleted_at = ? WHERE id = ?"),
    purgeRules: db.prepare(
      "DELETE FROM todo_repeat_rules WHERE repeat_id IN (SELECT id FROM todo_repeats WHERE deleted_at < ?)",
    ),
    purgeTicks: db.prepare(
      "DELETE FROM todo_repeat_done WHERE repeat_id IN (SELECT id FROM todo_repeats WHERE deleted_at < ?)",
    ),
    purgeRepeats: db.prepare("DELETE FROM todo_repeats WHERE deleted_at < ?"),
    dayOccurrences: db.prepare(`${occurrences} WHERE due OR done_at IS NOT NULL ORDER BY created_at, id`),
    occurrence: db.prepare(`${occurrences} WHERE id = :id`),
    tick: db.prepare(
      "INSERT INTO todo_repeat_done (repeat_id, day, done_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    ),
    untick: db.prepare("DELETE FROM todo_repeat_done WHERE repeat_id = ? AND day = ?"),
  };
  const n = (row: unknown) => Number((row as { n: number | bigint } | undefined)?.n ?? 0);
  const items = (rows: unknown) => (rows as ItemRow[]).map(toItem);
  const openItems = (day: string) => items(q.open.all(day));
  const repeatRow = (id: string) => q.repeat.get(id) as RepeatRow | undefined;
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };

  return {
    item: (id: string): Item | null => {
      const r = q.item.get(id) as ItemRow | undefined;
      return r ? toItem(r) : null;
    },
    open: openItems,
    done: (day: string) => items(q.done.all(day)),
    leftover: (today: string) => items(q.leftover.all(today)),
    openInDay: (day: string) => n(q.openInDay.get(day)),
    openInAll: () => n(q.openInAll.get()),
    addItem: (f: ItemCreate, at: string) =>
      void q.insertItem.run(f.id, f.text, f.day, n(q.nextPosition.get(f.day)), at, at),
    updateItem: (item: Item, p: ItemPatch, at: string) => {
      const text = p.text ?? item.text;
      const day = p.day ?? item.day;
      let { doneDay, doneAt } = item;
      if (p.doneDay === null) {
        doneDay = null;
        doneAt = null;
      } else if (p.doneDay !== undefined && doneDay === null) {
        doneDay = p.doneDay;
        doneAt = at;
      }
      if (text === item.text && day === item.day && doneDay === item.doneDay) return;
      const position = n(day === item.day ? q.position.get(item.id) : q.nextPosition.get(day));
      q.updateItem.run(text, day, position, doneDay, doneAt, at, item.id);
    },
    /** Puts the day's open items in this order; the ones left out follow. Returns the ids that aren't in it. */
    order: (day: string, ids: string[]): string[] =>
      tx(() => {
        const open = openItems(day).map((i) => i.id);
        const known = new Set(open);
        const listed = ids.filter((id) => known.has(id));
        const named = new Set(listed);
        [...listed, ...open.filter((id) => !named.has(id))].forEach((id, i) => q.setPosition.run(i + 1, id));
        return ids.filter((id) => !known.has(id));
      }),
    setItemDeleted: (id: string, at: string | null) => void q.deleteItem.run(at, id),

    repeat: (id: string): Repeat | null => {
      const r = repeatRow(id);
      return r ? toRepeat(r) : null;
    },
    repeats: (): Repeat[] => (q.repeats.all() as unknown as RepeatRow[]).map(toRepeat),
    countRepeats: () => n(q.countRepeats.get()),
    addRepeat: (f: RepeatCreate, at: string) =>
      tx(() => {
        q.insertRepeat.run(f.id, f.startDay, f.endDay, at, at);
        q.putRule.run(f.id, f.startDay, f.text, toMask(f.weekdays));
      }),
    /** Whether the repeat ended so long ago that changing it would change days that have passed. */
    ended: (r: Repeat, today: string) => r.endDay !== null && r.endDay < dayBefore(today),
    updateRepeat: (id: string, p: RepeatPatch, at: string) =>
      tx(() => {
        const cur = repeatRow(id)!;
        const text = p.text ?? cur.text;
        const mask = p.weekdays ? toMask(p.weekdays) : Number(cur.weekdays);
        const endDay = p.endDay === undefined ? cur.end_day : p.endDay;
        const ruleChanged = text !== cur.text || mask !== Number(cur.weekdays);
        // A new rule from today on. The newest rule may start later (the repeat hasn't begun): then replace it.
        if (ruleChanged) q.putRule.run(id, p.today > cur.from_day ? p.today : cur.from_day, text, mask);
        if (ruleChanged || endDay !== cur.end_day) q.updateRepeat.run(endDay, at, id);
      }),
    setRepeatDeleted: (id: string, at: string | null) => void q.deleteRepeat.run(at, id),
    occurrences: (day: string): Occurrence[] =>
      (q.dayOccurrences.all({ day, bit: dayBit(day) }) as unknown as OccurrenceRow[]).map((r) =>
        toOccurrence(day, r),
      ),
    /** Null before the repeat's start day (no rule yet). */
    occurrence: (id: string, day: string): Occurrence | null => {
      const r = q.occurrence.get({ id, day, bit: dayBit(day) }) as OccurrenceRow | undefined;
      return r ? toOccurrence(day, r) : null;
    },
    setTick: (id: string, day: string, done: boolean, at: string) =>
      void (done ? q.tick.run(id, day, at) : q.untick.run(id, day)),

    /** Removes what was deleted more than 30 days before `now`; returns how many items and repeats went. */
    purge: (now: Date) =>
      tx(() => {
        const before = new Date(now.getTime() - LIMITS.purgeDays * 86_400_000).toISOString();
        q.purgeRules.run(before);
        q.purgeTicks.run(before);
        return {
          items: Number(q.purgeItems.run(before).changes),
          repeats: Number(q.purgeRepeats.run(before).changes),
        };
      }),
  };
}

export type Store = ReturnType<typeof createStore>;
