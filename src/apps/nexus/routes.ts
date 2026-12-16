/**
 * Project Nexus (Ve's ESP32 companion): state for the device, behind the nexus-gateway.
 * Contract: docs/api-contract.md "nexus" = D:\projects\nexus\docs\protocol.md section 4.
 *
 * Two kinds of caller:
 * - the gateway, with the narrow operator key (core enforces OPERATOR_ROUTES): verify, context, turns,
 *   facts, notes, tasks, outbox + ack + events, device logs, health. The gateway-only routes refuse the
 *   owner (403 operator_only), so a browser never acks or drains a device's messages.
 * - the owner (tailnet identity + CSRF, the future Nexus page): devices, character, prefs, notes, tasks,
 *   facts, history, device logs, a test notification.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { defineAppRouter, type Caller, type OperatorRoute } from "../../core";
import { DEFAULT_STATUS_PATH } from "./hub";
import {
  asBody,
  CLIENT_ID,
  DEVICE_ID,
  EMOTIONS,
  factKey,
  FieldError,
  id,
  LIMITS,
  MAC,
  newDeviceId,
  NONCE,
  oneOf,
  parseCharacter,
  parsePrefs,
  PRIORITIES,
  TASK_KINDS,
  TASK_STATUSES,
  tags,
  text,
  logCode,
  type Body,
} from "./model";
import { createRunner, DEFAULT_AI_DIR, DEFAULT_AI_TASK, DEFAULT_BUDGET_PATH, type AskRunner } from "./runner";
import { b64url, newSecret, sealSecret } from "./secrets";
import { NexusService, type OutboxEvent } from "./service";
import { createStore, migrateApp, type Device, type Store } from "./store";
import type { DatabaseSync } from "node:sqlite";
import type { HealthMessage } from "./hub";

/** Routes the gateway's operator key may call (relative to /api/apps/nexus). */
export const OPERATOR_ROUTES: readonly OperatorRoute[] = [
  { method: "POST", path: /^\/devices\/verify\/?$/ },
  { method: "GET", path: /^\/devices\/[^/]+\/context\/?$/ },
  { method: "POST", path: /^\/devices\/[^/]+\/turns\/?$/ },
  { method: "POST", path: /^\/devices\/[^/]+\/facts\/?$/ },
  { method: "POST", path: /^\/notes\/?$/ },
  { method: "POST", path: /^\/tasks\/?$/ },
  { method: "GET", path: /^\/devices\/[^/]+\/outbox\/?$/ },
  { method: "POST", path: /^\/devices\/[^/]+\/outbox\/ack\/?$/ },
  { method: "GET", path: /^\/devices\/[^/]+\/events\/?$/ },
  { method: "POST", path: /^\/devices\/[^/]+\/logs\/?$/ },
  { method: "GET", path: /^\/health\/?$/ },
];
/** Of those, the ones the owner may also call. */
const SHARED = new Set(["/notes", "/tasks", "/health"]);

export const PRIVATE_ORIGIN = "https://server-pc.tail0e4194.ts.net:8445";
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const HEARTBEAT_MS = 25_000;
const MAX_STREAMS = 10;

