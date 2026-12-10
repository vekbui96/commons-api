import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Router } from "express";
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { AppKv } from "./kv";
import type { Caller, OperatorRoute } from "./operator";

/**
 * What the core hands each app's router factory. Apps never open their own
 * database, port or server: they get these shared pieces from the one entry
 * point. (Auth will be added here later.)
 */
export interface AppContext {
  /** The app's id, equal to its folder name and to its web app id when paired. */
  id: string;
  /** Key-value storage scoped to this app. */
  kv: AppKv;
  /** The shared database, for apps that outgrow the KV store. Prefix any tables with the app id. */
  db: DatabaseSync;
  /**
   * Opens (once) this app's OWN SQLite file, `<id>.db` next to commons.db, for data that must not
   * be in commons.db (commons.db is copied offsite unencrypted). The app migrates it itself (its
   * `PRAGMA user_version`). Health lists it (`appDbs`) and warns while it has no offsite copy.
   */
  ownDb(): DatabaseSync;
  /**
   * Reads a `COMMONS_*` environment variable (trimmed; empty or unset is
   * undefined), so apps get their config without importing src/config.ts.
   * Read at call time. Any other name throws: apps never read arbitrary env.
   */
  env(name: string): string | undefined;
  /**
   * Writes one JSON log line for this app (`{ ts, level, app, msg, appId }`). Ids, counts, codes and
   * timings only: never text from requests or stored data, never personal data.
   */
  log(msg: string): void;
  /**
   * Who made this request: "owner" (Tailscale identity + CSRF, the default) or "operator" (the app's narrow
   * operator key, only on the routes the app declared in `defineAppRouter(factory, { operatorRoutes })`).
   */
  caller(req: IncomingMessage): Caller;
  /**
   * Registers this app's health signal (the last call wins). Core reports it in `/api/health` as
   * `appHealth.<id>`, counts `alert: true` in `appAlerts`, and adds a non-critical check `app-<id>`.
   * The function must be cheap and synchronous; if it throws, health shows the app as down.
   */
  reportHealth(fn: () => AppHealth): void;
}

/** An app's health signal (contract: "GET /api/health", appHealth). */
export interface AppHealth {
  status: "ok" | "starting" | "degraded" | "down" | "misconfigured" | "disabled";
  /** Ops should raise an alert (not just a heads-up). */
  alert: boolean;
  /** A short reason: no request text, no personal data. */
  detail?: string;
  /** When the current status began (ISO time), or null. */
  since?: string | null;
}

const ENV_NAME = /^COMMONS_[A-Z0-9_]+$/;

/** The `env` accessor apps get in their context, over a given environment. */
export function createEnvReader(source: NodeJS.ProcessEnv = process.env): AppContext["env"] {
  return (name) => {
    if (!ENV_NAME.test(name)) throw new Error(`apps may only read COMMONS_* variables (asked for ${name})`);
    const value = source[name]?.trim();
    return value ? value : undefined;
  };
}

/** An app's server module (server/src/apps/<id>/routes.ts) default-exports one of these. */
export type AppRouterFactory = ((ctx: AppContext) => Router) & {
  /** Routes a narrow operator key may call (core enforces it; see src/core/operator.ts). */
  readonly operatorRoutes?: readonly OperatorRoute[];
};

export interface AppRouterOptions {
  /** Routes (relative to the app's mount) that the app's operator key may call. Default: none. */
  operatorRoutes?: readonly OperatorRoute[];
}

/** Identity helper so app routers are type-checked where they are written (plus optional operator routes). */
export function defineAppRouter(
  factory: (ctx: AppContext) => Router,
  options: AppRouterOptions = {},
): AppRouterFactory {
  const routes = options.operatorRoutes ?? [];
  return Object.assign((ctx: AppContext) => factory(ctx), { operatorRoutes: routes });
}

export interface DiscoveredApp {
  id: string;
  createRouter: AppRouterFactory;
  operatorRoutes: readonly OperatorRoute[];
}

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Finds every `<appsDir>/<id>/routes.ts` (or `routes.js` in the compiled build)
 * and imports its router factory.
 */
export async function discoverApps(appsDir: string): Promise<DiscoveredApp[]> {
  if (!existsSync(appsDir)) return [];
  const apps: DiscoveredApp[] = [];
  const folders = readdirSync(appsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  for (const id of folders) {
    const file = ["routes.ts", "routes.js"]
      .map((name) => path.join(appsDir, id, name))
      .find((candidate) => existsSync(candidate));
    if (!file) continue;
    if (!ID_PATTERN.test(id)) {
      throw new Error(`server app folder "${id}" must be kebab-case`);
    }
    const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
    if (typeof mod.default !== "function") {
      throw new Error(`apps/${id}/routes must default-export a router factory`);
    }
    const createRouter = mod.default as AppRouterFactory;
    apps.push({ id, createRouter, operatorRoutes: createRouter.operatorRoutes ?? [] });
  }
  return apps;
}

/** The URL prefix an app's router is mounted under. */
export function appPrefix(id: string): string {
  return `/api/apps/${id}`;
}
