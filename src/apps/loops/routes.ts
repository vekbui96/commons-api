import { Router, type Response } from "express";
import { readFileSync, statSync } from "node:fs";
import { defineAppRouter } from "../../core";
import {
  checkBody,
  checkOffered,
  createRateLimiter,
  DEFAULT_REQUESTS_DIR,
  DEFAULT_RESULTS_DIR,
  readResult,
  REQUEST_ID,
  writeRequest,
} from "./actions";

/** Where the ops hub writes the work view. Override with COMMONS_WORK_VIEW_PATH (non-secret config). */
export const DEFAULT_WORK_VIEW_PATH = "D:\\hub\\state\\work-view.json";
/** Bigger than this is not a view the hub would write: refuse it. */
export const MAX_BYTES = 1024 * 1024;
/** Older than this (by `generatedAt`, else the file's mtime) is flagged `stale: true`. */
export const STALE_MS = 10 * 60 * 1000;

/**
 * Keys whose values are never forwarded, at any depth. The hub must not write secrets
 * (contract), so this is belt and braces. Plural counts such as `inputTokens` are kept.
 */
const SECRET_KEY = /secret|passw|api[-_]?key|private[-_]?key|authorization|cookie|credential|token$/i;

export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) continue;
    out[key] = scrub(v);
  }
  return out;
}

type Parsed =
  | { ok: true; view: Record<string, unknown>; writtenMs: number }
  | { ok: false; status: 502 | 503; error: string };

interface Cached {
  path: string;
  mtimeMs: number;
  size: number;
  result: Parsed;
}

type Result = Parsed | { ok: "missing" };

const NOT_READY: Parsed = { ok: false, status: 503, error: "view_not_ready" };
const INVALID: Parsed = { ok: false, status: 502, error: "view_invalid" };

/** Top-level check only (schema v1): a JSON object with `schema === 1`. The hub owns the rest. */
export function validView(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return (value as Record<string, unknown>).schema === 1;
}

/**
 * Reads the one configured file read-only, cached by path + mtime + size. Errors carry
 * only a code: never a path or a file system message.
 */
export function createViewReader(getPath: () => string) {
  let cache: Cached | null = null;
  return function read(): Result {
    const file = getPath();
    let stat;
    try {
      stat = statSync(file);
    } catch {
      return { ok: "missing" }; // the hub has not written it yet
    }
    if (!stat.isFile() || stat.size > MAX_BYTES) return INVALID;
    if (cache && cache.path === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
      return cache.result;
    }
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return NOT_READY; // e.g. locked mid-write; try again next poll
    }
    let result: Parsed = INVALID;
    if (Buffer.byteLength(text, "utf8") <= MAX_BYTES) {
      try {
        const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
        if (validView(value)) {
          const generated =
            typeof value.generatedAt === "string" ? Date.parse(value.generatedAt) : Number.NaN;
          result = {
            ok: true,
            view: scrub(value) as Record<string, unknown>,
            writtenMs: Number.isFinite(generated) ? generated : stat.mtimeMs,
          };
        }
      } catch {
        result = INVALID;
      }
    }
    cache = { path: file, mtimeMs: stat.mtimeMs, size: stat.size, result };
    return result;
  };
}

function send(res: Response, result: Result, now: number) {
  res.set("Cache-Control", "no-store");
  if (result.ok === "missing") {
    res.json({ schema: 1, missing: true });
  } else if (result.ok) {
    res.json({ ...result.view, stale: now - result.writtenMs > STALE_MS });
  } else {
    res.status(result.status).json({ ok: false, error: result.error });
  }
}

export interface ActionOptions {
  /** The hub's drop folder for inbox requests. */
  requestsDir: () => string;
  /** The hub's folder of request outcomes. */
  resultsDir: () => string;
  /** Ids, codes and counts only. */
  log?: (msg: string) => void;
  newId?: () => string;
}

/** CSRF guard for inbox actions, on top of core's Origin + X-Commons-Token checks. */
export const ACTION_HEADER = "X-Commons-Action";

function fail(res: Response, status: number, error: string) {
  res.status(status).json({ ok: false, error });
}

export function createLoopsRouter(
  getPath: () => string,
  now: () => number = Date.now,
  actions: ActionOptions = {
    requestsDir: () => DEFAULT_REQUESTS_DIR,
    resultsDir: () => DEFAULT_RESULTS_DIR,
  },
): Router {
  const read = createViewReader(getPath);
  const take = createRateLimiter();
  const log = actions.log ?? (() => undefined);
  const router = Router();
  router.get("/view", (_req, res) => send(res, read(), now()));

  router.post("/actions", (req, res) => {
    res.set("Cache-Control", "no-store");
    if (req.get(ACTION_HEADER) !== "1") return fail(res, 403, "action_header_required");
    const limited = take(now());
    if (!limited.ok) {
      res.set("Retry-After", String(limited.retryAfterSec));
      log("inbox action rate_limited");
      return fail(res, 429, "rate_limited");
    }
    const checked = checkBody(req.body);
    if (!checked.ok) return fail(res, 400, checked.error);
    const view = read();
    if (view.ok === "missing") return fail(res, 409, "not_offered");
    if (!view.ok) return fail(res, view.status, view.error);
    const offered = checkOffered(view.view, checked.body);
    if (offered === "text_required") return fail(res, 400, offered);
    if (offered) return fail(res, 409, offered);
    const by = req.get("tailscale-user-login")?.trim().toLowerCase() || "owner";
    const written = writeRequest(actions.requestsDir(), checked.body, by, now(), actions.newId);
    if (!written.ok) {
      log(`inbox action ${checked.body.action} failed ${written.error}`);
      return fail(res, written.status, written.error);
    }
    log(`inbox action ${checked.body.action} queued ${written.requestId}`);
    res.status(202).json({ requestId: written.requestId });
  });

  router.get("/actions/:requestId", (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = req.params.requestId;
    if (!REQUEST_ID.test(id)) return fail(res, 400, "invalid_request_id");
    const result = readResult(actions.resultsDir(), id);
    if (!result.ok) return fail(res, result.status, result.error);
    res.json({ status: result.status, detail: result.detail });
  });

  return router;
}

// The env vars are read per request so a service restart is not the only way to repoint them in dev.
export default defineAppRouter((ctx) =>
  createLoopsRouter(() => ctx.env("COMMONS_WORK_VIEW_PATH") ?? DEFAULT_WORK_VIEW_PATH, Date.now, {
    requestsDir: () => ctx.env("COMMONS_INBOX_REQUESTS_DIR") ?? DEFAULT_REQUESTS_DIR,
    resultsDir: () => ctx.env("COMMONS_INBOX_RESULTS_DIR") ?? DEFAULT_RESULTS_DIR,
    log: (msg) => ctx.log(msg),
  }),
);
