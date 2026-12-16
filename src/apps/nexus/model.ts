/**
 * Shapes, limits, ids and validation for the nexus app (docs/api-contract.md "nexus";
 * D:\projects\nexus\docs\protocol.md section 4). Pure: no I/O.
 */
import { randomBytes } from "node:crypto";

export const LIMITS = {
  deviceName: 60,
  turnText: 4000,
  summary: 4000,
  fact: 300,
  factsPerCall: 20,
  factsInContext: 30,
  recentInContext: 12,
  noteText: 4000,
  tags: 10,
  tag: 40,
  taskText: 2000,
  answer: 4000,
  short: 140,
  logEntries: 50,
  logMsg: 300,
  ackIds: 200,
  outboxPage: 50,
  /** Unacked messages kept per device; the oldest beyond this are dropped (logged, counted in health). */
  outboxPerDevice: 500,
  personaText: 2000,
  characterName: 40,
  voice: 40,
  title: 80,
  body: 400,
  detail: 200,
} as const;

export const DEVICE_ID = /^nx-[a-z2-7]{10}$/;
/** Client-made ids (notes, tasks, turns): ULIDs in practice; any short url-safe id is accepted. */
export const CLIENT_ID = /^[0-9A-Za-z_-]{8,64}$/;
export const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
export const MAC = /^[A-Za-z0-9_-]{43}={0,1}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const EMOTIONS = [
  "neutral",
  "happy",
  "excited",
  "worried",
  "sad",
  "thinking",
  "surprised",
  "sleepy",
  "proud",
] as const;
export type Emotion = (typeof EMOTIONS)[number];
export const PRIORITIES = ["low", "normal", "high"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const TASK_STATUSES = ["queued", "running", "waiting", "done", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_KINDS = ["ask", "request"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const OPEN_STATUSES: readonly TaskStatus[] = ["queued", "running", "waiting"];

export interface Character {
  id: string;
  name: string;
  persona: string;
  voice: string;
}
export const DEFAULT_CHARACTER: Character = {
  id: "vela",
  name: "Vela",
  persona:
    "Vela is a calm navigator: steady, warm and brief. She keeps Ve oriented, answers in short clear sentences, " +
    "and lights up with real joy when Ve wins something, big or small.",
  voice: "bf_emma",
};

export interface Prefs {
  /** Notifications below this priority are not sent to devices (still listed on the page). */
  notifyMinPriority: Priority;
  /** Queue hub health changes for devices. */
  healthAlerts: boolean;
  /** Sentences per spoken reply (the gateway passes it to the brain). */
  maxSentences: number;
}
export const DEFAULT_PREFS: Prefs = { notifyMinPriority: "low", healthAlerts: true, maxSentences: 4 };

export class FieldError extends Error {
  constructor(
    readonly field: string,
    readonly status = 400,
    readonly code = "invalid_field",
  ) {
    super(code);
  }
}

export type Body = Record<string, unknown>;

export function asBody(v: unknown): Body {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new FieldError("body");
  return v as Body;
}

/** Printable text, trimmed; control characters other than newline and tab become spaces. */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim();
}

export function text(
  b: Body,
  field: string,
  max: number,
  opts: { required?: boolean; allowEmpty?: boolean } = {},
): string | undefined {
  const v = b[field];
  if (v === undefined || v === null) {
    if (opts.required) throw new FieldError(field);
    return undefined;
  }
  if (typeof v !== "string") throw new FieldError(field);
  const t = cleanText(v);
  if (t.length > max) throw new FieldError(field);
  if (!t.length && !opts.allowEmpty) {
    if (opts.required) throw new FieldError(field);
    return undefined;
  }
  return t;
}

export function oneOf<T extends string>(
  b: Body,
  field: string,
  values: readonly T[],
  required = false,
): T | undefined {
  const v = b[field];
  if (v === undefined || v === null) {
    if (required) throw new FieldError(field);
    return undefined;
  }
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) throw new FieldError(field);
  return v as T;
}

export function id(b: Body, field: string, pattern: RegExp, required = true): string | undefined {
  const v = b[field];
  if (v === undefined || v === null) {
    if (required) throw new FieldError(field);
    return undefined;
  }
  if (typeof v !== "string" || !pattern.test(v)) throw new FieldError(field);
  return v;
}

export function tags(b: Body): string[] {
  const v = b.tags;
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > LIMITS.tags) throw new FieldError("tags");
  const out: string[] = [];
  for (const t of v) {
    if (typeof t !== "string") throw new FieldError("tags");
    const c = cleanText(t).toLowerCase();
    if (!c.length || c.length > LIMITS.tag) throw new FieldError("tags");
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

/** Fact text, normalized for de-duplication (lower case, single spaces, no trailing period). */
export function factKey(fact: string): string {
  return fact
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!\s]+$/, "")
    .trim();
}

