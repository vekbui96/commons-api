import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Router } from "express";
import { openDatabase } from "../src/core/db";
import { defineAppRouter, type AppHealth, type DiscoveredApp } from "../src/core/apps";
import { createServer } from "../src/server";
import { OWNER, OWNER_HEADERS, start, TOKEN } from "./helpers";

// The real home router behind core security, and the core's appHealth / appAlerts in /api/health.
const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

describe("home behind core security", () => {
  it("is owner only, and unconfigured it reports disabled (never an alert)", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    expect((await fetch(`${base}/api/apps/home/devices`)).status).toBe(401);
    const owner = await fetch(`${base}/api/apps/home/health`, { headers: OWNER_HEADERS });
    expect(owner.status).toBe(200);
    expect(await owner.json()).toMatchObject({ ok: true, status: "disabled", configured: false });
    // a write needs the CSRF token (core), before the app runs
    const write = await fetch(`${base}/api/apps/home/devices/light.x/actions`, {
      method: "POST",
      headers: { ...OWNER_HEADERS, Origin: "http://localhost:5173", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(write.status).toBe(403);

    const health = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);
    expect((health.appHealth as Record<string, AppHealth>).home).toMatchObject({
      status: "disabled",
      alert: false,
    });
    expect(health.appAlerts).toBe(0);
    expect((health.checks as Record<string, unknown>)["app-home"]).toEqual({ ok: true });
  });
});

async function serve(apps: DiscoveredApp[]) {
  const db = openDatabase(":memory:");
  const security = {
    allowedOrigins: [],
    privateNetworkOrigins: [],
    ownerLogin: OWNER,
    publicHost: null,
    selfIps: [],
    csrfToken: TOKEN,
  };
  const listener = createServer({ db, security, apps, env: { NODE_ENV: "test" } }).listen(0, "127.0.0.1");
  open.push(listener);
  await new Promise((r) => listener.once("listening", r));
  return `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
}

const reporting = (id: string, fn: () => AppHealth): DiscoveredApp => ({
  id,
  operatorRoutes: [],
  createRouter: defineAppRouter((ctx) => {
    ctx.reportHealth(fn);
    return Router();
  }),
});

describe("core: app health signals in /api/health", () => {
  it("counts alerts, adds non-critical checks and never changes ok", async () => {
    const base = await serve([
      reporting("alpha", () => ({
        status: "down",
        alert: true,
        detail: "hub away for 6 min",
        since: "2026-12-10T00:00:00.000Z",
      })),
      reporting("beta", () => ({ status: "degraded", alert: false, detail: "half there" })),
      reporting("gamma", () => ({ status: "ok", alert: false })),
      reporting("delta", () => {
        throw new TypeError("boom");
      }),
    ]);
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.appAlerts).toBe(2);
    expect(body.appHealth).toEqual({
      alpha: { status: "down", alert: true, detail: "hub away for 6 min", since: "2026-12-10T00:00:00.000Z" },
      beta: { status: "degraded", alert: false, detail: "half there", since: null },
      gamma: { status: "ok", alert: false, detail: "", since: null },
      delta: { status: "down", alert: true, detail: "health reporter failed (TypeError)", since: null },
    });
    const checks = body.checks as Record<string, { ok: boolean; detail?: string }>;
    expect(checks["app-alpha"]).toEqual({ ok: false, detail: "hub away for 6 min" });
    expect(checks["app-beta"]).toEqual({ ok: false, detail: "half there" });
    expect(checks["app-gamma"]).toEqual({ ok: true });
    expect(checks["app-delta"]?.ok).toBe(false);
  });

  it("is empty when no app reports", async () => {
    const body = (await (await fetch(`${await serve([])}/api/health`)).json()) as Record<string, unknown>;
    expect(body.appHealth).toEqual({});
    expect(body.appAlerts).toBe(0);
  });
});
