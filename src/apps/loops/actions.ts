import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The hub's drop folder for inbox requests (one new file per request). Override: COMMONS_INBOX_REQUESTS_DIR. */
export const DEFAULT_REQUESTS_DIR = "D:\\hub\\state\\inbox-requests";
/** Where the hub writes each request's outcome. Override: COMMONS_INBOX_RESULTS_DIR. */
export const DEFAULT_RESULTS_DIR = "D:\\hub\\state\\inbox-results";

export const ACTIONS = [
  "retry",
  "close",
  "approve",
  "approve-note",
  "answer",
  "continue",
  "rollback",
  "hold",
] as const;
export type InboxAction = (typeof ACTIONS)[number];
/** Only these ever carry Ve's text (an issue comment). */
export const TEXT_ACTIONS: readonly InboxAction[] = ["approve-note", "answer"];

export const INBOX_ID = /^inb_[A-Za-z0-9_-]{6,64}$/;
export const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const MAX_TEXT = 2000;
export const RATE_LIMIT = 30;
export const RATE_WINDOW_MS = 60 * 60 * 1000;
/** A result file bigger than this is not one the hub would write. */
export const MAX_RESULT_BYTES = 64 * 1024;
export const MAX_DETAIL = 1000;

export interface ActionBody {
  inboxId: string;
  action: InboxAction;
  text?: string;
}

export type BodyCheck = { ok: true; body: ActionBody } | { ok: false; error: string };

/**
 * Drops control characters (keeps tab and newline; CRLF and CR become LF) and the
 * bidi overrides that could disguise text in an issue comment.
 */
export function cleanText(text: string): string {
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    if (!dropped(ch.codePointAt(0) ?? 0)) out += ch;
  }
  return out;
}

function dropped(c: number): boolean {
  if (c === 0x09 || c === 0x0a) return false; // tab, newline
  if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true; // C0, DEL, C1
  // Bidi marks, embeddings, overrides and isolates.
  return c === 0x200e || c === 0x200f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
}

function isAction(value: unknown): value is InboxAction {
  return typeof value === "string" && (ACTIONS as readonly string[]).includes(value);
}

/** Shape check only; whether the inbox offers it is checked against the work view. */
export function checkBody(value: unknown): BodyCheck {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "invalid_body" };
  }
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => key !== "inboxId" && key !== "action" && key !== "text")) {
    return { ok: false, error: "invalid_body" };
  }
  if (typeof raw.inboxId !== "string" || !INBOX_ID.test(raw.inboxId)) {
    return { ok: false, error: "invalid_inbox_id" };
  }
  if (!isAction(raw.action)) return { ok: false, error: "invalid_action" };
  const body: ActionBody = { inboxId: raw.inboxId, action: raw.action };
  if (raw.text !== undefined) {
    if (typeof raw.text !== "string") return { ok: false, error: "invalid_text" };
    if (!TEXT_ACTIONS.includes(raw.action)) return { ok: false, error: "text_not_allowed" };
    const text = cleanText(raw.text).trim();
    if (text.length > MAX_TEXT) return { ok: false, error: "text_too_long" };
    if (text) body.text = text;
  }
  return { ok: true, body };
}

/**
 * Is this action offered for this inbox item in the current view? `null` = offered;
 * otherwise an error code (the hub re-validates when it applies the request anyway).
 */
export function checkOffered(view: Record<string, unknown>, body: ActionBody): string | null {
  const inbox = Array.isArray(view.inbox) ? (view.inbox as unknown[]) : [];
  const item = inbox.find(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).id === body.inboxId,
  );
  if (!item || !Array.isArray(item.options)) return "not_offered";
  const option = (item.options as unknown[]).find(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as Record<string, unknown>).action === body.action,
  );
  if (!option) return "not_offered";
  if (option.needsText === true && !body.text) return "text_required";
  return null;
}

/** A sliding window over the last hour, for the one owner (per process). */
export function createRateLimiter(limit = RATE_LIMIT, windowMs = RATE_WINDOW_MS) {
  const hits: number[] = [];
  return function take(now: number): { ok: true } | { ok: false; retryAfterSec: number } {
    while (hits.length > 0 && (hits[0] ?? 0) <= now - windowMs) hits.shift();
    if (hits.length >= limit) {
      const oldest = hits[0] ?? now;
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)) };
    }
    hits.push(now);
    return { ok: true };
  };
}

export type WriteResult = { ok: true; requestId: string } | { ok: false; status: 500 | 503; error: string };

/**
 * Creates ONE new file `<dir>/<uuid>.json` (exclusive create: never overwrites). The
 * folder is the hub's; this never creates or lists it. Errors carry a code only.
 */
export function writeRequest(
  dir: string,
  body: ActionBody,
  by: string,
  now: number,
  newId: () => string = randomUUID,
): WriteResult {
  const id = newId();
  if (!REQUEST_ID.test(id)) return { ok: false, status: 500, error: "internal_error" };
  const record: Record<string, unknown> = { id, inboxId: body.inboxId, action: body.action };
  if (body.text !== undefined) record.text = body.text;
  record.at = new Date(now).toISOString();
  record.by = by;
  try {
    writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return { ok: false, status: 500, error: "request_conflict" };
    return { ok: false, status: 503, error: "inbox_unavailable" }; // EACCES/EPERM/ENOENT/...
  }
  return { ok: true, requestId: id };
}

export type ResultRead =
  | { ok: true; status: "pending" | "applied" | "rejected"; detail: string | null }
  | { ok: false; status: 502 | 503; error: string };

const STATUSES = ["pending", "applied", "rejected"] as const;

/** Reads `<dir>/<requestId>.json` (requestId already validated as a uuid). Missing = pending. */
export function readResult(dir: string, requestId: string): ResultRead {
  const file = path.join(dir, `${requestId}.json`);
  let size: number;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return { ok: false, status: 502, error: "result_invalid" };
    size = stat.size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: true, status: "pending", detail: null };
    return { ok: false, status: 503, error: "inbox_unavailable" };
  }
  if (size > MAX_RESULT_BYTES) return { ok: false, status: 502, error: "result_invalid" };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { ok: false, status: 503, error: "inbox_unavailable" };
  }
  if (text.trim() === "") return { ok: true, status: "pending", detail: null }; // mid-write
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { ok: false, status: 502, error: "result_invalid" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, status: 502, error: "result_invalid" };
  }
  const raw = value as Record<string, unknown>;
  const status = STATUSES.find((s) => s === raw.status);
  if (!status) return { ok: false, status: 502, error: "result_invalid" };
  const detail = typeof raw.detail === "string" ? cleanText(raw.detail).slice(0, MAX_DETAIL) : null;
  return { ok: true, status, detail };
}
