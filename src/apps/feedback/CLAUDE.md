# feedback (Commons API app)

Live feedback inbox for the private Commons (front end: the Live feedback toolbar in `vekbui96/commons`, private build only). Mounted at `/api/apps/feedback/`. Contract: `docs/api-contract.md`, "App: feedback". Plan: `D:\projects\plans\2026-12-04-live-feedback\README.md`.

- **Routes:** batches `GET/POST /batches`, `GET/PATCH/DELETE /batches/:id`, `POST /batches/:id/submit`; items `POST /batches/:id/items`, `PATCH/DELETE /batches/:id/items/:itemId`; screenshot `PUT/GET/DELETE /batches/:id/items/:itemId/screenshot` (raw `image/png`, 4 MB); `GET /inbox`. Submitted batches are read-only (409 `batch_submitted`). A present `Origin` must be the private origin (Pages refused).
- **Kinds:** `feedback` (default) or `app-proposal` (a `proposal` form, PATCHed whole; submit needs it complete, items optional; sketch items may have `area: null`, note `""`). Spool: `batchKind` + `proposal` in batch.json; `kind` stays the file tag.
- **Data:** `feedback_batches`, `feedback_items`, `feedback_events` (audit: ids/actions only). Migrations: `APP_MIGRATIONS` in `store.ts`, append-only (2 adds `kind`, `proposal`). PNGs on disk: `<data>\feedback\<batchId>\<itemId>.png` (`COMMONS_FEEDBACK_DATA_DIR`).
- **Spool (`files.ts`):** submit writes `outbox\<batchId>\` (batch.json schema 1 + PNGs) under `COMMONS_FEEDBACK_SPOOL_DIR` (default `D:\services\commons-feedback`) via a `.tmp-*` folder + rename. Never creates the spool folders: `scripts/feedback-spool.ps1` (deploy) makes them with a protected ACL. The loop writes `status\<batchId>.json`; read-only here, validated, untrusted.
- **Rules:** notes, routes, areas and images are private: never in logs (ids, counts, sizes only), never in fixtures that look real, never on the public gateway or GitHub.
- **Imports:** this folder and `../../core` only.
- **Test:** `npm run check:app -- feedback`; owner/CSRF check in `test/feedback.test.ts`; `npm run verify` before commit.

Keep this file to 15 lines or fewer.
