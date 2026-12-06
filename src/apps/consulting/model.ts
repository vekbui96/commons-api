/**
 * Consulting: field rules, ids and dates. Pure functions; no database, no request objects.
 * Contract: docs/api-contract.md, "consulting".
 */
import { randomBytes } from "node:crypto";

export const STAGES = ["lead", "talking", "proposal_sent", "active", "done", "lost"] as const;
export type Stage = (typeof STAGES)[number];
export const OPEN_STAGES: readonly Stage[] = ["lead", "talking", "proposal_sent", "active"];
export const LOST_REASONS = ["price", "timing", "no_reply", "not_a_fit", "other"] as const;
export type LostReason = (typeof LOST_REASONS)[number];
export const NOTE_KINDS = ["call", "email", "meeting", "decision", "note"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const BILLING = ["hourly", "fixed"] as const;
export type Billing = (typeof BILLING)[number];

export const MAX_CENTS = 100_000_000_000;
export const LIMITS = {
  name: 200,
  short: 200,
  contact: 2000,
  nextStep: 300,
  note: 2000,
  body: 10000,
  number: 60,
};

export const PREFIX = {
  client: "cl_",
  deal: "dl_",
  note: "nt_",
  engagement: "en_",
  time: "te_",
  invoice: "iv_",
} as const;
export type Kind = keyof typeof PREFIX;

export function newId(kind: Kind): string {
  return PREFIX[kind] + randomBytes(8).toString("hex");
}

export function validId(kind: Kind, value: unknown): value is string {
  return typeof value === "string" && new RegExp(`^${PREFIX[kind]}[0-9a-f]{16}$`).test(value);
}

export function isOpen(stage: Stage): boolean {
  return OPEN_STAGES.includes(stage);
}

/** A 400 invalid_field (or another code/status) naming the field. */
export class FieldError extends Error {
  constructor(
    readonly field: string,
    readonly code = "invalid_field",
    readonly status = 400,
  ) {
    super(code);
  }
}

export type Body = Record<string, unknown>;

export function asBody(value: unknown): Body {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new FieldError("body");
  return value as Body;
}

export function has(body: Body, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
}

interface Opt {
  required?: boolean;
}

/** Trimmed text. Absent: undefined. null or empty: null (required: error). */
export function text(body: Body, key: string, max: number, opt: Opt = {}): string | null | undefined {
  if (!has(body, key)) {
    if (opt.required) throw new FieldError(key);
    return undefined;
  }
  const v = body[key];
  if (v === null) {
    if (opt.required) throw new FieldError(key);
    return null;
  }
  if (typeof v !== "string") throw new FieldError(key);
  const t = v.trim();
  if (!t) {
    if (opt.required) throw new FieldError(key);
    return null;
  }
  if (t.length > max) throw new FieldError(key);
  return t;
}

export function cents(body: Body, key: string, opt: Opt = {}): number | null | undefined {
  if (!has(body, key)) {
    if (opt.required) throw new FieldError(key);
    return undefined;
  }
  const v = body[key];
  if (v === null) {
    if (opt.required) throw new FieldError(key);
    return null;
  }
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > MAX_CENTS) throw new FieldError(key);
  return v;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = DATE.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

export function date(body: Body, key: string, opt: Opt = {}): string | null | undefined {
  if (!has(body, key)) {
    if (opt.required) throw new FieldError(key);
    return undefined;
  }
  const v = body[key];
  if (v === null) {
    if (opt.required) throw new FieldError(key);
    return null;
  }
  if (!isDate(v)) throw new FieldError(key);
  return v;
}

export function oneOf<T extends string>(
  body: Body,
  key: string,
  values: readonly T[],
  opt: Opt = {},
): T | null | undefined {
  if (!has(body, key)) {
    if (opt.required) throw new FieldError(key);
    return undefined;
  }
  const v = body[key];
  if (v === null) {
    if (opt.required) throw new FieldError(key);
    return null;
  }
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) throw new FieldError(key);
  return v as T;
}

export function minutes(body: Body, key: string, opt: Opt = {}): number | undefined {
  if (!has(body, key)) {
    if (opt.required) throw new FieldError(key);
    return undefined;
  }
  const v = body[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1440) throw new FieldError(key);
  return v;
}

/** An instant: an ISO date-time or a YYYY-MM-DD (midnight UTC). Returned as ISO UTC. */
export function instant(body: Body, key: string): string | undefined {
  if (!has(body, key)) return undefined;
  const v = body[key];
  if (typeof v !== "string" || v.length > 40) throw new FieldError(key);
  if (isDate(v)) return `${v}T00:00:00.000Z`;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(v)) throw new FieldError(key);
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new FieldError(key);
  return new Date(t).toISOString();
}

/** An id field in a body (clientId, dealId, ...): must be well-formed, else invalid_field. */
export function idField(body: Body, key: string, kind: Kind, opt: Opt = {}): string | null | undefined {
  if (!has(body, key)) {
    if (opt.required) throw new FieldError(key);
    return undefined;
  }
  const v = body[key];
  if (v === null) {
    if (opt.required) throw new FieldError(key);
    return null;
  }
  if (!validId(kind, v)) throw new FieldError(key);
  return v;
}

/** The server's local calendar date. */
export function localDate(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function utcOf(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function dayOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Monday..Sunday of the ISO week holding `day`. */
export function weekOf(day: string): { from: string; to: string } {
  const d = utcOf(day);
  const offset = (d.getUTCDay() + 6) % 7; // Monday = 0
  const from = new Date(d.getTime() - offset * 86_400_000);
  const to = new Date(from.getTime() + 6 * 86_400_000);
  return { from: dayOf(from), to: dayOf(to) };
}

/** First..last day of the month holding `day`. */
export function monthOf(day: string): { from: string; to: string } {
  const d = utcOf(day);
  const from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  return { from: dayOf(from), to: dayOf(to) };
}
