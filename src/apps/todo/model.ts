/** Pure rules of the to-do app: days, weekdays and body validation. No clock: the client sends its own day. */

export const LIMITS = {
  text: 500,
  /** Open items planned for one day. */
  items: 200,
  /** Open items in all. */
  open: 2000,
  /** Repeats that are not deleted, ended ones included. */
  repeats: 200,
  orderIds: 1000,
  bodyBytes: 64 * 1024,
  /** Deleted rows can be restored this long, then they are purged. */
  purgeDays: 30,
} as const;

export const ID = /^[0-9A-Za-z_-]{8,64}$/;

export type Parsed<T> = { ok: true; value: T } | { ok: false; field: string };
const bad = (field: string): { ok: false; field: string } => ({ ok: false, field });
const good = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date `YYYY-MM-DD` from 2000 to 2100. Such strings sort and compare as dates. */
export function isDay(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = DAY.exec(v);
  if (!m) return false;
  const year = Number(m[1]);
  if (year < 2000 || year > 2100) return false;
  const d = new Date(`${v}T00:00:00Z`);
  // An impossible date is either invalid or rolls over to another one.
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** The day before a valid day. */
export function dayBefore(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** ISO weekday of a valid day: 1 = Monday to 7 = Sunday. */
export function isoWeekday(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay() || 7;
}

/** Weekdays as a bit mask (bit 0 = Monday), the stored form. */
export const toMask = (weekdays: readonly number[]) => weekdays.reduce((m, d) => m | (1 << (d - 1)), 0);
export const fromMask = (mask: number) => [1, 2, 3, 4, 5, 6, 7].filter((d) => mask & (1 << (d - 1)));
export const dayBit = (day: string) => 1 << (isoWeekday(day) - 1);

/** One line, trimmed, 1-500 characters; null when it isn't. */
function cleanText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const text = v.replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return text.length >= 1 && text.length <= LIMITS.text ? text : null;
}

function cleanWeekdays(v: unknown): number[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > 7) return null;
  if (!v.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) return null;
  return fromMask(toMask(v as number[]));
}

/** The body as a plain object with only these keys. */
function fields(body: unknown, allowed: readonly string[]): Parsed<Record<string, unknown>> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return bad("body");
  const unknown = Object.keys(body).find((k) => !allowed.includes(k));
  return unknown === undefined ? good(body as Record<string, unknown>) : bad(unknown.slice(0, 40));
}

export interface ItemCreate {
  id: string;
  text: string;
  day: string;
}
export function parseItemCreate(body: unknown): Parsed<ItemCreate> {
  const f = fields(body, ["id", "text", "day"]);
  if (!f.ok) return f;
  const { id, day } = f.value;
  if (typeof id !== "string" || !ID.test(id)) return bad("id");
  const text = cleanText(f.value.text);
  if (text === null) return bad("text");
  if (!isDay(day)) return bad("day");
  return good({ id, text, day });
}

export interface ItemPatch {
  text?: string;
  day?: string;
  /** The day it was ticked on, null to untick. */
  doneDay?: string | null;
}
export function parseItemPatch(body: unknown): Parsed<ItemPatch> {
  const f = fields(body, ["text", "day", "done", "today"]);
  if (!f.ok) return f;
  const b = f.value;
  const patch: ItemPatch = {};
  if (b.today !== undefined && !isDay(b.today)) return bad("today");
  if (b.text !== undefined) {
    const text = cleanText(b.text);
    if (text === null) return bad("text");
    patch.text = text;
  }
  if (b.day !== undefined) {
    if (!isDay(b.day)) return bad("day");
    patch.day = b.day;
  }
  if (b.done !== undefined) {
    if (typeof b.done !== "boolean") return bad("done");
    if (b.done && !isDay(b.today)) return bad("today");
    patch.doneDay = b.done ? (b.today as string) : null;
  }
  return Object.keys(patch).length ? good(patch) : bad("body");
}

export function parseOrder(body: unknown): Parsed<string[]> {
  const f = fields(body, ["ids"]);
  if (!f.ok) return f;
  const { ids } = f.value;
  if (!Array.isArray(ids) || ids.length > LIMITS.orderIds) return bad("ids");
  if (!ids.every((id): id is string => typeof id === "string" && ID.test(id))) return bad("ids");
  return new Set(ids).size === ids.length ? good(ids) : bad("ids");
}

export interface RepeatCreate {
  id: string;
  text: string;
  weekdays: number[];
  startDay: string;
  endDay: string | null;
}
export function parseRepeatCreate(body: unknown): Parsed<RepeatCreate> {
  const f = fields(body, ["id", "text", "weekdays", "startDay", "endDay"]);
  if (!f.ok) return f;
  const { id, startDay } = f.value;
  const endDay = f.value.endDay ?? null;
  if (typeof id !== "string" || !ID.test(id)) return bad("id");
  const text = cleanText(f.value.text);
  if (text === null) return bad("text");
  const weekdays = cleanWeekdays(f.value.weekdays);
  if (weekdays === null) return bad("weekdays");
  if (!isDay(startDay)) return bad("startDay");
  if (endDay !== null && (!isDay(endDay) || endDay < startDay)) return bad("endDay");
  return good({ id, text, weekdays, startDay, endDay });
}

export interface RepeatPatch {
  today: string;
  text?: string;
  weekdays?: number[];
  endDay?: string | null;
}
export function parseRepeatPatch(body: unknown): Parsed<RepeatPatch> {
  const f = fields(body, ["today", "text", "weekdays", "endDay"]);
  if (!f.ok) return f;
  const b = f.value;
  if (!isDay(b.today)) return bad("today");
  const patch: RepeatPatch = { today: b.today };
  if (b.text !== undefined) {
    const text = cleanText(b.text);
    if (text === null) return bad("text");
    patch.text = text;
  }
  if (b.weekdays !== undefined) {
    const weekdays = cleanWeekdays(b.weekdays);
    if (weekdays === null) return bad("weekdays");
    patch.weekdays = weekdays;
  }
  if (b.endDay !== undefined) {
    // Earlier than yesterday would take away days that have already passed.
    if (b.endDay !== null && (!isDay(b.endDay) || b.endDay < dayBefore(b.today))) return bad("endDay");
    patch.endDay = b.endDay;
  }
  return Object.keys(patch).length > 1 ? good(patch) : bad("body");
}

export function parseDone(body: unknown): Parsed<boolean> {
  const f = fields(body, ["done"]);
  if (!f.ok) return f;
  return typeof f.value.done === "boolean" ? good(f.value.done) : bad("done");
}
