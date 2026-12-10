# home (Commons API app)

Home controls through Home Assistant (HA), private Commons only. Mounted at `/api/apps/home/`. Contract: `docs/api-contract.md`, "home". Plan: `D:\projects\plans\2026-12-10-home-controls\README.md`.

- **Routes:** `GET /health`, `GET /devices`, `POST /devices/:id/actions`, `GET /cameras/:id/snapshot`, `GET /events` (SSE), `GET /audit`. A present `Origin` must be the private origin. Not configured: everything but `/health` is `503 hub_not_configured`.
- **Files:** `model.ts` (pure: allowlist, the ACTIONS table, HA state -> device), `haClient.ts` (WebSocket live link + REST calls), `service.ts` (cache, health + 5-min alert, rate limits, stills, SSE), `store.ts` (home.db), `testkit.ts` (fake HA, tests only).
- **Allowlist:** actions exist only in `ACTIONS` (light/switch/climate/media_player). Config (`COMMONS_HOME_ENTITIES`, `COMMONS_HOME_ACTIONS`) can only narrow it; anything else is refused at start and makes health `degraded`. Locks, alarms, covers, scripts and every other domain are always `403 action_not_allowed`, audited and logged. Widening `ACTIONS` is a contract change and needs Ve's OK; no loop edits this app.
- **Data:** its OWN `home.db` (`ctx.ownDb()`, opened lazily): `home_audit` (every action request) and `home_cache` (last-known state). Never commons.db (offsite, unencrypted). Migrations `APP_MIGRATIONS` in `store.ts`, append-only (`user_version`). Camera stills: memory only, 60 s.
- **Health:** `ctx.reportHealth` -> `/api/health` `appHealth.home`, `appAlerts`, check `app-home`; alert after 5 min down (`COMMONS_HOME_ALERT_AFTER_MIN`).
- **Env:** `COMMONS_HOME_ASSISTANT_URL`, `COMMONS_HOME_ASSISTANT_TOKEN` (secret; `npm run deploy -- -SetSecret <name>`), `COMMONS_HOME_PRIVATE_ORIGIN`.
- **Privacy:** the repo is PUBLIC. Tests use the fake HA's made-up devices only; logs carry domains, actions and codes, never entity ids, names or rooms.
- **Imports:** this folder and `../../core` only.
- **Test:** `npm run check:app -- home`; core security + appHealth in `test/home.test.ts`; `npm run verify` before commit.

Keep this file to 15 lines or fewer.
