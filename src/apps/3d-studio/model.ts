/**
 * Shapes, ids, limits and the validators for request bodies and AI answers (contract:
 * docs/api-contract.md, "3d-studio"). Pure functions, no I/O.
 */
import { randomBytes } from "node:crypto";
import type { ParamValue } from "./scad";

export const LIMITS = {
  projects: 200,
  uploads: 3,
  uploadBytes: 3 * 1024 * 1024,
  uploadSide: 8192,
  description: 4000,
  name: 120,
  note: 2000,
  scriptChars: 100_000,
  params: 60,
  versions: 100,
  presets: 30,
  presetName: 80,
  fixRounds: 2,
} as const;

export const PROJECT_ID = /^stp_[0-9a-f]{16}$/;
export const VERSION_ID = /^stv_[0-9a-f]{16}$/;
export const UPLOAD_ID = /^stu_[0-9a-f]{16}$/;
export const PRESET_ID = /^sts_[0-9a-f]{16}$/;
export const RENDER_ID = /^str_[0-9a-f]{16}$/;
const hex = () => randomBytes(8).toString("hex");
export const newProjectId = () => `stp_${hex()}`;
export const newVersionId = () => `stv_${hex()}`;
export const newUploadId = () => `stu_${hex()}`;
export const newPresetId = () => `sts_${hex()}`;
export const newRenderId = () => `str_${hex()}`;
/** The runner's run ids: r_ + 12 of a-z0-9 (runner/lib.ps1 $script:RunIdPattern). */
export const newRunId = () => {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  const b = randomBytes(12);
  let s = "r_";
  for (const x of b) s += abc[x % abc.length];
  return s;
};

export const STATES = [
  "draft",
  "reading",
  "spec_ready",
  "modelling",
  "rendering",
  "reviewing",
  "ready",
  "failed",
] as const;
export type ProjectState = (typeof STATES)[number];
export const BUSY_STATES: readonly ProjectState[] = ["reading", "modelling", "rendering", "reviewing"];

export type StepKind = "spec" | "cad" | "render" | "review";
export type WaitReason =
  | "daily_cap"
  | "budget_hold"
  | "runner_busy"
  | "runner_unavailable"
  | "runner_not_installed"
  | "renderer_not_installed";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string; field?: string; max?: number };
const bad = (error: string, field?: string, max?: number): Parsed<never> => ({
  ok: false,
  error,
  ...(field ? { field } : {}),
  ...(max ? { max } : {}),
});

/** Removes control characters (keeps tab and newline) and trims. */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
}

function textField(o: Record<string, unknown>, key: string, max: number, required: boolean): Parsed<string> {
  const v = o[key];
  if (v === undefined) return required ? bad("missing_field", key) : { ok: true, value: "" };
  if (typeof v !== "string") return bad("invalid_field", key);
  const t = cleanText(v);
  if (required && !t) return bad("missing_field", key);
  if (t.length > max) return bad("too_long", key, max);
  return { ok: true, value: t };
}

const asObject = (body: unknown): Record<string, unknown> | null =>
  typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;

export function parseProjectCreate(body: unknown): Parsed<{ name: string; description: string }> {
  const o = asObject(body);
  if (!o) return bad("invalid_body");
  const name = textField(o, "name", LIMITS.name, true);
  if (!name.ok) return name;
  const description = textField(o, "description", LIMITS.description, false);
  if (!description.ok) return description;
  return { ok: true, value: { name: name.value.replace(/\s+/g, " "), description: description.value } };
}

export function parseProjectPatch(body: unknown): Parsed<{ name?: string; description?: string }> {
  const o = asObject(body);
  if (!o) return bad("invalid_body");
  const out: { name?: string; description?: string } = {};
  if (o.name !== undefined) {
    const name = textField(o, "name", LIMITS.name, true);
    if (!name.ok) return name;
    out.name = name.value.replace(/\s+/g, " ");
  }
  if (o.description !== undefined) {
    const d = textField(o, "description", LIMITS.description, false);
    if (!d.ok) return d;
    out.description = d.value;
  }
  if (Object.keys(out).length === 0) return bad("missing_field", "name");
  return { ok: true, value: out };
}

// ---------------------------------------------------------------------------------- spec

export const UNITS = ["mm", "cm", "in", "deg", "count"] as const;
export type Unit = (typeof UNITS)[number];
export const SOURCES = ["from-sketch", "estimated", "missing", "from-user"] as const;
export type Source = (typeof SOURCES)[number];

