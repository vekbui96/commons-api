/**
 * Narrow operator keys (docs/api-contract.md "Operator keys"; consulting's rules in
 * docs/consulting-contract.md "Operator key").
 *
 * An app may declare a short list of its routes (method + path pattern) that a bearer key may call. Core:
 * - finds the key by comparing SHA-256 digests in constant time (only the hash is configured:
 *   COMMONS_<APP>_OPERATOR_KEY_SHA256);
 * - refuses it with an Origin header (the operator is never a browser), through Funnel, or on an unexpected
 *   Host;
 * - lets it reach ONLY that app's declared routes (403 operator_scope otherwise, every other app included);
 * - rate-limits refused keys and calls with a valid key;
 * - logs every refusal (code, method, path, request id; never the key).
 * A request it lets through skips the owner identity and CSRF checks and is marked as the operator's
 * (AppContext.caller). Requests without an Authorization header never reach this code's checks.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Request, RequestHandler } from "express";
import { getRequestId, type Logger } from "../../vendor/node-kit/index.ts";

/** One route an operator key may call, relative to the app's mount (`/api/apps/<id>`). */
export interface OperatorRoute {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Anchored pattern over the path after `/api/apps/<id>`, e.g. /^\/runs\/[^/]+$/. */
  path: RegExp;
}

export interface OperatorKey {
  app: string;
  /** SHA-256 of the key (32 bytes). */
  sha256: Buffer;
  routes: readonly OperatorRoute[];
}

export type Caller = "owner" | "operator";

export interface OperatorConfig {
  keys: OperatorKey[];
  /** The 8445 Host (read on every request; null: only the loopback names are accepted). */
  publicHost: () => string | null;
  log: Logger;
  /** Refused keys allowed per window before every bearer call waits. */
  maxFailures?: number;
  /** Calls with a valid key allowed per window. */
  maxCalls?: number;
  windowMs?: number;
  now?: () => number;
}

const HASH_HEX = /^[0-9a-f]{64}$/;
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

/** The env variable that holds an app's operator key hash. */
export function operatorEnvName(appId: string): string {
  return `COMMONS_${appId.toUpperCase().replace(/-/g, "_")}_OPERATOR_KEY_SHA256`;
}

export function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

/**
 * The configured keys: one per app that declares operator routes and has a well-formed hash. Problems
 * (malformed hash, a hash for an app without operator routes) come back as warnings: nothing fails silently.
 */
export function loadOperatorKeys(
  env: NodeJS.ProcessEnv,
  apps: { id: string; operatorRoutes: readonly OperatorRoute[] }[],
): { keys: OperatorKey[]; warnings: string[] } {
  const keys: OperatorKey[] = [];
  const warnings: string[] = [];
  for (const app of apps) {
    const name = operatorEnvName(app.id);
    const raw = env[name]?.trim().toLowerCase();
    if (!raw) continue;
    if (!app.operatorRoutes.length) {
      warnings.push(`${name} is set but app ${app.id} declares no operator routes; ignored`);
      continue;
    }
    if (!HASH_HEX.test(raw)) {
      warnings.push(`${name} is not 64 hex characters; the ${app.id} operator key is disabled`);
      continue;
    }
    keys.push({ app: app.id, sha256: Buffer.from(raw, "hex"), routes: app.operatorRoutes });
  }
  return { keys, warnings };
}

const operatorRequests = new WeakSet<IncomingMessage>();

/** Who made this request: "operator" when an operator key let it through, else "owner". */
export function callerOf(req: IncomingMessage): Caller {
  return operatorRequests.has(req) ? "operator" : "owner";
}

/** A sliding window of timestamps. */
function windowCounter(windowMs: number, now: () => number) {
  const hits: number[] = [];
  const prune = () => {
    const cutoff = now() - windowMs;
    while (hits.length && hits[0]! <= cutoff) hits.shift();
  };
  return {
    count() {
      prune();
      return hits.length;
    },
    add() {
      prune();
      hits.push(now());
    },
    /** Seconds until the oldest hit leaves the window. */
    retryAfter() {
      prune();
      return hits.length ? Math.max(1, Math.ceil((hits[0]! + windowMs - now()) / 1000)) : 1;
    },
  };
}

/**
 * On /api/apps: a request with an Authorization header is handled here (let through as the operator, or
 * refused); any other request goes on to `owner` (the identity + CSRF chain).
 */
export function operatorOrOwner(cfg: OperatorConfig, owner: RequestHandler[]): RequestHandler {
  const now = cfg.now ?? Date.now;
  const windowMs = cfg.windowMs ?? 60_000;
  const maxFailures = cfg.maxFailures ?? 10;
  const maxCalls = cfg.maxCalls ?? 300;
  const failures = windowCounter(windowMs, now);
  const calls = windowCounter(windowMs, now);

  const runOwner: RequestHandler = (req, res, next) => {
    let i = 0;
    const step = (err?: unknown) => {
      if (err !== undefined) return next(err);
      const h = owner[i++];
      if (!h) return next();
      h(req, res, step);
    };
    step();
  };

  return (req, res, next) => {
    const auth = req.headers.authorization;
    if (auth === undefined) return runOwner(req, res, next);

    const refuse = (status: number, code: string, extra: Record<string, unknown> = {}) => {
      cfg.log.warn("operator call refused", {
        code,
        status,
        method: req.method,
        path: req.baseUrl + req.path,
        requestId: getRequestId(req),
        ...extra,
      });
      res.status(status).set("Cache-Control", "no-store").json({ ok: false, error: code });
    };

    if (failures.count() >= maxFailures) {
      res.set("Retry-After", String(failures.retryAfter()));
      return refuse(429, "operator_rate_limited", { reason: "failures" });
    }
    const match = /^Bearer ([A-Za-z0-9._~+/=-]{16,256})$/.exec(auth);
    const digest = match ? sha256(match[1]!) : null;
    // Compare against every key (constant time per key), so timing does not tell which app matched.
    let key: OperatorKey | null = null;
    for (const k of cfg.keys) {
      if (digest && timingSafeEqual(digest, k.sha256) && !key) key = k;
    }
    if (!key) {
      failures.add();
      return refuse(401, "operator_key_invalid", {
        reason: !match ? "malformed" : cfg.keys.length ? "unknown_key" : "no_key_configured",
      });
    }
    if (req.headers.origin !== undefined) return refuse(403, "operator_origin_refused", { keyApp: key.app });
    if (req.headers["tailscale-funnel-request"] !== undefined)
      return refuse(403, "operator_via_funnel", { keyApp: key.app });
    const host = req.headers.host ?? "";
    const publicHost = cfg.publicHost();
    if (!LOOPBACK_HOST.test(host) && !(publicHost && host.toLowerCase() === publicHost.toLowerCase()))
      return refuse(403, "operator_wrong_host", { keyApp: key.app });
    if (!inScope(req, key)) return refuse(403, "operator_scope", { keyApp: key.app });
    if (calls.count() >= maxCalls) {
      res.set("Retry-After", String(calls.retryAfter()));
      return refuse(429, "operator_rate_limited", { keyApp: key.app, reason: "calls" });
    }
    calls.add();
    operatorRequests.add(req);
    next();
  };
}

/** The request (mounted at /api/apps) is one of the key's app routes: exact method, anchored path. */
function inScope(req: Request, key: OperatorKey): boolean {
  const prefix = `/${key.app}`;
  const p = req.path;
  if (!p.startsWith(`${prefix}/`)) return false;
  const rest = p.slice(prefix.length);
  return key.routes.some((r) => r.method === req.method && r.path.test(rest));
}
