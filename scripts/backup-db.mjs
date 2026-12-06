#!/usr/bin/env node
// Nightly local backup of commons.db and the apps' own databases (consulting.db) (task
// commons-api-backup, SYSTEM, daily 02:20; install with scripts/install-backup-task.ps1).
// Never writes to the live databases. For each --db (repeatable; default commons.db):
//
//   1. opens commons.db READ-ONLY and takes `VACUUM INTO` a temp file next to the
//      backups (a consistent snapshot while commons-api keeps running; never a byte
//      copy, which could catch a half-applied WAL);
//   2. `PRAGMA integrity_check` on the copy; a bad copy is deleted and the run fails;
//   3. skips the copy when its SHA-256 equals the newest backup's;
//   4. keeps the newest --keep (default 30) <name>-<stamp>.db files (name = the file's base name,
//      so commons-<stamp>.db and consulting-<stamp>.db rotate separately).
//
// The hub's off-site job (D:\hub\scripts\offsite-backup.ps1, 02:47) snapshots the
// same database into the private repo vekbui96/server-pc-backups on its own; this
// is the local, rotated copy. consulting.db is deliberately NOT in that offsite job (client data;
// the offsite repo is unencrypted): these local copies are its only backup for now.
// Prints one JSON line per database; exit 0 when all are ok, 1 when any failed (a missing
// database is a failure, never a silent skip).
//
//   node --no-warnings scripts/backup-db.mjs [--db <commons.db>]... [--dest <dir>] [--keep 30]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const dbArgs = args.flatMap((a, i) => (a === "--db" && args[i + 1] !== undefined ? [args[i + 1]] : []));
const dbs = (dbArgs.length ? dbArgs : ["D:\\services\\commons-api\\data\\commons.db"]).map((d) =>
  path.resolve(d),
);
const dest = path.resolve(opt("dest", "D:\\services\\backups\\commons-api"));
const keep = Math.max(1, Number.parseInt(opt("keep", "30"), 10) || 30);

const report = (o) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...o })}\n`);
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const stamp = (d) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function backupOne(db) {
  const base = path.basename(db).replace(/\.db$/i, "");
  if (!/^[A-Za-z0-9_-]+$/.test(base)) throw new Error(`unexpected database name ${path.basename(db)}`);
  const NAME = new RegExp(`^${base}-\\d{8}-\\d{6}\\.db$`);
  const backups = () =>
    readdirSync(dest)
      .filter((n) => NAME.test(n))
      .sort()
      .reverse();
  let tmp = null;
  try {
    if (!existsSync(db)) throw new Error(`no database at ${db}`);
    mkdirSync(dest, { recursive: true });
    tmp = path.join(dest, `.${base}-${process.pid}.db.tmp`);
    rmSync(tmp, { force: true });

    const src = new DatabaseSync(db, { readOnly: true });
    try {
      src.exec("PRAGMA busy_timeout = 10000");
      src.prepare("VACUUM INTO ?").run(tmp);
    } finally {
      src.close();
    }

    const copy = new DatabaseSync(tmp, { readOnly: true });
    let check;
    try {
      check = copy.prepare("PRAGMA integrity_check").all();
    } finally {
      copy.close();
    }
    const ok = check.length === 1 && Object.values(check[0])[0] === "ok";
    if (!ok) throw new Error("integrity_check failed on the snapshot");

    const hash = sha(tmp);
    const newest = backups()[0];
    if (newest && sha(path.join(dest, newest)) === hash) {
      rmSync(tmp, { force: true });
      report({ ok: true, db: base, action: "unchanged", newest, kept: backups().length });
      return true;
    }
    const name = `${base}-${stamp(new Date())}.db`;
    renameSync(tmp, path.join(dest, name));
    tmp = null;
    const all = backups();
    for (const old of all.slice(keep)) rmSync(path.join(dest, old), { force: true });
    report({
      ok: true,
      db: base,
      action: "saved",
      file: name,
      bytes: statSync(path.join(dest, name)).size,
      kept: Math.min(all.length, keep),
    });
    return true;
  } catch (err) {
    if (tmp) rmSync(tmp, { force: true });
    report({ ok: false, db: base, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

let failed = 0;
for (const db of dbs) if (!backupOne(db)) failed++;
process.exit(failed ? 1 : 0);