export interface Measurement {
  id: string;
  label: string;
  value: number | null;
  unit: Unit;
  source: Source;
  part: string | null;
  notes: string;
}
export interface NamedNote {
  name: string;
  notes: string;
}
export interface Spec {
  summary: string;
  parts: NamedNote[];
  features: NamedNote[];
  measurements: Measurement[];
  questions: string[];
  confirmed: boolean;
  source: "ai" | "user";
  updatedAt: string;
}

const SPEC_MAX = {
  summary: 1000,
  parts: 30,
  features: 50,
  measurements: 60,
  questions: 10,
  name: 120,
  notes: 500,
};

function str(v: unknown, max: number): string | null {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") return null;
  const t = cleanText(v).replace(/\s+/g, " ");
  return t.slice(0, max);
}

function namedList(v: unknown, max: number, field: string, strict: boolean): Parsed<NamedNote[]> {
  if (v === undefined || v === null) return { ok: true, value: [] };
  if (!Array.isArray(v)) return bad("invalid_field", field);
  if (strict && v.length > max) return bad("too_many", field, max);
  const out: NamedNote[] = [];
  for (const item of v.slice(0, max)) {
    const o = asObject(item);
    const name = o ? str(o.name, SPEC_MAX.name) : null;
    const notes = o ? str(o.notes, SPEC_MAX.notes) : null;
    if (name === null || notes === null) {
      if (strict) return bad("invalid_field", field);
      continue;
    }
    if (!name) {
      if (strict) return bad("missing_field", `${field}.name`);
      continue;
    }
    out.push({ name, notes });
  }
  return { ok: true, value: out };
}

/**
 * A checklist from Ve (strict: refuses what does not fit) or from the model (lenient: drops what
 * does not fit and clips text). Keeps ids from `previous` by position-free id match; new rows get
 * the next free m<n>. Normalizes source/value: null value is `missing`; a value on a `missing`
 * row becomes `from-user` (strict) or `estimated` (model).
 */
export function parseSpec(
  input: unknown,
  opts: { strict: boolean; source: "ai" | "user"; now: string; previous?: Spec | null },
): Parsed<Spec> {
  const o = asObject(input);
  if (!o) return bad("invalid_field", "spec");
  const summary = str(o.summary, SPEC_MAX.summary);
  if (summary === null) return bad("invalid_field", "spec.summary");
  const parts = namedList(o.parts, SPEC_MAX.parts, "parts", opts.strict);
  if (!parts.ok) return parts;
  const features = namedList(o.features, SPEC_MAX.features, "features", opts.strict);
  if (!features.ok) return features;
  const rawM = o.measurements ?? [];
  if (!Array.isArray(rawM)) return bad("invalid_field", "measurements");
  if (opts.strict && rawM.length > SPEC_MAX.measurements)
    return bad("too_many", "measurements", SPEC_MAX.measurements);
  const used = new Set<string>();
  const measurements: Measurement[] = [];
  const pending: { m: Omit<Measurement, "id">; id: string | null }[] = [];
  for (const item of rawM.slice(0, SPEC_MAX.measurements)) {
    const m = asObject(item);
    const label = m ? str(m.label, SPEC_MAX.name) : null;
    const notes = m ? str(m.notes, 300) : null;
    const partRaw = m ? m.part : null;
    const part = partRaw === null || partRaw === undefined ? "" : str(partRaw, SPEC_MAX.name);
    if (!m || label === null || notes === null || part === null) {
      if (opts.strict) return bad("invalid_field", "measurements");
      continue;
    }
    if (!label) {
      if (opts.strict) return bad("missing_field", "measurements.label");
      continue;
    }
    let value: number | null = null;
    if (m.value !== null && m.value !== undefined) {
      if (typeof m.value !== "number" || !Number.isFinite(m.value) || Math.abs(m.value) > 1e6) {
        if (opts.strict) return bad("invalid_field", "measurements.value");
      } else value = Math.round(m.value * 1e6) / 1e6;
    }
    let unit = m.unit as Unit;
    if (!(UNITS as readonly string[]).includes(String(unit))) {
      if (opts.strict) return bad("invalid_field", "measurements.unit");
      unit = "mm";
    }
    let source = m.source as Source;
    const allowed: readonly string[] = opts.strict ? SOURCES : ["from-sketch", "estimated", "missing"];
    if (!allowed.includes(String(source))) {
      if (opts.strict) return bad("invalid_field", "measurements.source");
      source = value === null ? "missing" : "estimated";
    }
    if (value === null) source = "missing";
    else if (source === "missing") source = opts.strict ? "from-user" : "estimated";
    const id = typeof m.id === "string" && /^m[1-9][0-9]{0,3}$/.test(m.id) && !used.has(m.id) ? m.id : null;
    if (id) used.add(id);
    pending.push({ m: { label, value, unit, source, part: part || null, notes }, id });
  }
  let next = 1;
  for (const p of pending) {
    let id = p.id;
    if (!id) {
      while (used.has(`m${next}`)) next++;
      id = `m${next}`;
      used.add(id);
    }
    measurements.push({ id, ...p.m });
  }
  const rawQ = o.questions ?? [];
  if (!Array.isArray(rawQ)) return bad("invalid_field", "questions");
  const questions = rawQ
    .map((q) => (typeof q === "string" ? str(q, 300) : null))
    .filter((q): q is string => !!q)
    .slice(0, SPEC_MAX.questions);
  return {
    ok: true,
    value: {
      summary,
      parts: parts.value,
      features: features.value,
      measurements,
      questions,
      confirmed: false,
      source: opts.previous?.source === "ai" || opts.source === "ai" ? "ai" : "user",
      updatedAt: opts.now,
    },
  };
}

