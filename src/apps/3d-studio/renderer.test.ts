import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guardScript } from "./scad";

// renderer/render-lib.ps1 repeats the API's script guard and -D checks; these keep the two in step.
// The last test renders a real tiny cube through render-job.ps1 (-Direct), only on Windows where the
// pinned OpenSCAD is installed (or COMMONS_TEST_OPENSCAD points at an openscad.exe).

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RENDERER = path.join(ROOT, "renderer");
const SHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";
const available = spawnSync(SHELL, ["-NoProfile", "-Command", "exit 0"]).status === 0;
const CONFIG = JSON.parse(readFileSync(path.join(RENDERER, "config.json"), "utf8")) as { openscad: string };
const OPENSCAD = process.env.COMMONS_TEST_OPENSCAD ?? CONFIG.openscad;
const canRender = process.platform === "win32" && available && existsSync(OPENSCAD);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "studio-renderer-"));
  dirs.push(d);
  return d;
};
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

function ps(command: string) {
  const r = spawnSync(
    SHELL,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
    {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 240_000,
    },
  );
  if (r.status !== 0) throw new Error(`powershell failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

const SCRIPTS = [
  "cube(10);",
  '// include <x>\n/* use <y> */\necho("import surface");\ncube(1);',
  "included = 1; user = 2; file_count = 3; if (file == 1) cube(1);",
  "include <MCAD/boxes.scad>\ncube(1);",
  "  use\t<lib.scad>;",
  'import("x.stl");',
  'surface(file = "h.dat");',
  'linear_extrude(1) import_dxf("a.dxf");',
  'x = dxf_dim(file="a.dxf");',
  'm = foo(file = "a");',
  "cube(1);\ninclude<x>",
  'echo("open string);',
  "/* never closed",
];

describe.skipIf(!available)("renderer/render-lib.ps1", { timeout: 240_000 }, () => {
  it("refuses exactly what the API's guard refuses", () => {
    const dir = temp();
    const file = path.join(dir, "cases.json");
    writeFileSync(file, JSON.stringify(SCRIPTS), "utf8");
    const out = ps(
      `$ErrorActionPreference='Stop'; . ${q(path.join(RENDERER, "render-lib.ps1"))}; ` +
        `$c = [IO.File]::ReadAllText(${q(file)}) | ConvertFrom-Json; ` +
        `ConvertTo-Json -Compress -InputObject @($c | ForEach-Object { Get-ScadForbidden $_ })`,
    );
    const fromPs = JSON.parse(out) as string[];
    const fromTs = SCRIPTS.map((s) => {
      const g = guardScript(s);
      return g.ok ? "" : g.error === "script_forbidden" ? g.statement : "unterminated";
    });
    expect(fromPs).toEqual(fromTs);
  });

  it("checks render jobs: ids, -D names and plain literal values only", () => {
    const dir = temp();
    const id = "str_0123456789abcdef";
    const jobs = [
      { version: 1, renderId: id, script: "cube(w);", defines: [{ name: "w", value: "12.5" }] },
      { version: 1, renderId: id, script: "cube(1);", defines: [{ name: "s", value: '"Lid A"' }] },
      { version: 1, renderId: id, script: "cube(1);", defines: [{ name: "w", value: '1); import("x' }] },
      { version: 1, renderId: id, script: "cube(1);", defines: [{ name: "w;x", value: "1" }] },
      { version: 1, renderId: id, script: "cube(1);", defines: [{ name: "s", value: '"a\\"b"' }] },
      { version: 1, renderId: "str_bad", script: "cube(1);", defines: [] },
      { version: 1, renderId: id, script: "include <x>", defines: [] },
      { version: 2, renderId: id, script: "cube(1);", defines: [] },
    ];
    const file = path.join(dir, "jobs.json");
    writeFileSync(file, JSON.stringify(jobs), "utf8");
    const out = ps(
      `$ErrorActionPreference='Stop'; . ${q(path.join(RENDERER, "render-lib.ps1"))}; ` +
        `$j = [IO.File]::ReadAllText(${q(file)}) | ConvertFrom-Json; ` +
        `ConvertTo-Json -Compress -InputObject @($j | ForEach-Object { $r = Test-RenderJob $_ '${id}'; if ($r.Ok) { 'ok:' + ((Get-OpenScadArgs $r.Defines) -join ' ') } else { $r.Reason } })`,
    );
    expect(JSON.parse(out)).toEqual([
      "ok:-o model.stl -o model.3mf --backend Manifold -D w=12.5 model.scad",
      'ok:-o model.stl -o model.3mf --backend Manifold -D s="Lid A" model.scad',
      "define value",
      "define name",
      "define value",
      "renderId",
      "forbidden:include",
      "version",
    ]);
  });

  it.skipIf(!canRender)("renders a tiny cube with OpenSCAD (Direct mode)", () => {
    const root = temp();
    mkdirSync(path.join(root, "queue"), { recursive: true });
    const cfg = { ...CONFIG, openscad: OPENSCAD, timeoutSeconds: 60 };
    const cfgFile = path.join(root, "config.json");
    writeFileSync(cfgFile, JSON.stringify(cfg), "utf8");
    const ok = "str_00000000000000a1";
    const bad = "str_00000000000000b2";
    const job = (renderId: string, script: string, defines: { name: string; value: string }[] = []) =>
      writeFileSync(
        path.join(root, "queue", `${renderId}.json`),
        JSON.stringify({ version: 1, renderId, script, defines }),
      );
    job(ok, "size = 5; // [1:20]\ncube(size);", [{ name: "size", value: "8" }]);
    job(bad, "use <x.scad>\ncube(1);");
    ps(
      `& ${q(path.join(RENDERER, "render-job.ps1"))} -Root ${q(root)} -RunnerBin ${q(path.join(ROOT, "runner"))} ` +
        `-ConfigPath ${q(cfgFile)} -Direct -Once -IdleSeconds 0`,
    );
    const result = (id: string) =>
      JSON.parse(readFileSync(path.join(root, "out", id, "result.json"), "utf8").replace(/^\uFEFF/, "")) as {
        outcome: string;
        renderId: string;
      };
    expect(result(ok)).toMatchObject({ outcome: "ok", renderId: ok });
    const stl = readFileSync(path.join(root, "out", ok, "model.stl"), "utf8");
    expect(stl).toMatch(/^solid/);
    expect(stl).toContain("8"); // the -D value reached the model
    expect(existsSync(path.join(root, "out", ok, "model.3mf"))).toBe(true);
    expect(result(bad)).toMatchObject({ outcome: "script_forbidden" });
  });
});
