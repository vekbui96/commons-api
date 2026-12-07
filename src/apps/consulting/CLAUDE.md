# consulting (Commons API app)

Ve's private consulting tab, phase 1: clients, a deal pipeline with stage history, next steps, notes, engagements, time entries and **tracked** invoices. Mounted at `/api/apps/consulting/`. Contract: **`docs/consulting-contract.md`** (self-contained, identical in the future private `vekbui96/consulting` repo that holds the `<consulting-desk>` UI). Plan: `D:\projects\plans\2026-12-05-consulting\README.md`.

- **Routes:** `GET /today`, `/summary`, `/badge` (+ workflow gates waiting and idle steps); `clients` (+ `PATCH /clients/:id/metadata`, merge; `PATCH /clients/:id` replaces metadata, caps in `model.ts`), `deals` (+ `POST /deals/:id/stage`), `notes`, `engagements`, `time`, `invoices` (GET/POST/PATCH/DELETE as in the contract). A present `Origin` must be the private origin (Pages refused).
- **Workflow runs** (`workflow.ts` rules, `runs.ts` store; migration 4): tracked only, never launched. Steps/gates come from the caller (template-agnostic); gates block later steps (`409 gate_pending`); every change appends an event (`owner`/`operator`). The **operator key** reaches only `OPERATOR_ROUTES` in `routes.ts` (core enforces it, `src/core/operator.ts`); key: `scripts/operator-key.ps1`.
- **Data:** its OWN file `consulting.db` next to commons.db (`ctx.ownDb()`), never commons.db: commons.db goes offsite unencrypted. Tables `consulting_*`; migrations `APP_MIGRATIONS` in `store.ts`, append-only, counted in that file's `PRAGMA user_version`.
- **Backups:** local nightly with commons.db (`scripts/backup-db.mjs --db … --db …consulting.db`, keep 30). No offsite copy yet: `/api/health` `warnings` and `GET /summary` `backup.offsite: false` say so. Never add it to the hub's unencrypted offsite job.
- **Rules:** client ids `c<NNN>-<slug>` (counter never reused, id never changes); stage moves only per `TRANSITIONS` in `model.ts`; engagements only on `active` deals; money in integer cents, USD only; dates `YYYY-MM-DD`; time in minutes. Logs carry ids and stages only, never client text. No AI in phase 1 (later: Claude only). The Commons loop never edits this app.
- **Privacy:** the repo is PUBLIC: tests and fixtures use made-up clients only.
- **Imports:** this folder and `../../core` only.
- **Test:** `npm run check:app -- consulting`; core own-db and health tests in `test/consulting.test.ts`; `npm run verify` before commit.

Keep this file to 15 lines or fewer.
