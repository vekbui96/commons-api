import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { appDbWarnings, createAppDbs } from "../src/core/appDb";
import { openDatabase } from "../src/core/db";
import { OWNER_HEADERS, start, TOKEN } from "./helpers";

// The real src/apps behind core security, plus the own-database feature (consulting.db).
const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("consulting behind core security", () => {
  it("is owner only and writes need the CSRF token", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    const url = `${base}/api/apps/consulting`;
    expect((await fetch(`${url}/clients`)).status).toBe(401);
    expect((await fetch(`${url}/clients`, { headers: OWNER_HEADERS })).status).toBe(200);
    const noToken = await fetch(`${url}/clients`, {
      method: "POST",
      headers: { ...OWNER_HEADERS, Origin: "http://localhost:5173", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Example Client" }),
    });
    expect(noToken.status).toBe(403);
    const ok = await fetch(`${url}/clients`, {
      method: "POST",
      headers: {
        ...OWNER_HEADERS,
        Origin: "http://localhost:5173",
        "Content-Type": "application/json",
        "X-Commons-Token": TOKEN,
      },
      body: JSON.stringify({ name: "Example Client" }),
    });
    expect(ok.status).toBe(201);
  });

  it("health lists consulting.db and warns that it has no offsite copy", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    const health = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);
    expect(health.appDbs).toEqual([
      { app: "consulting", file: "consulting.db", offsite: false },
      { app: "nexus", file: "nexus.db", offsite: false },
    ]);
    expect(health.warnings).toEqual([
      "consulting.db has no offsite copy (local nightly backups only)",
      "nexus.db has no offsite copy (local nightly backups only)",
    ]);
    expect((health.checks as Record<string, unknown>)["app-dbs"]).toEqual({ ok: true });
  });

  it("health has an empty warnings list when no app has its own database", async () => {
    const { base } = await start();
    const health = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
    expect(health.appDbs).toEqual([]);
    expect(health.warnings).toEqual([]);
  });
});

describe("app databases (ctx.ownDb)", () => {
  it("opens <id>.db next to commons.db, separate from it, once", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "commons-appdb-"));
    dirs.push(dir);
    const main = openDatabase(path.join(dir, "data", "commons.db"));
    const dbs = createAppDbs(path.join(dir, "data", "commons.db"), {});
    const own = dbs.open("consulting");
    expect(dbs.open("consulting")).toBe(own);
    own.exec("CREATE TABLE consulting_x (v TEXT); INSERT INTO consulting_x VALUES ('made-up')");
    expect(existsSync(path.join(dir, "data", "consulting.db"))).toBe(true);
    // nothing of it in commons.db
    const tables = main.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'consulting%'").all();
    expect(tables).toEqual([]);
    dbs.closeAll();
    main.close();
    const reopened = new DatabaseSync(path.join(dir, "data", "consulting.db"), { readOnly: true });
    expect(reopened.prepare("SELECT v FROM consulting_x").all()).toEqual([{ v: "made-up" }]);
    reopened.close();
  });

  it("COMMONS_OFFSITE_DBS marks a file as offsite and drops the warning", () => {
    const dbs = createAppDbs(":memory:", { COMMONS_OFFSITE_DBS: "Consulting.db, other.db" });
    dbs.open("consulting");
    expect(dbs.list().map(({ app, file, offsite }) => ({ app, file, offsite }))).toEqual([
      { app: "consulting", file: "consulting.db", offsite: true },
    ]);
    expect(appDbWarnings(dbs.list())).toEqual([]);
    dbs.closeAll();
  });
});
