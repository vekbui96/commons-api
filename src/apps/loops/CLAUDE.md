# loops (Commons API app)

Backend for the `loops` app ("Loops & queue"; front end: `src/apps/loops/` in `vekbui96/commons`, private only). Mounted at `/api/apps/loops/`.

- **Routes:** `GET /view`: the hub's work view JSON plus `stale` (`Cache-Control: no-store`). Missing file: `200 {schema:1, missing:true}`; `503 view_not_ready` if unreadable right now; `502 view_invalid` for bad JSON, `schema !== 1` or over 1 MB. Contract: `docs/api-contract.md`, "loops".
- **Inbox actions:** `POST /actions` (needs `X-Commons-Action: 1` on top of core CSRF; body checked in `actions.ts`; must be offered in the view's `inbox`, else 409; 30/hour) creates ONE new file `<COMMONS_INBOX_REQUESTS_DIR>/<uuid>.json` (exclusive create; write errors = 503 `inbox_unavailable`). `GET /actions/:uuid` reads `<COMMONS_INBOX_RESULTS_DIR>/<uuid>.json`, missing = pending. The hub applies them; the API never calls GitHub.
- **Data:** none in the database. Reads one file, read-only: env `COMMONS_WORK_VIEW_PATH`, default `D:\hub\state\work-view.json` (written by the ops hub; shape in `D:\projects\plans\2026-12-02-server-architecture\work-view-contract.md`). Cached by mtime + size.
- **Migrations:** none.
- **Rules:** never write the view; no request input picks the path. Validate only the top level; the hub owns the rest. Secret-looking keys (`token`, `secret`, `password`, ...) are dropped at any depth. `stale` = `generatedAt` (else mtime) older than 10 min. Error bodies carry a code only, never a path. The deploy script sets `COMMONS_WORK_VIEW_PATH`.
- **Imports:** this folder and `../../core` only. Never another app.
- **Test:** `npm run check:app -- loops` while working (tests in this folder; owner-only check in `test/loops.test.ts`); `npm run verify` before commit.

Keep this file to 15 lines or fewer.
