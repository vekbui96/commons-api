/**
 * The scheduler and the project pipeline: spec (Gemini) -> Ve confirms -> cad (codex) -> render
 * (OpenSCAD, sandboxed) -> review (Gemini) -> up to LIMITS.fixRounds automatic fix rounds.
 * One AI run at a time for the app, one render at a time; `tick()` (every 2 s, and after writes)
 * applies finished work and dispatches the next. Logs hold ids, kinds, outcomes and counts only.
 */
import { createHash } from "node:crypto";
import type { AiJob, AiResult, AiRunner, RenderBackend } from "./bridges";
import type { StudioFiles } from "./files";
import { MeshError, bbox, parseStl, previews, toBinaryStl } from "./mesh";
import {
  BUSY_STATES,
  LIMITS,
  fixesText,
  newRenderId,
  newRunId,
  newVersionId,
  parseCadOutput,
  parseReviewOutput,
  parseSpec,
  specForModel,
  type ProjectState,
  type Values,
  type WaitReason,
} from "./model";
import { checkValues, guardScript, isDefault, parseParams, toDefines, type ParamValue } from "./scad";
import type { Project, Render, Step, Store, Version } from "./store";
import type { ImageType } from "./images";

export interface PipelineDeps {
  store: Store;
  files: StudioFiles;
  ai: AiRunner;
  renderer: RenderBackend;
  now?: () => Date;
  log?: (msg: string) => void;
  /** A run file not claimed within this long is withdrawn (the background lane may be busy). */
  aiPickupMs?: number;
  /** A claimed run with no result after this long is lost. */
  aiLostMs?: number;
  renderPickupMs?: number;
  renderLostMs?: number;
  backoffMs?: number;
}

