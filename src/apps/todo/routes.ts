import { Router, type NextFunction, type Request, type Response } from "express";
import type { DatabaseSync } from "node:sqlite";
import { defineAppRouter, type AppKv } from "../../core";
import {
  ID,
  isDay,
  LIMITS,
  parseDone,
  parseItemCreate,
  parseItemPatch,
  parseOrder,
  parseRepeatCreate,
  parseRepeatPatch,
  type Parsed,
} from "./model";
import { createStore, migrateApp, type Item, type Occurrence, type Repeat, type Store } from "./store";

/** The private Commons origin: the only browser origin these routes accept (plus loopback in development). */
export const PRIVATE_ORIGIN = "https://server-pc.tail0e4194.ts.net:8445";
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const PURGE_EVERY_MS = 6 * 3_600_000;

export interface TodoDeps {
  db: DatabaseSync;
  kv: AppKv;
  /** Ids, codes and counts only: never to-do text. */
  log: (msg: string) => void;
  now?: () => Date;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export function createTodoRouter({ db, kv, log, now = () => new Date() }: TodoDeps): {
  router: Router;
  store: Store;
} {
  migrateApp(db, kv);
  const store = createStore(db);
  const at = () => now().toISOString();

  // Reads never change anything, so old deletions go on start, on every write and every six hours.
  const purge = () => {
    const gone = store.purge(now());
    if (gone.items || gone.repeats) log(`purge items=${gone.items} repeats=${gone.repeats}`);
  };
  purge();
  setInterval(() => {
    try {
      purge();
    } catch (err) {
      log(`purge failed: ${err instanceof Error ? err.name : "unknown"}`);
    }
  }, PURGE_EVERY_MS).unref();

  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== PRIVATE_ORIGIN && !LOOPBACK_ORIGIN.test(origin)) {
      res.status(403).json({ ok: false, error: "origin_not_allowed" });
      return;
    }
    // Core has parsed the body already (up to 1 MB); this app needs far less.
    if (req.body !== undefined && Buffer.byteLength(JSON.stringify(req.body)) > LIMITS.bodyBytes) {
      res.status(413).json({ ok: false, error: "input_too_large" });
      return;
    }
    next();
  });

  const handle =
    (fn: (req: Request, res: Response) => object) => (req: Request, res: Response, next: NextFunction) => {
      try {
        if (req.method !== "GET" && req.method !== "HEAD") purge();
        const out = fn(req, res);
        res.json({ ok: true, ...out });
      } catch (err) {
        if (err instanceof HttpError)
          res.status(err.status).json({ ok: false, error: err.code, ...err.extra });
        else next(err);
      }
    };
  const parsed = <T>(p: Parsed<T>): T => {
    if (!p.ok) throw new HttpError(400, "invalid_field", { field: p.field });
    return p.value;
  };
  const dayOf = (v: unknown, field: string): string => {
    if (!isDay(v)) throw new HttpError(400, "invalid_field", { field });
    return v;
  };
  const found = <T extends { deletedAt: string | null }>(row: T | null, deletedToo: boolean): T => {
    if (!row || (row.deletedAt !== null && !deletedToo)) throw new HttpError(404, "not_found");
    return row;
  };
  const itemOf = (req: Request, deletedToo = false): Item => {
    const id = String(req.params.id);
    return found(ID.test(id) ? store.item(id) : null, deletedToo);
  };
  const repeatOf = (req: Request, deletedToo = false): Repeat => {
    const id = String(req.params.id);
    return found(ID.test(id) ? store.repeat(id) : null, deletedToo);
  };
  const roomInDay = (day: string) => {
    if (store.openInDay(day) >= LIMITS.items)
      throw new HttpError(409, "too_many_items", { max: LIMITS.items });
  };

  router.get(
    "/day/:day",
    handle((req) => {
      const day = dayOf(req.params.day, "day");
      const today = dayOf(req.query.today, "today");
      return {
        day,
        today,
        open: store.open(day),
        done: store.done(day),
        repeats: store.occurrences(day),
        leftover: day === today ? store.leftover(today) : [],
      };
    }),
  );

  router.put(
    "/day/:day/order",
    handle((req) => {
      const day = dayOf(req.params.day, "day");
      const ids = parsed(parseOrder(req.body));
      const ignored = store.order(day, ids);
      log(`order ids=${ids.length} ignored=${ignored.length}`);
      return { open: store.open(day), ignored };
    }),
  );

  router.post(
    "/items",
    handle((req, res) => {
      const f = parsed(parseItemCreate(req.body));
      const stored = store.item(f.id);
      if (stored) return { item: stored, duplicate: true };
      if (store.openInAll() >= LIMITS.open) throw new HttpError(409, "too_many_open", { max: LIMITS.open });
      roomInDay(f.day);
      store.addItem(f, at());
      log(`item.add id=${f.id}`);
      res.status(201);
      return { item: store.item(f.id), duplicate: false };
    }),
  );

  router.patch(
    "/items/:id",
    handle((req) => {
      const item = itemOf(req);
      const patch = parsed(parseItemPatch(req.body));
      if (patch.day !== undefined && patch.day !== item.day) {
        const staysDone = patch.doneDay === undefined ? item.done : patch.doneDay !== null;
        if (staysDone) throw new HttpError(409, "item_done");
        roomInDay(patch.day);
      }
      store.updateItem(item, patch, at());
      log(`item.update id=${item.id} fields=${Object.keys(patch).sort().join(",")}`);
      return { item: store.item(item.id) };
    }),
  );

  router.delete(
    "/items/:id",
    handle((req) => {
      const item = itemOf(req, true);
      if (item.deletedAt === null) {
        store.setItemDeleted(item.id, at());
        log(`item.delete id=${item.id}`);
      }
      return { item: store.item(item.id) };
    }),
  );

  // Restores are never refused for a full day or list: an undo has to work.
  router.post(
    "/items/:id/restore",
    handle((req) => {
      const item = itemOf(req, true);
      if (item.deletedAt !== null) {
        store.setItemDeleted(item.id, null);
        log(`item.restore id=${item.id}`);
      }
      return { item: store.item(item.id) };
    }),
  );

  router.get(
    "/repeats",
    handle(() => ({ repeats: store.repeats() })),
  );

  router.post(
    "/repeats",
    handle((req, res) => {
      const f = parsed(parseRepeatCreate(req.body));
      const stored = store.repeat(f.id);
      if (stored) return { repeat: stored, duplicate: true };
      if (store.countRepeats() >= LIMITS.repeats)
        throw new HttpError(409, "too_many_repeats", { max: LIMITS.repeats });
      store.addRepeat(f, at());
      log(`repeat.add id=${f.id}`);
      res.status(201);
      return { repeat: store.repeat(f.id), duplicate: false };
    }),
  );

  router.patch(
    "/repeats/:id",
    handle((req) => {
      const repeat = repeatOf(req);
      const patch = parsed(parseRepeatPatch(req.body));
      if (store.ended(repeat, patch.today)) throw new HttpError(409, "repeat_ended");
      store.updateRepeat(repeat.id, patch, at());
      log(`repeat.update id=${repeat.id} fields=${Object.keys(patch).sort().join(",")}`);
      return { repeat: store.repeat(repeat.id) };
    }),
  );

  router.delete(
    "/repeats/:id",
    handle((req) => {
      const repeat = repeatOf(req, true);
      if (repeat.deletedAt === null) {
        store.setRepeatDeleted(repeat.id, at());
        log(`repeat.delete id=${repeat.id}`);
      }
      return { repeat: store.repeat(repeat.id) };
    }),
  );

  router.post(
    "/repeats/:id/restore",
    handle((req) => {
      const repeat = repeatOf(req, true);
      if (repeat.deletedAt !== null) {
        store.setRepeatDeleted(repeat.id, null);
        log(`repeat.restore id=${repeat.id}`);
      }
      return { repeat: store.repeat(repeat.id) };
    }),
  );

  router.put(
    "/repeats/:id/days/:day",
    handle((req) => {
      const repeat = repeatOf(req);
      const day = dayOf(req.params.day, "day");
      const done = parsed(parseDone(req.body));
      const before = store.occurrence(repeat.id, day);
      // An occurrence that is already ticked may no longer be due (the repeat changed since): still fine.
      if (done && !before?.due && !before?.done) throw new HttpError(409, "not_due");
      store.setTick(repeat.id, day, done, at());
      log(`repeat.tick id=${repeat.id} done=${done}`);
      const beforeStart: Occurrence = {
        repeatId: repeat.id,
        text: repeat.text,
        day,
        due: false,
        done: false,
        doneAt: null,
      };
      return { occurrence: store.occurrence(repeat.id, day) ?? beforeStart };
    }),
  );

  router.use((_req: Request, res: Response) => res.status(404).json({ ok: false, error: "not_found" }));
  return { router, store };
}

export default defineAppRouter(({ db, kv, log }) => createTodoRouter({ db, kv, log }).router);