export interface NexusDeps {
  db: DatabaseSync;
  env: (name: string) => string | undefined;
  log?: (msg: string) => void;
  caller?: (req: Request) => Caller;
  now?: () => Date;
  runner?: AskRunner;
  heartbeatMs?: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export function createNexusRouter(deps: NexusDeps): { router: Router; service: NexusService; store: Store } {
  migrateApp(deps.db);
  const log = deps.log ?? (() => undefined);
  const now = () => deps.now?.() ?? new Date();
  const iso = () => now().toISOString();
  const store = createStore(deps.db);
  const runner =
    deps.runner ??
    createRunner(
      deps.env("COMMONS_NEXUS_AI_DIR") ?? DEFAULT_AI_DIR,
      deps.env("COMMONS_NEXUS_AI_TASK") ?? DEFAULT_AI_TASK,
      log,
    );
  const service = new NexusService({
    store,
    env: deps.env,
    runner,
    log,
    now,
    hubStatusPath: deps.env("COMMONS_NEXUS_HUB_STATUS") ?? DEFAULT_STATUS_PATH,
    budgetPath: deps.env("COMMONS_NEXUS_BUDGET_PATH") ?? DEFAULT_BUDGET_PATH,
  });
  const callerOf = deps.caller ?? (() => "owner" as const);
  const privateOrigin = () => deps.env("COMMONS_NEXUS_PRIVATE_ORIGIN") ?? PRIVATE_ORIGIN;
  let streams = 0;

  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== privateOrigin() && !LOOPBACK_ORIGIN.test(origin)) {
      res.status(403).json({ ok: false, error: "origin_not_allowed" });
      return;
    }
    const operatorRoute = OPERATOR_ROUTES.some((r) => r.method === req.method && r.path.test(req.path));
    if (callerOf(req) === "operator") {
      // Defence in depth: core already limits the key to OPERATOR_ROUTES.
      if (!operatorRoute) {
        res.status(403).json({ ok: false, error: "operator_scope" });
        return;
      }
    } else if (operatorRoute && !SHARED.has(req.path.replace(/\/$/, ""))) {
      res.status(403).json({ ok: false, error: "operator_only" });
      return;
    }
    next();
  });

  const handle =
    (fn: (req: Request, res: Response) => Record<string, unknown> | number, status = 200) =>
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const out = fn(req, res);
        if (typeof out === "number") return; // the handler answered itself
        res.status(typeof out._status === "number" ? out._status : status);
        delete out._status;
        res.json({ ok: true, ...out });
      } catch (err) {
        if (err instanceof FieldError)
          res.status(err.status).json({ ok: false, error: err.code, field: err.field });
        else if (err instanceof HttpError) res.status(err.status).json({ ok: false, error: err.code });
        else next(err);
      }
    };
  const body = (req: Request): Body => asBody(req.body ?? {});
  const param = (req: Request, name: string) => String(req.params[name] ?? "");
  const limitOf = (req: Request, def = 50, max = 200) => {
    const v = req.query.limit;
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new FieldError("limit");
    return n;
  };
  const queryDevice = (req: Request): string | undefined => {
    const v = req.query.device;
    if (v === undefined || v === "") return undefined;
    if (typeof v !== "string" || !DEVICE_ID.test(v)) throw new FieldError("device");
    return v;
  };
  /** A known device; `active` also refuses a revoked one (403 device_revoked). */
  const device = (deviceId: string, active = true): Device => {
    const d = DEVICE_ID.test(deviceId) ? store.device(deviceId) : null;
    if (!d) throw new HttpError(404, "device_unknown");
    if (active && d.revokedAt) throw new HttpError(403, "device_revoked");
    return d;
  };
  const gatewayDevice = (req: Request) => {
    const d = device(param(req, "id"));
    store.seen(d.id, iso());
    return d;
  };

  // ================================================================ gateway (operator key)

  router.post(
    "/devices/verify",
    handle((req) => {
      const b = body(req);
      const deviceId = id(b, "device", DEVICE_ID) as string;
      const nonce = id(b, "nonce", NONCE) as string;
      const mac = id(b, "mac", MAC) as string;
      const ts = b.ts;
      if (typeof ts !== "number" || !Number.isInteger(ts) || ts < 0) throw new FieldError("ts");
      const r = service.verify(deviceId, nonce, ts, mac);
      return r.ok ? { device: r.device } : { _status: 200, ok: false, reason: r.reason };
    }),
  );

  router.get(
    "/devices/:id/context",
    handle((req) => {
      gatewayDevice(req);
      const d = param(req, "id");
      const turns = store.turns(d, Math.ceil(LIMITS.recentInContext / 2)).reverse();
      const recent = turns
        .flatMap((t) => [
          { role: "user", text: t.user },
          { role: "assistant", text: t.assistant },
        ])
        .filter((m) => m.text)
        .slice(-LIMITS.recentInContext);
      return {
        character: store.character(),
        prefs: store.prefs(),
        summary: store.summary(d),
        recent,
        facts: store.facts(LIMITS.factsInContext).map((f) => f.text),
      };
    }),
  );

  router.post(
    "/devices/:id/turns",
    handle((req) => {
      const d = gatewayDevice(req);
      const b = body(req);
      const turn = id(b, "turn", CLIENT_ID) as string;
      const user = text(b, "user", LIMITS.turnText, { allowEmpty: true }) ?? "";
      const assistant = text(b, "assistant", LIMITS.turnText, { allowEmpty: true }) ?? "";
      const emotion = oneOf(b, "emotion", EMOTIONS) ?? null;
      const summary = text(b, "summary", LIMITS.summary);
      const added = store.addTurn({ device: d.id, turn, user, assistant, emotion, at: iso() });
      if (summary !== undefined) store.setSummary(d.id, summary, iso());
      return { _status: added ? 201 : 200, duplicate: !added };
    }),
  );

  router.post(
    "/devices/:id/facts",
    handle((req) => {
      const d = gatewayDevice(req);
      const list = body(req).facts;
      if (!Array.isArray(list) || list.length > LIMITS.factsPerCall) throw new FieldError("facts");
      const clean = list.map((f) => {
        if (typeof f !== "string") throw new FieldError("facts");
        const t = text({ f }, "f", LIMITS.fact);
        if (!t) throw new FieldError("facts");
        return t;
      });
      let added = 0;
      for (const f of clean) if (store.addFact(factKey(f), f, d.id, iso())) added++;
      if (added) log(`facts: ${added} added from ${d.id}`);
      return { added, duplicate: clean.length - added };
    }),
  );

  router.get(
    "/devices/:id/outbox",
    handle((req) => {
      const d = gatewayDevice(req);
      const raw = req.query.after;
      const after = raw === undefined || raw === "" ? 0 : Number(raw);
      if (!Number.isInteger(after) || after < 0) throw new FieldError("after");
      const items = store.pending(d.id, after, LIMITS.outboxPage + 1);
      const more = items.length > LIMITS.outboxPage;
      const page = items.slice(0, LIMITS.outboxPage);
      return {
        items: page.map((i) => ({ cursor: i.cursor, message: i.message })),
        cursor: page.length ? page[page.length - 1]!.cursor : after,
        more,
        health: service.health(),
      };
    }),
  );

  router.post(
    "/devices/:id/outbox/ack",
    handle((req) => {
      const d = gatewayDevice(req);
      const ids = body(req).ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > LIMITS.ackIds) throw new FieldError("ids");
      for (const i of ids) if (typeof i !== "string" || !CLIENT_ID.test(i)) throw new FieldError("ids");
      const r = store.ack(d.id, ids as string[], now().getTime());
      if (r.unknown.length) log(`outbox ack from ${d.id}: ${r.unknown.length} unknown ids`);
      return { acked: r.acked, unknown: r.unknown };
    }),
  );

  router.get("/devices/:id/events", (req, res) => {
    let d: Device;
    try {
      d = gatewayDevice(req);
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.status).json({ ok: false, error: err.code });
        return;
      }
      throw err;
    }
    if (streams >= MAX_STREAMS) {
      log("event stream refused: too many");
      res.status(503).json({ ok: false, error: "too_many_streams" });
      return;
    }
    streams++;
    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const send = (event: string, data: unknown) =>
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("ready", { device: d.id, pending: store.pendingCount(d.id) });
    const h = service.health();
    if (h) send("health", h);
    const onOutbox = (e: OutboxEvent) => {
      if (e.device === d.id) send("outbox", { cursor: e.item.cursor, message: e.item.message });
    };
    const onHealth = (m: HealthMessage) => send("health", m);
    service.events.on("outbox", onOutbox);
    service.events.on("health", onHealth);
    const beat = setInterval(() => res.write(": ping\n\n"), deps.heartbeatMs ?? HEARTBEAT_MS);
    beat.unref();
    let closed = false;
    const end = () => {
      if (closed) return;
      closed = true;
      streams--;
      clearInterval(beat);
      service.events.off("outbox", onOutbox);
      service.events.off("health", onHealth);
    };
    req.on("close", end);
    res.on("error", end);
  });

  router.post(
    "/devices/:id/logs",
    handle((req) => {
      const d = gatewayDevice(req);
      const entries = body(req).entries;
      if (!Array.isArray(entries) || !entries.length || entries.length > LIMITS.logEntries)
        throw new FieldError("entries");
      const at = now().getTime();
      const rows = entries.map((e) => {
        const b = asBody(e);
        const level = oneOf(b, "level", ["warn", "error"] as const, true)!;
        const msg = text(b, "msg", LIMITS.logMsg, { required: true })!;
        let ctx: string | null = null;
        if (b.ctx !== undefined && b.ctx !== null) {
          ctx = JSON.stringify(b.ctx);
          if (typeof b.ctx !== "object" || ctx.length > 1000) throw new FieldError("ctx");
        }
        return { device: d.id, level, msg, ctx, at };
      });
      store.addLogs(rows);
      for (const r of rows) log(`device ${r.level} ${d.id}: ${logCode(r.msg)}`);
      return { stored: rows.length };
    }),
  );

  router.get(
    "/health",
    handle(() => {
      const h = service.appHealth();
      const devices = store.devices();
      return {
        ok: h.status === "ok",
        app: "nexus",
        status: h.status,
        alert: h.alert,
        detail: h.detail ?? "",
        since: h.since ?? null,
        checks: h.checks,
        devices: { total: devices.length, active: devices.filter((x) => !x.revokedAt).length },
        outbox: { pending: store.pendingCount() },
        tasks: store.countTasks(),
        budget: service.budget(),
        hub: service.health()?.overall ?? null,
      };
    }),
  );

  // ================================================================ shared (gateway + owner)

  router.post(
    "/notes",
    handle((req) => {
      const b = body(req);
      const isOperator = callerOf(req) === "operator";
      const dev = id(b, "device", DEVICE_ID, isOperator);
      if (dev) device(dev, isOperator);
      const noteId = id(b, "id", CLIENT_ID) as string;
      const existing = store.note(noteId);
      if (existing) return { note: existing, duplicate: true };
      const note = {
        id: noteId,
        device: dev ?? null,
        text: text(b, "text", LIMITS.noteText, { required: true })!,
        tags: tags(b),
        at: iso(),
      };
      store.addNote(note);
      log(`note ${noteId} added${dev ? ` from ${dev}` : ""}`);
      return { _status: 201, note, duplicate: false };
    }),
  );

  router.post(
    "/tasks",
    handle((req) => {
      const b = body(req);
      const isOperator = callerOf(req) === "operator";
      const dev = id(b, "device", DEVICE_ID, isOperator);
      if (dev) device(dev);
      const taskId = id(b, "id", CLIENT_ID) as string;
      const existing = store.task(taskId);
      if (existing) return { task: existing.id, status: existing.status, duplicate: true };
      const kind = oneOf(b, "kind", TASK_KINDS, true)!;
      const t = text(b, "text", LIMITS.taskText, { required: true })!;
      if (kind === "request") {
        log(`task ${taskId} kind request refused: not implemented yet`);
        throw new HttpError(501, "not_implemented");
      }
      store.addTask({ id: taskId, device: dev ?? null, kind, text: t, at: iso() });
      service.taskCreated(store.task(taskId)!);
      return { _status: 201, task: taskId, status: "queued", duplicate: false };
    }),
  );

  // ================================================================ owner (the Nexus page)

  router.get(
    "/devices",
    handle(() => ({ devices: store.devices() })),
  );

  router.post(
    "/devices",
    handle((req) => {
      const key = service.deviceKey();
      if (!key) throw new HttpError(503, "not_configured");
      const b = body(req);
      const name = text(b, "name", LIMITS.deviceName, { required: true })!;
      let deviceId = newDeviceId();
      while (store.device(deviceId)) deviceId = newDeviceId();
      const secret = newSecret();
      store.addDevice({
        id: deviceId,
        name,
        character: store.character().id,
        secret: sealSecret(key, deviceId, secret),
        at: iso(),
      });
      log(`device ${deviceId} created`);
      return { _status: 201, device: store.device(deviceId), secret: b64url(secret) };
    }),
  );

  router.post(
    "/devices/:id/revoke",
    handle((req) => {
      const d = device(param(req, "id"), false);
      const dropped = d.revokedAt ? 0 : store.revokeDevice(d.id, iso());
      log(`device ${d.id} revoked (${dropped} pending messages dropped)`);
      return { device: store.device(d.id), dropped };
    }),
  );

  router.get(
    "/character",
    handle(() => ({ character: store.character() })),
  );
  router.put(
    "/character",
    handle((req) => {
      const c = parseCharacter(body(req), store.character());
      store.setCharacter(c);
      log(`character updated (${c.id})`);
      return { character: c };
    }),
  );

  router.get(
    "/prefs",
    handle(() => ({ prefs: store.prefs() })),
  );
  router.put(
    "/prefs",
    handle((req) => {
      const p = parsePrefs(body(req), store.prefs());
      store.setPrefs(p);
      log("prefs updated");
      return { prefs: p };
    }),
  );

  router.get(
    "/notes",
    handle((req) => ({ notes: store.notes(limitOf(req), queryDevice(req)) })),
  );
  router.delete(
    "/notes/:noteId",
    handle((req) => {
      const n = param(req, "noteId");
      if (!CLIENT_ID.test(n) || !store.deleteNote(n)) throw new HttpError(404, "not_found");
      log(`note ${n} deleted`);
      return {};
    }),
  );

  router.get(
    "/tasks",
    handle((req) => {
      const st = req.query.status;
      if (st !== undefined && (typeof st !== "string" || !(TASK_STATUSES as readonly string[]).includes(st)))
        throw new FieldError("status");
      return { tasks: store.tasks(limitOf(req), st as (typeof TASK_STATUSES)[number] | undefined) };
    }),
  );
  router.get(
    "/tasks/:taskId",
    handle((req) => {
      const t = CLIENT_ID.test(param(req, "taskId")) ? store.task(param(req, "taskId")) : null;
      if (!t) throw new HttpError(404, "not_found");
      return { task: t };
    }),
  );
  router.post(
    "/tasks/:taskId/cancel",
    handle((req) => {
      const t = CLIENT_ID.test(param(req, "taskId")) ? store.task(param(req, "taskId")) : null;
      if (!t) throw new HttpError(404, "not_found");
      if (t.status !== "queued" && t.status !== "waiting" && t.status !== "running")
        throw new HttpError(409, "task_finished");
      const r = service.cancelTask(t);
      if (r === "running") throw new HttpError(409, "task_running");
      return { task: r };
    }),
  );

  router.get(
    "/facts",
    handle((req) => ({ facts: store.facts(limitOf(req, 100, 500)) })),
  );
  router.delete(
    "/facts/:factId",
    handle((req) => {
      const n = Number(param(req, "factId"));
      if (!Number.isInteger(n) || n < 1 || !store.deleteFact(n)) throw new HttpError(404, "not_found");
      log(`fact ${n} deleted`);
      return {};
    }),
  );

  router.get(
    "/history",
    handle((req) => {
      const before = req.query.before;
      if (before !== undefined && (typeof before !== "string" || Number.isNaN(Date.parse(before))))
        throw new FieldError("before");
      return { turns: store.turns(queryDevice(req) ?? null, limitOf(req), before as string | undefined) };
    }),
  );

  router.get(
    "/logs",
    handle((req) => ({ entries: store.logs(limitOf(req), queryDevice(req)) })),
  );

  router.post(
    "/test-notification",
    handle((req) => {
      const b = body(req);
      const dev = id(b, "device", DEVICE_ID, false);
      const targets = dev ? [device(dev)] : store.activeDevices();
      if (!targets.length) throw new HttpError(409, "no_devices");
      const priority = oneOf(b, "priority", PRIORITIES) ?? "normal";
      const title = text(b, "title", LIMITS.title) ?? "Test notification";
      const msgBody = text(b, "body", LIMITS.body) ?? "Hello from Commons.";
      const queued = targets.map((d) => {
        const item = service.notify(
          d.id,
          { priority, title, body: msgBody, source: "system", reaction: "happy" },
          true,
        )!;
        return { device: d.id, id: item.id, cursor: item.cursor };
      });
      log(`test notification queued for ${queued.length} devices`);
      return { _status: 201, queued };
    }),
  );

  return { router, service, store };
}

export default defineAppRouter(
  (ctx) => {
    const { router, service } = createNexusRouter({
      db: ctx.ownDb(),
      env: ctx.env,
      log: ctx.log,
      caller: (req) => ctx.caller(req),
    });
    ctx.reportHealth(() => service.appHealth());
    service.start();
    return router;
  },
  { operatorRoutes: OPERATOR_ROUTES },
);
