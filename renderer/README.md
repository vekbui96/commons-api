# 3D studio renderer

Turns an OpenSCAD script from the `3d-studio` app into `model.stl` + `model.3mf`, one render at a
time, in a sandbox. commons-api never runs OpenSCAD itself: it writes a job file and starts a task.

## Flow

1. commons-api (`src/apps/3d-studio/bridges.ts`) writes `D:\services\studio-render\queue\<renderId>.json`
   = `{ version: 1, renderId, script, defines: [{ name, value }] }` after its own checks (script guard,
   values checked against the parsed params), then runs `schtasks /run /tn \Commons\studio-render`.
2. The task (S4U as Ve, RunLevel Limited, IgnoreNew, 1 h limit) runs `bin\render-job.ps1`: it claims
   each queue file (moves it to `work\`), checks it again (`render-lib.ps1`: the same guard as
   `scad.ts`, `-D` names `^[A-Za-z_]\w{0,63}$`, values only `true`/`false`/a number/a quote-free string),
   and runs OpenSCAD in `work\<renderId>\` holding only `model.scad`:
   `openscad -o model.stl -o model.3mf --backend Manifold -D name=value … model.scad`.
3. It writes `out\.tmp-<id>\` and renames it to `out\<renderId>\`: `result.json`
   (`outcome` ok | openscad_error | timeout | output_too_large | script_forbidden | invalid_job |
   renderer_failed, a short stderr excerpt without paths, sizes, timings, the token check) plus the
   two models. commons-api picks it up, turns the ASCII STL into binary, draws the four previews and
   the sheet in Node (`mesh.ts`), stores them under its data folder and deletes the `out\` entry.
4. The worker drains the queue, waits `IdleSeconds` (30) for more, then exits. Logs: `logs\render.log`
   (ids, outcomes, sizes, timings; never the script).

## Sandbox

- **Script guard, twice** (API and worker): no `include`, `use`, `import`, `surface`, `import_*`,
  `dxf_*` or `file =` outside comments and strings; unterminated comments/strings and non-ASCII
  characters are refused. OpenSCAD itself has no network functions.
- **Reduced token**: OpenSCAD is started by the AI runner's launcher, the loop kit's `LowRights.cs`
  loaded from `D:\services\resume-ai\bin` after `Test-KitPin` checks its pinned hash (never copied):
  elevated=0, Administrators deny-only, Medium integrity, SeChangeNotify only. The token is checked
  again (`Test-TokenReduced`) and recorded in `result.json`; a render is refused if it is not reduced.
- **Job object** (`JobLimit.cs`): per-process memory cap (`memoryMb`, 3072), at most 2 processes,
  kill-on-close, die on unhandled exception.
- **Limits** (`config.json`): `timeoutSeconds` 120; work dir polled against `maxWorkBytes` (200 MB);
  STL ≤ 150 MB, 3MF ≤ 60 MB. Over any of them the job is killed (`timeout` / `output_too_large`).
- **Folders**: `D:\services\studio-render` is SYSTEM full + Ve modify, inheritance off; `bin\` is
  read-only for Ve (written only by the elevated installer). OpenSCAD lives in
  `D:\services\openscad\OpenSCAD-<version>-x86-64\` (Users read/execute only).

## Why previews are not OpenSCAD PNGs

OpenSCAD's `--export-format png` needs OpenGL framebuffer objects, which this headless server does not
have ("Framebuffer Objects not supported"), so `mesh.ts` rasterises the STL itself: orthographic
iso/front/side/top views, flat shading, z-buffer, 2x supersampling, 640x480, plus a 1280x960 sheet
(the 2x2 grid the review model sees).

## OpenSCAD version

Pinned in `config.json`: the 2026.11.20 development snapshot (Manifold backend; the last stable
release is years older and lacks it), downloaded from files.openscad.org into `D:\backups\studio-render\`
and checked against its sha256 before it is unpacked. Upgrading = change `openscad*` in `config.json`
and run the installer again.

## Install, self-test, undo (elevated PowerShell, as Ve)

```
powershell -NoProfile -ExecutionPolicy Bypass -File renderer\install-renderer.ps1            # dry run
powershell -NoProfile -ExecutionPolicy Bypass -File renderer\install-renderer.ps1 -Apply -SelfTest
```

`-SelfTest` renders a cube under the reduced token (must be `ok`) and an `include` script (must be
`script_forbidden`). `-BinOnly` refreshes only `bin\`; `-Remove` deletes the task and
`D:\services\studio-render` (`-RemoveOpenScad` also OpenSCAD). The previous `bin\` stays as `bin.prev\`;
an existing task's XML is exported to `D:\backups\studio-render\` first. The script ends with the
innovation loops' health check.

## Tests

`src/apps/3d-studio/renderer.test.ts`: guard parity with `scad.ts`, job validation and arguments, and a real
cube render in `-Direct` mode (Windows only, when the pinned OpenSCAD or `COMMONS_TEST_OPENSCAD` exists).
