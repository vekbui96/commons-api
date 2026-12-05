/**
 * OpenSCAD scripts, read without running them:
 * - `guardScript`: refuses anything that could touch a file (include/use/import/surface, the
 *   dxf_* and import_* built-ins, any `file =` argument) before a script is stored or rendered;
 * - `parseParams`: the Customizer view of a script (top-level literal assignments with their
 *   range comments, labels and groups);
 * - `checkValues` / `toDefines`: slider values validated against those params and turned into
 *   `-D name=value` pairs that cannot carry anything but a literal.
 * The renderer (renderer/render-job.ps1) repeats the guard and the -D checks on its side.
 */

export const SCRIPT_MAX_CHARS = 100_000;
export const MAX_PARAMS = 60;

type Tok =
  | { kind: "ident"; text: string; line: number }
  | { kind: "number"; text: string; line: number }
  | { kind: "string"; text: string; value: string; line: number }
  | { kind: "punct"; text: string; line: number }
  | { kind: "line-comment"; text: string; line: number }
  | { kind: "block-comment"; text: string; line: number };

export class ScadLexError extends Error {
  constructor(readonly code: "unterminated_string" | "unterminated_comment" | "bad_character") {
    super(code);
  }
}

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;

/** Splits a script into tokens (comments and strings kept, whitespace dropped). */
export function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      let j = i + 2;
      while (j < n && src[j] !== "\n") j++;
      out.push({ kind: "line-comment", text: src.slice(i + 2, j), line });
      i = j;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new ScadLexError("unterminated_comment");
      const text = src.slice(i, end + 2);
      out.push({ kind: "block-comment", text, line });
      for (const ch of text) if (ch === "\n") line++;
      i = end + 2;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let value = "";
      for (;;) {
        if (j >= n) throw new ScadLexError("unterminated_string");
        const ch = src[j]!;
        if (ch === "\\") {
          value += src[j + 1] ?? "";
          j += 2;
          continue;
        }
        if (ch === '"') break;
        if (ch === "\n") line++;
        value += ch;
        j++;
      }
      out.push({ kind: "string", text: src.slice(i, j + 1), value, line });
      i = j + 1;
      continue;
    }
    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < n && IDENT_PART.test(src[j]!)) j++;
      out.push({ kind: "ident", text: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (/[0-9.]/.test(c) && (c !== "." || /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(src.slice(i, i + 64));
      const text = m ? m[0] : c;
      out.push({ kind: "number", text, line });
      i += text.length;
      continue;
    }
    const code = c.charCodeAt(0);
    if (code < 32 || code > 126) throw new ScadLexError("bad_character");
    // Two-character operators matter only for "==" (so `file == x` is not a `file =` argument).
    const two = src.slice(i, i + 2);
    if (["==", "!=", "<=", ">=", "&&", "||"].includes(two)) {
      out.push({ kind: "punct", text: two, line });
      i += 2;
      continue;
    }
    out.push({ kind: "punct", text: c, line });
    i++;
  }
  return out;
}

const FORBIDDEN = new Set(["include", "use", "import", "surface"]);
const FORBIDDEN_PREFIX = ["import_", "dxf_"];

export type GuardResult =
  | { ok: true }
  | { ok: false; error: "script_forbidden"; statement: string }
  | { ok: false; error: "script_too_long" | "script_empty" | "script_invalid"; statement?: undefined };

/**
 * Refuses a script that could read or write a file. Checks identifiers outside comments and
 * strings, so a comment that says "include" is fine and `include <x>` in any spacing is not.
 */
export function guardScript(script: string): GuardResult {
  if (script.length > SCRIPT_MAX_CHARS) return { ok: false, error: "script_too_long" };
  if (script.trim().length === 0) return { ok: false, error: "script_empty" };
  let toks: Tok[];
  try {
    toks = tokenize(script);
  } catch {
    return { ok: false, error: "script_invalid" };
  }
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.kind !== "ident") continue;
    const id = t.text;
    if (FORBIDDEN.has(id) || FORBIDDEN_PREFIX.some((p) => id.startsWith(p)))
      return { ok: false, error: "script_forbidden", statement: id };
    const next = toks[k + 1];
    if (id === "file" && next?.kind === "punct" && next.text === "=")
      return { ok: false, error: "script_forbidden", statement: "file=" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------- params

export type ParamType = "number" | "boolean" | "string" | "choice";
export type ParamValue = number | boolean | string;
export interface ParamOption {
  value: number | string;
  label: string;
}
export interface Param {
  name: string;
  type: ParamType;
  default: ParamValue;
  min: number | null;
  max: number | null;
  step: number | null;
  unit: string | null;
  label: string | null;
  group: string | null;
  options: ParamOption[] | null;
}

const UNITS: Record<string, string> = { mm: "mm", cm: "cm", in: "in", inch: "in", deg: "deg", "°": "deg" };
const NUM = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

function unitOf(text: string | null): string | null {
  if (!text) return null;
  const t = text.trim().toLowerCase();
  if (UNITS[t]) return UNITS[t]!;
  const m = /\((mm|cm|in|inch|deg|°)\)/.exec(t);
  return m ? UNITS[m[1]!]! : null;
}

interface RangeSpec {
  min: number | null;
  max: number | null;
  step: number | null;
  options: ParamOption[] | null;
  unit: string | null;
}

/** The Customizer comment after an assignment: `[min:max]`, `[min:step:max]`, `[max]`, `[a, b]`, `[v:Label, …]`, then an optional unit. */
export function parseRangeComment(comment: string): RangeSpec | null {
  const m = /^\s*\[([^\]]*)\]\s*(.*)$/.exec(comment);
  if (!m) return null;
  const body = m[1]!.trim();
  const unit = unitOf(m[2] ?? "");
  const empty: RangeSpec = { min: null, max: null, step: null, options: null, unit };
  if (!body) return empty;
  if (!body.includes(",")) {
    const parts = body.split(":").map((s) => s.trim());
    if (parts.every((p) => NUM.test(p))) {
      const nums = parts.map(Number);
      if (nums.length === 1) return { ...empty, min: 0, max: nums[0]! };
      if (nums.length === 2) return { ...empty, min: nums[0]!, max: nums[1]! };
      if (nums.length === 3) return { ...empty, min: nums[0]!, step: nums[1]!, max: nums[2]! };
    }
  }
  // A list: options, each `value` or `value:Label`.
  const options: ParamOption[] = [];
  for (const raw of body.split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const colon = item.indexOf(":");
    const v = (colon >= 0 ? item.slice(0, colon) : item).trim();
    const label = (colon >= 0 ? item.slice(colon + 1) : item).trim();
    if (!v) continue;
    options.push({ value: NUM.test(v) ? Number(v) : v, label: label || v });
  }
  if (options.length === 0 || options.length > 50) return empty;
  return { ...empty, options };
}

function literalAt(toks: Tok[], k: number): { value: ParamValue; next: number } | null {
  const t = toks[k];
  if (!t) return null;
  if (t.kind === "number" && NUM.test(t.text)) return { value: Number(t.text), next: k + 1 };
  if (t.kind === "punct" && t.text === "-") {
    const u = toks[k + 1];
    if (u?.kind === "number" && NUM.test(u.text)) return { value: -Number(u.text), next: k + 2 };
    return null;
  }
  if (t.kind === "ident" && (t.text === "true" || t.text === "false"))
    return { value: t.text === "true", next: k + 1 };
  if (t.kind === "string") return { value: t.value, next: k + 1 };
  return null;
}

const GROUP = /^\/\*\s*\[([^\]]{1,60})\]\s*\*\/$/;