export function parseCharacter(b: Body, current: Character): Character {
  const idv = b.id;
  if (idv !== undefined && (typeof idv !== "string" || !SLUG.test(idv))) throw new FieldError("id");
  return {
    id: (idv as string | undefined) ?? current.id,
    name: text(b, "name", LIMITS.characterName) ?? current.name,
    persona: text(b, "persona", LIMITS.personaText) ?? current.persona,
    voice: (() => {
      const v = b.voice;
      if (v === undefined) return current.voice;
      if (typeof v !== "string" || !/^[A-Za-z0-9_.-]{1,40}$/.test(v)) throw new FieldError("voice");
      return v;
    })(),
  };
}

export function parsePrefs(b: Body, current: Prefs): Prefs {
  const known = new Set(["notifyMinPriority", "healthAlerts", "maxSentences"]);
  for (const k of Object.keys(b)) if (!known.has(k)) throw new FieldError(k);
  const next: Prefs = { ...current };
  const p = oneOf(b, "notifyMinPriority", PRIORITIES);
  if (p) next.notifyMinPriority = p;
  if (b.healthAlerts !== undefined) {
    if (typeof b.healthAlerts !== "boolean") throw new FieldError("healthAlerts");
    next.healthAlerts = b.healthAlerts;
  }
  if (b.maxSentences !== undefined) {
    const n = b.maxSentences;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 8) throw new FieldError("maxSentences");
    next.maxSentences = n;
  }
  return next;
}

export const priorityRank = (p: Priority) => PRIORITIES.indexOf(p);

// ---------------------------------------------------------------- ids

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A ULID (48-bit ms time + 80 random bits, Crockford base32): outbox message ids and notify ids. */
export function ulid(nowMs: number = Date.now()): string {
  let t = Math.max(0, Math.floor(nowMs));
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32]! + time;
    t = Math.floor(t / 32);
  }
  const r = randomBytes(16);
  let rand = "";
  for (let i = 0; i < 16; i++) rand += CROCKFORD[r[i]! % 32]!;
  return time + rand;
}

/** `nx-` + 10 lowercase base32 characters (protocol 1.1). */
export function newDeviceId(): string {
  const r = randomBytes(10);
  let s = "";
  for (let i = 0; i < 10; i++) s += BASE32[r[i]! % 32]!;
  return `nx-${s}`;
}

/** The runner's run id: `r_` + exactly 12 of a-z0-9. */
export function newRunId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const r = randomBytes(12);
  let s = "";
  for (let i = 0; i < 12; i++) s += chars[r[i]! % chars.length]!;
  return `r_${s}`;
}

export const RUN_ID = /^r_[a-z0-9]{12}$/;

/** Local calendar day (YYYY-MM-DD) for the daily cap. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Short printable code for logs (device log lines): letters, digits and a few separators only. */
export function logCode(s: string, max = 160): string {
  return s
    .replace(/[^A-Za-z0-9 _.:/=-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
