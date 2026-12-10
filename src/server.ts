import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";
import { schemaVersion } from "./core/db";
import { appDbWarnings, createAppDbs, type AppDbs } from "./core/appDb";
import { createKv } from "./core/kv";
import { appPrefix, createEnvReader, type AppHealth, type DiscoveredApp } from "./core/apps";
import { originGuard, requireCsrf, requireOwner, type SecurityConfig } from "./core/security";
import { APP_NAME, silentLogger, VERSION, type Logger } from "./core/log";
import { callerOf, loadOperatorKeys, operatorOrOwner } from "./core/operator";
import { accessLog, healthHandler, requestId } from "../vendor/node-kit/index.ts";

export interface ServerDeps {
  db: DatabaseSync;
  security: SecurityConfig;
  apps: DiscoveredApp[];
  /** What apps read through ctx.env (COMMONS_* only). Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** JSON logger (access log, app logs). Default: writes nothing (tests). */
  log?: Logger;
  /** Apps' own database files (ctx.ownDb). Default: in-memory (tests). */
  appDbs?: AppDbs;
}

/** Reads one app's registered health signal; a throwing reporter reads as down (never a silent pass). */
function readAppHealth(fn: () => AppHealth): AppHealth {
  try {
    const h = fn();
    return { status: h.status, alert: h.alert, detail: h.detail ?? "", since: h.since ?? null };
  } catch (err) {
    return {
      status: "down",
      alert: true,
      detail: `health reporter failed (${err instanceof Error ? err.name : "unknown"})`,
      since: null,
    };
  }
}

function safeSchemaVersion(db: DatabaseSync): number | null {
  try {
    return schemaVersion(db);
  } catch {
    return null;
  }
}

/**
 * Builds the single Express app: the origin guard, the open health check, then
 * the owner-only routes (/api/session and every app router under /api/apps/<id>/).
 */
export function createServer({
  db,
  security,
  apps,
  env = process.env,
  log = silentLogger,
  appDbs = createAppDbs(":memory:", env),
}: ServerDeps): Express {
  const server = express();
  server.disable("x-powered-by");
  // Apps' health signals (ctx.reportHealth), filled as the app routers are created below.
  const appHealth = new Map<string, () => AppHealth>();
  const appHealthNow = () => new Map([...appHealth].map(([id, fn]) => [id, readAppHealth(fn)] as const));
  // Behind tailscale serve on loopback; never trust X-Forwarded-* for req.ip etc.
  server.set("trust proxy", false);
  // Accept or generate X-Request-Id (echoed), then one JSON access-log line per request (path without query).
  server.use(requestId(), accessLog(log));
  server.use("/api", originGuard(security));

  // Open: the front end uses it to decide whether private features show. The standard health shape
  // (ok, app, version, checks) plus the older fields the front end and the hub read (service, db,
  // schemaVersion, apps). 503 when the database does not answer.
  server.get(
    "/api/health",
    healthHandler(
      () => {
        const now = appHealthNow();
        return {
          app: APP_NAME,
          version: VERSION,
          checks: {
            db: () => void schemaVersion(db),
            identity: {
              critical: false,
              run: () => (security.ownerLogin ? true : { ok: false, detail: "owner login not loaded yet" }),
            },
            "app-dbs": {
              critical: false,
              run: () => {
                const bad = appDbs.list().filter(({ db: own }) => {
                  try {
                    own.prepare("SELECT 1").get();
                    return false;
                  } catch {
                    return true;
                  }
                });
                return bad.length
                  ? { ok: false, detail: `not answering: ${bad.map((d) => d.file).join(", ")}` }
                  : true;
              },
            },
            // One non-critical check per app that reports health: a heads-up, never a change to ok.
            ...Object.fromEntries(
              [...now].map(([id, h]) => [
                `app-${id}`.slice(0, 40), // node-kit check names: at most 40 chars
                {
                  critical: false,
                  run: () =>
                    h.alert || h.status === "degraded" ? { ok: false, detail: h.detail || h.status } : true,
                },
              ]),
            ),
          },
        };
      },
      (body) => {
        const now = appHealthNow();
        return {
          service: "commons",
          db: body.checks.db?.ok ? "ok" : "error",
          schemaVersion: body.checks.db?.ok ? safeSchemaVersion(db) : null,
          apps: apps.map((app) => app.id),
          appDbs: appDbs.list().map(({ app, file, offsite }) => ({ app, file, offsite })),
          warnings: appDbWarnings(appDbs.list()),
          appHealth: Object.fromEntries(now),
          appAlerts: [...now.values()].filter((h) => h.alert).length,
        };
      },
    ),
  );

  const owner: RequestHandler[] = [requireOwner(security), requireCsrf(security)];

  server.get("/api/session", ...owner, (req, res) => {
    res.set("Cache-Control", "no-store").json({
      ok: true,
      login: req.headers["tailscale-user-login"],
      csrfToken: security.csrfToken,
    });
  });

  // Narrow operator keys (src/core/operator.ts): a request with an Authorization header is checked there and
  // reaches only its app's declared routes; every other request goes through the owner chain.
  const operator = loadOperatorKeys(env, apps);
  for (const warning of operator.warnings) log.warn(warning);
  server.use(
    "/api/apps",
    operatorOrOwner({ keys: operator.keys, publicHost: () => security.publicHost, log }, owner),
    express.json({ limit: "1mb" }),
  );
  const readEnv = createEnvReader(env);
  for (const app of apps) {
    const appLog = log.child({ appId: app.id });
    const router = app.createRouter({
      id: app.id,
      kv: createKv(db, app.id),
      db,
      ownDb: () => appDbs.open(app.id),
      env: readEnv,
      log: (msg) => appLog.info(msg),
      caller: callerOf,
      reportHealth: (fn) => void appHealth.set(app.id, fn),
    });
    server.use(appPrefix(app.id), router);
  }

  server.use("/api", (_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  // Errors: never Express's default handler, which prints err.stack, and a JSON parse error's
  // message quotes part of the request body (private resume data). Log the error's name only.
  const onError: ErrorRequestHandler = (err: unknown, _req, res, next) => {
    if (res.headersSent) return next(err);
    const type = (err as { type?: unknown } | null)?.type;
    if (type === "entity.parse.failed") {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    if (type === "entity.too.large") {
      res.status(413).json({ error: "input_too_large" });
      return;
    }
    log.error("unhandled error", { error: err instanceof Error ? err.name : "unknown" });
    res.status(500).json({ error: "internal_error" });
  };
  server.use(onError);

  return server;
}
