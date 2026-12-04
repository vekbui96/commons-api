/**
 * Live feedback: shapes, limits and validation. Pure functions only (no I/O).
 * Feedback text is private: it is stored and spooled, never logged or echoed in errors.
 */
import { randomBytes } from "node:crypto";

export const BATCH_ID = /^fbb_[0-9a-f]{16}$/;
export const ITEM_ID = /^fbi_[0-9a-f]{16}$/;
export const newBatchId = () => `fbb_${randomBytes(8).toString("hex")}`;
export const newItemId = () => `fbi_${randomBytes(8).toString("hex")}`;

export const LIMITS = {
  /** Items in one batch. */
  items: 30,
  /** Open drafts at a time. */
  drafts: 20,
  note: 4000,
  areaPart: 120,
  route: 500,
  /** One screenshot, bytes. */
  screenshotBytes: 4 * 1024 * 1024,
  /** Largest width or height accepted, pixels. */
  screenshotSide: 8192,
} as const;

export const VIEWPORTS = ["desktop", "mobile"] as const;
export type Viewport = (typeof VIEWPORTS)[number];
export type BatchStatus = "draft" | "submitted";

/** The app the feedback is about: a Commons app id (kebab-case), plus an optional free-text part. */
export interface Area {
  app: string;
  part: string | null;
}
export interface ItemFields {
  note: string;
  area: Area;
  route: string;
  viewport: Viewport;
}
export interface ScreenshotMeta {
  bytes: number;
  width: number;
  height: number;
  sha256: string;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string; field?: string };

const APP_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Drops control characters (keeps tab and newline; CR/CRLF become LF) and bidi overrides. */
export function cleanText(text: string): string {
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x09 || c === 0x0a) out += ch;
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) continue;
    else if (c === 0x200e || c === 0x200f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069))
      continue;
    else out += ch;
  }
  return out;
}

const bad = (field: string, error = "invalid_field"): Parsed<never> => ({ ok: false, error, field });

function parseNote(v: unknown): Parsed<string> {
  if (typeof v !== "string") return bad("note");
  const note = cleanText(v).trim();
  if (!note) return bad("note", "required");
  if (note.length > LIMITS.note) return bad("note", "too_long");
  return { ok: true, value: note };
}

function parseArea(v: unknown): Parsed<Area> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad("area");
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "app" && k !== "part")) return bad("area");
  if (typeof o.app !== "string" || o.app.length > 64 || !APP_ID.test(o.app)) return bad("area.app");
  let part: string | null = null;
  if (o.part !== undefined && o.part !== null) {
    if (typeof o.part !== "string") return bad("area.part");
    const p = cleanText(o.part).replace(/\s+/g, " ").trim();
    if (p.length > LIMITS.areaPart) return bad("area.part", "too_long");
    part = p || null;
  }
  return { ok: true, value: { app: o.app, part } };
}

function parseRoute(v: unknown): Parsed<string> {
  if (typeof v !== "string") return bad("route");
  const r = v.trim();
  if (!r || r.length > LIMITS.route) return bad("route");
  // A page route or hash, printable ASCII only, no whitespace (e.g. "#/apps/server-map").
  if (!/^[\x21-\x7e]+$/.test(r)) return bad("route");
  return { ok: true, value: r };
}

function parseViewport(v: unknown): Parsed<Viewport> {
  return typeof v === "string" && (VIEWPORTS as readonly string[]).includes(v)
    ? { ok: true, value: v as Viewport }
    : bad("viewport");
}

const FIELDS = ["note", "area", "route", "viewport"] as const;

function asObject(body: unknown): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  if (Object.keys(o).some((k) => !(FIELDS as readonly string[]).includes(k))) return null;
  return o;
}

/** A new item: every field required. */
export function parseItemCreate(body: unknown): Parsed<ItemFields> {
  const o = asObject(body);
  if (!o) return { ok: false, error: "invalid_body" };
  const note = parseNote(o.note);
  if (!note.ok) return note;
  const area = parseArea(o.area);
  if (!area.ok) return area;
  const route = parseRoute(o.route);
  if (!route.ok) return route;
  const viewport = parseViewport(o.viewport);
  if (!viewport.ok) return viewport;
  return {
    ok: true,
    value: { note: note.value, area: area.value, route: route.value, viewport: viewport.value },
  };
}

/** An item update: any subset of the fields, at least one. */
export function parseItemPatch(body: unknown): Parsed<Partial<ItemFields>> {
  const o = asObject(body);
  if (!o || Object.keys(o).length === 0) return { ok: false, error: "invalid_body" };
  const out: Partial<ItemFields> = {};
  if (o.note !== undefined) {
    const p = parseNote(o.note);
    if (!p.ok) return p;
    out.note = p.value;
  }
  if (o.area !== undefined) {
    const p = parseArea(o.area);
    if (!p.ok) return p;
    out.area = p.value;
  }
  if (o.route !== undefined) {
    const p = parseRoute(o.route);
    if (!p.ok) return p;
    out.route = p.value;
  }
  if (o.viewport !== undefined) {
    const p = parseViewport(o.viewport);
    if (!p.ok) return p;
    out.viewport = p.value;
  }
  return { ok: true, value: out };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Checks a PNG's signature, IHDR header and IEND trailer; returns its size. */
export function inspectPng(buf: Buffer): Parsed<{ width: number; height: number }> {
  if (buf.length < 8 + 25 + 12) return { ok: false, error: "not_png" };
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return { ok: false, error: "not_png" };
  if (buf.readUInt32BE(8) !== 13 || buf.toString("latin1", 12, 16) !== "IHDR")
    return { ok: false, error: "not_png" };
  if (buf.toString("latin1", buf.length - 8, buf.length - 4) !== "IEND")
    return { ok: false, error: "not_png" };
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width < 1 || height < 1 || width > LIMITS.screenshotSide || height > LIMITS.screenshotSide)
    return { ok: false, error: "bad_dimensions" };
  return { ok: true, value: { width, height } };
}

/** States the loop may record for a submitted batch (status file, see spool.ts). */
export const LOOP_STATES = ["picked-up", "planned", "done", "rejected"] as const;
export type LoopState = (typeof LOOP_STATES)[number];
/** What the inbox shows for a submitted batch. */
export type InboxState = "submitted" | LoopState;
