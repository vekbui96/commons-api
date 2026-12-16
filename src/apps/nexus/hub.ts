/**
 * Hub awareness: reads the ops hub's D:\hub\state\status.json (read-only) and turns it into the
 * protocol's `health` message: `{ overall: ok|degraded|down, failing: [{id, severity, detail}] (<=5), at }`.
 */
import { readFileSync } from "node:fs";

export const DEFAULT_STATUS_PATH = "D:\\hub\\state\\status.json";
/** Older than this, the status is reported as stale. */
export const STALE_MS = 30 * 60_000;

export interface HealthMessage {
  overall: "ok" | "degraded" | "down";
  failing: { id: string; severity: string; detail: string }[];
  at: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function readHubHealth(file: string, now: Date): { health: HealthMessage; key: string } {
  const at = now.toISOString();
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
  } catch {
    return { health: hubProblem("hub status is missing or unreadable", at), key: "degraded|hub:status" };
  }
  const gen = Date.parse(String(j.generated ?? ""));
  if (Number.isNaN(gen) || now.getTime() - gen > STALE_MS) {
    return { health: hubProblem("hub status is stale", at), key: "degraded|hub:status" };
  }
  const raw = String(j.overall ?? "").toLowerCase();
  const overall: HealthMessage["overall"] =
    raw === "ok" ? "ok" : raw === "down" || raw === "critical" ? "down" : "degraded";
  const checks = Array.isArray(j.checks) ? (j.checks as Record<string, unknown>[]) : [];
  const ids = Array.isArray(j.failing) ? (j.failing as unknown[]).map(String) : [];
  const rank = (sev: string) => (sev === "critical" ? 0 : sev === "warn" ? 1 : 2);
  const failing = ids
    .map((id) => {
      const c = checks.find((x) => x && x.id === id);
      const severity = typeof c?.severity === "string" ? c.severity : "warn";
      const detail = typeof c?.detail === "string" ? c.detail.replace(/\s+/g, " ").trim() : "";
      return { id: clip(id, 60), severity, detail: clip(detail, 120) };
    })
    .sort((a, b) => rank(a.severity) - rank(b.severity) || a.id.localeCompare(b.id))
    .slice(0, 5);
  // What counts as a change: overall plus every failing id (details and times do not).
  return { health: { overall, failing, at }, key: `${overall}|${[...ids].sort().join(",")}` };
}

function hubProblem(detail: string, at: string): HealthMessage {
  return { overall: "degraded", failing: [{ id: "hub:status", severity: "warn", detail }], at };
}
