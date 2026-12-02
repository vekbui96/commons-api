#!/usr/bin/env node
// Nightly local backup of commons.db (task commons-api-backup, SYSTEM, daily 02:20;
// install with scripts/install-backup-task.ps1). Never writes to the live database:
//
//   1. opens commons.db READ-ONLY and takes `VACUUM INTO` a temp file next to the
//      backups (a consistent snapshot while commons-api keeps running; never a byte
//      copy, which could catch a half-applied WAL);
//   2. `PRAGMA integrity_check` on the copy; a bad copy is deleted and the run fails;
//   3. skips the copy when its SHA-256 equals the newest backup's;
//   4. keeps the newest --keep (default 30) commons-<stamp>.db files.
//
// The hub's off-site job (D:\hub\scripts\offsite-backup.ps1, 02:47) snapshots the
// same database into the private repo vekbui96/server-pc-backups on its own; this
// is the local, rotated copy. Prints one JSON line; exit 0 ok, 1 failed.
//
//   node --no-warnings scripts/backup-db.mjs [--db <commons.db>] [--dest <dir>] [--keep 30]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const db = path.resolve(opt("db", "D:\\services\\commons-api\\data\\commons.db"));
const dest = path.resolve(opt("dest", "D:\\services\\backups\\commons-api"));
const keep = Math.max(1, Number.parseInt(opt("keep", "30"), 10) || 30);
const NAME = /^commons-\d{8}-\d{6}\.db$/;

const report = (o) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...o })}\n`);
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const stamp = (d) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const backups = () =>
  readdirSync(dest)
    .filter((n) => NAME.test(n))
    .sort()
    .reverse();

let tmp = null;
try {
  if (!existsSync(db)) throw new Error(`no database at ${db}`);
  mkdirSync(dest, { recursive: true });
  tmp = path.join(dest, `.commons-${process.pid}.db.tmp`);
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
    report({ ok: true, action: "unchanged", newest, kept: backups().length });
    process.exit(0);
  }
  const name = `commons-${stamp(new Date())}.db`;
  renameSync(tmp, path.join(dest, name));
  tmp = null;
  const all = backups();
  for (const old of all.slice(keep)) rmSync(path.join(dest, old), { force: true });
  report({
    ok: true,
    action: "saved",
    file: name,
    bytes: statSync(path.join(dest, name)).size,
    kept: Math.min(all.length, keep),
  });
} catch (err) {
  if (tmp) rmSync(tmp, { force: true });
  report({ ok: false, error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
}
