# Commons API

The backend for [Commons](https://github.com/vekbui96/commons), Ve's home for
small apps and utilities. Express + TypeScript (`tsx` in development, compiled
to plain JS for production), storage in the built-in `node:sqlite` (Node 24+).

**Deployed on server-pc, tailnet only:** NSSM service `commons-api` on
`127.0.0.1:8790`, reached at **https://server-pc.tail0e4194.ts.net:8445/api/**
through `tailscale serve`. **Never on Funnel.** See [Deploy](#deploy).

The contract with the front end (where it runs, origins, identity, CSRF, health
shape, `/api/apps/<id>/`) is in [`docs/api-contract.md`](docs/api-contract.md),
kept identical in both repos.

## One entry point, apps plug in

```
commons-api/
├─ src/
│  ├─ index.ts          the only entry point: one process, one port
│  ├─ server.ts         core routes, security guards, mounts every app router
│  ├─ config.ts         env-driven config
│  ├─ core/
│  │  ├─ db.ts          node:sqlite + append-only migrations
│  │  ├─ kv.ts          key-value store scoped to one app
│  │  ├─ apps.ts        discovers src/apps/<id>/routes.ts
│  │  ├─ security.ts    origin allowlist, owner identity, CSRF on writes (adapts the kit's owner middleware)
│  │  ├─ operator.ts    narrow operator keys: bearer token limited to an app's declared routes
│  │  ├─ tailscale.ts   owner login + tailnet IPs from tailscale, tailscaled peer check (from the kit)
│  │  ├─ log.ts         the JSON logger and the build version
│  │  └─ index.ts       the public interface apps import
│  │  ├─ github.ts      shared: write one file to a GitHub repo (profiles, nfc-controls)
│  └─ apps/<id>/        an app's backend: routes.ts, CLAUDE.md, tests (server-map, loops, profiles, nfc-controls, resume-tailor, feedback, 3d-studio, consulting, plans, home, nexus, todo)
├─ eslint/              local lint rule: the wall between apps
├─ runner/              generic AI runner, resume-tailor + 3d-studio + hub job types (PowerShell, tasks as Ve; runner/README.md)
├─ renderer/            the 3d-studio's sandboxed OpenSCAD renderer (PowerShell task as Ve; renderer/README.md)
├─ scripts/             check-app.ps1 (one app), build.mjs (dist/), deploy.ps1, operator-key.ps1, backup-db.mjs + install-backup-task.ps1, secure-data-acl.ps1
├─ test/                server tests, lint-rule tests, a fixture app
├─ vendor/node-kit/     @homelab/node-kit, vendored (never edit; scripts/sync-node-kit.mjs)
└─ docs/                api-contract.md, nfc-controls-contract.md, templates/app-CLAUDE.md
```

- Apps never open their own port, database or process. An app whose data must stay out of
  commons.db (`consulting`, `home`) gets its own file through core: `ctx.ownDb()`.
- `src/apps/<id>/routes.ts` default-exports `defineAppRouter((ctx) => router)`.
  The entry point finds it on start and mounts it under `/api/apps/<id>/`.
- `ctx.env(name)` reads a `COMMONS_*` environment variable (trimmed, empty is
  `undefined`; any other name throws), so apps never import `src/config.ts`.
- `ctx` has `id`, `kv` (key-value store scoped to the app), `db` (the shared
  database; prefix any tables an app adds with its id), `ownDb()` (the app's own SQLite file
  `<id>.db` next to commons.db, opened by core; listed in `/api/health` `appDbs`, with a
  `warnings` line while it has no offsite copy) and `log(msg)` (one JSON
  log line tagged with the app id; never request text or personal data).
- `ctx.reportHealth(fn)` registers an app health signal (`{ status, alert, detail, since }`): core puts it in
  `/api/health` as `appHealth.<id>`, counts alerts in `appAlerts` (the ops hub can alert on `appAlerts=0`) and adds
  a non-critical check `app-<id>`. Today only `home`.
- Core routes: `GET /api/health` (open; the homelab standard shape plus the older
  fields) and `GET /api/session` (owner only: login + CSRF token).
- **Everything under `/api/apps/` is owner only** (Tailscale identity from
  `tailscale serve`), and its writes need an allowed `Origin` plus the CSRF
  token in `X-Commons-Token`. Core enforces this before any app router runs, so
  an app's routes never check auth themselves.

### Adding an app's backend

```ts
// src/apps/<id>/routes.ts  →  served at /api/apps/<id>/count
import { Router } from "express";
import { defineAppRouter } from "../../core";

export default defineAppRouter(({ kv }) => {
  const router = Router();
  router.get("/count", (_req, res) => res.json({ count: kv.get<number>("count") ?? 0 }));
  return router;
});
```

Use the same id as the front-end app folder. Every app folder also gets:

- **A short `CLAUDE.md`** from [`docs/templates/app-CLAUDE.md`](docs/templates/app-CLAUDE.md)
  (routes, data, rules, how to test; 15 lines or fewer). App detail lives
  there, never in the root `CLAUDE.md`. A test fails if it is missing.
- **Its tests** next to its code (`src/apps/<id>/*.test.ts`).

### The wall between apps

- An app imports only its own folder and `src/core` through its public
  interface, `src/core/index.ts` (`defineAppRouter`, `AppContext`, `AppKv`).
- Nothing outside an app, core included, imports the app's code; core mounts
  apps through auto-discovery only.
- The ESLint rule `commons/app-boundaries` ([`eslint/app-boundaries.js`](eslint/app-boundaries.js))
  fails the lint on any import that crosses the wall.
- Each app owns its own tables, prefixed with its id, and its own migrations,
  and never reads another app's tables.
- No source imports between apps: a finished app is reused only through its
  published API or embed, never by copying or importing its code.

## Local development

```powershell
npm install
npm run dev       # http://127.0.0.1:8790, restarts on change
npm run check:app -- <id>   # one app: typecheck, lint, its tests (+ core tests if core changed)
npm run verify    # format check, typecheck, lint, tests (what CI runs)
```

Run the scoped `check:app` while working on an app and the full `verify` once
before committing. CI always runs the full `verify`. `check:app` is a
PowerShell script (`scripts/check-app.ps1`), for this Windows box.

## Config (environment variables)

| Variable                                 | Default                                              | Notes                                                                                                                                                                                                                                                                 |
| ---------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMMONS_PORT`                           | `8790`                                               | 8787/8788/8080/8200 are taken on server-pc                                                                                                                                                                                                                            |
| `COMMONS_HOST`                           | `127.0.0.1`                                          | loopback only; the identity headers are trusted only because of this                                                                                                                                                                                                  |
| `COMMONS_DB_PATH`                        | `data/commons.db`                                    | `data/` is gitignored; `identity.json` is cached next to it                                                                                                                                                                                                           |
| `NODE_ENV`                               | unset                                                | `production`: no localhost origins, Host must be the 8445 name, owner read from tailscale, TCP peer must be tailscaled                                                                                                                                                |
| `COMMONS_OWNER_LOGIN`                    | from `tailscale status`                              | override the owner's tailnet login (never commit it)                                                                                                                                                                                                                  |
| `COMMONS_PUBLIC_HOST`                    | the 8445 host in production                          | the `Host` that identity routes require                                                                                                                                                                                                                               |
| `COMMONS_ARCH_PATH`                      | `D:\hub\state\architecture.json`                     | `server-map`: the hub's architecture map, read-only                                                                                                                                                                                                                   |
| `COMMONS_WORK_VIEW_PATH`                 | `D:\hub\state\work-view.json`                        | `loops`: the hub's work view (loops + queue), read-only                                                                                                                                                                                                               |
| `COMMONS_INBOX_REQUESTS_DIR`             | `D:\hub\state\inbox-requests`                        | `loops`: drop folder for inbox action requests (the API only creates new files there)                                                                                                                                                                                 |
| `COMMONS_INBOX_RESULTS_DIR`              | `D:\hub\state\inbox-results`                         | `loops`: the hub's results for those requests, read-only                                                                                                                                                                                                              |
| `COMMONS_PROFILES_REPO`                  | `vekbui96/commons-profiles`                          | `profiles`: the repo `POST /publish` writes `profiles.json` to (branch `main`)                                                                                                                                                                                        |
| `COMMONS_PROFILES_TOKEN`                 | unset                                                | `profiles`: **secret**, fine-grained GitHub token (Contents read/write on that repo only). Unset: publish answers `503`. Set with `npm run deploy -- -SetProfilesToken` (elevated); deploys keep it                                                                   |
| `COMMONS_NFC_SNAPSHOT_PATH`              | unset (no snapshot)                                  | `nfc-controls`: where it writes the public-tag snapshot for the gateway. Deploy sets `D:\services\commons-public\snapshot\public-tags.json`                                                                                                                           |
| `COMMONS_NFC_PUBLIC_DB`                  | unset (no import)                                    | `nfc-controls`: the gateway's `public.db`, opened read-only, rows treated as untrusted. Deploy sets `D:\services\commons-public\data\public.db`                                                                                                                       |
| `COMMONS_NFC_PUBLIC_LINK_BASE`           | `https://vekbui96.github.io/commons/#/t/`            | `nfc-controls`: the start of every tag link                                                                                                                                                                                                                           |
| `COMMONS_NFC_BACKUP_REPO`                | `vekbui96/commons-nfc-tags`                          | `nfc-controls`: the public repo the encrypted backup `tags.json` goes to (branch `main`, served by Pages)                                                                                                                                                             |
| `COMMONS_NFC_BACKUP_TOKEN`               | unset                                                | `nfc-controls`: **secret**, fine-grained GitHub token (Contents read/write on that repo only). Unset: no backup copy. Set with `npm run deploy -- -SetSecret COMMONS_NFC_BACKUP_TOKEN` (elevated)                                                                     |
| `COMMONS_RESUME_AI_DIR`                  | `D:\services\resume-ai`                              | `resume-tailor`: the runner folder (queue, out, bin\config.json)                                                                                                                                                                                                      |
| `COMMONS_RESUME_AI_TASK`                 | `\Commons\resume-ai-runner`                          | `resume-tailor`: the task commons-api starts with `schtasks /run`                                                                                                                                                                                                     |
| `COMMONS_PLAN_BUDGET_PATH`               | `D:\hub\state\plan-budget.json`                      | `resume-tailor`: the hub's plan-budget verdict (`hold` stops runs; missing, invalid or stale = Sonnet)                                                                                                                                                                |
| `COMMONS_RESUME_ARCHIVE_DAYS`            | `90`                                                 | `resume-tailor`: archived jobs are deleted after this many days                                                                                                                                                                                                       |
| `COMMONS_RESUME_PRIVATE_ORIGIN`          | the 8445 origin                                      | `resume-tailor`: the only browser origin its routes accept (plus loopback outside production)                                                                                                                                                                         |
| `COMMONS_FEEDBACK_SPOOL_DIR`             | `D:\services\commons-feedback`                       | `feedback`: the spool the Commons loop reads (`outbox\`, `processed\`, `status\`); created with its ACL by `scripts/feedback-spool.ps1` (deploy), never by the API                                                                                                    |
| `COMMONS_FEEDBACK_DATA_DIR`              | `feedback\` next to the database                     | `feedback`: screenshots of every batch (`<batchId>\<itemId>.png`)                                                                                                                                                                                                     |
| `COMMONS_FEEDBACK_PRIVATE_ORIGIN`        | the 8445 origin                                      | `feedback`: the only browser origin its routes accept (plus loopback outside production)                                                                                                                                                                              |
| `COMMONS_STUDIO_DATA_DIR`                | `3d-studio\` next to the database                    | `3d-studio`: uploads and renders (`uploads\<projectId>\`, `renders\<projectId>\<renderId>\`)                                                                                                                                                                          |
| `COMMONS_STUDIO_AI_DIR`                  | `D:\services\resume-ai`                              | `3d-studio`: the AI runner folder (the `studio.*` types)                                                                                                                                                                                                              |
| `COMMONS_STUDIO_AI_TASK`                 | `\AI\runner-background`                              | `3d-studio`: the runner's background lane task                                                                                                                                                                                                                        |
| `COMMONS_STUDIO_RENDER_DIR`              | `D:\services\studio-render`                          | `3d-studio`: the renderer folder (`queue\`, `out\`, `bin\config.json`)                                                                                                                                                                                                |
| `COMMONS_STUDIO_RENDER_TASK`             | `\Commons\studio-render`                             | `3d-studio`: the renderer task commons-api starts with `schtasks /run`                                                                                                                                                                                                |
| `COMMONS_STUDIO_PRIVATE_ORIGIN`          | the 8445 origin                                      | `3d-studio`: the only browser origin its routes accept (plus loopback)                                                                                                                                                                                                |
| `COMMONS_CONSULTING_PRIVATE_ORIGIN`      | the 8445 origin                                      | `consulting`: the only browser origin its routes accept (plus loopback)                                                                                                                                                                                               |
| `COMMONS_CONSULTING_OPERATOR_KEY_SHA256` | unset (operator key off)                             | `consulting`: hex SHA-256 of the narrow operator key (workflow-run routes only). Only the hash is stored; mint/rotate/revoke with `scripts/operator-key.ps1` (elevated), which writes the key once to `%USERPROFILE%\.claude-secrets\commons-consulting-operator.key` |
| `COMMONS_CONSULTING_STEP_IDLE_HOURS`     | `72`                                                 | `consulting`: an in-progress workflow step with no change for this long shows as idle (badge, Today)                                                                                                                                                                  |
| `COMMONS_OFFSITE_DBS`                    | unset (none)                                         | comma-separated app database file names that have an offsite copy; any other (today `consulting.db`) shows a `warnings` line in `/api/health`                                                                                                                         |
| `COMMONS_PLANS_DIR`                      | `D:\projects\plans`                                  | `plans`: the plans checkout, read-only; only files in its `.git/index` are served                                                                                                                                                                                     |
| `COMMONS_HOME_ASSISTANT_URL`             | unset (app disabled)                                 | `home`: Home Assistant base URL (`http(s)://host:port`, no path), on the LAN. Unset: health `disabled`, routes `503 hub_not_configured`. Set with `npm run deploy -- -SetSecret COMMONS_HOME_ASSISTANT_URL` (elevated)                                                |
| `COMMONS_HOME_ASSISTANT_TOKEN`           | unset (app disabled)                                 | `home`: **secret**, long-lived token of HA's non-admin `commons` user. Set with `npm run deploy -- -SetSecret COMMONS_HOME_ASSISTANT_TOKEN` (elevated); deploys keep it                                                                                               |
| `COMMONS_HOME_ENTITIES`                  | `light.*,switch.*,climate.*,media_player.*,camera.*` | `home`: listed entities (`domain.*` or exact ids; `sensor.*`/`binary_sensor.*` read-only). Can only narrow; locks, alarms, covers, scripts are refused                                                                                                                |
| `COMMONS_HOME_ACTIONS`                   | all actions in the contract                          | `home`: narrows the actions (`domain.action`, comma-separated)                                                                                                                                                                                                        |
| `COMMONS_HOME_ALERT_AFTER_MIN`           | `5`                                                  | `home`: minutes HA may be down before `/api/health` `appHealth.home.alert` (and `appAlerts`)                                                                                                                                                                          |
| `COMMONS_HOME_PRIVATE_ORIGIN`            | the 8445 origin                                      | `home`: the only browser origin its routes accept (plus loopback)                                                                                                                                                                                                     |
| `COMMONS_PLANS_PRIVATE_ORIGIN`           | the 8445 origin                                      | `plans`: the only browser origin its routes accept (plus loopback)                                                                                                                                                                                                    |

## Shared kit, logs and request IDs

`vendor/node-kit/` is a pinned copy of `@homelab/node-kit` from the private repo
`vekbui96/homelab` (`packages/node-kit`; the standards are its `docs/standards.md`).
The pin is `nodeKit` in `package.json` (version + tree hash).

```powershell
node scripts/sync-node-kit.mjs              # re-copy the pinned version from D:\projects\homelab (or HOMELAB_DIR)
node scripts/sync-node-kit.mjs --pin 0.2.0  # move to another released version
node scripts/sync-node-kit.mjs --check      # what test/node-kit-vendor.test.ts runs (no homelab needed)
```

Never edit the vendored files: the test (and so `npm run verify` and CI) fails
when they differ from the pin.

- **Logs:** one JSON object per line on stdout (`D:\services\logs\commons-api.out.log`):
  `{ "ts", "level", "app": "commons-api", "msg", "requestId"?, ... }`. Every request
  gets an access line (`msg: "request"`, method, path without query, status,
  durationMs, requestId). Field names that look personal or secret are redacted.
- **Request IDs:** a well-formed `X-Request-Id` is accepted, otherwise one is
  generated; it is echoed on every answer and appears in the logs.
- **Version:** `npm run build` bakes `<package version>+<commit>` into the build;
  `/api/health` reports it (`"dev"` under tsx).

## Database

`src/core/db.ts` holds an append-only `MIGRATIONS` list; `PRAGMA user_version`
records how many have run, and they apply on start. Migration 1 creates
`app_kv (app_id, key, value JSON, updated_at)`. Never edit a shipped migration;
add a new one.

## Deploy

Deployed 2026-11-25 at Ve's request. **Tailnet only, never Funnel.**

|                 |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Service         | NSSM `commons-api`, automatic start (runs at boot without a logon), LocalSystem                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Runs            | `node.exe --enable-source-maps --max-semi-space-size=1 --max-old-space-size=96 --v8-pool-size=1 D:\services\commons-api\dist\index.js`                                                                                                                                                                                                                                                                                                                                                                                 |
| Env             | `NODE_ENV=production`, `COMMONS_PORT=8790`, `COMMONS_HOST=127.0.0.1`, `COMMONS_DB_PATH=D:\services\commons-api\data\commons.db`, `COMMONS_ARCH_PATH=D:\hub\state\architecture.json`, `COMMONS_WORK_VIEW_PATH=D:\hub\state\work-view.json`, `COMMONS_INBOX_REQUESTS_DIR=D:\hub\state\inbox-requests`, `COMMONS_INBOX_RESULTS_DIR=D:\hub\state\inbox-results`, `COMMONS_NFC_SNAPSHOT_PATH`, `COMMONS_NFC_PUBLIC_DB` (both under `D:\services\commons-public`), `COMMONS_FEEDBACK_SPOOL_DIR=D:\services\commons-feedback` |
| Listens         | `127.0.0.1:8790` only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Public face     | `https://server-pc.tail0e4194.ts.net:8445/` via `tailscale serve`, tailnet only: `/` = `D:\services\commons-web` (private front-end build), `/api` = `http://127.0.0.1:8790/api`                                                                                                                                                                                                                                                                                                                                       |
| Data            | `D:\services\commons-api\data\commons.db` (+ `identity.json`, the owner-login cache). Never in the repo                                                                                                                                                                                                                                                                                                                                                                                                                |
| Logs            | `D:\services\logs\commons-api.out.log` and `commons-api.err.log` (rotated at 10 MB)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Deployed commit | `D:\services\commons-api\DEPLOYED.txt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

**8445 is shared with the ops hub.** The full handler set on 8445:

| Path       | Target                      | Owner                                                                                                                       |
| ---------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `/`        | `D:\services\commons-web`   | Commons (`npm run deploy -- -Serve`)                                                                                        |
| `/api`     | `http://127.0.0.1:8790/api` | Commons (`npm run deploy -- -Serve`)                                                                                        |
| `/nfc`     | `D:\services\nfc-web`       | Commons: the `<nfc-controls>` MFE (`vekbui96/nfc-controls`); added by the main session with `--set-path=/nfc` when it ships |
| `/ops`     | `D:\hub\dashboard\dist`     | ops hub (`vekbui96/ops-hub`, `D:\hub`): the Ops tab                                                                         |
| `/ops/api` | `http://127.0.0.1:8446`     | ops hub: its action server                                                                                                  |

Serve picks the longest matching path, so `/ops/...` never reaches the Commons
handlers and `/api/...` never reaches the hub's. **Never reset or clear the
8445 serve config**: `-Serve` only re-adds `/` and `/api` (additive; it leaves
`/ops` alone), and any manual change must name its path with `--set-path`.
After any serve change, `serve status` must still list all of them (four, five once `/nfc` is added). Commons keeps
`/ops` free: the API is entirely under `/api`, the front end routes by hash.

The `/api` proxy target keeps the `/api` path on purpose: with a bare
`http://127.0.0.1:8790` target, `--set-path=/api` strips the mount and the
server would see `/health` (checked 2026-11-25).

**Deploy** (elevated PowerShell, from a clean, pushed `main`):

```powershell
cd D:\projects\commons-api
npm run deploy            # verify, build dist/, stop, swap dist (old one -> dist.prev), npm ci --omit=dev if the lockfile changed, start, health check
npm run deploy -- -Serve  # also (re)apply the two 8445 serve handlers (prints serve status before and after)
```

`npm run build` alone writes `dist/` (esbuild: `dist/index.js`,
`dist/apps/<id>/routes.js`, shared `dist/chunks/`); `npm run start:prod` runs
it. If health does not come up after a deploy, the script rolls back by itself.

**Roll back** to the previous deploy: `npm run deploy -- -Rollback` (elevated).
It puts `dist.prev` back (with its `package*.json`, reinstalling dependencies if
they differ), restarts and health-checks; the failed build stays in `dist.bad`.
Deploy and rollback never touch the database; migrations are append-only, so an
older build still opens it.

**Consulting operator key** (contract `docs/consulting-contract.md`, "Operator key"): a bearer token that
reaches only the consulting app's workflow-run routes, from server-pc itself and the tailnet. The service has
only its hash; the key lives in `%USERPROFILE%\.claude-secrets\commons-consulting-operator.key` (Ve + SYSTEM
only). Elevated: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\operator-key.ps1 -Mint|-Rotate|-Revoke -Apply`
(dry run without `-Apply`; `-Status` reports). Deploys keep the variable.

**Secrets:** `npm run deploy -- -SetSecret <NAME>` (elevated; `NAME` is
`COMMONS_PROFILES_TOKEN`, `COMMONS_NFC_BACKUP_TOKEN`, `COMMONS_HOME_ASSISTANT_URL` or
`COMMONS_HOME_ASSISTANT_TOKEN`; `-SetProfilesToken`
still works) prompts for the value, stores it in the service's `AppEnvironmentExtra`
(keeping the other variables) and restarts. Every deploy keeps extra variables
it does not manage and prints variable names only, never values.

**The Parameters key is private.** NSSM keeps `AppEnvironmentExtra` in
`HKLM\SYSTEM\CurrentControlSet\Services\commons-api\Parameters`, which by default
inherits Read for `BUILTIN\Users` (every local account, unelevated processes and
`NT SERVICE\*` accounts included). Every deploy path that installs or rewrites the
service (deploy, `-SetSecret`, `-Rollback`) gives that key a protected DACL, SYSTEM and
Administrators only (the service runs as LocalSystem), and fails loudly if it is still
broadly readable (the shared ServiceOps module from `vekbui96/homelab`, vendored in `vendor/ps-service-ops/`, pinned in `scripts/ps-service-ops.pin.json` and loaded by `scripts/service-acl.ps1`; tested in `test/service-acl.test.ts` and `test/ps-service-ops.test.ts`. Never edit the vendored copy: `scripts/sync-ps-service-ops.ps1 -Pin <version>`).
The first change saves the old ACL as SDDL (never the values) in `D:\backups\commons-api\`.

```powershell
npm.cmd run deploy -- -SecureKey                         # only the key: back up, restrict, restart, health check
npm.cmd run deploy -- -RestoreKeyAcl <backup .sddl file>  # undo
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\check-key-acl.ps1   # after-check, no elevation needed
```

Never `reg export` that key as a backup: the export holds the secrets in plain text.

**Check it:**

```powershell
Get-Service commons-api
curl.exe -s http://127.0.0.1:8790/api/health
& 'C:\Program Files\Tailscale\tailscale.exe' serve status   # 8445 must say (tailnet only)
```

On server-pc the tailnet name resolves to the public Funnel relays, so pin it to
the tailnet IP:
`curl.exe --resolve server-pc.tail0e4194.ts.net:8445:100.75.251.52 https://server-pc.tail0e4194.ts.net:8445/api/health`.
Owner-only routes refuse requests from server-pc itself (`self_request`); test
them from a phone or laptop on the tailnet.

**Turn it off** (only this API's handlers; the Funnel sites and the hub, including
its `/ops` handlers on 8445, stay up). Remove each path on its own; never
`serve --https=8445 off` without `--set-path`, which would take the hub's `/ops`
handlers with it:

```powershell
& 'C:\Program Files\Tailscale\tailscale.exe' serve --https=8445 --set-path=/api off
& 'C:\Program Files\Tailscale\tailscale.exe' serve --https=8445 --set-path=/ off   # only if the front end goes too
& 'C:\Program Files\Tailscale\tailscale.exe' serve status   # /ops and /ops/api must still be listed
Stop-Service commons-api   # elevated; Set-Service commons-api -StartupType Disabled keeps it off
```

**Never** run `tailscale serve reset` or `tailscale funnel reset` (Serve and
Funnel share one config; a reset takes the public sites down), never put 8445
on Funnel, and never touch another port (443, 8443, 8444, 8446 and 8460-8464
belong to other services).

## NFC controls and the public gateway

The `nfc-controls` app is the private editor for NFC tags. Tags run for anyone through a
**separate** public gateway, `vekbui96/commons-public` (NSSM `commons-public`,
`127.0.0.1:8792`, Funnel :10000, low-privilege account). The two processes share no
database, HTTP route or secret: commons-api writes the snapshot file and reads the
gateway's `public.db` read-only (contract: `docs/nfc-controls-contract.md`). This API
stays tailnet only. An encrypted static backup of link and note tags goes to
`vekbui96/commons-nfc-tags` (GitHub Pages) when `COMMONS_NFC_BACKUP_TOKEN` is set.

## Backups of commons.db

**consulting.db** (the `consulting` app's own file, `data\consulting.db`) holds client data and is
deliberately **not** in the hub's offsite job (its allowlist is `commons.db` only, and that repo is
unencrypted). Its only copies are the local nightly ones below (`consulting-<stamp>.db`, kept 30)
until an encrypted offsite copy exists; `/api/health` carries a `warnings` line saying so, and
`GET /api/apps/consulting/summary` has `backup.offsite: false`.

commons.db now holds resume text, postings and saved facts (`resume-tailor`), so it is private
and backed up twice:

- **Local, nightly:** task `commons-api-backup` (SYSTEM, 02:20) runs `scripts/backup-db.mjs --db commons.db --db consulting.db`
  (copied to `D:\services\commons-api-backup\`, SYSTEM and Administrators only): opens commons.db
  read-only, `VACUUM INTO` a copy, `PRAGMA integrity_check`, skips it when unchanged, keeps 30 in
  `D:\services\backups\commons-api\` (SYSTEM and Administrators only). Install (elevated):
  `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-backup-task.ps1 -RunNow`;
  `-Remove` undoes it and keeps the copies. Restore: stop the service, copy a `commons-<stamp>.db`
  over `data\commons.db` (delete any `-wal`/`-shm`), start it.
- **Off-site, nightly:** the hub's `hub-offsite-backup` (02:47, as Ve) already snapshots
  commons.db the same way into the private repo `vekbui96/server-pc-backups`; that copy now
  includes resume data too.
- **Data folder ACL:** `data\` inherits Read for Users and Authenticated Users from
  `D:\services`. `scripts/secure-data-acl.ps1` (elevated) makes it SYSTEM and Administrators full,
  Ve read (the hub backup runs as Ve), keeps the commons-public DENY, and saves the old ACL as SDDL
  in `D:\backups\commons-api\` for `-Restore`. `-Check` verifies without elevation.

The gateway's `public.db` (low value) is in the hub's off-site backup as well.

## Live feedback spool

The `feedback` app writes each submitted batch to `D:\services\commons-feedback\outbox\<batchId>\`
(`batch.json` + PNGs, temp folder then rename) for the Commons loop; the loop writes
`status\<batchId>.json` and may move handled batches to `processed\`. Shapes: contract, `feedback`.
Every deploy runs `scripts/feedback-spool.ps1 -Apply` first (idempotent): creates the folders,
inheritance off, SYSTEM + Administrators full, `VeBui` modify, nobody else; backs an existing ACL
up to `D:\backups\commons-api\` and rolls back if the verify fails. `-Check` verifies unelevated;
`-Rollback <backup>` or `-Remove` (only when empty) undo it. Screenshots of every batch also stay
in `data\feedback\` (private data ACL); nothing deletes them yet.

## 3D studio renderer

The `3d-studio` app never runs OpenSCAD itself. It queues `D:\services\studio-render\queue\<renderId>.json`
(the guarded script + validated `-D` pairs) and starts the on-demand task `\Commons\studio-render`
(S4U as Ve, Limited), which runs `renderer/render-job.ps1`: OpenSCAD (pinned, under
`D:\services\openscad\`) under the AI runner's reduced token plus a job object, in an empty work dir,
with a time limit and output caps. Install, self-test and undo: `renderer/install-renderer.ps1`
(elevated; dry run by default). Design and sandbox: `renderer/README.md`. The AI steps are runner
types `studio.spec`, `studio.cad`, `studio.review` (`runner/types/`, installed with
`runner/install-runner.ps1 -BinOnly`).

## Home controls (Home Assistant)

The `home` app (contract "home", plan `D:\projects\plans\2026-12-10-home-controls\README.md`) talks to a
Home Assistant hub on the LAN: WebSocket for live state, REST for allowlisted actions and camera stills.
It holds HA's token; the browser never sees it. **Not live yet** (no hub). Built and tested only against
the fake HA in `src/apps/home/testkit.ts`.

To go live, once HA is running with a non-admin `commons` user and its long-lived token (elevated, from a clean
`main`; each `-SetSecret` prompts, keeps the other variables and restarts):

```powershell
npm run deploy                                             # ships the home app (disabled until the two below)
npm run deploy -- -SetSecret COMMONS_HOME_ASSISTANT_URL    # e.g. http://<ha-lan-address>:8123
npm run deploy -- -SetSecret COMMONS_HOME_ASSISTANT_TOKEN
curl.exe -s http://127.0.0.1:8790/api/health               # appHealth.home.status must be "ok"
```

Then: add `home.db` to the nightly local backup (it exists after the first connection; a missing file fails the
backup) with `scripts\install-backup-task.ps1 -ExtraDb D:\services\commons-api\data\consulting.db,D:\services\commons-api\data\home.db -RunNow`
(elevated), and have the ops hub add an HTTP check on `/api/health` with `expect: appAlerts=0`. `home.db` stays out
of the hub's unencrypted offsite job (device names, rooms, audit log); health shows its "no offsite copy" warning.
