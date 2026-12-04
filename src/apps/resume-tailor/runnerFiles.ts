/**
 * Everything that touches the runner's folder (D:\services\resume-ai by default):
 * its config (bin\config.json), the plan-budget verdict, run files in queue\,
 * results in out\, cancel markers. The runner (runner/ in this repo) is the other
 * side of these files; the shapes here and in runner/lib.ps1 move together.
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RunPhase } from "./model";

export const DEFAULT_ROOT = "D:\\services\\resume-ai";
export const DEFAULT_BUDGET_PATH = "D:\\hub\\state\\plan-budget.json";
export const DEFAULT_TASK = "\\Commons\\resume-ai-runner";

export interface RunnerConfig {
  dailyCap: number;
  models: { normal: string; fallback: string };
}
export const DEFAULT_RUNNER_CONFIG: RunnerConfig = {
  dailyCap: 10,
  models: { normal: "claude-opus-5-5", fallback: "claude-sonnet-5-5" },
};

/** bin\config.json (the runner's own config), with defaults for anything missing or invalid. */
export function readRunnerConfig(root: string): RunnerConfig {
  try {
    const raw = JSON.parse(readFileSync(path.join(root, "bin", "config.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const cap = raw.dailyCap;
    const models = (raw.models ?? {}) as Record<string, unknown>;
    return {
      dailyCap:
        typeof cap === "number" && Number.isInteger(cap) && cap >= 0 ? cap : DEFAULT_RUNNER_CONFIG.dailyCap,
      models: {
        normal: typeof models.normal === "string" ? models.normal : DEFAULT_RUNNER_CONFIG.models.normal,
        fallback:
          typeof models.fallback === "string" ? models.fallback : DEFAULT_RUNNER_CONFIG.models.fallback,
      },
    };
  } catch {
    return DEFAULT_RUNNER_CONFIG;
  }
}

export const runnerInstalled = (root: string) => existsSync(path.join(root, "bin", "run-job.ps1"));

export type Verdict = "normal" | "no-opus" | "hold" | "unknown";

/**
 * The ops hub's plan-budget verdict, with the loops' rules (schema 1, known verdict,
 * fresh within staleAfterMinutes, default 30). Anything else is "unknown", which runs
 * on the fallback (non-Opus) model.
 */
export function readBudget(file: string, now: Date): { verdict: Verdict; reason: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { verdict: "unknown", reason: "plan budget file missing" };
  }
  try {
    const j = JSON.parse(text.replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (String(j.schema) !== "1") return { verdict: "unknown", reason: "plan budget schema is not 1" };
    const v = String(j.verdict ?? "")
      .trim()
      .toLowerCase();
    if (v !== "normal" && v !== "no-opus" && v !== "hold")
      return { verdict: "unknown", reason: "unknown verdict" };
    const gen = Date.parse(String(j.generatedAt ?? ""));
    if (Number.isNaN(gen)) return { verdict: "unknown", reason: "plan budget has no date" };
    const stale =
      typeof j.staleAfterMinutes === "number" && j.staleAfterMinutes > 0 ? j.staleAfterMinutes : 30;
    if ((now.getTime() - gen) / 60000 > stale) return { verdict: "unknown", reason: "plan budget is stale" };
    return { verdict: v, reason: `plan budget ${v}` };
  } catch {
    return { verdict: "unknown", reason: "plan budget is not valid JSON" };
  }
}

export const modelFor = (verdict: Verdict, cfg: RunnerConfig) =>
  verdict === "normal" ? cfg.models.normal : cfg.models.fallback;

/** The run file commons-api hands the runner (queue\<runId>.json). */
export interface RunFile {
  version: 1;
  runId: string;
  jobId: string;
  phase: RunPhase;
  createdAt: string;
  input: Record<string, unknown>;
}

export const RUN_OUTCOMES = [
  "ok",
  "budget_hold",
  "daily_cap",
  "timeout",
  "max_turns",
  "invalid_output",
  "invalid_job",
  "claude_not_logged_in",
  "runner_misconfigured",
  "cancelled",
  "runner_failed",
  // Provider layer (runner/providers.ps1). They end the job as failed with this error; with the
  // resume types claude-only they do not arise today.
  "provider_off",
  "provider_unavailable",
  "provider_not_allowed",
] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** The runner's answer (out\<runId>.json). */
export interface RunResult {
  version: 1;
  runId: string;
  jobId: string;
  phase: RunPhase;
  outcome: RunOutcome;
  /** True when a claude process was started (the run counts toward the daily cap). */
  started: boolean;
  model: string | null;
  durationMs: number;
  turns: number;
  usage: { inputTokens: number; outputTokens: number; costUsdNotional: number };
  output: unknown;
}

const RUN_ID = /^r_[a-z0-9]{12}$/;

export function createRunnerFiles(root: string) {
  const queue = path.join(root, "queue");
  const out = path.join(root, "out");
  return {
    root,
    queueFile: (runId: string) => path.join(queue, `${runId}.json`),
    writeRun(run: RunFile) {
      const file = path.join(queue, `${run.runId}.json`);
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(run), "utf8");
      renameSync(tmp, file);
    },
    /** Removes a run file the runner has not claimed. True when it was still there. */
    withdraw(runId: string): boolean {
      const file = path.join(queue, `${runId}.json`);
      if (!existsSync(file)) return false;
      try {
        rmSync(file);
        return true;
      } catch {
        return false;
      }
    },
    requestCancel(runId: string) {
      try {
        writeFileSync(path.join(queue, `${runId}.cancel`), "", "utf8");
      } catch {
        /* the folder is gone: nothing to cancel */
      }
    },
    /** The runner's result for `runId`, if present and well-formed. Invalid files are reported as runner_failed. */
    readResult(runId: string): RunResult | null {
      const file = path.join(out, `${runId}.json`);
      if (!existsSync(file)) return null;
      let parsed: Partial<RunResult> | null = null;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Partial<RunResult>;
      } catch {
        parsed = null;
      }
      const ok =
        parsed &&
        parsed.runId === runId &&
        typeof parsed.outcome === "string" &&
        (RUN_OUTCOMES as readonly string[]).includes(parsed.outcome);
      if (!ok) {
        return {
          version: 1,
          runId,
          jobId: "",
          phase: "analyse",
          outcome: "runner_failed",
          started: true,
          model: null,
          durationMs: 0,
          turns: 0,
          usage: { inputTokens: 0, outputTokens: 0, costUsdNotional: 0 },
          output: null,
        };
      }
      const usage = (parsed!.usage ?? {}) as Partial<RunResult["usage"]>;
      return {
        version: 1,
        runId,
        jobId: String(parsed!.jobId ?? ""),
        phase: parsed!.phase === "rewrite" ? "rewrite" : "analyse",
        outcome: parsed!.outcome as RunOutcome,
        started: parsed!.started === true,
        model: typeof parsed!.model === "string" ? parsed!.model : null,
        durationMs: Number(parsed!.durationMs) || 0,
        turns: Number(parsed!.turns) || 0,
        usage: {
          inputTokens: Number(usage.inputTokens) || 0,
          outputTokens: Number(usage.outputTokens) || 0,
          costUsdNotional: Number(usage.costUsdNotional) || 0,
        },
        output: parsed!.output ?? null,
      };
    },
    removeResult(runId: string) {
      rmSync(path.join(out, `${runId}.json`), { force: true });
    },
    /** Deletes run files, cancel markers and results older than `maxAgeMs`, except `keep`. */
    sweep(now: number, maxAgeMs: number, keep: string | null) {
      for (const dir of [queue, out]) {
        let names: string[] = [];
        try {
          names = readdirSync(dir);
        } catch {
          continue;
        }
        for (const name of names) {
          const runId = name.split(".")[0] ?? "";
          if (!RUN_ID.test(runId) || runId === keep) continue;
          const file = path.join(dir, name);
          try {
            if (now - statSync(file).mtimeMs > maxAgeMs) rmSync(file, { force: true });
          } catch {
            /* raced with the runner */
          }
        }
      }
    },
  };
}

export type RunnerFiles = ReturnType<typeof createRunnerFiles>;
