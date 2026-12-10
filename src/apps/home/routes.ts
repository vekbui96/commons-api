import { Router, type Request, type Response } from "express";
import { defineAppRouter, type AppContext } from "../../core";
import { HomeService, MAX_STREAMS, type Failure, type ServiceDeps, type StreamEvent } from "./service";
import { createStore, type HomeStore } from "./store";

/** The private Commons origin: the only browser origin these routes accept (plus loopback). */
export const PRIVATE_ORIGIN = "https://server-pc.tail0e4194.ts.net:8445";
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const HEARTBEAT_MS = 25_000;

export interface HomeDeps {
  env: (name: string) => string | undefined;
  store: HomeStore;
  log?: (msg: string) => void;
  who?: (req: Request) => string;
  now?: () => number;
  link?: ServiceDeps["link"];
  heartbeatMs?: number;
}

function sendFailure(res: Response, f: Failure) {
  if (f.retryAfter !== undefined) res.set("Retry-After", String(f.retryAfter));
  const body: Record<string, unknown> = { ok: false, error: f.error };
  if (f.detail !== undefined) body.detail = f.detail;
  if (f.haStatus !== undefined) body.haStatus = f.haStatus;
  res.status(f.status).json(body);
}

/** Builds the router and its service; the caller starts the service (the default export does). */
export function createHomeRouter(deps: HomeDeps): { router: Router; service: HomeService } {
  const log = deps.log ?? (() => undefined);
  const service = new HomeService({
    env: deps.env,
    store: deps.store,
    log,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.link ? { link: deps.link } : {}),
  });
  const privateOrigin = () => deps.env("COMMONS_HOME_PRIVATE_ORIGIN") ?? PRIVATE_ORIGIN;
  const who = deps.who ?? (() => "owner");

  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.headers.origin;
    // Core already refuses localhost origins in production.
    if (origin !== undefined && origin !== privateOrigin() && !LOOPBACK_ORIGIN.test(origin)) {
      res.status(403).json({ ok: false, error: "origin_not_allowed" });
      return;
    }
    next();
  });

  router.get("/health", (_req, res) => {
    res.json({ ok: true, ...service.healthBody() });
  });

  router.get("/devices", (_req, res) => {
    const off = service.notConfigured();
    if (off) return sendFailure(res, off);
    res.json({ ok: true, ...service.devicesBody() });
  });

  router.post("/devices/:id/actions", async (req, res, next) => {
    try {
      const requestId = res.getHeader("x-request-id");
      const result = await service.act(String(req.params.id ?? ""), req.body, {
        who: who(req),
        requestId: typeof requestId === "string" ? requestId : null,
      });
      if (!result.ok) return sendFailure(res, result);
      res.json({ ok: true, hub: result.hub, device: result.device, result: "accepted" });
    } catch (err) {
      next(err);
    }
  });

  router.get("/cameras/:id/snapshot", async (req, res, next) => {
    try {
      const result = await service.snapshot(String(req.params.id ?? ""), req.query.refresh === "1");
      if (!result.ok) return sendFailure(res, result);
      res.set({
        "Content-Type": result.type,
        "X-Snapshot-Taken-At": result.takenAt,
        "X-Content-Type-Options": "nosniff",
      });
      res.end(result.body);
    } catch (err) {
      next(err);
    }
  });

  router.get("/audit", (req, res) => {
    const off = service.notConfigured();
    if (off) return sendFailure(res, off);
    const n = Number(req.query.limit ?? "50");
    if (!Number.isInteger(n) || n < 1 || n > 200)
      return sendFailure(res, {
        ok: false,
        status: 400,
        error: "invalid_params",
        detail: "limit must be 1-200",
      });
    res.json({ ok: true, entries: service.recentAudit(n) });
  });

  router.get("/events", (req, res) => {
    const off = service.notConfigured();
    if (off) return sendFailure(res, off);
    if (service.streams() >= MAX_STREAMS) {
      log("event stream refused: too many");
      return sendFailure(res, { ok: false, status: 503, error: "too_many_streams" });
    }
    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const write = (e: StreamEvent) => {
      res.write(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
    };
    write({ event: "snapshot", data: service.devicesBody() });
    const unsubscribe = service.subscribe(write);
    const beat = setInterval(() => res.write(": ping\n\n"), deps.heartbeatMs ?? HEARTBEAT_MS);
    beat.unref();
    const end = () => {
      clearInterval(beat);
      unsubscribe();
    };
    req.on("close", end);
    res.on("error", end);
  });

  return { router, service };
}

export default defineAppRouter((ctx: AppContext) => {
  const { router, service } = createHomeRouter({
    env: ctx.env,
    store: createStore(() => ctx.ownDb()),
    log: ctx.log,
    who: (req) => ctx.caller(req),
  });
  ctx.reportHealth(() => service.health());
  service.start();
  return router;
});