export class PipelineError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export function localDay(d: Date): string {
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The render cache key: the script and every value, in param order. */
export function cacheKey(script: string, values: Values): string {
  return createHash("sha256").update(script).update("\0").update(JSON.stringify(values)).digest("hex");
}

const FIXABLE_RENDER = new Set([
  "openscad_error",
  "empty_geometry",
  "script_forbidden",
  "timeout",
  "output_too_large",
]);

export function createPipeline(deps: PipelineDeps) {
  const { store, files, ai, renderer } = deps;
  const now = () => deps.now?.() ?? new Date();
  const iso = () => now().toISOString();
  const log = deps.log ?? (() => {});
  const aiPickupMs = deps.aiPickupMs ?? 60 * 60_000;
  const aiLostMs = deps.aiLostMs ?? 25 * 60_000;
  const renderPickupMs = deps.renderPickupMs ?? 30 * 60_000;
  const renderLostMs = deps.renderLostMs ?? 10 * 60_000;
  const backoffMs = deps.backoffMs ?? 10 * 60_000;
  let backoffUntil = 0;
  let ticking = false;
  let lastSweep = 0;

  const save = (p: Project) => {
    p.updatedAt = iso();
    store.saveProject(p);
  };
  const audit = (p: Project, action: string, detail = "", requestId: string | null = null) => {
    store.event(p.id, action, detail, iso(), requestId);
    log(`${action} project=${p.id}${detail ? ` ${detail}` : ""}`);
  };
  const newStep = (kind: Step["kind"], round: number, extra: Partial<Step> = {}): Step => ({
    kind,
    round,
    origin: "ai",
    versionId: null,
    fixes: null,
    queuedAt: iso(),
    startedAt: null,
    waitReason: null,
    runId: null,
    renderId: null,
    ...extra,
  });
  const settledState = (p: Project): ProjectState =>
    store.versionCount(p.id) > 0 ? "ready" : p.spec ? "spec_ready" : "draft";

  function fail(p: Project, error: string) {
    p.state = "failed";
    p.error = error;
    if (p.step) {
      p.step.runId = null;
      p.step.startedAt = null;
      p.step.waitReason = null;
    }
    save(p);
    audit(p, "project.failed", `error=${error}`);
  }

  // ------------------------------------------------------------------ actions (routes call these)

  function assertIdle(p: Project) {
    if (BUSY_STATES.includes(p.state)) throw new PipelineError(409, "busy");
  }

  function startRead(p: Project, requestId: string | null) {
    assertIdle(p);
    if (!p.description && store.uploads(p.id).length === 0) throw new PipelineError(409, "nothing_to_read");
    p.state = "reading";
    p.error = null;
    p.step = newStep("spec", 0);
    save(p);
    audit(p, "spec.queue", `uploads=${store.uploads(p.id).length}`, requestId);
  }

  function generate(p: Project, requestId: string | null) {
    assertIdle(p);
    if (!p.spec) throw new PipelineError(409, "spec_incomplete", { field: "spec" });
    p.spec.confirmed = true;
    p.state = "modelling";
    p.error = null;
    p.step = newStep("cad", 0);
    save(p);
    audit(p, "cad.queue", "round=0 origin=ai", requestId);
  }

  function refine(p: Project, v: Version, note: string, requestId: string | null) {
    assertIdle(p);
    if (store.versionCount(p.id) >= LIMITS.versions)
      throw new PipelineError(409, "too_many_versions", { max: LIMITS.versions });
    p.state = "modelling";
    p.error = null;
    p.step = newStep("cad", 0, { origin: "refine", versionId: v.id, fixes: note });
    save(p);
    audit(p, "cad.queue", `round=0 origin=refine from=${v.id} noteChars=${note.length}`, requestId);
  }

  function cancel(p: Project, requestId: string | null) {
    const step = p.step;
    if (!BUSY_STATES.includes(p.state) || !step) throw new PipelineError(409, "not_running");
    if (step.runId) {
      if (!ai.withdraw(step.runId)) ai.cancel(step.runId);
      store.finishRun(step.runId, iso(), "cancelled");
    }
    p.step = null;
    p.state = settledState(p);
    p.error = null;
    save(p);
    audit(p, "pipeline.cancel", `step=${step.kind}`, requestId);
  }

  function retry(p: Project, requestId: string | null) {
    if (p.state !== "failed" || !p.step) throw new PipelineError(409, "not_failed");
    const step = p.step;
    p.error = null;
    if (step.kind === "render") {
      const v = step.versionId ? store.version(step.versionId) : null;
      if (!v) throw new PipelineError(409, "not_failed");
      p.step = { ...newStep("render", step.round, { origin: step.origin, versionId: v.id }) };
      p.state = "rendering";
      save(p);
      const r = requestRender(v, v.values, { force: true });
      p.step.renderId = r.render.id;
      save(p);
    } else {
      p.step = { ...step, runId: null, startedAt: null, waitReason: null, queuedAt: iso() };
      p.state = step.kind === "spec" ? "reading" : step.kind === "cad" ? "modelling" : "reviewing";
      save(p);
    }
    audit(p, "pipeline.retry", `step=${step.kind}`, requestId);
  }

  /** A hand-written script: guard, parse, store, render (no review). */
  function addManualVersion(p: Project, script: string, requestId: string | null): Version {
    const g = guardScript(script);
    if (!g.ok) throw new PipelineError(400, g.error, g.statement ? { statement: g.statement } : {});
    if (store.versionCount(p.id) >= LIMITS.versions)
      throw new PipelineError(409, "too_many_versions", { max: LIMITS.versions });
    const v = insertVersion(p, script, {
      origin: "manual",
      round: 0,
      parentId: null,
      note: null,
      model: null,
      notes: "",
    });
    requestRender(v, v.values);
    p.currentVersionId = v.id;
    save(p);
    audit(p, "version.manual", `version=${v.id} chars=${script.length} params=${v.params.length}`, requestId);
    return store.version(v.id)!;
  }

  function insertVersion(
    p: Project,
    script: string,
    meta: Pick<Version, "origin" | "round" | "parentId" | "note" | "model" | "notes">,
  ): Version {
    const params = parseParams(script);
    const values: Values = {};
    for (const x of params) values[x.name] = x.default;
    const v: Version = {
      id: newVersionId(),
      projectId: p.id,
      n: store.nextVersionN(p.id),
      script,
      params,
      values,
      renderId: null,
      review: null,
      createdAt: iso(),
      ...meta,
    };
    store.insertVersion(v);
    return v;
  }

  /**
   * Slider re-render (and the pipeline's own renders): validated values, cache by script + values.
   * Throws PipelineError 400 on a bad value.
   */
  function requestRender(
    v: Version,
    input: unknown,
    opts: { force?: boolean } = {},
  ): { render: Render; cached: boolean } {
    const checked = checkValues(v.params, input);
    if (!checked.ok) throw new PipelineError(400, checked.error, { field: checked.field });
    const values = checked.values;
    const key = cacheKey(v.script, values);
    const existing = opts.force ? null : store.renderByKey(v.projectId, key);
    if (existing) {
      store.setVersionRender(v.id, existing.id, values);
      return { render: existing, cached: existing.status === "ready" };
    }
    const r: Render = {
      id: newRenderId(),
      projectId: v.projectId,
      versionId: v.id,
      cacheKey: key,
      values,
      defines: toDefines(v.params, values),
      status: "queued",
      error: null,
      message: null,
      stats: null,
      createdAt: iso(),
      startedAt: null,
      finishedAt: null,
    };
    store.insertRender(r);
    store.setVersionRender(v.id, r.id, values);
    log(`render.queue render=${r.id} version=${v.id} defines=${r.defines.length}`);
    return { render: r, cached: false };
  }

  // ------------------------------------------------------------------ AI steps

  function imagesOf(p: Project) {
    const out: { mimeType: string; data: string }[] = [];
    for (const u of store.uploads(p.id)) {
      const b = files.readUpload(p.id, u.id, u.mimeType as ImageType);
      if (b) out.push({ mimeType: u.mimeType, data: b.toString("base64") });
    }
    return out;
  }

  function buildJob(p: Project, step: Step, runId: string): AiJob {
    if (step.kind === "spec") {
      const images = imagesOf(p);
      return {
        runId,
        type: "studio.spec" as const,
        input: {
          description: p.description,
          pictures: images.length
            ? `${images.length} picture(s) attached (a sketch with written measurements, a photo or a screenshot).`
            : "No pictures: work from the description only.",
        },
        images,
      };
    }
    if (step.kind === "cad") {
      const prev = step.versionId ? store.version(step.versionId) : null;
      return {
        runId,
        type: "studio.cad" as const,
        input: {
          spec: p.spec ? specForModel(p.spec) : "{}",
          description: p.description,
          fixes: step.fixes ?? "",
          previous: prev?.script ?? "",
        },
        images: [],
      };
    }
    // review
    const v = step.versionId ? store.version(step.versionId) : null;
    const r = v?.renderId ? store.render(v.renderId) : null;
    const sheet = r ? files.readRender(p.id, r.id, "sheet.png") : null;
    const images = imagesOf(p);
    if (sheet) images.push({ mimeType: "image/png", data: sheet.toString("base64") });
    const pics = images.length - (sheet ? 1 : 0);
    return {
      runId,
      type: "studio.review" as const,
      input: {
        spec: p.spec ? specForModel(p.spec) : "{}",
        description: p.description,
        model: JSON.stringify({
          values: v?.values ?? {},
          boundingBoxMm: r?.stats?.bbox.size ?? null,
          params: (v?.params ?? []).map((x) => ({ name: x.name, label: x.label, unit: x.unit })),
        }),
        pictures:
          (pics ? `Images 1-${pics}: Ve's original picture(s). ` : "No original pictures. ") +
          "Last image: the rendered model, a 2x2 sheet: top-left iso view, top-right front (looking along +Y), bottom-left right side (looking along -X), bottom-right top view (looking down -Z).",
      },
      images,
    };
  }

  function dispatchAi() {
    if (now().getTime() < backoffUntil) return;
    const next = store.waitingAi()[0];
    if (!next || !next.step) return;
    if (!ai.installed()) {
      if (next.step.waitReason !== "runner_not_installed") {
        next.step.waitReason = "runner_not_installed";
        save(next);
      }
      return;
    }
    const runId = newRunId();
    const job = buildJob(next, next.step, runId);
    try {
      ai.submit(job);
    } catch (err) {
      log(`could not write run file for project=${next.id}: ${err instanceof Error ? err.name : "error"}`);
      backoffUntil = now().getTime() + backoffMs;
      return;
    }
    const at = now();
    store.insertRun({
      id: runId,
      projectId: next.id,
      kind: next.step.kind,
      round: next.step.round,
      day: localDay(at),
      dispatchedAt: at.toISOString(),
      finishedAt: null,
      outcome: null,
    });
    next.step.runId = runId;
    next.step.startedAt = at.toISOString();
    next.step.waitReason = null;
    save(next);
    log(
      `ai.dispatch run=${runId} type=${job.type} project=${next.id} round=${next.step.round} images=${job.images.length}`,
    );
    try {
      ai.start();
    } catch {
      /* logged by the bridge */
    }
  }

  function projectForRun(runId: string): Project | null {
    for (const p of store.projects(LIMITS.projects))
      if (p.step?.runId === runId && BUSY_STATES.includes(p.state)) return p;
    return null;
  }

  function checkAi(): boolean {
    const run = store.activeRun();
    if (!run) return false;
    const res = ai.result(run.id);
    if (res) {
      store.finishRun(run.id, iso(), res.outcome, {
        started: res.started,
        provider: res.provider,
        model: res.model,
        durationMs: res.durationMs,
      });
      ai.remove(run.id);
      log(
        `ai.result run=${run.id} kind=${run.kind} outcome=${res.outcome} provider=${res.provider ?? "-"} ms=${res.durationMs}`,
      );
      const p = projectForRun(run.id);
      if (p) applyAi(p, res);
      return false;
    }
    const age = now().getTime() - Date.parse(run.dispatchedAt);
    const p = projectForRun(run.id);
    const waiting = ai.waiting(run.id);
    if (waiting && age > 2 * 60_000 && p?.step && p.step.waitReason !== "runner_busy") {
      p.step.waitReason = "runner_busy";
      save(p);
    }
    if (waiting && age > aiPickupMs && ai.withdraw(run.id)) {
      store.finishRun(run.id, iso(), "runner_unavailable");
      if (p?.step) {
        p.step.runId = null;
        p.step.startedAt = null;
        p.step.waitReason = "runner_unavailable";
        save(p);
      }
      backoffUntil = now().getTime() + backoffMs;
      log(`ai.withdrawn run=${run.id} (not picked up)`);
      return false;
    }
    if (!waiting && age > aiLostMs) {
      store.finishRun(run.id, iso(), "runner_lost");
      if (p) fail(p, "runner_lost");
      return false;
    }
    return true;
  }

  function applyAi(p: Project, res: AiResult) {
    const step = p.step!;
    if (res.outcome === "daily_cap" || res.outcome === "budget_hold") {
      step.runId = null;
      step.startedAt = null;
      step.waitReason = res.outcome;
      save(p);
      backoffUntil = now().getTime() + backoffMs;
      return;
    }
    if (res.outcome === "cancelled") return; // cancel() already settled the project
    if (step.kind === "review") return applyReview(p, step, res);
    if (res.outcome !== "ok") return fail(p, res.outcome);
    if (step.kind === "spec") {
      const parsed = parseSpec(res.output, { strict: false, source: "ai", now: iso(), previous: p.spec });
      if (!parsed.ok) return fail(p, "invalid_output");
      p.spec = parsed.value;
      p.state = "spec_ready";
      p.step = null;
      p.error = null;
      save(p);
      const m = parsed.value.measurements;
      audit(
        p,
        "spec.ready",
        `parts=${parsed.value.parts.length} measurements=${m.length} fromSketch=${m.filter((x) => x.source === "from-sketch").length} missing=${m.filter((x) => x.source === "missing").length}`,
      );
      return;
    }
    // cad
    const out = parseCadOutput(res.output);
    if (!out) return fixOrFail(p, step, "invalid_output", "Your answer had no usable OpenSCAD script.");
    const g = guardScript(out.script);
    if (!g.ok) {
      const what = g.statement ?? g.error;
      return fixOrFail(
        p,
        step,
        g.error === "script_forbidden" ? "script_forbidden" : "invalid_output",
        `The script used \`${what}\`, which is not allowed: no include, use, import, surface, dxf_* or file access. Rewrite it with plain OpenSCAD geometry only.`,
      );
    }
    if (store.versionCount(p.id) >= LIMITS.versions) return fail(p, "too_many_versions");
    const v = insertVersion(p, out.script, {
      origin: step.origin,
      round: step.round,
      parentId: step.versionId,
      note: step.fixes,
      model: res.provider && res.model ? `${res.provider}:${res.model}` : res.model,
      notes: out.notes,
    });
    p.currentVersionId = v.id;
    const r = requestRender(v, v.values);
    p.step = newStep("render", step.round, { origin: step.origin, versionId: v.id, renderId: r.render.id });
    p.state = "rendering";
    save(p);
    audit(
      p,
      "version.ai",
      `version=${v.id} round=${step.round} chars=${out.script.length} params=${v.params.length}`,
    );
    if (r.cached) afterRender(p, r.render);
  }

  /** A broken model (bad answer, forbidden script, failed render): another round while allowed. */
  function fixOrFail(p: Project, step: Step, error: string, fixes: string) {
    if (step.round >= LIMITS.fixRounds) return fail(p, error);
    p.step = newStep("cad", step.round + 1, {
      origin: "fix",
      versionId: step.versionId,
      fixes,
    });
    p.state = "modelling";
    save(p);
    audit(p, "cad.queue", `round=${step.round + 1} origin=fix reason=${error}`);
  }

  function applyReview(p: Project, step: Step, res: AiResult) {
    const v = step.versionId ? store.version(step.versionId) : null;
    if (!v) return fail(p, "invalid_output");
    const parsed = res.outcome === "ok" ? parseReviewOutput(res.output) : null;
    const model = res.provider && res.model ? `${res.provider}:${res.model}` : res.model;
    if (!parsed) {
      // The model exists; a review that did not work only means no automatic fixes.
      store.setReview(v.id, {
        status: "failed",
        fixes: [],
        notes: res.outcome === "ok" ? "invalid_output" : res.outcome,
        model,
      });
      p.state = "ready";
      p.step = null;
      save(p);
      audit(p, "review.failed", `version=${v.id} outcome=${res.outcome}`);
      return;
    }
    store.setReview(v.id, { status: parsed.verdict, fixes: parsed.fixes, notes: parsed.notes, model });
    audit(p, "review.done", `version=${v.id} verdict=${parsed.verdict} fixes=${parsed.fixes.length}`);
    if (parsed.verdict === "fix" && step.round < LIMITS.fixRounds) {
      p.step = newStep("cad", step.round + 1, {
        origin: "fix",
        versionId: v.id,
        fixes: fixesText(parsed.fixes),
      });
      p.state = "modelling";
      save(p);
      audit(p, "cad.queue", `round=${step.round + 1} origin=fix`);
      return;
    }
    p.state = "ready";
    p.step = null;
    save(p);
  }

  // ------------------------------------------------------------------ renders

  function afterRender(p: Project, r: Render) {
    const step = p.step;
    if (!step || step.kind !== "render" || step.renderId !== r.id) return;
    if (r.status === "ready") {
      const v = step.versionId ? store.version(step.versionId) : null;
      if (v && v.origin !== "manual") {
        store.setReview(v.id, { status: "pending", fixes: [], notes: "", model: null });
        p.step = newStep("review", step.round, { origin: step.origin, versionId: v.id });
        p.state = "reviewing";
      } else {
        p.step = null;
        p.state = "ready";
      }
      save(p);
      return;
    }
    const error = r.error ?? "renderer_failed";
    if (FIXABLE_RENDER.has(error)) {
      const v = step.versionId ? store.version(step.versionId) : null;
      const why =
        error === "timeout"
          ? "The render took longer than 2 minutes. Make the model cheaper: lower $fn, fewer boolean operations, no huge loops."
          : error === "output_too_large"
            ? "The model is too large (over the output cap). Lower $fn and simplify."
            : error === "empty_geometry"
              ? "The script rendered nothing (empty top-level object). Make sure the main geometry is instantiated at top level."
              : `OpenSCAD could not render the script: ${r.message ?? error}`;
      if (v) store.setReview(v.id, { status: "skipped", fixes: [], notes: error, model: null });
      return fixOrFail(p, { ...step, versionId: v?.id ?? step.versionId }, error, why);
    }
    fail(p, error);
  }

  function ingestRender(r: Render, out: ReturnType<RenderBackend["result"]> & object) {
    r.finishedAt = iso();
    if (out.outcome === "ok" && out.stl && out.threemf) {
      try {
        const mesh = parseStl(out.stl);
        const stl = toBinaryStl(mesh);
        const pv = previews(mesh);
        files.saveRender(r.projectId, r.id, {
          "model.stl": stl,
          "model.3mf": out.threemf,
          "iso.png": pv.iso,
          "front.png": pv.front,
          "side.png": pv.side,
          "top.png": pv.top,
          "sheet.png": pv.sheet,
        });
        r.status = "ready";
        r.stats = {
          triangles: mesh.count,
          bbox: bbox(mesh),
          renderMs: out.durationMs,
          stlBytes: stl.length,
          threemfBytes: out.threemf.length,
        };
      } catch (err) {
        r.status = "failed";
        r.error =
          err instanceof MeshError
            ? err.code === "too_many_triangles"
              ? "output_too_large"
              : err.code === "empty_geometry"
                ? "empty_geometry"
                : "renderer_failed"
            : "renderer_failed";
        r.message = null;
      }
    } else {
      r.status = "failed";
      let error: string = out.outcome === "ok" ? "openscad_error" : out.outcome;
      if (error === "invalid_job") error = "renderer_failed";
      if (
        error === "openscad_error" &&
        /top.level object is empty|empty top.level|no top.level geometry/i.test(out.message ?? "")
      )
        error = "empty_geometry";
      r.error = error;
      r.message = out.message;
    }
    store.saveRender(r);
    log(
      `render.done render=${r.id} status=${r.status}${r.error ? ` error=${r.error}` : ""} ms=${out.durationMs} triangles=${r.stats?.triangles ?? 0}`,
    );
    for (const p of store.projects(LIMITS.projects)) if (p.step?.renderId === r.id) afterRender(p, r);
  }

  function failRender(r: Render, error: string) {
    r.status = "failed";
    r.error = error;
    r.finishedAt = iso();
    store.saveRender(r);
    for (const p of store.projects(LIMITS.projects)) if (p.step?.renderId === r.id) afterRender(p, r);
  }

  function checkRender(): boolean {
    const r = store.activeRender();
    if (!r) return false;
    const out = renderer.result(r.id);
    if (out) {
      renderer.remove(r.id);
      ingestRender(r, out);
      return false;
    }
    const age = now().getTime() - Date.parse(r.startedAt ?? r.createdAt);
    const waiting = renderer.waiting(r.id);
    if (waiting && age > renderPickupMs && renderer.withdraw(r.id)) {
      failRender(r, "renderer_failed");
      log(`render.withdrawn render=${r.id} (not picked up)`);
      return false;
    }
    if (!waiting && age > renderLostMs) {
      failRender(r, "renderer_failed");
      return false;
    }
    return true;
  }

  function dispatchRender() {
    const next = store.queuedRenders()[0];
    if (!next) return;
    if (!renderer.installed().ok) {
      for (const p of store.projects(LIMITS.projects))
        if (
          p.step?.kind === "render" &&
          p.step.waitReason !== "renderer_not_installed" &&
          BUSY_STATES.includes(p.state)
        ) {
          p.step.waitReason = "renderer_not_installed";
          save(p);
        }
      return;
    }
    const v = store.version(next.versionId);
    if (!v) return failRender(next, "renderer_failed");
    const g = guardScript(v.script);
    if (!g.ok) {
      next.message = g.statement ? `forbidden: ${g.statement}` : g.error;
      return failRender(next, "script_forbidden");
    }
    try {
      renderer.submit({ renderId: next.id, script: v.script, defines: next.defines });
    } catch (err) {
      log(`could not write render file render=${next.id}: ${err instanceof Error ? err.name : "error"}`);
      return;
    }
    next.status = "rendering";
    next.startedAt = iso();
    store.saveRender(next);
    for (const p of store.projects(LIMITS.projects))
      if (p.step?.renderId === next.id && p.step.waitReason) {
        p.step.waitReason = null;
        p.step.startedAt = next.startedAt;
        save(p);
      }
    log(`render.dispatch render=${next.id} defines=${next.defines.length}`);
    try {
      renderer.start();
    } catch {
      /* logged by the bridge */
    }
  }

  function sweep() {
    const t = now().getTime();
    if (t - lastSweep < 60 * 60_000) return;
    lastSweep = t;
    store.pruneRuns(new Date(t - 400 * 86_400_000).toISOString());
  }

  function tick() {
    if (ticking) return;
    ticking = true;
    try {
      sweep();
      if (!checkAi()) dispatchAi();
      if (!checkRender()) dispatchRender();
    } catch (err) {
      log(`tick failed: ${err instanceof Error ? err.name : "error"}`);
    } finally {
      ticking = false;
    }
  }

  // ------------------------------------------------------------------ views

  function renderView(r: Render | null) {
    if (!r) return null;
    const queued = r.status === "queued" ? store.queuedRenders().findIndex((x) => x.id === r.id) + 1 : 0;
    const base = `renders/${r.id}`;
    return {
      id: r.id,
      versionId: r.versionId,
      status: r.status,
      error: r.error,
      message: r.message,
      values: r.values,
      queuePosition: queued > 0 ? queued : null,
      stats: r.status === "ready" ? r.stats : null,
      files:
        r.status === "ready"
          ? {
              stl: `${base}/model.stl`,
              "3mf": `${base}/model.3mf`,
              previews: {
                iso: `${base}/preview/iso.png`,
                front: `${base}/preview/front.png`,
                side: `${base}/preview/side.png`,
                top: `${base}/preview/top.png`,
                sheet: `${base}/preview/sheet.png`,
              },
            }
          : null,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
    };
  }

  function versionSummary(v: Version) {
    const r = v.renderId ? store.render(v.renderId) : null;
    const verdict = v.review?.status === "pass" || v.review?.status === "fix" ? v.review.status : null;
    return {
      id: v.id,
      n: v.n,
      origin: v.origin,
      round: v.round,
      renderStatus: r?.status ?? null,
      reviewVerdict: verdict,
      previewRenderId: r?.status === "ready" ? r.id : null,
      createdAt: v.createdAt,
    };
  }

  function versionView(v: Version) {
    return {
      id: v.id,
      projectId: v.projectId,
      n: v.n,
      origin: v.origin,
      round: v.round,
      parentId: v.parentId,
      note: v.note,
      script: v.script,
      params: v.params,
      values: v.values,
      render: renderView(v.renderId ? store.render(v.renderId) : null),
      review: v.review,
      model: v.model,
      notes: v.notes,
      createdAt: v.createdAt,
    };
  }

  function publicStep(p: Project) {
    if (!p.step || !BUSY_STATES.includes(p.state)) return null;
    const { kind, round, queuedAt, startedAt, waitReason } = p.step;
    return { kind, round, queuedAt, startedAt, waitReason: waitReason as WaitReason | null };
  }

  function projectView(p: Project) {
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      state: p.state,
      step: publicStep(p),
      error: p.state === "failed" ? p.error : null,
      uploads: store.uploads(p.id).map(({ projectId: _projectId, ...u }) => u),
      spec: p.spec,
      currentVersionId: p.currentVersionId,
      versions: store.versions(p.id).map(versionSummary),
      presets: store.presets(p.id).map(({ projectId: _projectId, ...x }) => x),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  function projectSummary(p: Project) {
    const cur = p.currentVersionId ? store.version(p.currentVersionId) : null;
    const r = cur?.renderId ? store.render(cur.renderId) : null;
    return {
      id: p.id,
      name: p.name,
      state: p.state,
      error: p.state === "failed" ? p.error : null,
      currentVersionId: p.currentVersionId,
      versionCount: store.versionCount(p.id),
      previewRenderId: r?.status === "ready" ? r.id : null,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  function status() {
    const run = store.activeRun();
    const rinst = renderer.installed();
    const active = store.activeRender();
    const waitingAi = store.waitingAi().length;
    return {
      renderer: {
        installed: rinst.ok,
        openscad: rinst.openscad,
        queued: store.queuedRenders().length,
        active: active?.id ?? null,
      },
      runner: { installed: ai.installed() },
      ai: {
        queued: waitingAi,
        active: run ? { projectId: run.projectId, kind: run.kind, since: run.dispatchedAt } : null,
      },
      today: store.runsToday(localDay(now())),
      limits: LIMITS,
    };
  }

  /** Download name: <slug>-v<n>[-<hash6>].<ext>. */
  function downloadName(slug: string, v: Version, r: Render, ext: string) {
    const suffix = isDefault(v.params, r.values as Record<string, ParamValue>)
      ? ""
      : `-${r.cacheKey.slice(0, 6)}`;
    return `${slug}-v${v.n}${suffix}.${ext}`;
  }

  return {
    tick,
    startRead,
    generate,
    refine,
    cancel,
    retry,
    addManualVersion,
    requestRender,
    projectView,
    projectSummary,
    versionView,
    renderView,
    status,
    downloadName,
    assertIdle,
    audit,
  };
}

export type Pipeline = ReturnType<typeof createPipeline>;
