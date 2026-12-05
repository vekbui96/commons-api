import path from "node:path";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import type { DatabaseSync } from "node:sqlite";
import { defineAppRouter, type AppKv } from "../../core";
import {
  buildBatchFile,
  createFeedbackFiles,
  DEFAULT_SPOOL_DIR,
  SpoolError,
  type FeedbackFiles,
} from "./files";
import {
  BATCH_ID,
  completeProposal,
  inspectPng,
  ITEM_ID,
  LIMITS,
  newBatchId,
  newItemId,
  parseBatchCreate,
  parseBatchPatch,
  parseItemCreate,
  parseItemPatch,
  type BatchStatus,
  type InboxState,
  type Parsed,
  type Proposal,
} from "./model";
import { createStore, migrateApp, type Batch, type Item, type Store } from "./store";

/** The private Commons origin: the only browser origin these routes accept (plus loopback in development). */
export const PRIVATE_ORIGIN = "https://server-pc.tail0e4194.ts.net:8445";
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

export interface FeedbackDeps {
  db: DatabaseSync;
  kv: AppKv;
  env: (name: string) => string | undefined;
  now?: () => Date;
  log?: (msg: string) => void;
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

export function createFeedbackRouter(deps: FeedbackDeps): {
  router: Router;
  store: Store;
  files: FeedbackFiles;
} {
  migrateApp(deps.db, deps.kv);
  const log = deps.log ?? ((msg: string) => console.log(`${new Date().toISOString()} feedback: ${msg}`));
  const now = () => (deps.now?.() ?? new Date()).toISOString();
  const privateOrigin = deps.env("COMMONS_FEEDBACK_PRIVATE_ORIGIN") ?? PRIVATE_ORIGIN;
  const dbPath = deps.env("COMMONS_DB_PATH") ?? path.join("data", "commons.db");
  const store = createStore(deps.db);
  const files = createFeedbackFiles({
    dataDir: deps.env("COMMONS_FEEDBACK_DATA_DIR") ?? path.join(path.dirname(dbPath), "feedback"),
    spoolDir: deps.env("COMMONS_FEEDBACK_SPOOL_DIR") ?? DEFAULT_SPOOL_DIR,
  });

  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== privateOrigin && !LOOPBACK_ORIGIN.test(origin)) {
      res.status(403).json({ ok: false, error: "origin_not_allowed" });
      return;
    }
    next();
  });

  const requestId = (res: Response) => {
    const h = res.getHeader("X-Request-Id");
    return typeof h === "string" ? h : null;
  };
  /** Audit: one event row and one log line, ids, actions and sizes only. */
  const audit = (res: Response, batchId: string, itemId: string | null, action: string, detail = "") => {
    store.event(batchId, itemId, action, now(), requestId(res));
    log(`${action} batch=${batchId}${itemId ? ` item=${itemId}` : ""}${detail ? ` ${detail}` : ""}`);
  };

  const handle =
    (fn: (req: Request, res: Response) => unknown, status = 200) =>
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const out = fn(req, res);
        res.status(status).json({ ok: true, ...(out as object) });
      } catch (err) {
        if (err instanceof HttpError)
          res.status(err.status).json({ ok: false, error: err.code, ...err.extra });
        else if (err instanceof SpoolError) res.status(err.status).json({ ok: false, error: err.code });
        else next(err);
      }
    };
  const parsed = <T>(p: Parsed<T>): T => {
    if (!p.ok) throw new HttpError(400, p.error, p.field ? { field: p.field } : {});
    return p.value;
  };
  const batchOf = (req: Request): Batch => {
    const id = String(req.params.id);
    const b = BATCH_ID.test(id) ? store.batch(id) : null;
    if (!b) throw new HttpError(404, "not_found");
    return b;
  };
  const draftOf = (req: Request): Batch => {
    const b = batchOf(req);
    if (b.status !== "draft") throw new HttpError(409, "batch_submitted");
    return b;
  };
  const itemOf = (req: Request, b: Batch): Item => {
    const id = String(req.params.itemId);
    const item = ITEM_ID.test(id) ? store.item(b.id, id) : null;
    if (!item) throw new HttpError(404, "not_found");
    return item;
  };

  const inboxOf = (b: Batch) => {
    if (b.status !== "submitted") return null;
    const loop = files.loopStatus(b.id);
    const state: InboxState = loop?.state ?? "submitted";
    return {
      state,
      updatedAt: loop?.updatedAt ?? b.submittedAt,
      refs: loop?.refs ?? [],
      reason: loop?.reason ?? null,
      note: loop?.note ?? null,
      spool: files.location(b.id),
    };
  };
  const summary = (b: Batch) => ({ ...b, itemCount: store.itemCount(b.id), inbox: inboxOf(b) });
  const full = (b: Batch) => ({ ...b, items: store.items(b.id), inbox: inboxOf(b) });

  router.get(
    "/batches",
    handle((req) => {
      const s = req.query.status;
      let status: BatchStatus | null = null;
      if (s !== undefined) {
        if (s !== "draft" && s !== "submitted")
          throw new HttpError(400, "invalid_field", { field: "status" });
        status = s;
      }
      return { batches: store.batches(status, 100).map(summary), limits: LIMITS };
    }),
  );

  router.post(
    "/batches",
    handle((req, res) => {
      const { kind, proposal } = parsed(parseBatchCreate((req.body ?? {}) as unknown));
      if (store.count("draft") >= LIMITS.drafts)
        throw new HttpError(409, "too_many_drafts", { max: LIMITS.drafts });
      const id = newBatchId();
      store.createBatch(id, now(), kind, proposal);
      audit(res, id, null, "batch.create", `kind=${kind}`);
      return { batch: full(store.batch(id)!) };
    }, 201),
  );

  // App proposals only: replace the draft's proposal (fields may still be missing until submit).
  router.patch(
    "/batches/:id",
    handle((req, res) => {
      const b = draftOf(req);
      if (b.kind !== "app-proposal") throw new HttpError(409, "not_a_proposal");
      const proposal = parsed(parseBatchPatch(req.body));
      store.setProposal(b.id, proposal, now());
      audit(res, b.id, null, "proposal.update", `fields=${Object.keys(proposal).sort().join(",")}`);
      return { batch: full(store.batch(b.id)!) };
    }),
  );

  router.get(
    "/batches/:id",
    handle((req) => ({ batch: full(batchOf(req)) })),
  );

  router.delete(
    "/batches/:id",
    handle((req, res) => {
      const b = draftOf(req);
      store.deleteBatch(b.id);
      files.removeBatchShots(b.id);
      audit(res, b.id, null, "batch.delete");
      return {};
    }),
  );

  router.post(
    "/batches/:id/items",
    handle((req, res) => {
      const b = draftOf(req);
      const fields = parsed(parseItemCreate(req.body, b.kind));
      if (store.itemCount(b.id) >= LIMITS.items)
        throw new HttpError(409, "too_many_items", { max: LIMITS.items });
      const id = newItemId();
      const at = now();
      store.addItem(id, b.id, fields, at);
      store.touch(b.id, at);
      audit(res, b.id, id, "item.add", `noteChars=${fields.note.length}`);
      return { item: store.item(b.id, id) };
    }, 201),
  );

  router.patch(
    "/batches/:id/items/:itemId",
    handle((req, res) => {
      const b = draftOf(req);
      const item = itemOf(req, b);
      const patch = parsed(parseItemPatch(req.body, b.kind));
      const at = now();
      store.updateItem(
        item.id,
        {
          note: patch.note ?? item.note,
          area: patch.area !== undefined ? patch.area : item.area,
          route: patch.route ?? item.route,
          viewport: patch.viewport ?? item.viewport,
        },
        at,
      );
      store.touch(b.id, at);
      audit(res, b.id, item.id, "item.update", `fields=${Object.keys(patch).sort().join(",")}`);
      return { item: store.item(b.id, item.id) };
    }),
  );

  router.delete(
    "/batches/:id/items/:itemId",
    handle((req, res) => {
      const b = draftOf(req);
      const item = itemOf(req, b);
      store.deleteItem(item.id);
      files.removeShot(b.id, item.id);
      store.touch(b.id, now());
      audit(res, b.id, item.id, "item.delete");
      return {};
    }),
  );

  // Screenshot: the raw PNG as the body (Content-Type: image/png), at most 4 MB.
  const pngBody = express.raw({ type: "image/png", limit: LIMITS.screenshotBytes });
  router.put(
    "/batches/:id/items/:itemId/screenshot",
    pngBody,
    handle((req, res) => {
      const b = draftOf(req);
      const item = itemOf(req, b);
      if (!req.is("image/png") || !Buffer.isBuffer(req.body)) throw new HttpError(415, "png_required");
      const png = req.body;
      const size = parsed(inspectPng(png));
      const at = now();
      let meta;
      try {
        meta = files.saveShot(b.id, item.id, png, size);
      } catch {
        throw new HttpError(500, "screenshot_write_failed");
      }
      store.setShot(item.id, meta, at);
      store.touch(b.id, at);
      audit(res, b.id, item.id, "screenshot.put", `bytes=${meta.bytes} ${meta.width}x${meta.height}`);
      return { item: store.item(b.id, item.id) };
    }),
  );

  router.get("/batches/:id/items/:itemId/screenshot", (req: Request, res: Response, next: NextFunction) => {
    try {
      const b = batchOf(req);
      const item = itemOf(req, b);
      const png = item.screenshot ? files.readShot(b.id, item.id) : null;
      if (!png) throw new HttpError(404, "not_found");
      res.set("Content-Type", "image/png").set("X-Content-Type-Options", "nosniff").send(png);
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ ok: false, error: err.code });
      else next(err);
    }
  });

  router.delete(
    "/batches/:id/items/:itemId/screenshot",
    handle((req, res) => {
      const b = draftOf(req);
      const item = itemOf(req, b);
      files.removeShot(b.id, item.id);
      const at = now();
      store.clearShot(item.id, at);
      store.touch(b.id, at);
      audit(res, b.id, item.id, "screenshot.delete");
      return { item: store.item(b.id, item.id) };
    }),
  );

  router.post(
    "/batches/:id/submit",
    handle((req, res) => {
      const b = draftOf(req);
      const items = store.items(b.id);
      let proposal: Proposal | null = null;
      if (b.kind === "app-proposal") {
        // A proposal needs its form filled in; sketches are optional.
        const p = completeProposal(b.proposal);
        if (!p.ok) throw new HttpError(409, p.error, p.field ? { field: p.field } : {});
        proposal = p.value;
      } else if (items.length === 0) throw new HttpError(409, "batch_empty");
      const at = now();
      // Spool first (atomic, idempotent); the batch becomes read-only only once the loop can see it.
      const bytes = files.spool(buildBatchFile(b, items, at, proposal));
      if (!store.submit(b.id, at)) throw new HttpError(409, "batch_submitted");
      audit(res, b.id, null, "batch.submit", `kind=${b.kind} items=${items.length} bytes=${bytes}`);
      return { batch: full(store.batch(b.id)!) };
    }),
  );

  // The inbox at a glance (Ops / Commons): counts and the latest submitted batches with the loop's state.
  router.get(
    "/inbox",
    handle(() => {
      const submitted = store.batches("submitted", 50).map(summary);
      const counts: Record<InboxState | "draft", number> = {
        draft: store.count("draft"),
        submitted: 0,
        "picked-up": 0,
        planned: 0,
        done: 0,
        rejected: 0,
        failed: 0,
      };
      for (const b of submitted) if (b.inbox) counts[b.inbox.state]++;
      return {
        spoolReady: files.spoolReady(),
        counts,
        batches: submitted.map((b) => ({
          id: b.id,
          kind: b.kind,
          submittedAt: b.submittedAt,
          itemCount: b.itemCount,
          // Proposals: only the name and visibility (the summary and must-haves stay in the batch).
          ...(b.kind === "app-proposal"
            ? { proposal: { name: b.proposal?.name ?? null, visibility: b.proposal?.visibility ?? null } }
            : {}),
          inbox: b.inbox,
        })),
      };
    }),
  );

  router.use((_req: Request, res: Response) => res.status(404).json({ ok: false, error: "not_found" }));
  return { router, store, files };
}

export default defineAppRouter(({ db, kv, env, log }) => createFeedbackRouter({ db, kv, env, log }).router);