/** What POST /generate needs: every measurement has a value, and something to model. */
export function specComplete(spec: Spec): Parsed<Spec> {
  const missing = spec.measurements.find((m) => m.value === null);
  if (missing) return bad("spec_incomplete", `measurements.${missing.id}`);
  if (spec.parts.length === 0 && spec.measurements.length === 0 && !spec.summary)
    return bad("spec_incomplete", "parts");
  return { ok: true, value: spec };
}

/** The checklist as the modeller sees it (no ids or timestamps it does not need). */
export function specForModel(spec: Spec): string {
  return JSON.stringify({
    summary: spec.summary,
    parts: spec.parts,
    features: spec.features,
    measurements: spec.measurements.map((m) => ({
      label: m.label,
      value: m.value,
      unit: m.unit,
      source: m.source,
      part: m.part,
      notes: m.notes,
    })),
  });
}

// ---------------------------------------------------------------------------------- AI answers

export interface CadOutput {
  script: string;
  notes: string;
}
export function parseCadOutput(output: unknown): CadOutput | null {
  const o = asObject(output);
  if (!o || typeof o.script !== "string") return null;
  let script = o.script.replace(/\r\n/g, "\n");
  // Models sometimes wrap code in a Markdown fence despite the schema.
  const fence = /^\s*```[a-zA-Z]*\n([\s\S]*?)\n```\s*$/.exec(script);
  if (fence) script = fence[1]!;
  if (!script.trim() || script.length > LIMITS.scriptChars) return null;
  const notes = typeof o.notes === "string" ? cleanText(o.notes).slice(0, LIMITS.note) : "";
  return { script, notes };
}

export interface Fix {
  issue: string;
  fix: string;
}
export interface ReviewOutput {
  verdict: "pass" | "fix";
  fixes: Fix[];
  notes: string;
}
export function parseReviewOutput(output: unknown): ReviewOutput | null {
  const o = asObject(output);
  if (!o || (o.verdict !== "pass" && o.verdict !== "fix")) return null;
  const fixes: Fix[] = [];
  if (Array.isArray(o.fixes))
    for (const f of o.fixes.slice(0, 10)) {
      const x = asObject(f);
      const issue = x ? str(x.issue, 300) : null;
      const fix = x ? str(x.fix, 500) : null;
      if (issue && fix) fixes.push({ issue, fix });
    }
  const notes = typeof o.notes === "string" ? cleanText(o.notes).slice(0, LIMITS.note) : "";
  // "fix" with nothing to fix is a pass.
  return { verdict: o.verdict === "fix" && fixes.length > 0 ? "fix" : "pass", fixes, notes };
}

export function fixesText(fixes: Fix[]): string {
  return fixes.map((f, i) => `${i + 1}. ${f.issue} -> ${f.fix}`).join("\n");
}

// ---------------------------------------------------------------------------------- misc

export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s || "model";
}

export function parsePresetBody(body: unknown): Parsed<{ name: string; values: unknown }> {
  const o = asObject(body);
  if (!o) return bad("invalid_body");
  const name = textField(o, "name", LIMITS.presetName, true);
  if (!name.ok) return name;
  return { ok: true, value: { name: name.value.replace(/\s+/g, " "), values: o.values ?? {} } };
}

export type Values = Record<string, ParamValue>;
