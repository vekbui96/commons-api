import path from "node:path";
import { createHash } from "node:crypto";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import type { DatabaseSync } from "node:sqlite";
import { defineAppRouter, type AppKv } from "../../core";
import { createRenderBridge, createRunnerBridge, type AiRunner, type RenderBackend } from "./bridges";
import { createStudioFiles, EXT, type RenderFile } from "./files";
import { cleanImage, IMAGE_TYPES, type ImageType } from "./images";
import {
  BUSY_STATES,
  cleanText,
  LIMITS,
  newPresetId,
  newProjectId,
  newUploadId,
  parsePresetBody,
  parseProjectCreate,
  parseProjectPatch,
  parseSpec,
  PRESET_ID,
  PROJECT_ID,
  RENDER_ID,
  slugify,
  specComplete,
  UPLOAD_ID,
  VERSION_ID,
  type Parsed,
} from "./model";
import { createPipeline, PipelineError, type Pipeline } from "./pipeline";
import { checkValues } from "./scad";
import { createStore, migrateApp, type Project, type Store, type Version } from "./store";

/** The private Commons origin: the only browser origin these routes accept (plus loopback in development). */
export const PRIVATE_ORIGIN = "https://server-pc.tail0e4194.ts.net:8445";
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

export const DEFAULT_AI_DIR = "D:\\services\\resume-ai";
export const DEFAULT_AI_TASK = "\\AI\\runner-background";
export const DEFAULT_RENDER_DIR = "D:\\services\\studio-render";
export const DEFAULT_RENDER_TASK = "\\Commons\\studio-render";

