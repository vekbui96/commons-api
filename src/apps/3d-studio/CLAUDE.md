# 3d-studio (Commons API app)

3D studio for the private Commons (front end: `src/apps/3d-studio/` in `vekbui96/commons`): picture + description -> spec checklist -> OpenSCAD model -> sandboxed render -> review, with sliders. Mounted at `/api/apps/3d-studio/`. Contract: `docs/api-contract.md`, "`3d-studio`". Plan: `D:\projects\plans\2026-12-05-3d-studio\README.md`.

- **Routes:** `GET /status`; projects `GET/POST /projects`, `GET/PATCH/DELETE /projects/:id`; uploads `POST /projects/:id/uploads` (raw png/jpeg/webp, 3 MB, metadata stripped), `GET/DELETE …/uploads/:uploadId`; pipeline `POST /projects/:id/{read,generate,refine,versions,cancel,retry}`, `PUT /projects/:id/spec`; presets `POST /projects/:id/presets`, `DELETE /presets/:id`; `GET /versions/:id`, `POST /versions/:id/{render,current}`; `GET /renders/:id[/model.stl|/model.3mf|/preview/:view.png]`. A present `Origin` must be the private origin.
- **Pipeline (`pipeline.ts`):** one AI run and one render at a time, `tick()` every 2 s. AI = runner types `studio.spec|cad|review` (`runner/types/`, background lane, `bridges.ts`); renders = `renderer/` (`\Commons\studio-render`, OpenSCAD under a reduced token + job object). Up to `LIMITS.fixRounds` automatic fix rounds. Previews are drawn in Node from the STL (`mesh.ts`), not by OpenSCAD.
- **Scripts (`scad.ts`):** `guardScript` refuses `include`, `use`, `import`, `surface`, `import_*`, `dxf_*` and `file =`; `renderer/render-lib.ps1` repeats the same guard (keep them in step, `src/apps/3d-studio/renderer.test.ts`). Params = top-level literal assignments before the first module/function, Customizer comments. Slider values are checked against the params, sent as `-D`, renders cached by sha256(script + values).
- **Data:** `"3d_studio_*"` tables (quoted: the id starts with a digit), migrations `APP_MIGRATIONS` in `store.ts`, append-only. Files: `<data>\3d-studio\{uploads,renders}\<projectId>\…` (`COMMONS_STUDIO_DATA_DIR`). Env: `COMMONS_STUDIO_{AI_DIR,AI_TASK,RENDER_DIR,RENDER_TASK,PRIVATE_ORIGIN}`.
- **Rules:** uploads, descriptions, specs and scripts are private: logs hold ids, counts and outcomes only; no real sketches in fixtures (the repo is public). Images go only to the public-sensitivity studio types.
- **Imports:** this folder and `../../core` only.
- **Test:** `npm run check:app -- 3d-studio`; owner/CSRF in `test/3d-studio.test.ts`; a real OpenSCAD render runs only where it is installed; `npm run verify` before commit.

Keep this file to 15 lines or fewer.
