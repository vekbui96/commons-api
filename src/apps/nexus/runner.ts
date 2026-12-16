/**
 * The AI runner hand-off for `ask` tasks (runner/README.md): v2 run files `queue\<runId>.json` (caller
 * `commons`) of type `nexus.ask`, results `out\<runId>.json`, on-demand task \AI\runner-background (the
 * type is on the background lane, so it never holds up the resume tailor's lane). Also the plan-budget
 * verdict (D:\hub\state\plan-budget.json) with the loops' rules. An interface, so tests use a stub.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RUN_ID } from "./model";

export const ASK_TYPE = "nexus.ask";
export const DEFAULT_AI_DIR = "D:\\services\\resume-ai";
export const DEFAULT_AI_TASK = "\\AI\\runner-background";
export const DEFAULT_BUDGET_PATH = "D:\\hub\\state\\plan-budget.json";

export interface AskResult {
  outcome: string;
  model: string | null;
  durationMs: number;
  output: unknown;
}

export interface AskRunner {
  /** "ok", or why runs cannot be handed over now (runner or the nexus.ask type not installed). */
  ready(): "ok" | "runner_not_installed" | "type_not_installed";
  submit(runId: string, input: Record<string, string>): void;
  start(): void;
  /** True while the run file is still waiting in the queue (not yet claimed). */
  waiting(runId: string): boolean;
  result(runId: string): AskResult | null;
  remove(runId: string): void;
  withdraw(runId: string): boolean;
}

export function createRunner(root: string, task: string, log: (m: string) => void): AskRunner {
  const queue = path.join(root, "queue");
  const out = path.join(root, "out");
  return {
    ready() {
      if (!existsSync(path.join(root, "bin", "run-job.ps1"))) return "runner_not_installed";
      if (!existsSync(path.join(root, "bin", "types", ASK_TYPE, "type.json"))) return "type_not_installed";
      return "ok";
    },
    submit(runId, input) {
      if (!RUN_ID.test(runId)) throw new Error("bad run id");
      const file = path.join(queue, `${runId}.json`);
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 2, runId, type: ASK_TYPE, input }), "utf8");
      renameSync(tmp, file);
    },
    start() {
      if (process.platform !== "win32") return;
      execFile("schtasks.exe", ["/run", "/tn", task], { windowsHide: true, timeout: 15_000 }, (err) => {
        if (err) log(`schtasks /run failed for the runner task: ${err.message.split("\n")[0]}`);
      });
    },
    waiting: (runId) => RUN_ID.test(runId) && existsSync(path.join(queue, `${runId}.json`)),
    result(runId) {
      if (!RUN_ID.test(runId)) return null;
      const file = path.join(out, `${runId}.json`);
      if (!existsSync(file)) return null;
      let o: Record<string, unknown> | null = null;
      try {
        const v = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
        o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
      } catch {
        o = null;
      }
      if (!o || o.runId !== runId || typeof o.outcome !== "string")
        return { outcome: "runner_failed", model: null, durationMs: 0, output: null };
      return {
        outcome: o.outcome,
        model: typeof o.model === "string" ? o.model : null,
        durationMs: Number(o.durationMs) || 0,
        output: o.output ?? null,
      };
    },
    remove(runId) {
      if (RUN_ID.test(runId)) rmSync(path.join(out, `${runId}.json`), { force: true });
    },
    withdraw(runId) {
      if (!RUN_ID.test(runId)) return false;
      const file = path.join(queue, `${runId}.json`);
      if (!existsSync(file)) return false;
      try {
        rmSync(file);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export type Verdict = "normal" | "no-opus" | "hold" | "unknown";

/** The ops hub's plan-budget verdict (schema 1, fresh within staleAfterMinutes, default 30), else unknown. */
export function readBudget(file: string, now: Date): Verdict {
  try {
    const j = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (String(j.schema) !== "1") return "unknown";
    const v = String(j.verdict ?? "")
      .trim()
      .toLowerCase();
    if (v !== "normal" && v !== "no-opus" && v !== "hold") return "unknown";
    const gen = Date.parse(String(j.generatedAt ?? ""));
    if (Number.isNaN(gen)) return "unknown";
    const stale =
      typeof j.staleAfterMinutes === "number" && j.staleAfterMinutes > 0 ? j.staleAfterMinutes : 30;
    if ((now.getTime() - gen) / 60000 > stale) return "unknown";
    return v;
  } catch {
    return "unknown";
  }
}