export interface StudioDeps {
  db: DatabaseSync;
  kv: AppKv;
  env: (name: string) => string | undefined;
  now?: () => Date;
  log?: (msg: string) => void;
  ai?: AiRunner;
  renderer?: RenderBackend;
  /** Scheduler tick every 2 s (tests turn it off and call `pipeline.tick()`). */
  background?: boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export function createStudioRouter(deps: StudioDeps): { router: Router; pipeline: Pipeline; store: Store } {
  migrateApp(deps.db, deps.kv);
  const log = deps.log ?? ((msg: string) => console.log(`${new Date().toISOString()} 3d-studio: ${msg}`));
  const now = () => (deps.now?.() ?? new Date()).toISOString();
  const privateOrigin = deps.env("COMMONS_STUDIO_PRIVATE_ORIGIN") ?? PRIVATE_ORIGIN;
  const dbPath = deps.env("COMMONS_DB_PATH") ?? path.join("data", "commons.db");
  const store = createStore(deps.db);
  const files = createStudioFiles(
    deps.env("COMMONS_STUDIO_DATA_DIR") ?? path.join(path.dirname(dbPath), "3d-studio"),
  );
  const ai =
    deps.ai ??
    createRunnerBridge(
      deps.env("COMMONS_STUDIO_AI_DIR") ?? DEFAULT_AI_DIR,
      deps.env("COMMONS_STUDIO_AI_TASK") ?? DEFAULT_AI_TASK,
      log,
    );
  const renderer =
    deps.renderer ??
    createRenderBridge(
      deps.env("COMMONS_STUDIO_RENDER_DIR") ?? DEFAULT_RENDER_DIR,
      deps.env("COMMONS_STUDIO_RENDER_TASK") ?? DEFAULT_RENDER_TASK,
      log,
    );
  const pipeline = createPipeline({ store, files, ai, renderer, now: deps.now, log });

  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== privateOrigin && !LOOPBACK_ORIGIN.test(origin)) {
      res.status(403).json({ ok: false, error: "origin_not_allowed" });
      return;
    }
    next();
  });

  const requestId = (res: Response) => {
    const h = res.getHeader("X-Request-Id");
    return typeof h === "string" ? h : null;
  };
  const sendError = (res: Response, err: unknown, next: NextFunction) => {
    if (err instanceof HttpError || err instanceof PipelineError)
      res.status(err.status).json({ ok: false, error: err.code, ...err.extra });
    else next(err);
  };
  /** JSON route: runs fn, answers { ok: true, ...out }, kicks the scheduler after writes. */
  const handle =
    (fn: (req: Request, res: Response) => unknown, status = 200) =>
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const out = fn(req, res);
        const code =
          typeof (out as { __status?: number }).__status === "number"
            ? (out as { __status: number }).__status
            : status;
        const { __status: _s, ...body } = out as Record<string, unknown>;
        res.status(code).json({ ok: true, ...body });
        if (req.method !== "GET") setImmediate(() => pipeline.tick());
      } catch (err) {
        sendError(res, err, next);
      }
    };
  const parsed = <T>(p: Parsed<T>): T => {
    if (!p.ok) {
      const { ok: _ok, error, ...rest } = p;
      throw new HttpError(400, error, rest);
    }
    return p.value;
  };
  const projectOf = (req: Request): Project => {
    const id = String(req.params.id);
    const p = PROJECT_ID.test(id) ? store.project(id) : null;
    if (!p) throw new HttpError(404, "not_found");
    return p;
  };
  const versionOf = (req: Request): Version => {
    const id = String(req.params.versionId);
    const v = VERSION_ID.test(id) ? store.version(id) : null;
    if (!v) throw new HttpError(404, "not_found");
    return v;
  };
  const view = (p: Project) => pipeline.projectView(store.project(p.id)!);

  // ------------------------------------------------------------------ status and projects

  router.get(
    "/status",
    handle(() => pipeline.status()),
  );

  router.get(
    "/projects",
    handle(() => ({
      projects: store.projects(LIMITS.projects).map(pipeline.projectSummary),
      limits: LIMITS,
    })),
  );

  router.post(
    "/projects",
    handle((req, res) => {
      const body = parsed(parseProjectCreate(req.body));
      if (store.projectCount() >= LIMITS.projects)
        throw new HttpError(409, "too_many_projects", { max: LIMITS.projects });
      const at = now();
      const p: Project = {
        id: newProjectId(),
        name: body.name,
        description: body.description,
        state: "draft",
        step: null,
        error: null,
        spec: null,
        currentVersionId: null,
        createdAt: at,
        updatedAt: at,
      };
      store.insertProject(p);
      pipeline.audit(p, "project.create", `descChars=${p.description.length}`, requestId(res));
      return { project: view(p) };
    }, 201),
  );

  router.get(
    "/projects/:id",
    handle((req) => ({ project: view(projectOf(req)) })),
  );

  router.patch(
    "/projects/:id",
    handle((req, res) => {
      const p = projectOf(req);
      const patch = parsed(parseProjectPatch(req.body));
      if (patch.name !== undefined) p.name = patch.name;
      if (patch.description !== undefined) p.description = patch.description;
      p.updatedAt = now();
      store.saveProject(p);
      pipeline.audit(p, "project.update", `fields=${Object.keys(patch).sort().join(",")}`, requestId(res));
      return { project: view(p) };
    }),
  );

  router.delete(
    "/projects/:id",
    handle((req, res) => {
      const p = projectOf(req);
      if (p.step?.runId && BUSY_STATES.includes(p.state)) {
        try {
          pipeline.cancel(p, requestId(res));
        } catch {
          /* already settled */
        }
      }
      store.deleteProject(p.id);
      files.removeProject(p.id);
      pipeline.audit(p, "project.delete", "", requestId(res));
      return {};
    }),
  );

  // ------------------------------------------------------------------ uploads

  const imageBody = express.raw({ type: [...IMAGE_TYPES], limit: LIMITS.uploadBytes });
  router.post(
    "/projects/:id/uploads",
    (req: Request, res: Response, next: NextFunction) =>
      imageBody(req, res, (err?: unknown) => {
        if (err && (err as { type?: string }).type === "entity.too.large") {
          res.status(413).json({ ok: false, error: "upload_too_large", max: LIMITS.uploadBytes });
          return;
        }
        next(err);
      }),
    handle((req, res) => {
      const p = projectOf(req);
      const type = String(req.headers["content-type"] ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (!(IMAGE_TYPES as readonly string[]).includes(type) || !Buffer.isBuffer(req.body))
        throw new HttpError(415, "image_required");
      if (p.state === "reading" || p.state === "reviewing") throw new HttpError(409, "busy");
      if (store.uploads(p.id).length >= LIMITS.uploads)
        throw new HttpError(409, "too_many_uploads", { max: LIMITS.uploads });
      const img = cleanImage(req.body, type as ImageType);
      if (!img) throw new HttpError(400, "invalid_image");
      if (img.width > LIMITS.uploadSide || img.height > LIMITS.uploadSide)
        throw new HttpError(400, "invalid_image", { max: LIMITS.uploadSide });
      const id = newUploadId();
      try {
        files.saveUpload(p.id, id, img.mimeType, img.bytes);
      } catch {
        throw new HttpError(500, "upload_write_failed");
      }
      const upload = {
        id,
        projectId: p.id,
        mimeType: img.mimeType,
        bytes: img.bytes.length,
        width: img.width,
        height: img.height,
        sha256: createHash("sha256").update(img.bytes).digest("hex"),
        createdAt: now(),
      };
      store.insertUpload(upload);
      p.updatedAt = now();
      store.saveProject(p);
      pipeline.audit(
        p,
        "upload.add",
        `upload=${id} type=${EXT[img.mimeType]} bytes=${img.bytes.length} stripped=${req.body.length - img.bytes.length} ${img.width}x${img.height}`,
        requestId(res),
      );
      const { projectId: _pid, ...u } = upload;
      return { upload: u, project: view(p) };
    }, 201),
  );

  router.get("/projects/:id/uploads/:uploadId", (req: Request, res: Response, next: NextFunction) => {
    try {
      const p = projectOf(req);
      const uid = String(req.params.uploadId);
      const u = UPLOAD_ID.test(uid) ? store.upload(p.id, uid) : null;
      const bytes = u ? files.readUpload(p.id, u.id, u.mimeType as ImageType) : null;
      if (!u || !bytes) throw new HttpError(404, "not_found");
      res.set("Content-Type", u.mimeType).set("X-Content-Type-Options", "nosniff").send(bytes);
    } catch (err) {
      sendError(res, err, next);
    }
  });

  router.delete(
    "/projects/:id/uploads/:uploadId",
    handle((req, res) => {
      const p = projectOf(req);
      const uid = String(req.params.uploadId);
      const u = UPLOAD_ID.test(uid) ? store.upload(p.id, uid) : null;
      if (!u) throw new HttpError(404, "not_found");
      if (p.state === "reading" || p.state === "modelling" || p.state === "reviewing")
        throw new HttpError(409, "busy");
      store.deleteUpload(u.id);
      files.removeUpload(p.id, u.id, u.mimeType as ImageType);
      p.updatedAt = now();
      store.saveProject(p);
      pipeline.audit(p, "upload.delete", `upload=${u.id}`, requestId(res));
      return { project: view(p) };
    }),
  );

  // ------------------------------------------------------------------ spec and the pipeline

  router.post(
    "/projects/:id/read",
    handle((req, res) => {
      const p = projectOf(req);
      pipeline.startRead(p, requestId(res));
      return { project: view(p), __status: 202 };
    }),
  );

  const storeSpec = (p: Project, input: unknown, res: Response) => {
    const spec = parsed(parseSpec(input, { strict: true, source: "user", now: now(), previous: p.spec }));
    p.spec = spec;
    if (p.state === "draft" || p.state === "failed" || p.state === "ready" || p.state === "spec_ready") {
      p.state = "spec_ready";
      p.error = null;
    }
    p.updatedAt = now();
    store.saveProject(p);
    pipeline.audit(p, "spec.update", `measurements=${spec.measurements.length}`, requestId(res));
  };

  router.put(
    "/projects/:id/spec",
    handle((req, res) => {
      const p = projectOf(req);
      pipeline.assertIdle(p);
      const body = (req.body ?? {}) as { spec?: unknown };
      storeSpec(p, body.spec, res);
      return { project: view(p) };
    }),
  );

  router.post(
    "/projects/:id/generate",
    handle((req, res) => {
      const p = projectOf(req);
      pipeline.assertIdle(p);
      const body = (req.body ?? {}) as { spec?: unknown };
      if (body.spec !== undefined) storeSpec(p, body.spec, res);
      if (!p.spec) throw new HttpError(409, "spec_incomplete", { field: "spec" });
      const done = specComplete(p.spec);
      if (!done.ok) throw new HttpError(409, done.error, done.field ? { field: done.field } : {});
      pipeline.generate(p, requestId(res));
      return { project: view(p), __status: 202 };
    }),
  );

  router.post(
    "/projects/:id/refine",
    handle((req, res) => {
      const p = projectOf(req);
      const body = (req.body ?? {}) as { versionId?: unknown; note?: unknown };
      const vid = typeof body.versionId === "string" ? body.versionId : "";
      const v = VERSION_ID.test(vid) ? store.version(vid) : null;
      if (!v || v.projectId !== p.id) throw new HttpError(400, "invalid_field", { field: "versionId" });
      if (typeof body.note !== "string") throw new HttpError(400, "missing_field", { field: "note" });
      const note = cleanText(body.note);
      if (!note) throw new HttpError(400, "missing_field", { field: "note" });
      if (note.length > LIMITS.note)
        throw new HttpError(400, "too_long", { field: "note", max: LIMITS.note });
      pipeline.refine(p, v, note, requestId(res));
      return { project: view(p), __status: 202 };
    }),
  );

  router.post(
    "/projects/:id/versions",
    handle((req, res) => {
      const p = projectOf(req);
      const body = (req.body ?? {}) as { script?: unknown };
      if (typeof body.script !== "string") throw new HttpError(400, "missing_field", { field: "script" });
      const script = body.script.replace(/\r\n/g, "\n");
      const v = pipeline.addManualVersion(p, script, requestId(res));
      return { version: pipeline.versionView(v), project: view(p) };
    }, 201),
  );

  router.post(
    "/projects/:id/cancel",
    handle((req, res) => {
      const p = projectOf(req);
      pipeline.cancel(p, requestId(res));
      return { project: view(p) };
    }),
  );

  router.post(
    "/projects/:id/retry",
    handle((req, res) => {
      const p = projectOf(req);
      pipeline.retry(p, requestId(res));
      return { project: view(p), __status: 202 };
    }),
  );

  // ------------------------------------------------------------------ presets

  router.post(
    "/projects/:id/presets",
    handle((req, res) => {
      const p = projectOf(req);
      const body = parsed(parsePresetBody(req.body));
      const v = p.currentVersionId ? store.version(p.currentVersionId) : null;
      if (!v) throw new HttpError(409, "no_version");
      if (store.presets(p.id).length >= LIMITS.presets)
        throw new HttpError(409, "too_many_presets", { max: LIMITS.presets });
      const checked = checkValues(v.params, body.values);
      if (!checked.ok) throw new HttpError(400, checked.error, { field: checked.field });
      const preset = {
        id: newPresetId(),
        projectId: p.id,
        name: body.name,
        values: checked.values,
        createdAt: now(),
      };
      store.insertPreset(preset);
      p.updatedAt = now();
      store.saveProject(p);
      pipeline.audit(
        p,
        "preset.add",
        `preset=${preset.id} values=${Object.keys(checked.values).length}`,
        requestId(res),
      );
      const { projectId: _pid, ...out } = preset;
      return { preset: out, project: view(p) };
    }, 201),
  );

  router.delete(
    "/presets/:presetId",
    handle((req, res) => {
      const id = String(req.params.presetId);
      const preset = PRESET_ID.test(id) ? store.preset(id) : null;
      const p = preset ? store.project(preset.projectId) : null;
      if (!preset || !p) throw new HttpError(404, "not_found");
      store.deletePreset(id);
      p.updatedAt = now();
      store.saveProject(p);
      pipeline.audit(p, "preset.delete", `preset=${id}`, requestId(res));
      return { project: view(p) };
    }),
  );

  // ------------------------------------------------------------------ versions and renders

  router.get(
    "/versions/:versionId",
    handle((req) => ({ version: pipeline.versionView(versionOf(req)) })),
  );

  router.post(
    "/versions/:versionId/render",
    handle((req, res) => {
      const v = versionOf(req);
      const body = (req.body ?? {}) as { values?: unknown };
      const { render, cached } = pipeline.requestRender(v, body.values ?? {});
      const p = store.project(v.projectId);
      if (p)
        pipeline.audit(
          p,
          "render.request",
          `version=${v.id} render=${render.id} cached=${cached}`,
          requestId(res),
        );
      return {
        version: pipeline.versionView(store.version(v.id)!),
        render: pipeline.renderView(store.render(render.id)),
        __status: cached ? 200 : 202,
      };
    }),
  );

  router.post(
    "/versions/:versionId/current",
    handle((req, res) => {
      const v = versionOf(req);
      const p = store.project(v.projectId);
      if (!p) throw new HttpError(404, "not_found");
      p.currentVersionId = v.id;
      p.updatedAt = now();
      store.saveProject(p);
      pipeline.audit(p, "version.current", `version=${v.id}`, requestId(res));
      return { project: view(p) };
    }),
  );

  router.get(
    "/renders/:renderId",
    handle((req) => {
      const id = String(req.params.renderId);
      const r = RENDER_ID.test(id) ? store.render(id) : null;
      if (!r) throw new HttpError(404, "not_found");
      return { render: pipeline.renderView(r) };
    }),
  );

  const sendRenderFile = (
    req: Request,
    res: Response,
    next: NextFunction,
    name: RenderFile,
    download: string | null,
  ) => {
    try {
      const id = String(req.params.renderId);
      const r = RENDER_ID.test(id) ? store.render(id) : null;
      if (!r || r.status !== "ready") throw new HttpError(404, "not_found");
      const bytes = files.readRender(r.projectId, r.id, name);
      if (!bytes) throw new HttpError(404, "not_found");
      const type = name.endsWith(".png") ? "image/png" : name.endsWith(".stl") ? "model/stl" : "model/3mf";
      res.set("Content-Type", type).set("X-Content-Type-Options", "nosniff");
      if (download) {
        const p = store.project(r.projectId);
        // A cached render can serve a later version with the same script: name it after the current one.
        const cur = p?.currentVersionId ? store.version(p.currentVersionId) : null;
        const v = cur?.renderId === r.id ? cur : store.version(r.versionId);
        const fname = v && p ? pipeline.downloadName(slugify(p.name), v, r, download) : `model.${download}`;
        res.set("Content-Disposition", `attachment; filename="${fname}"`);
      }
      res.send(bytes);
    } catch (err) {
      sendError(res, err, next);
    }
  };
  router.get("/renders/:renderId/model.stl", (req, res, next) =>
    sendRenderFile(req, res, next, "model.stl", "stl"),
  );
  router.get("/renders/:renderId/model.3mf", (req, res, next) =>
    sendRenderFile(req, res, next, "model.3mf", "3mf"),
  );
  router.get("/renders/:renderId/preview/:view.png", (req, res, next) => {
    const view = String(req.params.view);
    if (!["iso", "front", "side", "top", "sheet"].includes(view)) {
      res.status(404).json({ ok: false, error: "not_found" });
      return;
    }
    sendRenderFile(req, res, next, `${view}.png` as RenderFile, null);
  });

  router.use((_req: Request, res: Response) => res.status(404).json({ ok: false, error: "not_found" }));

  if (deps.background !== false) {
    setInterval(() => pipeline.tick(), 2000).unref();
    setImmediate(() => pipeline.tick());
  }
  return { router, pipeline, store };
}

export default defineAppRouter(({ db, kv, env, log }) => createStudioRouter({ db, kv, env, log }).router);
