/**
 * Consulting workflow runs: field rules for runs, steps, gates and check results. Pure functions; no
 * database, no request objects. Contract: docs/consulting-contract.md, "Workflow runs".
 */
import { randomBytes } from "node:crypto";
import { FieldError, has, text, type Body } from "./model";

export const RUN_STATUSES = ["active", "paused", "done", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const STEP_STATES = ["todo", "in_progress", "done", "skipped"] as const;
export type StepState = (typeof STEP_STATES)[number];
export const GATE_STATES = ["pending", "approved", "sent_back"] as const;
export type GateState = (typeof GATE_STATES)[number];
export const CHECK_RESULTS = ["pass", "fail", "warn", "manual_ok"] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];
export const DECISIONS = ["approved", "sent_back"] as const;
export type Decision = (typeof DECISIONS)[number];
export type Actor = "owner" | "operator";

/** Allowed run status moves (contract "Workflow runs", Rules). */
export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  active: ["paused", "done", "cancelled"],
  paused: ["active", "done", "cancelled"],
  done: ["active"],
  cancelled: [],
};

export const WORKFLOW_LIMITS = {
  idLength: 60,
  steps: 50,
  gates: 20,
  stepName: 200,
  gateTitle: 300,
  listItems: 20,
  order: 1000,
  gateNumber: 99,
  version: 100,
  stepNote: 4000,
  previewUrl: 2000,
  checkGroups: 30,
  checkSummary: 1000,
  checksBytes: 8192,
  decisionNote: 2000,
  message: 2000,
  addMinutes: 1440,
  setMinutes: 100_000,
  eventsDefault: 100,
  eventsMax: 500,
};

export const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VERSION = /^[A-Za-z0-9._/+-]+$/;
export const RUN_ID = /^wr_[0-9a-f]{16}$/;

export function newRunId(): string {
  return "wr_" + randomBytes(8).toString("hex");
}

export function isKebabId(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= WORKFLOW_LIMITS.idLength && KEBAB.test(v);
}

export interface StepDef {
  id: string;
  name: string;
  order: number;
  agents: string[];
  checkGroups: string[];
  optional: boolean;
}

export interface GateDef {
  number: number;
  title: string;
  afterStep: string;
  beforeStep: string;
  repeats: boolean;
  onSendBack: string | null;
}

export interface RunStart {
  workflowId: string;
  version: string;
  steps: StepDef[];
  gates: GateDef[];
}

/** Runs a field reader on a nested object, reporting a failure under `field` (e.g. "steps[2].name"). */
function nested<T>(field: string, read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (err instanceof FieldError) throw new FieldError(field, err.code, err.status);
    throw err;
  }
}

function isObject(v: unknown): v is Body {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function idList(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > WORKFLOW_LIMITS.listItems) throw new FieldError(field);
  const out: string[] = [];
  for (const x of v) {
    if (!isKebabId(x) || out.includes(x)) throw new FieldError(field);
    out.push(x);
  }
  return out;
}

function bool(v: unknown, field: string): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") throw new FieldError(field);
  return v;
}

function int(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new FieldError(field);
  return v;
}

/** The body of POST /clients/:id/runs (minus dealId, which the route checks). */
export function parseRunStart(b: Body): RunStart {
  const workflowId = b.workflowId;
  if (!isKebabId(workflowId)) throw new FieldError("workflowId");
  const version = text(b, "version", WORKFLOW_LIMITS.version, { required: true }) as string;
  if (!VERSION.test(version)) throw new FieldError("version");

  const rawSteps = b.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > WORKFLOW_LIMITS.steps)
    throw new FieldError("steps");
  const steps: StepDef[] = rawSteps.map((raw, i) => {
    const f = (k: string) => `steps[${i}].${k}`;
    if (!isObject(raw)) throw new FieldError(`steps[${i}]`);
    if (!isKebabId(raw.id)) throw new FieldError(f("id"));
    const name = nested(
      f("name"),
      () => text(raw, "name", WORKFLOW_LIMITS.stepName, { required: true }) as string,
    );
    const order = has(raw, "order") ? int(raw.order, f("order"), 1, WORKFLOW_LIMITS.order) : i + 1;
    return {
      id: raw.id,
      name,
      order,
      agents: idList(raw.agents, f("agents")),
      checkGroups: idList(raw.checkGroups, f("checkGroups")),
      optional: bool(raw.optional, f("optional")),
    };
  });
  steps.forEach((s, i) => {
    if (steps.findIndex((t) => t.id === s.id) !== i) throw new FieldError(`steps[${i}].id`);
    if (steps.findIndex((t) => t.order === s.order) !== i) throw new FieldError(`steps[${i}].order`);
  });
  const orderOf = new Map(steps.map((s) => [s.id, s.order]));

  const rawGates = b.gates ?? [];
  if (!Array.isArray(rawGates) || rawGates.length > WORKFLOW_LIMITS.gates) throw new FieldError("gates");
  const gates: GateDef[] = rawGates.map((raw, i) => {
    const f = (k: string) => `gates[${i}].${k}`;
    if (!isObject(raw)) throw new FieldError(`gates[${i}]`);
    const number = int(raw.number, f("number"), 1, WORKFLOW_LIMITS.gateNumber);
    const title = nested(
      f("title"),
      () => text(raw, "title", WORKFLOW_LIMITS.gateTitle, { required: true }) as string,
    );
    const after = raw.afterStep;
    const before = raw.beforeStep;
    if (typeof after !== "string" || !orderOf.has(after)) throw new FieldError(f("afterStep"));
    if (typeof before !== "string" || !orderOf.has(before)) throw new FieldError(f("beforeStep"));
    if (orderOf.get(after)! >= orderOf.get(before)!) throw new FieldError(f("beforeStep"));
    let onSendBack: string | null = null;
    if (raw.onSendBack !== undefined && raw.onSendBack !== null) {
      const o = raw.onSendBack;
      if (typeof o !== "string" || !orderOf.has(o) || orderOf.get(o)! > orderOf.get(after)!)
        throw new FieldError(f("onSendBack"));
      onSendBack = o;
    }
    return {
      number,
      title,
      afterStep: after,
      beforeStep: before,
      repeats: bool(raw.repeats, f("repeats")),
      onSendBack,
    };
  });
  gates.forEach((g, i) => {
    if (gates.findIndex((h) => h.number === g.number) !== i) throw new FieldError(`gates[${i}].number`);
  });
  return { workflowId, version, steps: steps.sort((a, b2) => a.order - b2.order), gates };
}

