import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// scripts/backup-db.mjs: the nightly local commons.db backup (task commons-api-backup).
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "backup-db.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(db: string, dest: string, keep = 2) {
  const r = spawnSync(
    process.execPath,
    ["--no-warnings", SCRIPT, "--db", db, "--dest", dest, "--keep", String(keep)],
    {
      encoding: "utf8",
    },
  );
  return { code: r.status, out: JSON.parse(r.stdout.trim()) as Record<string, unknown> };
}

describe("scripts/backup-db.mjs", () => {
  it("snapshots with VACUUM INTO, skips unchanged copies, rotates, and fails on a missing db", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "commons-backup-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "commons.db");
    const dest = path.join(dir, "backups");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('a');");

    const first = run(dbPath, dest);
    expect(first).toMatchObject({ code: 0, out: { ok: true, action: "saved", kept: 1 } });
    const saved = new DatabaseSync(path.join(dest, String(first.out.file)), { readOnly: true });
    expect(saved.prepare("SELECT v FROM t").all()).toEqual([{ v: "a" }]);
    saved.close();

    expect(run(dbPath, dest)).toMatchObject({ code: 0, out: { action: "unchanged", kept: 1 } });

    // two more changes with keep = 2: only the newest two remain (names are per second, so
    // fake an older name for the first one instead of sleeping)
    const [only] = readdirSync(dest);
    rmSync(path.join(dest, only!));
    writeFileSync(path.join(dest, "commons-20000101-000000.db"), "old");
    db.exec("INSERT INTO t VALUES ('b')");
    expect(run(dbPath, dest)).toMatchObject({ code: 0, out: { action: "saved", kept: 2 } });
    writeFileSync(path.join(dest, "commons-19990101-000000.db"), "older");
    db.exec("INSERT INTO t VALUES ('c')");
    const third = run(dbPath, dest);
    expect(third.out).toMatchObject({ action: "saved", kept: 2 });
    const left = readdirSync(dest).sort();
    expect(left).toHaveLength(2);
    expect(left).not.toContain("commons-19990101-000000.db");
    db.close();

    expect(run(path.join(dir, "missing.db"), dest)).toMatchObject({ code: 1, out: { ok: false } });
  });

  it("backs up several databases (commons.db + consulting.db), each rotated on its own, and fails on a missing one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "commons-backup-"));
    dirs.push(dir);
    const dest = path.join(dir, "backups");
    for (const name of ["commons", "consulting"]) {
      const db = new DatabaseSync(path.join(dir, `${name}.db`));
      db.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${name}');`);
      db.close();
    }
    const args = (...dbs: string[]) => [
      "--no-warnings",
      SCRIPT,
      ...dbs.flatMap((d) => ["--db", path.join(dir, d)]),
      "--dest",
      dest,
      "--keep",
      "2",
    ];
    const r = spawnSync(process.execPath, args("commons.db", "consulting.db"), { encoding: "utf8" });
    expect(r.status).toBe(0);
    const lines = r.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => [l.db, l.action])).toEqual([
      ["commons", "saved"],
      ["consulting", "saved"],
    ]);
    const files = readdirSync(dest).sort();
    expect(files.filter((f) => f.startsWith("commons-"))).toHaveLength(1);
    expect(files.filter((f) => f.startsWith("consulting-"))).toHaveLength(1);

    const bad = spawnSync(process.execPath, args("commons.db", "missing.db"), { encoding: "utf8" });
    expect(bad.status).toBe(1);
    const out = bad.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(out).toMatchObject([
      { ok: true, db: "commons", action: "unchanged" },
      { ok: false, db: "missing" },
    ]);
  });
});
