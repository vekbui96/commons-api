import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverApps } from "../src/core/apps";
import { openDatabase, schemaVersion } from "../src/core/db";
import { createServer } from "../src/server";
import { OWNER_HEADERS, start, TOKEN } from "./helpers";

// The real src/apps, mounted through discovery (core security in front), as in production.
const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");
const SECURITY = {
  allowedOrigins: [],
  privateNetworkOrigins: [],
  ownerLogin: null,
  publicHost: null,
  selfIps: [],
  csrfToken: TOKEN,
};

describe("todo behind core security", () => {
  it("is owner only, and writes need the CSRF token", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    const url = `${base}/api/apps/todo`;
    const day = `${url}/day/2026-12-27?today=2026-12-27`;
    expect((await fetch(day)).status).toBe(401);
    const other = { ...OWNER_HEADERS, "Tailscale-User-Login": "x@example.test" };
    expect((await fetch(day, { headers: other })).status).toBe(403);
    expect((await fetch(day, { headers: OWNER_HEADERS })).status).toBe(200);

    const headers = { ...OWNER_HEADERS, Origin: "http://localhost:5173", "Content-Type": "application/json" };
    const body = JSON.stringify({ id: "sample-item-1", text: "Sample", day: "2026-12-27" });
    expect((await fetch(`${url}/items`, { method: "POST", headers, body })).status).toBe(403);
    const withToken = { ...headers, "X-Commons-Token": TOKEN };
    expect((await fetch(`${url}/items`, { method: "POST", headers: withToken, body })).status).toBe(201);
  });
});

describe("todo migration of an existing database", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("adds only its own tables, keeps the other apps' data and runs once", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "todo-migrate-"));
    const file = path.join(dir, "commons.db");
    const all = await discoverApps(SRC_APPS);
    const boot = (apps: typeof all) => {
      const db = openDatabase(file);
      createServer({ db, security: SECURITY, apps, env: { COMMONS_DB_PATH: file } });
      const schema = db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all() as {
        name: string;
      }[];
      const rows = db.prepare("SELECT app_id, key, value, updated_at FROM app_kv ORDER BY app_id, key").all();
      return { db, schema, rows };
    };
    // The database as every app but this one leaves it (the schema that was live before it shipped).
    const before = boot(all.filter((a) => a.id !== "todo"));
    expect(before.schema.some((s) => s.name.startsWith("todo_"))).toBe(false);
    before.db.close();

    const after = boot(all);
    expect(schemaVersion(after.db)).toBe(1);
    expect(after.schema.filter((s) => !/todo_/.test(s.name))).toEqual(before.schema);
    expect(
      after.schema.filter((s) => /^todo_(items|repeats|repeat_rules|repeat_done)$/.test(s.name)),
    ).toHaveLength(4);
    const others = (after.rows as { app_id: string }[]).filter((r) => r.app_id !== "todo");
    expect(others).toEqual(before.rows);
    after.db.close();

    const again = boot(all);
    expect(again.schema).toEqual(after.schema);
    expect(again.rows).toEqual(after.rows);
    again.db.close();
  });
});
