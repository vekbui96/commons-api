/** The homelab standards in commons-api: standard /api/health, X-Request-Id, JSON logs. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createLogger } from "../vendor/node-kit/index.ts";
import { openDatabase } from "../src/core/db";
import { discoverApps } from "../src/core/apps";
import { createServer } from "../src/server";
import { loadConfig, PAGES_ORIGIN } from "../src/config";
import { FIXTURE_APPS, OWNER, OWNER_HEADERS, TOKEN } from "./helpers";

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

async function boot(ownerLogin: string | null = OWNER) {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({ app: "commons-api", write: (l) => void lines.push(JSON.parse(l)) });
  const db = openDatabase(":memory:");
  const apps = await discoverApps(FIXTURE_APPS);
  const security = {
    allowedOrigins: loadConfig({ NODE_ENV: "test" }).allowedOrigins,
    privateNetworkOrigins: [PAGES_ORIGIN],
    ownerLogin,
    publicHost: null,
    selfIps: [],
    csrfToken: TOKEN,
  };
  const listener = createServer({ db, security, apps, log }).listen(0, "127.0.0.1");
  open.push(listener);
  await new Promise((r) => listener.once("listening", r));
  return { base: `http://127.0.0.1:${(listener.address() as AddressInfo).port}`, db, lines };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("standard health", () => {
  it("has ok, app, version and checks, plus the older fields, no-store", async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual([
      "ok",
      "app",
      "version",
      "service",
      "db",
      "schemaVersion",
      "apps",
      "appDbs",
      "warnings",
      "appHealth",
      "appAlerts",
      "checks",
    ]);
    expect(body).toMatchObject({
      ok: true,
      app: "commons-api",
      version: "dev",
      service: "commons",
      db: "ok",
      apps: ["echo"],
      checks: { db: { ok: true }, identity: { ok: true } },
    });
  });

  it("identity not loaded is reported but not unhealthy; a dead database is 503", async () => {
    const { base, db } = await boot(null);
    const waiting = await fetch(`${base}/api/health`);
    expect(waiting.status).toBe(200);
    expect(await waiting.json()).toMatchObject({
      ok: true,
      checks: { identity: { ok: false, detail: "owner login not loaded yet" } },
    });
    db.close();
    const dead = await fetch(`${base}/api/health`);
    expect(dead.status).toBe(503);
    expect(await dead.json()).toMatchObject({
      ok: false,
      service: "commons",
      db: "error",
      schemaVersion: null,
      checks: { db: { ok: false } },
    });
  });
});

describe("request ids and logs", () => {
  it("echoes a well-formed X-Request-Id, generates one otherwise, and logs one JSON line per request", async () => {
    const { base, lines } = await boot();
    const given = await fetch(`${base}/api/session?x=secret`, {
      headers: { ...OWNER_HEADERS, "X-Request-Id": "req-from-client-1" },
    });
    expect(given.headers.get("x-request-id")).toBe("req-from-client-1");
    const refused = await fetch(`${base}/api/apps/echo/ping`, { headers: { "X-Request-Id": "bad id" } });
    expect(refused.status).toBe(401);
    const generated = refused.headers.get("x-request-id")!;
    expect(generated).toMatch(/^[0-9a-f-]{36}$/);
    await settle();
    const access = lines.filter((l) => l.msg === "request");
    expect(access).toHaveLength(2);
    expect(access[0]).toMatchObject({
      app: "commons-api",
      level: "info",
      requestId: "req-from-client-1",
      method: "GET",
      path: "/api/session",
      status: 200,
    });
    expect(access[1]).toMatchObject({ requestId: generated, path: "/api/apps/echo/ping", status: 401 });
    const all = JSON.stringify(lines);
    expect(all).not.toContain(OWNER);
    expect(all).not.toContain("secret");
    expect(all).not.toContain(TOKEN);
  });
});

describe("error bodies", () => {
  it("answers a malformed JSON body with 400 bad_request and never logs or prints the body", async () => {
    const { base, lines } = await boot();
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const secret = "private-header@example.test";
      const res = await fetch(`${base}/api/apps/echo/note`, {
        method: "PUT",
        headers: {
          ...OWNER_HEADERS,
          Origin: "http://localhost:5173",
          "X-Commons-Token": TOKEN,
          "Content-Type": "application/json",
        },
        body: `{"email":"${secret}", oops`,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request" });
      await settle();
      expect(JSON.stringify(lines)).not.toContain(secret);
      expect(JSON.stringify(printed.mock.calls)).not.toContain(secret);
    } finally {
      printed.mockRestore();
    }
  });
});
