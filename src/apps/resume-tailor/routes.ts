import { execFile } from "node:child_process";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { DatabaseSync } from "node:sqlite";
import { defineAppRouter, type AppKv } from "../../core";
import { createPrivacyFiles, isPrivateDataProvider, PrivacyError } from "./aiPrivacy";
import { createJobService, ServiceError, type JobService } from "./jobs";
import {
  isFactId,
  isJobId,
  JOB_STATES,
  parseAnswersBody,
  parseCreateBody,
  parseFactCreate,
  parseFactPatch,
  parseFeedbackBody,
  parseJobPatch,
  type JobState,
  type Parsed,
} from "./model";
import { createRunnerFiles, DEFAULT_BUDGET_PATH, DEFAULT_ROOT, DEFAULT_TASK } from "./runnerFiles";
import { createStore, migrateApp } from "./store";

/** The private Commons origin: the only browser origin these routes accept (plus loopback in development). */
export const PRIVATE_ORIGIN = "https://server-pc.tail0e4194.ts.net:8445";
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

export interface ResumeDeps {
  db: DatabaseSync;
  kv: AppKv;
  env: (name: string) => string | undefined;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Starts the runner task. Default: `schtasks /run /tn <task>` on Windows, nothing elsewhere. */
  startTask?: () => void;
  /** Scheduler tick every 3 s (off in tests, which call `service.tick()`). */
  background?: boolean;
}

function defaultStarter(task: string, log: (m: string) => void) {
  return () => {
    if (process.platform !== "win32") return;
    execFile("schtasks.exe", ["/run", "/tn", task], { windowsHide: true, timeout: 15_000 }, (err) => {
      if (err) log(`schtasks /run failed: ${err.message.split("\n")[0]}`);
    });
  };
}

