# nexus (Commons API app)

State for Project Nexus (Ve's ESP32 companion), behind `nexus-gateway`. Mounted at `/api/apps/nexus/`. Contract: `docs/api-contract.md`, "`nexus`" = `D:\projects\nexus\docs\protocol.md` section 4 (change the protocol first). Plan: `D:\projects\plans\2026-12-16-project-nexus\README.md` (N4).

- **Callers:** the gateway with the operator key (`OPERATOR_ROUTES` in `routes.ts`; core enforces it; gateway-only routes answer the owner `403 operator_only`); the owner (Nexus page: devices, character, prefs, notes, tasks, facts, history, logs, test notification). A present `Origin` must be the private origin.
- **Secrets (`secrets.ts`):** device secrets are AES-256-GCM sealed under `COMMONS_NEXUS_DEVICE_KEY` (AAD = device id), shown once at creation; the MAC check is constant time; nonces are single use (10 min table), `|ts-now| <= 120 s`. Losing the key means re-provisioning every device.
- **Outbox (`service.ts`):** per-device, cursor = `seq`, acked by id, 500 unacked per device, 7-day expiry; drops are logged and alert in health. SSE `GET /devices/:id/events` sends `ready`, `outbox`, `health`.
- **Tasks:** `ask` = runner type `nexus.ask` (`runner/types/`, background lane, `runner.ts`), one run at a time, plan-budget `hold` and the daily cap (`COMMONS_NEXUS_ASK_DAILY_CAP`, 30) keep tasks `waiting`; `request` = `501 not_implemented`. Status changes queue `task.update`; results/failures also `notify`.
- **Hub:** reads `D:\hub\state\status.json` (`COMMONS_NEXUS_HUB_STATUS`) every 60 s, read-only; a change of overall/failing ids emits `health` (if prefs allow).
- **Data:** own `nexus.db` (`ctx.ownDb()`), tables `nexus_*`, migrations `APP_MIGRATIONS` in `store.ts`, append-only. Logs: ids, codes, counts; device log lines are firmware diagnostics (never user text).
- **Setup/deploy:** `scripts/nexus-setup.ps1` (operator key hash + device key on the service; gateway key in a DPAPI file). Never deploy without Ve.
- **Imports:** this folder and `../../core` only.
- **Test:** `npm run check:app -- nexus`; core/operator wiring in `test/nexus.test.ts`; `npm run verify` before commit.

Keep this file to 15 lines or fewer.
