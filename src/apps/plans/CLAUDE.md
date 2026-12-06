# plans (Commons API app)

Read-only backend for the private `plans` app: the plans board, a plan's markdown and the "How it works" system map. Mounted at `/api/apps/plans/`. Contract: `docs/api-contract.md`, "plans". Plan: `D:\projects\plans\2026-12-05-plans-viewer\README.md`.

- **Routes:** `GET /plans` (`?status=`), `GET /plans/:slug`, `GET /doc?path=`, `GET /map`. Every other method `405 read_only`. A present `Origin` must be the private origin (Pages refused).
- **Data:** none in the database. Reads the plans checkout (env `COMMONS_PLANS_DIR`, default `D:\projects\plans`), never writes it.
- **Tracked files only:** `gitIndex.ts` parses `.git/index` (v2-v4; no git process, so no safe.directory or repo-config issues). A path is served only when it is in the index, plain relative, `.md` (the map: `system/map.yaml`), not a symlink, inside the root, at most 512 KB. Anything else is a plain `404 not_found`. Personal resume data is gitignored there: never serve or list untracked files.
- **Frontmatter** (`title`, `status`, `phase`, `updated`) is optional; bad YAML or an unknown status gives `null`, never an error. The map is checked in `map.ts` (`502 map_invalid` with a short detail, `503 map_not_ready`).
- **Imports:** this folder, `../../core` and the `yaml` package only.
- **Test:** `npm run check:app -- plans` (tests build throwaway git repos; need `git` on PATH); `npm run verify` before commit.

Keep this file to 15 lines or fewer.