/**
 * Parameters as the OpenSCAD Customizer sees them: top-level `name = <literal>;` before the first
 * module or function, not `$`-variables, not in a `/* [Hidden] *\/` group. A script that does not
 * tokenize has none.
 */
export function parseParams(script: string): Param[] {
  let toks: Tok[];
  try {
    toks = tokenize(script);
  } catch {
    return [];
  }
  const params: Param[] = [];
  const seen = new Set<string>();
  let depth = 0;
  let group: string | null = null;
  let hidden = false;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.kind === "punct") {
      if ("{([".includes(t.text)) depth++;
      else if ("})]".includes(t.text)) depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (t.kind === "block-comment") {
      const g = GROUP.exec(t.text.trim());
      if (g) {
        const name = g[1]!.trim();
        hidden = name.toLowerCase() === "hidden";
        group = hidden || name.toLowerCase() === "global" ? null : name;
      }
      continue;
    }
    if (t.kind !== "ident") continue;
    if (t.text === "module" || t.text === "function") break;
    const eq = toks[k + 1];
    if (!eq || eq.kind !== "punct" || eq.text !== "=") continue;
    const lit = literalAt(toks, k + 2);
    const semi = lit ? toks[lit.next] : undefined;
    if (!lit || !semi || semi.kind !== "punct" || semi.text !== ";") continue;
    const name = t.text;
    k = lit.next;
    if (name.startsWith("$") || hidden || seen.has(name)) continue;
    // Customizer comment: a line comment on the same line, right after the semicolon.
    const after = toks[lit.next + 1];
    const range = after && after.kind === "line-comment" && after.line === semi.line ? after.text : null;
    // Label: a line comment alone on the line right above.
    params.push(buildParam(name, lit.value, range, labelAbove(toks, t), group));
    seen.add(name);
    if (params.length >= MAX_PARAMS) break;
  }
  return params;
}