export function createResumeRouter(deps: ResumeDeps): { router: Router; service: JobService } {
  migrateApp(deps.db, deps.kv);
  const log = deps.log ?? ((msg: string) => console.log(`${new Date().toISOString()} resume-tailor: ${msg}`));
  const root = deps.env("COMMONS_RESUME_AI_DIR") ?? DEFAULT_ROOT;
  const task = deps.env("COMMONS_RESUME_AI_TASK") ?? DEFAULT_TASK;
  const days = Number(deps.env("COMMONS_RESUME_ARCHIVE_DAYS") ?? 90);
  const privateOrigin = deps.env("COMMONS_RESUME_PRIVATE_ORIGIN") ?? PRIVATE_ORIGIN;
  const service = createJobService({
    store: createStore(deps.db),
    kv: deps.kv,
    files: createRunnerFiles(root),
    budgetPath: deps.env("COMMONS_PLAN_BUDGET_PATH") ?? DEFAULT_BUDGET_PATH,
    startTask: deps.startTask ?? defaultStarter(task, log),
    now: deps.now,
    log,
    archiveDays: Number.isFinite(days) && days > 0 ? days : 90,
  });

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

  /** Runs `fn`, maps ServiceError to its status, kicks the scheduler after writes. */
  const handle =
    (fn: (req: Request) => unknown, { write = false, status = 200 } = {}) =>
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const out = fn(req);
        res.status(status).json({ ok: true, ...(out as object) });
        if (write) setImmediate(() => service.tick());
      } catch (err) {
        if (err instanceof ServiceError)
          res.status(err.status).json({ ok: false, error: err.code, ...err.extra });
        else next(err);
      }
    };
  const parsed = <T>(p: Parsed<T>): T => {
    if (!p.ok) {
      const { ok: _ok, status, ...rest } = p;
      throw new ServiceError(
        status,
        rest.error,
        rest.field ? { field: rest.field, ...(rest.max ? { max: rest.max } : {}) } : {},
      );
    }
    return p.value;
  };
  const jobId = (req: Request) => {
    const id = String(req.params.id);
    if (!isJobId(id)) throw new ServiceError(404, "not_found");
    return id;
  };
  const versionNo = (raw: unknown) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new ServiceError(400, "bad_request");
    return n;
  };

  router.get(
    "/status",
    handle(() => service.status()),
  );

  router.get(
    "/jobs",
    handle((req) => {
      const state = typeof req.query.state === "string" ? req.query.state : undefined;
      if (state !== undefined && !JOB_STATES.includes(state as JobState))
        throw new ServiceError(400, "bad_request");
      return service.list({ archived: req.query.archived === "1", state: state as JobState | undefined });
    }),
  );
  router.post(
    "/jobs",
    handle((req) => ({ jobs: service.create(parsed(parseCreateBody(req.body))) }), {
      write: true,
      status: 201,
    }),
  );
  router.get(
    "/jobs/:id",
    handle((req) => ({ job: service.get(jobId(req)) })),
  );
  router.patch(
    "/jobs/:id",
    handle((req) => ({ job: service.patch(jobId(req), parsed(parseJobPatch(req.body))) }), { write: true }),
  );
  router.delete(
    "/jobs/:id",
    handle(
      (req) => {
        service.remove(jobId(req));
        return {};
      },
      { write: true },
    ),
  );
  router.post(
    "/jobs/:id/answers",
    handle(
      (req) => {
        const body = parsed(parseAnswersBody(req.body));
        return { job: service.answer(jobId(req), body.answers, body.rewrite) };
      },
      { write: true },
    ),
  );
  router.post(
    "/jobs/:id/rewrite-now",
    handle((req) => ({ job: service.answer(jobId(req), [], true) }), { write: true }),
  );
  router.post(
    "/jobs/:id/feedback",
    handle(
      (req) => ({
        job: service.revise(jobId(req), "revise", parsed(parseFeedbackBody(req.body, { required: true }))),
      }),
      { write: true },
    ),
  );
  router.post(
    "/jobs/:id/redo",
    handle(
      (req) => ({
        job: service.revise(jobId(req), "redo", parsed(parseFeedbackBody(req.body, { required: false }))),
      }),
      { write: true },
    ),
  );
  router.post(
    "/jobs/:id/versions/:n/current",
    handle((req) => ({ job: service.setCurrent(jobId(req), versionNo(req.params.n)) }), { write: true }),
  );
  router.get(
    "/jobs/:id/diff",
    handle((req) => ({ diff: service.diff(jobId(req), versionNo(req.query.from), versionNo(req.query.to)) })),
  );
  for (const action of ["done", "archive", "cancel", "retry"] as const) {
    router.post(
      `/jobs/:id/${action}`,
      handle((req) => ({ job: service[action](jobId(req)) }), { write: true }),
    );
  }

  const factId = (req: Request) => {
    const id = String(req.params.id);
    if (!isFactId(id)) throw new ServiceError(404, "not_found");
    return id;
  };
  router.get(
    "/facts",
    handle(() => ({ facts: service.facts() })),
  );
  router.post(
    "/facts",
    handle((req) => ({ fact: service.addFact(parsed(parseFactCreate(req.body))) }), {
      write: true,
      status: 201,
    }),
  );
  router.patch(
    "/facts/:id",
    handle((req) => ({ fact: service.patchFact(factId(req), parsed(parseFactPatch(req.body))) }), {
      write: true,
    }),
  );
  router.delete(
    "/facts/:id",
    handle(
      (req) => {
        service.deleteFact(factId(req));
        return {};
      },
      { write: true },
    ),
  );

  // AI privacy: which providers may receive private data (Ve's switch; the runner enforces it).
  const privacy = createPrivacyFiles(root);
  router.get("/ai-privacy", (_req: Request, res: Response) => {
    res.json({ ok: true, ...privacy.state() });
  });
  router.put("/ai-privacy/:provider", (req: Request, res: Response) => {
    const provider = String(req.params.provider);
    if (provider === "claude") {
      res.status(409).json({ ok: false, error: "provider_fixed" });
      return;
    }
    if (!isPrivateDataProvider(provider)) {
      res.status(404).json({ ok: false, error: "not_found" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const keys = typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : ["?"];
    if (typeof body.allowed !== "boolean" || keys.some((k) => k !== "allowed")) {
      res.status(400).json({ ok: false, error: "bad_request", field: "allowed" });
      return;
    }
    const header = res.getHeader("X-Request-Id");
    const requestId = typeof header === "string" ? header : null;
    try {
      const r = privacy.set(provider, body.allowed, (deps.now?.() ?? new Date()).toISOString(), requestId);
      if (r.changed)
        log(
          `ai-privacy: ${provider} private data ${r.from ? "allowed" : "off"} -> ${body.allowed ? "allowed" : "off"}`,
        );
      res.json({ ok: true, changed: r.changed, ...r.state });
    } catch (err) {
      if (err instanceof PrivacyError) {
        log(`ai-privacy: ${provider} switch refused (${err.code})`);
        res.status(err.status).json({ ok: false, error: err.code });
        return;
      }
      throw err;
    }
  });

  router.use((_req: Request, res: Response) => res.status(404).json({ ok: false, error: "not_found" }));

  if (deps.background !== false) {
    setInterval(() => service.tick(), 3000).unref();
    setImmediate(() => service.tick());
  }
  return { router, service };
}

export default defineAppRouter(({ db, kv, env, log }) => createResumeRouter({ db, kv, env, log }).router);