/** previewUrl in a step PATCH: absent undefined; null/"" clears; else an http(s) URL without credentials. */
export function previewUrl(b: Body): string | null | undefined {
  if (!has(b, "previewUrl")) return undefined;
  const v = b.previewUrl;
  if (v === null || v === "") return null;
  if (typeof v !== "string") throw new FieldError("previewUrl");
  const t = v.trim();
  if (!t || t.length > WORKFLOW_LIMITS.previewUrl) throw new FieldError("previewUrl");
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    throw new FieldError("previewUrl");
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || !u.hostname)
    throw new FieldError("previewUrl");
  return t;
}

export interface CheckEntry {
  result: CheckResult;
  summary: string | null;
  at: string;
}
export type Checks = Record<string, CheckEntry>;

/**
 * Merges a `checks` PATCH into the stored checks: a group set to { result, summary? } replaces it (stamped
 * `at`), null removes it. Checks the caps on the result. Returns the merged checks and what changed.
 */
export function mergeChecks(
  current: Checks,
  patch: unknown,
  allowed: readonly string[],
  at: string,
): { checks: Checks; json: string; set: Record<string, CheckResult>; removed: string[] } {
  if (!isObject(patch)) throw new FieldError("checks");
  const out = new Map(Object.entries(current));
  const set: Record<string, CheckResult> = {};
  const removed: string[] = [];
  for (const [group, v] of Object.entries(patch)) {
    if (!isKebabId(group) || (allowed.length && !allowed.includes(group))) throw new FieldError("checks");
    if (v === null) {
      out.delete(group);
      removed.push(group);
      continue;
    }
    if (!isObject(v)) throw new FieldError("checks");
    const result = v.result;
    if (typeof result !== "string" || !(CHECK_RESULTS as readonly string[]).includes(result))
      throw new FieldError("checks");
    const summary = nested("checks", () => text(v, "summary", WORKFLOW_LIMITS.checkSummary));
    if (summary === undefined && has(v, "summary")) throw new FieldError("checks");
    out.set(group, { result: result as CheckResult, summary: summary ?? null, at });
    set[group] = result as CheckResult;
  }
  if (out.size > WORKFLOW_LIMITS.checkGroups) throw new FieldError("checks");
  const checks = Object.fromEntries(out) as Checks;
  const json = JSON.stringify(checks);
  if (Buffer.byteLength(json, "utf8") > WORKFLOW_LIMITS.checksBytes)
    throw new FieldError("checks", "checks_too_large", 413);
  return { checks, json, set, removed };
}

/** The step PATCH's minutes fields: { add } or { set } or nothing. */
export function minutesChange(b: Body): { add: number } | { set: number } | null {
  const hasAdd = has(b, "addMinutes");
  const hasSet = has(b, "minutes");
  if (hasAdd && hasSet) throw new FieldError("minutes");
  if (hasAdd) return { add: int(b.addMinutes, "addMinutes", 1, WORKFLOW_LIMITS.addMinutes) };
  if (hasSet) return { set: int(b.minutes, "minutes", 0, WORKFLOW_LIMITS.setMinutes) };
  return null;
}

/** Parses a stored JSON column that must be an object or an array; anything else is a corrupt row (500). */
export function parseJson<T>(json: string, what: string, kind: "object" | "array"): T {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    throw new Error(`consulting ${what}: stored JSON is not valid`);
  }
  if (kind === "array" ? !Array.isArray(v) : !isObject(v))
    throw new Error(`consulting ${what}: stored JSON is not an ${kind}`);
  return v as T;
}