function labelAbove(toks: Tok[], ident: Tok): string | null {
  const idx = toks.indexOf(ident);
  const prev = idx > 0 ? toks[idx - 1] : undefined;
  if (!prev || prev.kind !== "line-comment" || prev.line !== ident.line - 1) return null;
  // Not the trailing comment of the statement above (that one shares its line with a token).
  const prev2 = idx > 1 ? toks[idx - 2] : undefined;
  if (prev2 && prev2.line === prev.line) return null;
  const text = prev.text.trim();
  if (!text || text.startsWith("[")) return null;
  return text.slice(0, 120);
}

function buildParam(
  name: string,
  value: ParamValue,
  rangeText: string | null,
  label: string | null,
  group: string | null,
): Param {
  const r = rangeText ? parseRangeComment(rangeText) : null;
  const unit = r?.unit ?? unitOf(label);
  const base = { name, default: value, unit, label, group };
  if (typeof value === "boolean")
    return { ...base, type: "boolean", min: null, max: null, step: null, options: null };
  if (r?.options) {
    const opts = r.options.filter((o) => typeof o.value === typeof value);
    if (opts.length > 0 && opts.some((o) => o.value === value))
      return { ...base, type: "choice", min: null, max: null, step: null, options: opts };
  }
  if (typeof value === "string")
    return { ...base, type: "string", min: null, max: null, step: null, options: null };
  let min = r?.min ?? null;
  let max = r?.max ?? null;
  const step = r?.step != null && r.step > 0 ? r.step : null;
  if (min !== null && max !== null && min > max) [min, max] = [max, min];
  // A default outside its own range widens the range rather than making the default invalid.
  if (min !== null && value < min) min = value;
  if (max !== null && value > max) max = value;
  return { ...base, type: "number", min, max, step, options: null };
}

// ---------------------------------------------------------------------------------- values

// eslint-disable-next-line no-control-regex -- refusing control characters is the point
export const STRING_VALUE = /^[^"\\\u0000-\u001f\u007f]{0,200}$/;
export const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const NUM_LIMIT = 1e6;

export type ValuesCheck =
  | { ok: true; values: Record<string, ParamValue> }
  | { ok: false; error: "unknown_param" | "invalid_value" | "invalid_field"; field: string };

/**
 * Checks slider values against a version's params (type, then range or options) and fills the
 * rest with defaults. Returns every param's value, in param order.
 */
export function checkValues(params: Param[], input: unknown): ValuesCheck {
  if (input === undefined || input === null) input = {};
  if (typeof input !== "object" || Array.isArray(input))
    return { ok: false, error: "invalid_field", field: "values" };
  const given = input as Record<string, unknown>;
  const byName = new Map(params.map((p) => [p.name, p]));
  for (const key of Object.keys(given))
    if (!byName.has(key)) return { ok: false, error: "unknown_param", field: key };
  const values: Record<string, ParamValue> = {};
  for (const p of params) {
    const v = Object.prototype.hasOwnProperty.call(given, p.name) ? given[p.name] : p.default;
    if (!valueFits(p, v)) return { ok: false, error: "invalid_value", field: p.name };
    values[p.name] = v as ParamValue;
  }
  return { ok: true, values };
}

function valueFits(p: Param, v: unknown): boolean {
  switch (p.type) {
    case "boolean":
      return typeof v === "boolean";
    case "string":
      return typeof v === "string" && STRING_VALUE.test(v);
    case "choice":
      return (typeof v === "number" || typeof v === "string") && (p.options ?? []).some((o) => o.value === v);
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > NUM_LIMIT) return false;
      if (p.min !== null && v < p.min - 1e-9) return false;
      if (p.max !== null && v > p.max + 1e-9) return false;
      return true;
  }
}

/** One value as an OpenSCAD literal for `-D`. Only finite numbers, booleans and quote-free strings. */
export function scadLiteral(v: ParamValue): string {
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("not a finite number");
    return String(v);
  }
  if (!STRING_VALUE.test(v)) throw new Error("string not allowed");
  return `"${v}"`;
}

/** `-D` pairs for values that differ from the defaults (the script supplies the rest). */
export function toDefines(
  params: Param[],
  values: Record<string, ParamValue>,
): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const p of params) {
    const v = values[p.name];
    if (v === undefined || v === p.default) continue;
    if (!NAME.test(p.name)) throw new Error("bad name");
    out.push({ name: p.name, value: scadLiteral(v) });
  }
  return out;
}

/** True when every value equals the script's default. */
export function isDefault(params: Param[], values: Record<string, ParamValue>): boolean {
  return params.every((p) => values[p.name] === undefined || values[p.name] === p.default);
}
