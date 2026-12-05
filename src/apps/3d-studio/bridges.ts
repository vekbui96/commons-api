/**
 * The two processes this app hands work to, both through folders on server-pc and an on-demand
 * scheduled task (the API never runs a model or OpenSCAD itself):
 *
 * - The AI runner (runner/, D:\services\resume-ai): v2 run files `queue\<runId>.json` with the
 *   studio.* types (+ images), results `out\<runId>.json`; task \AI\runner-background (the studio
 *   types are on the background lane, so they never hold up the resume tailor's lane).
 * - The renderer (renderer/, D:\services\studio-render): `queue\<renderId>.json` = the script and
 *   validated -D pairs; the task \Commons\studio-render runs OpenSCAD under a reduced token and
 *   writes `out\<renderId>\result.json` + model.stl + model.3mf.
 *
 * Both are interfaces so tests run with stubs. Shapes move together with runner/lib.ps1 and
 * renderer/render-job.ps1.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface AiImage {
  mimeType: string;
  data: string; // base64
}
export interface AiJob {
  runId: string;
  type: "studio.spec" | "studio.cad" | "studio.review";
  input: Record<string, string>;
  images: AiImage[];
}
export interface AiResult {
  outcome: string;
  started: boolean;
  provider: string | null;
  model: string | null;
  durationMs: number;
  output: unknown;
  warnings: string[];
}
export interface AiRunner {
  installed(): boolean;
  submit(job: AiJob): void;
  start(): void;
  /** True while the run file is still waiting in the queue (not claimed by the runner). */
  waiting(runId: string): boolean;
  result(runId: string): AiResult | null;
  remove(runId: string): void;
  withdraw(runId: string): boolean;
  cancel(runId: string): void;
}

export interface RenderJob {
  renderId: string;
  script: string;
  defines: { name: string; value: string }[];
}
export const RENDER_OUTCOMES = [
  "ok",
  "openscad_error",
  "timeout",
  "output_too_large",
  "script_forbidden",
  "invalid_job",
  "renderer_failed",
] as const;
export type RenderOutcome = (typeof RENDER_OUTCOMES)[number];
export interface RenderResult {
  outcome: RenderOutcome;
  message: string | null;
  durationMs: number;
  stl: Buffer | null;
  threemf: Buffer | null;
}
export interface RenderBackend {
  installed(): { ok: boolean; openscad: string | null };
  submit(job: RenderJob): void;
  start(): void;
  waiting(renderId: string): boolean;
  result(renderId: string): RenderResult | null;
  remove(renderId: string): void;
  withdraw(renderId: string): boolean;
}

const RUN_ID = /^r_[a-z0-9]{12}$/;
const RENDER_ID = /^str_[0-9a-f]{16}$/;

function startTask(task: string, log: (m: string) => void) {
  if (process.platform !== "win32") return;
  execFile("schtasks.exe", ["/run", "/tn", task], { windowsHide: true, timeout: 15_000 }, (err) => {
    if (err) log(`schtasks /run failed for ${task}: ${err.message.split("\n")[0]}`);
  });
}

function writeAtomic(file: string, text: string) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

/** Printable text only, at most `max` characters (for messages that reach the API). */
export function printable(s: string, max: number): string {
  return s
    .replace(/[^\x20-\x7e\n]/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim()
    .slice(0, max);
}

export function createRunnerBridge(root: string, task: string, log: (m: string) => void): AiRunner {
  const queue = path.join(root, "queue");
  const out = path.join(root, "out");
  return {
    installed: () => existsSync(path.join(root, "bin", "run-job.ps1")),
    submit(job) {
      if (!RUN_ID.test(job.runId)) throw new Error("bad run id");
      const file = { version: 2, runId: job.runId, type: job.type, input: job.input, images: job.images };
      writeAtomic(path.join(queue, `${job.runId}.json`), JSON.stringify(file));
    },
    start: () => startTask(task, log),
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
        return {
          outcome: "runner_failed",
          started: true,
          provider: null,
          model: null,
          durationMs: 0,
          output: null,
          warnings: [],
        };
      return {
        outcome: o.outcome,
        started: o.started === true,
        provider: typeof o.provider === "string" ? o.provider : null,
        model: typeof o.model === "string" ? o.model : null,
        durationMs: Number(o.durationMs) || 0,
        output: o.output ?? null,
        warnings: Array.isArray(o.warnings)
          ? o.warnings.filter((w): w is string => typeof w === "string")
          : [],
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
    cancel(runId) {
      if (!RUN_ID.test(runId)) return;
      try {
        writeFileSync(path.join(queue, `${runId}.cancel`), "", "utf8");
      } catch {
        /* nothing to cancel */
      }
    },
  };
}

export function createRenderBridge(root: string, task: string, log: (m: string) => void): RenderBackend {
  const queue = path.join(root, "queue");
  const out = path.join(root, "out");
  return {
    installed() {
      const cfgFile = path.join(root, "bin", "config.json");
      if (!existsSync(path.join(root, "bin", "render-job.ps1")) || !existsSync(cfgFile))
        return { ok: false, openscad: null };
      try {
        const cfg = JSON.parse(readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, "")) as {
          openscadVersion?: unknown;
        };
        return { ok: true, openscad: typeof cfg.openscadVersion === "string" ? cfg.openscadVersion : null };
      } catch {
        return { ok: false, openscad: null };
      }
    },
    submit(job) {
      if (!RENDER_ID.test(job.renderId)) throw new Error("bad render id");
      const file = { version: 1, renderId: job.renderId, script: job.script, defines: job.defines };
      writeAtomic(path.join(queue, `${job.renderId}.json`), JSON.stringify(file));
    },
    start: () => startTask(task, log),
    waiting: (id) => RENDER_ID.test(id) && existsSync(path.join(queue, `${id}.json`)),
    result(id) {
      if (!RENDER_ID.test(id)) return null;
      const dir = path.join(out, id);
      const file = path.join(dir, "result.json");
      if (!existsSync(file)) return null;
      let o: Record<string, unknown> | null = null;
      try {
        const v = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
        o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
      } catch {
        o = null;
      }
      const outcome =
        o && o.renderId === id && (RENDER_OUTCOMES as readonly string[]).includes(String(o.outcome))
          ? (o.outcome as RenderOutcome)
          : "renderer_failed";
      const read = (name: string) => {
        try {
          const f = path.join(dir, name);
          return statSync(f).isFile() ? readFileSync(f) : null;
        } catch {
          return null;
        }
      };
      return {
        outcome,
        message: typeof o?.message === "string" ? printable(o.message, 500) || null : null,
        durationMs: Number(o?.durationMs) || 0,
        stl: outcome === "ok" ? read("model.stl") : null,
        threemf: outcome === "ok" ? read("model.3mf") : null,
      };
    },
    remove(id) {
      if (RENDER_ID.test(id)) rmSync(path.join(out, id), { recursive: true, force: true });
    },
    withdraw(id) {
      if (!RENDER_ID.test(id)) return false;
      const file = path.join(queue, `${id}.json`);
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
