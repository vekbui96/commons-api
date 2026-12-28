# Commons API contract

The agreement between the **Commons Front End** (`vekbui96/commons`) and the
**Commons API** (`vekbui96/commons-api`). This file is kept identical in both
repos: change it in both, in the same piece of work.

## Where it runs

- The API runs on server-pc as the NSSM service `commons-api`: node on the
  compiled build, listening on **`127.0.0.1:8790` only**.
- **The private Commons is `https://server-pc.tail0e4194.ts.net:8445/`**,
  reachable **only on Ve's tailnet** through `tailscale serve`. It is **never on
  Funnel** and never on the public internet. On that origin:
  - `/` serves the private front-end build from the static folder
    `D:\services\commons-web\`.
  - `/api` is proxied to `http://127.0.0.1:8790/api`. The proxy target keeps
    the `/api` path (without it, `--set-path=/api` strips the mount), so
    `GET https://…:8445/api/health` reaches the server's `/api/health` unchanged.
- Code is public; data stays on server-pc (`D:\services\commons-api\data\`).

## Base URL

- Every call goes through the front end's `src/api/client.ts`.
- **Private build** (served from 8445): the API is on the **same origin**, so
  calls go to relative `/api/...`.
- **Public build** (GitHub Pages): the API base comes from the build-time
  variable `VITE_COMMONS_API` (no trailing slash), for example
  `https://server-pc.tail0e4194.ts.net:8445`. Unset means there is no backend:
  `hasApi() === false` and no backend feature may be shown or called.
- Never put a secret in a `VITE_` variable; it ends up in the public bundle.

## Reachability

- `GET /api/health` needs no identity. The front end uses it to decide whether
  private features show: a timeout, network error, CORS failure or non-`ok`
  answer means "not reachable" (off the tailnet the host does not answer), and
  the UI shows a quiet "connect to Tailscale" state, never an error.

## Security

### Origins

- Allowed browser origins:
  - `https://server-pc.tail0e4194.ts.net:8445` (the private site, same origin);
  - `https://vekbui96.github.io` (the public Pages site, for optional private
    features when Ve is on the tailnet).
  - Outside production (`NODE_ENV` not `production`) also `http://localhost:*`
    and `http://127.0.0.1:*`.
- **Any request whose `Origin` header is present and not allowed is refused**
  with `403 { "error": "origin_not_allowed" }`, on every `/api` path, health
  included. A request with no `Origin` (curl, same-origin GET) passes this check.
- An allowed cross-origin request gets `Access-Control-Allow-Origin: <origin>`
  and `Vary: Origin`. No cookies or credentials are used
  (`Access-Control-Allow-Credentials` is never sent); identity comes from the
  tailnet, not the browser.
- Preflights (`OPTIONS` with `Access-Control-Request-Method`) from an allowed
  origin answer `204` with `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE`,
  `Access-Control-Allow-Headers: Content-Type, X-Commons-Token` and
  `Access-Control-Max-Age: 600`. When the Pages origin sends
  `Access-Control-Request-Private-Network: true`, the answer adds
  **`Access-Control-Allow-Private-Network: true`** (Chrome's Private Network
  Access). Preflights need no identity.

### Identity

- `tailscale serve` adds the Tailscale identity headers (`Tailscale-User-Login`,
  `Tailscale-User-Name`, …) for tailnet clients and overwrites any copy the
  client sends.
- The API trusts them **only because it listens on 127.0.0.1**, and in
  production only when the TCP peer is the Tailscale service itself (a local
  process dialling 127.0.0.1 with a forged header is refused), the same model as
  the ops hub's action server.
- The owner login is configuration, **never in the repo**: `COMMONS_OWNER_LOGIN`
  if set, otherwise the login that owns the node, read at start from
  `tailscale status --json` and cached in `D:\services\commons-api\data\identity.json`.
- **`/api/health` needs no identity. Everything under `/api/apps/` and
  `/api/session` requires the owner's identity:**

  | Status | `error`              | When                                                                         |
  | ------ | -------------------- | ---------------------------------------------------------------------------- |
  | `401`  | `identity_required`  | no `Tailscale-User-Login` (not through `tailscale serve`)                    |
  | `403`  | `not_owner`          | a tailnet user other than the owner                                          |
  | `403`  | `self_request`       | from server-pc itself, or not forwarded by serve (see below)                 |
  | `403`  | `wrong_host`         | `Host` is not `server-pc.tail0e4194.ts.net:8445`                             |
  | `403`  | `not_via_tailscale`  | the TCP peer is not the Tailscale service                                    |
  | `503`  | `identity_not_ready` | the owner login is not known yet (just after boot, before tailscale answers) |

- **Requests from server-pc itself are refused**, as the hub does: serve adds
  the owner's login to them too, so the API refuses any identity request whose
  `X-Forwarded-For` is one of this node's tailnet IPs (or is missing). The
  unattended loops on this box therefore cannot act through the API. Use the
  private site from a phone or laptop. Loopback calls to `/api/health` work.

### Writes and CSRF

- Writes (`POST`, `PUT`, `PATCH`, `DELETE`) under the owner-only paths need,
  besides the identity:
  - an `Origin` header that is allowed (missing or not allowed:
    `403 { "error": "origin_required" }`), **and**
  - the CSRF token in the **`X-Commons-Token`** header (missing or wrong:
    `403 { "error": "csrf_token_invalid" }`).
- The token comes from `GET /api/session`. It is random per API process: after a
  restart the old token gets `csrf_token_invalid`, and the client fetches a new
  session and retries once.

### Operator keys (narrow bearer tokens)

- One exception to the owner-identity rule: an app may declare a short list of its routes that a **narrow
  operator key** may call (`Authorization: Bearer <key>`, no `Origin`, no CSRF token). Core checks the key
  (constant-time, against a SHA-256 hash in `COMMONS_<APP>_OPERATOR_KEY_SHA256`), refuses any route outside
  that list (`403 operator_scope`) and every other app, rate-limits it, and logs every refusal without the key.
  It works from server-pc itself and over the tailnet; never through Funnel.
- Two apps have one: `consulting` (its workflow-run routes, for the Consulting operator agent; full rules and
  error codes in `docs/consulting-contract.md`, "Operator key") and `nexus` (the `nexus-gateway`'s routes,
  see "`nexus`" below). The front end never uses either.

## Core endpoints

### `GET /api/health` (open)

`200` when the database answers, `503` otherwise. `Cache-Control: no-store`. The
homelab standard health shape (`ok`, `app`, `version`, `checks`) plus the older
Commons fields, which stay:

```json
{
  "ok": true,
  "app": "commons-api",
  "version": "0.1.0+abc1234",
  "service": "commons",
  "db": "ok",
  "schemaVersion": 1,
  "apps": ["<id>", "..."],
  "appDbs": [{ "app": "consulting", "file": "consulting.db", "offsite": false }],
  "warnings": ["consulting.db has no offsite copy (local nightly backups only)"],
  "appHealth": {},
  "appAlerts": 0,
  "checks": {
    "db": { "ok": true },
    "identity": { "ok": true }
  }
}
```

- `ok`: `true` only when every critical check passed (the status is `503` otherwise).
- `version`: `<package version>+<commit>` for a deployed build, `"dev"` under tsx.
- `checks.<name>`: `{ ok, detail? }`; `detail` is a short reason, present mostly on
  failure. `db` is critical. `identity` (the owner login is known, so owner
  routes can answer) is not critical: it can be `false` for a few seconds after a
  start without making the API unhealthy. New checks may be added; readers ignore
  names they don't know.
- `db` is `"ok"` or `"error"`; `schemaVersion` is a number (or `null` on error);
  `apps` lists the ids of the app routers mounted. Clients read `ok` (and may show
  these); they must not require any other field.
- `appDbs`: the apps that keep their data in their **own SQLite file** next to commons.db (today
  `consulting`), `[{ "app": "consulting", "file": "consulting.db", "offsite": false }]`, and a
  non-critical check `checks.app-dbs` (`ok: false` when one does not answer). `offsite` is `true` only for files
  listed in `COMMONS_OFFSITE_DBS` (comma-separated file names; unset = none).
- `warnings`: short lines for things Ve should know that are not failures, e.g.
  `"consulting.db has no offsite copy (local nightly backups only)"`. Always present (`[]` when none);
  they never change `ok` or the status. The ops hub may show them.
- `appHealth`: the health signal of each app that reports one (today `home`), keyed by app id. Always present
  (`{}` when none):

  ```json
  {
    "home": {
      "status": "down",
      "alert": true,
      "detail": "Home Assistant unreachable for 7 min",
      "since": "2026-12-10T18:02:11.000Z"
    }
  }
  ```

  `status` is `ok`, `starting`, `degraded`, `down`, `misconfigured` or `disabled` (the app is not configured
  yet; that is not a failure). `alert` is `true` when Ops should raise an alert (for `home`: Home Assistant
  down or misconfigured for **5 minutes** or more). `since` is when the current status began (ISO time, or
  `null`). Each reporting app also adds a **non-critical** check `checks.app-<id>`, `ok: false` while its
  `alert` is `true` or its status is `degraded`, so the ops hub shows it as a heads-up; it never changes
  `ok` or the status code.

- `appAlerts`: the number of apps whose `alert` is `true` (`0` when none). A scalar so the ops hub can alert
  with `expect: appAlerts=0`.

### Request IDs (every `/api` path)

Every answer carries `X-Request-Id`. A request may send its own `X-Request-Id`
(one value, 8-128 characters of `A-Z a-z 0-9 . _ : -`); a well-formed one is
echoed and used in the API's logs, anything else is replaced with a generated
UUID. Quote it when reporting a problem. It is never needed and never checked
for access.

### `GET /api/session` (owner only)

`200`, `Cache-Control: no-store`:

```json
{ "ok": true, "login": "<the owner's tailnet login>", "csrfToken": "<64 hex chars>" }
```

Errors as in the identity table above.

### Unknown `/api/*` paths

`404` with `{ "error": "not_found" }`. Under `/api/apps/` the identity checks
come first.

## App endpoints

- An app's backend lives at **`/api/apps/<id>/`**, where `<id>` is the same
  kebab-case id as the front-end app folder (`src/apps/<id>/`).
- Everything under `/api/apps/` is owner only, and its writes need the CSRF
  token (see Security). The core enforces this before any app router runs.
- The front end builds these URLs with `appApiUrl(id, path)` from the client.
- What sits under that prefix is up to each app; document it in the app's
  folder in both repos.

### `server-map`: `GET /api/apps/server-map/architecture` (owner only)

The live server architecture map. The ops hub writes it to a file on server-pc
(`COMMONS_ARCH_PATH`, default `D:\hub\state\architecture.json`); the API
returns that file **as is**, read-only, never writing it.

- `200`, `Content-Type: application/json`, `Cache-Control: no-store`: the map
  (schema v1, below).
- Errors (also `Cache-Control: no-store`; never a file path or file system
  message):

  | Status | Body                                        | When                                                                          |
  | ------ | ------------------------------------------- | ----------------------------------------------------------------------------- |
  | `503`  | `{ "ok": false, "error": "map_not_ready" }` | the file does not exist yet (or cannot be read right now)                     |
  | `502`  | `{ "ok": false, "error": "map_invalid" }`   | not valid JSON, `schema` is not `1`, `nodes`/`edges` not arrays, or over 1 MB |

  Identity errors (see Security) come first.

Schema v1 (a shared contract between the hub and the front end; the API checks
only the top level: `schema === 1`, `nodes` and `edges` arrays):

```
{
  schema: 1, generatedAt, host, layers: [...],
  nodes: [{ id, kind, layer, name, description?, status, statusDetail?, details: {}, links: [], documented, group? }],
  edges: [{ from, to, kind, label? }],
  drift: [{ nodeId?, message }],
  sources: [{ name, ok, error? }]
}
```

### `loops`: `GET /api/apps/loops/view` (owner only)

The private "Loops & queue" page: innovation loops, the work queue, budget and
recent outcomes. The ops hub writes the work view to a file on server-pc
(`COMMONS_WORK_VIEW_PATH`, default `D:\hub\state\work-view.json`); the API
returns it read-only, never writing it, and no request input changes which
file is read. **Private only**: never on public Commons.

- `200`, `Content-Type: application/json`, `Cache-Control: no-store`: the
  work view (schema v1, below) with one field added by the API:
  `stale: boolean`, `true` when `generatedAt` (or, if that is missing or not
  a date, the file's modification time) is more than 10 minutes old. Keys that
  look like secrets (`*token`, `*secret*`, `*passw*`, `*api_key*`,
  `*private_key*`, `*authorization*`, `*cookie*`, `*credential*`, any case,
  at any depth) are dropped; plural counts such as `inputTokens` are kept.
- `200 { "schema": 1, "missing": true }`: the hub has not written the file yet.
- Errors (also `Cache-Control: no-store`; never a file path or file system
  message):

  | Status | Body                                         | When                                                      |
  | ------ | -------------------------------------------- | --------------------------------------------------------- |
  | `503`  | `{ "ok": false, "error": "view_not_ready" }` | the file exists but cannot be read right now; retry later |
  | `502`  | `{ "ok": false, "error": "view_invalid" }`   | not a JSON object, `schema` is not `1`, or over 1 MB      |

  Identity errors (see Security) come first.

Schema v1 (a shared contract between the hub and the front end, full detail in
the server architecture plan's `work-view-contract.md`; the API checks only
`schema === 1`):

```
{
  schema: 1, generatedAt,
  budget: { verdict: "normal"|"no-opus"|"hold", detail },
  queue: { mode: "off"|"shadow"|"live", jobs: [{ id, kind, repo, issue, title, url, priority,
    status: "queued"|"leased"|"running"|"done"|"failed"|"dead"|"parked", attempts, reason,
    createdAt, startedAt, endedAt, notBefore, wouldStart }] },
  loops: [{ name, repo, task, state: "idle"|"running"|"disabled", needsVe,
    current: null | { runId, mode, issue, title, url, step,
      steps: [{ name, state: "done"|"active"|"todo"|"skipped"|"failed", at }], startedAt,
      approval? },  // optional: "ve"|"auto"|"via-policy"|"via-spec"|"via-request"|null
    lastRun: { runId, result: "OK"|"FAILED"|"NOTHING-TO-DO", endedAt, costUsd },
    proposals: { awaitingReview, cap, approvedBuildable, failed },
    alerts: [{ level: "warn"|"bad", text, url? }] }],
  recent: [{ loop, runId, issue, title, url, outcome: "deployed"|"failed"|"rolled-back"|"skipped"|"proposed",
    startedAt, endedAt, durationSec, costUsd, model, approval? }],  // outcome may also be free text,
                                                // e.g. "killed at step <X>"; approval as in loops[].current
  events: [{ ts, source, type, repo, issue, detail }],
  inbox: [{ id: "inb_...", kind: "failed"|"review"|"input"|"deploy-uncertain", loop, repo, issue,
    title, url, question, since, blocking: "nothing"|"this loop's deploys",
    options: [{ action, label, needsText }],
    autoApproveAt? }],   // optional; parked jobs (status "parked") leave the queue
  stale            // added by the API
}
```

Additive fields (2026-12-03; older clients ignore them, and the API passes them
through unchanged): `autoApproveAt` (ISO, local offset) only on a review item
the ops hub will auto-approve at that time unless Ve holds it (offered first:
`hold` "Hold"); `approval` on `loops[].current` and `recent[]` rows, where
`auto` = approved by the ops hub after its 24 h veto window and `ve` = Ve's own
`approved` label.

### `loops`: inbox actions, `POST /api/apps/loops/actions` (owner only)

The "Waiting on you" inbox: the work view's `inbox` array (shape in
`work-view.json`, below) lists items Ve must act on, each with `options`
(`{ action, label, needsText }`). Acting on one asks the ops hub to do it; the
API only drops a request file for the hub (`COMMONS_INBOX_REQUESTS_DIR`,
default `D:\hub\state\inbox-requests`) and never acts on GitHub itself.

- Request: `Content-Type: application/json`, the usual write checks (identity,
  allowed `Origin`, `X-Commons-Token`) **plus** the header
  **`X-Commons-Action: 1`** (exactly `1`). Body, no other keys:

  ```json
  { "inboxId": "inb_...", "action": "retry", "text": "optional" }
  ```

  - `inboxId`: `^inb_[A-Za-z0-9_-]{6,64}$`.
  - `action`: one of `retry`, `close`, `approve`, `approve-note`, `answer`,
    `continue`, `rollback`, `hold`. `hold` (no text) asks the hub to add
    `loop:hold` to the issue: a veto on its auto-approval.
  - `text`: a string, only for `approve-note` and `answer`; required (not
    blank) when the offered option has `needsText: true`. Control characters
    (except tab and newline; CR/CRLF become LF) and bidi overrides are
    removed, then it is trimmed; at most 2000 characters after that.
  - The `inboxId` must be in the current work view's `inbox` and `action` one
    of its `options` (the hub checks again when it applies it).

- `202 { "requestId": "<uuid v4, lower case>" }`: one new request file was
  created (exclusive create, never overwritten). Poll for the outcome.
- Errors: `{ "ok": false, "error": "<code>" }`, `Cache-Control: no-store`, never
  a path. Identity, Origin and CSRF errors (see Security) come first.

  | Status | `error`                  | When                                                                  |
  | ------ | ------------------------ | --------------------------------------------------------------------- |
  | `403`  | `action_header_required` | `X-Commons-Action` missing or not `1`                                 |
  | `429`  | `rate_limited`           | more than 30 action requests in the last hour (`Retry-After` seconds) |
  | `400`  | `invalid_body`           | not a JSON object, or unknown keys                                    |
  | `400`  | `invalid_inbox_id`       | `inboxId` missing or not the pattern                                  |
  | `400`  | `invalid_action`         | `action` missing or not in the list                                   |
  | `400`  | `invalid_text`           | `text` is not a string                                                |
  | `400`  | `text_not_allowed`       | `text` sent with an action other than `approve-note` / `answer`       |
  | `400`  | `text_too_long`          | over 2000 characters after cleaning                                   |
  | `400`  | `text_required`          | the option has `needsText: true` and `text` is missing or blank       |
  | `409`  | `not_offered`            | no such inbox item in the current view, or it does not offer `action` |
  | `502`  | `view_invalid`           | the work view is invalid (as for `GET /view`)                         |
  | `503`  | `view_not_ready`         | the work view cannot be read right now                                |
  | `503`  | `inbox_unavailable`      | the drop folder is missing or the API may not write there             |
  | `500`  | `request_conflict`       | (should never happen) the request id already existed                  |

  The rate limit counts every request that passes the header check, accepted
  or not.

### `loops`: `GET /api/apps/loops/actions/<requestId>` (owner only)

The outcome of one action request, read from the hub's result file
(`COMMONS_INBOX_RESULTS_DIR`, default `D:\hub\state\inbox-results`).
`Cache-Control: no-store`.

- `200 { "status": "pending" | "applied" | "rejected", "detail": string | null }`.
  No result file yet = `{ "status": "pending", "detail": null }`. `detail` is
  the hub's plain-English note (e.g. "already handled"), at most 1000
  characters.
- Errors: `400 invalid_request_id` (not a lower-case uuid v4),
  `502 result_invalid` (the hub's file is not valid), `503 inbox_unavailable`
  (cannot be read right now).
- Poll every few seconds until `applied` or `rejected`; the hub applies
  requests on its dispatcher tick, so it can take a minute.

### `profiles`: visitor profiles editor (owner only)

The private editor for the visitor profiles the **public** site reads. Edits
are a **draft** on server-pc until **published**: publishing writes
`profiles.json` to the public data repo `vekbui96/commons-profiles` (branch
`main`), which Pages serves at
`https://vekbui96.github.io/commons-profiles/profiles.json`. Profiles are
tailoring, never access control.

All under `/api/apps/profiles/`. Every answer has `Cache-Control: no-store`.
Identity, Origin and CSRF errors (see Security) come first; writes need the
CSRF token like any app write.

**Profile** (the iteration-1 shape, keys in this order):

```json
{ "id": "tammy", "name": "Tammy", "aliases": [], "inheritsGuest": true, "apps": ["units", "cardlens"] }
```

**Rules** (the same as the front end's `parseProfiles`, plus limits):

- `id`: kebab-case (`^[a-z0-9]+(-[a-z0-9]+)*$`), 32 characters or fewer; fixed
  once created (rename = delete + create).
- `name`: 1-40 characters after trimming. `aliases`: up to 10 names, each 1-40
  characters after trimming (stored trimmed).
- Every id, name and alias, normalised (NFD, accents dropped, lower case,
  trimmed, spaces collapsed), picks **one** profile across all profiles, and
  none may be `guest` (reserved for the guest view). Repeats inside one profile
  are fine.
- `apps`: up to 50 unique kebab-case app ids (64 characters or fewer). Plain
  strings: the API does not check them against the registry; the UI offers
  public apps only.
- At most 100 profiles. `guest` is not a profile and cannot be deleted.

**Draft state** (`GET /profiles`, and the answer to every successful edit):

```json
{
  "ok": true,
  "revision": 3,
  "updatedAt": "2026-11-25T18:00:00.000Z",
  "dirty": true,
  "guest": { "apps": ["portfolio"] },
  "profiles": [
    { "id": "tammy", "name": "Tammy", "aliases": [], "inheritsGuest": true, "apps": ["units", "cardlens"] }
  ]
}
```

- `revision` goes up by one on each edit that changes the content (an edit
  that changes nothing keeps it).
- `dirty`: the draft differs from what was last published.
- First start seeds guest `["portfolio"]` and `tammy` (the iteration-1 file
  already in the data repo), recorded as published, so `dirty` starts `false`.

| Method + path          | Body                                       | Success                                                       |
| ---------------------- | ------------------------------------------ | ------------------------------------------------------------- |
| `GET /profiles`        |                                            | `200` draft state                                             |
| `PUT /profiles/:id`    | `{ name, aliases?, inheritsGuest?, apps }` | `201` (created, appended) or `200` (replaced in place): state |
| `DELETE /profiles/:id` |                                            | `200` draft state                                             |
| `PUT /guest`           | `{ apps }`                                 | `200` draft state                                             |
| `GET /export`          |                                            | `200` the exact file `POST /publish` would write (below)      |
| `GET /publish`         |                                            | `200` publish status                                          |
| `POST /publish`        | optional `{ "revision": n }`               | `200` publish status + `unchanged`                            |

- `PUT /profiles/:id`: `aliases` defaults to `[]`, `inheritsGuest` to `true`;
  an `id` in the body must equal the URL's; unknown body keys are ignored.

**Export** (`GET /export`): `Content-Type: application/json; charset=utf-8`,
`Content-Disposition: attachment; filename="profiles.json"`. The body is the
file exactly (2-space JSON, trailing newline):

```json
{
  "version": 1,
  "revision": 3,
  "guest": { "apps": ["portfolio"] },
  "profiles": [
    { "id": "tammy", "name": "Tammy", "aliases": [], "inheritsGuest": true, "apps": ["units", "cardlens"] }
  ]
}
```

It is the iteration-1 shape that `parseProfiles` accepts, plus a top-level
`revision` (the draft revision published), which `parseProfiles` ignores.
**Readers of the file must ignore unknown top-level keys.** `publishedAt` and
the commit live in the API's publish status, not the file.

**Publish status** (`GET /publish`; `POST /publish` adds `"unchanged": bool`):

```json
{
  "ok": true,
  "configured": true,
  "repo": "vekbui96/commons-profiles",
  "path": "profiles.json",
  "branch": "main",
  "url": "https://vekbui96.github.io/commons-profiles/profiles.json",
  "revision": 3,
  "dirty": false,
  "lastPublished": { "revision": 3, "publishedAt": "2026-11-25T18:05:00.000Z", "commitSha": "<40 hex>" },
  "lastAttemptAt": "2026-11-25T18:05:00.000Z",
  "lastError": null
}
```

- `configured`: the server has a GitHub token. `false` means `POST /publish`
  answers `503`; offer the export download instead. `repo`/`url` are `null`
  when the configured repo name is malformed.
- `lastPublished`: `null` until the API has published once. `commitSha` may be
  `null` when the file already held exactly these bytes (no commit was made;
  `unchanged: true`).
- `lastError`: the last failed attempt, `{ "error": "<reason>", "status"?: <http>, "at" }`,
  cleared by the next success. Reasons: `github_unauthorized` (401),
  `github_forbidden` (403: token lacks access, or rate limit),
  `github_not_found` (404: repo or branch not reachable with this token),
  `github_conflict` (409/422 after one retry), `github_error`,
  `github_unreachable` (network or 15 s timeout).
- `POST /publish` with `revision`: publishes only if it equals the draft
  revision (what the UI is showing). Publishing is plain request/response:
  the answer comes when GitHub has answered. The site picks the new file up
  once Pages rebuilds (usually within a minute or two).

**Errors** (body `{ "ok": false, "error": "<code>", ... }`):

| Status | `error`                  | When                                                                          |
| ------ | ------------------------ | ----------------------------------------------------------------------------- |
| `400`  | `invalid_profile`        | the body or `:id` breaks a profile rule; `problems: string[]` lists them all  |
| `400`  | `invalid_profiles`       | the edit would break a cross-profile rule (name clash); `problems: string[]`  |
| `400`  | `invalid_guest`          | `PUT /guest` body is not `{ apps: [...] }` with valid ids; `problems`         |
| `400`  | `guest_reserved`         | `PUT` or `DELETE /profiles/guest`                                             |
| `404`  | `profile_not_found`      | `DELETE` of an id that does not exist                                         |
| `409`  | `revision_mismatch`      | `POST /publish` with a stale `revision`; body includes the current `revision` |
| `409`  | `publish_in_progress`    | another publish is still running                                              |
| `502`  | `publish_failed`         | GitHub refused or did not answer; `reason` (as `lastError.error`), `status`?  |
| `503`  | `publish_not_configured` | no GitHub token on the server (or a malformed repo name)                      |

`problems` strings are for display, not for matching.

### `nfc-controls`: NFC tag editor (owner only)

The editor half of NFC controls lives at `/api/apps/nfc-controls/`. Its full contract,
including the public gateway `commons-public` and the static backup copy, is
[`docs/nfc-controls-contract.md`](nfc-controls-contract.md), identical in every repo
that uses it. The public gateway is a separate process and never part of this API.

### `resume-tailor`: private AI rewrite (owner only, private site only)

Saved jobs that move through phases; each phase is one short, tool-less `claude -p` run on
Ve's Claude Max login, started by the API through the scheduled task
`\Commons\resume-ai-runner` (runs as Ve). **Private build only**: the public build never
shows or calls any of this. Design: `D:\projects\plans\2026-12-02-resume-tailor\private-ai-rewrite.md`.

All under `/api/apps/resume-tailor/`. Every answer has `Cache-Control: no-store`. Identity,
Origin and CSRF errors (see Security) come first; writes need `X-Commons-Token`. **In
addition, a present `Origin` must be the private origin** (`https://server-pc.tail0e4194.ts.net:8445`,
or loopback outside production): the Pages origin gets `403 { "ok": false, "error": "origin_not_allowed" }`
on every route, reads included. Success bodies are `{ "ok": true, ... }`.

**Job states**

```
queued[analyse] → analysing → needs_answers ──(all answered, or Rewrite now)──┐
       │                         ▲                                            │
       └── no open questions ────┼──────────────► queued[rewrite|revise|redo] ◄┘
                                 │                         │
                 new questions (once per request)          ▼
                                 └──────────────────── rewriting → ready → done
                                                                    │ feedback / redo (from ready or done)
                                                                    └─► queued[revise|redo]
failed (run error; retry → queued, same place)   cancelled   archived (deleted after 90 days)
```

- `state`: `queued | analysing | needs_answers | rewriting | ready | done | archived | failed | cancelled`.
- `phase` (while `queued`, `analysing` or `rewriting`, else `null`): `analyse | rewrite | revise | redo`.
- One run at a time across all jobs, **FIFO by the job's original enqueue time** (creation): a
  job back from `needs_answers`, feedback, redo or retry keeps its place. `queuePosition` is
  1-based among queued jobs.
- `waitReason` (queued jobs only, else `null`): `runner_not_installed`, `budget_hold` (plan
  budget `hold`), `daily_cap` (10 runs per local day by default), `runner_unavailable` (the
  task did not pick a run up; retried after 5 min). `null` means waiting its turn. These are
  never request errors.
- Actions by state: answers in `needs_answers` (and overrides in `ready`/`done`); Rewrite now in
  `needs_answers`; feedback/redo/done in `ready` (feedback/redo also in `done`); archive in
  `ready, done, needs_answers, failed, cancelled`; cancel in `queued, analysing, rewriting,
needs_answers`; retry in `failed`; delete in any state.

**Endpoints**

| Method + path                        | Body                                                 | Success                                    |
| ------------------------------------ | ---------------------------------------------------- | ------------------------------------------ |
| `GET /status`                        |                                                      | `200` status (below)                       |
| `GET /jobs[?state=<s>][&archived=1]` |                                                      | `200 { jobs: [summary], counts }`          |
| `POST /jobs`                         | `{ jobs: [newJob] }` (1-10) or `{ job: newJob }`     | `201 { jobs: [summary] }`                  |
| `GET /jobs/:id`                      |                                                      | `200 { job: detail }`                      |
| `PATCH /jobs/:id`                    | `{ company?, title?, maxRevisions? }` (0-50)         | `200 { job: detail }`                      |
| `DELETE /jobs/:id`                   |                                                      | `200 {}` (job, versions, history gone now) |
| `POST /jobs/:id/answers`             | `{ answers: [{ id, has, text?, save? }], rewrite? }` | `200 { job: detail }`                      |
| `POST /jobs/:id/rewrite-now`         | none                                                 | `200 { job: detail }`                      |
| `POST /jobs/:id/feedback`            | `{ text, sections? }`                                | `200 { job: detail }` (queued `revise`)    |
| `POST /jobs/:id/redo`                | `{ text?, sections? }` or none                       | `200 { job: detail }` (queued `redo`)      |
| `POST /jobs/:id/versions/:n/current` | none                                                 | `200 { job: detail }`                      |
| `GET /jobs/:id/diff?from=<n>&to=<n>` |                                                      | `200 { diff }`                             |
| `POST /jobs/:id/done`                | none                                                 | `200 { job: detail }`                      |
| `POST /jobs/:id/archive`             | none                                                 | `200 { job: detail }`                      |
| `POST /jobs/:id/cancel`              | none                                                 | `200 { job: detail }`                      |
| `POST /jobs/:id/retry`               | none                                                 | `200 { job: detail }`                      |
| `GET /facts`                         |                                                      | `200 { facts: [fact] }`                    |
| `POST /facts`                        | `{ topic, aliases?, has, text? }`                    | `201 { fact }`                             |
| `PATCH /facts/:id`                   | `{ topic?, aliases?, has?, text? }`                  | `200 { fact }`                             |
| `DELETE /facts/:id`                  |                                                      | `200 {}`                                   |

**newJob** (what the keyword step already has; the API stores it):

```json
{
  "company": "Example Widgets",
  "title": "Backend Engineer",
  "posting": "…30-15000 chars…",
  "resume": {
    "text": "…30-20000 chars…",
    "roles": [
      { "id": "acme", "employer": "Acme", "title": "Engineer", "dates": "2021-2024", "groups": ["Platform"] }
    ],
    "projects": [{ "id": "widget-cli", "name": "Widget CLI", "dates": "2023", "groups": [] }],
    "education": [
      { "id": "state-u", "school": "State University", "degree": "BSc", "dates": "2017-2021", "groups": [] }
    ],
    "skills": [{ "label": "Languages", "items": ["TypeScript", "Go"] }],
    "header": {
      "name": "…",
      "headline": "…",
      "location": "…",
      "email": "…",
      "phone": "…",
      "links": ["…"]
    }
  },
  "keywords": { "matched": ["TypeScript"], "missing": ["Kubernetes"] },
  "coverage": { "score": 50 },
  "draft": {
    "sections": [
      { "id": "summary", "heading": "Summary", "lines": ["…"] },
      {
        "id": "experience",
        "heading": "Experience",
        "entries": [
          {
            "ref": "acme",
            "heading": "Acme | Engineer",
            "dates": "2021-2024",
            "bullets": ["…"],
            "groups": [{ "name": "Platform", "bullets": ["…"] }]
          }
        ]
      }
    ]
  },
  "questions": [
    {
      "topic": "PostgreSQL",
      "key": "postgresql",
      "aliases": ["postgres", "sql"],
      "prompt": "Have you used PostgreSQL?",
      "answer": { "has": true, "text": "…" }
    }
  ]
}
```

- `company`, `title` optional (≤ 120). Keywords ≤ 200 each list (≤ 80 chars). `coverage` any
  object ≤ 4000 chars of JSON.
- `resume` (only `text` is required; every other field is optional and defaults to empty):
  - `roles` ≤ 30: `employer` required; `title`, `dates` ≤ 200; `groups`: the role's bullet group
    names, verbatim (≤ 30, ≤ 120 each).
  - `projects` ≤ 30: `name` required, `dates`, `groups`. `education` ≤ 20: `school` required,
    `degree`, `dates`, `groups`. Field limits as for roles.
  - `id` on roles, projects and education: `^[A-Za-z0-9_-]{1,40}$`, unique across all three, or
    absent/`""`. It is what a draft or version entry's `ref` names.
  - `skills` ≤ 40: `{ label (≤ 80), items: [≤ 60 of ≤ 120] }`.
  - `header`: `name` ≤ 120, `headline` ≤ 200, `location` ≤ 120, `email` ≤ 200, `phone` ≤ 60,
    `links` ≤ 10 of ≤ 300. **Private:** stored and returned in `detail.input`, counted as
    evidence by the post-check, **never sent to the model** and never logged. Send contact details
    here rather than as a draft section.
- `draft.sections`: 1-30, `id` `^[A-Za-z0-9_-]{1,40}$` unique, `heading` ≤ 120, each section
  plain or structured (below), ≤ 200 lines per section, ≤ 25000 chars in all (headings and
  lines). There is no reason to split a long section: send Experience as one section.
- `questions` (the keyword step's gap questions, ≤ 40): `topic` required (≤ 120); `key` is the
  keyword step's canonical key (default: the topic) and `aliases` its alias list (≤ 20): both
  are what makes saved facts alias-aware. `prompt` defaults to "Do you have experience with
  <topic>?". An `answer` here makes the question `answered`. The API numbers them `q1…`.

**Structured sections** (in `draft.sections`, in `version.result.sections` and in `diff`):

```
plain:      { id, heading, lines: [] }
structured: { id, heading, lines: [], kinds: [],
              intro: [],                                   // lines before any entry: "- x" = bullet, else paragraph
              skills: [{ label, items: [] }],
              entries: [{ ref, heading, dates, bullets: [], groups: [{ name, bullets: [] }] }] }
```

- A client section is **structured when it has any of `intro`, `skills`, `entries`**; otherwise
  plain (`lines`, ≤ 200 of ≤ 600: the original shape, unchanged). For a structured section the
  API ignores any `lines`/`kinds` sent and builds them.
- Limits: `intro` ≤ 60 of ≤ 600; `skills` as in `resume.skills`; `entries` ≤ 30: `ref` (`""` or an
  id from `resume.roles`/`projects`/`education`, else `400` with `field`), `heading` ≤ 300, `dates`
  ≤ 200, `bullets` ≤ 40 of ≤ 600 (a leading "- " or "•" is dropped), `groups` ≤ 12 (`name` ≤ 120
  required, `bullets` as above).
- **`lines` is always present.** For a structured section it is derived, in this order: each
  `intro` line as is; each skills line as `"<label>: <items joined by ', '>"`; then per entry its
  `heading`, its `dates` (when not empty), `"- <bullet>"` per bullet, then per group its `name`
  and `"- <bullet>"` per bullet. `kinds` has one entry per line: `entry | dates | group | bullet |
skills | paragraph`.
- Responses carry `kinds`, `intro`, `skills` and `entries` together on structured sections only.
  Plain sections (including every job and version made before this change) have just
  `{ id, heading, lines }`: treat a missing `kinds` as "not structured" and fall back to `lines`.
- The model gets each section in the shape it was given (structured ones without `lines`/`kinds`)
  and is told to return it in the same shape: entry `ref`, `heading`, `dates` and group names
  copied exactly and kept in order, "- " bullets kept. A plain-text job (plain sections) gets
  plain sections back.

**summary** (list items, and the `POST /jobs` answer):

```
{ id, state, phase, company, title, createdAt, updatedAt, enqueuedAt, queuePosition, waitReason,
  openQuestions, questions, currentVersion, versions, revisions, maxRevisions, error, archivedAt }
```

`questions` and `versions` are counts here; `counts` (list) is `{ <state>: n }` over all
jobs. `GET /jobs` hides archived jobs unless `archived=1` or `state=archived`.

**detail** (`GET /jobs/:id` and every job action): the summary fields, but `questions` and
`versions` are the full lists, plus `input` (the stored newJob fields: `posting`, `resume`,
`keywords`, `coverage`, `draft`), `notes: string[]` (the analyse run's notes), `pending`
(`null`, or `{ phase: "rewrite"|"revise"|"redo", feedback, questionRound: 0|1 }`: the rewrite
request in progress) and `history: [{ at, from, to, note }]` (state changes; notes never hold text;
`from` is `null` on the first entry, when the job was created, and a state otherwise; `note` is
`""` when there is none).

**question**:

```
{ id: "q3", topic, key, aliases: [], prompt, why, origin: "keyword"|"analyse"|"rewrite"|"feedback",
  status: "open"|"answered"|"skipped"|"context", answer: { has, text } | null,
  proposedAnswer: string | null, factId: string | null, saved: boolean }
```

- `context`: answered from a saved fact (`factId`); show "answered from your saved context"
  with an Override (answer it like any question).
- `origin: "feedback"` with `proposedAnswer`: a new fact the model found in Ve's feedback. It is
  never used until Ve confirms it (one tap: send `proposedAnswer` as the text, `has: true`).
- `skipped`: left open at Rewrite now; never filled in, always listed in the version's
  `gapsRefused` with reason `skipped`.

**Answers** (`POST /jobs/:id/answers`): each `{ id, has, text?, save? }`. `save` defaults to
`true`: the answer is also upserted into My context (by key/aliases; the latest answer wins).
`save: false` is "Use for this job only". In `needs_answers`, when nothing is left open (or
`rewrite: true`), open questions become `skipped` and the job is queued for its rewrite
request. In `ready`/`done`, answers only update the job (no run); send feedback or redo to use
them. Unknown question id: `400 bad_request` with `field`. **Rewrite now** = answers with
`rewrite: true` and no answers.

**Feedback / redo**: `text` ≤ 4000 (required for feedback), `sections` = section ids it aims
at (optional). Each counts one revision; at `maxRevisions` (default 5, `PATCH` up to 50) the
answer is `409 revision_cap` with `revisions`, `maxRevisions`. Feedback revises the current
version; redo starts again from the resume and draft, ignoring earlier versions. Feedback can
steer emphasis, order, length, wording and removals but cannot add facts: a new fact in it
comes back as a `feedback` question (job → `needs_answers`); if the request already asked once,
it is left out and listed with reason `feedback_unconfirmed`.

**version** (`detail.versions[]`, oldest first; `currentVersion` is the picked one, newest by default):

```
{ n, kind: "rewrite"|"revise"|"redo", feedback: { text, sections } | null, model, runId, createdAt,
  result: {
    sections: [section],                                     // plain or structured, see "Structured sections"
    changes: [{ sectionId, kind, detail, source }],          // source: resume | answer:<qid> | fact:<id> | feedback
    keywordsUsed: [{ keyword, sectionId }],
    gapsRefused: [{ requirement, reason }],                  // not_in_resume|unconfirmed|skipped|declined|would_need_invention|feedback_unconfirmed
    notes: []
  },
  warnings: [{ kind, value, sectionId, note? }],
  factsUsed: [{ factId, questionId, topic, has, text, via: "context"|"answer" }] }
```

- `warnings` come from the deterministic post-check: `unverified_year`, `unverified_number`,
  `unverified_email`, `unverified_url`, `unverified_phone` (a value not in the resume, the
  confirmed answers or the facts the run had; `note` says "only in the posting" or "only in
  your feedback" when that is where it came from), and `role_changed` (`value` = employer,
  `sectionId: null`, `note` = the title/dates that no longer appear; not raised for a role a
  structured entry references, which gets `entry_changed` instead). Structured sections add
  `entry_changed` (`value` = employer, project name or school, `sectionId`, `note` = what changed:
  `heading: <lost part>`, `dates: <original dates or none>`, `group: <name not in the resume>`,
  joined by `; `) and `entry_unknown` (`value` = the entry heading, `note` = "not in the resume":
  its `ref` names no resume entry and its heading names no known employer, project or school).
  Warnings never block.
- `factsUsed` is a snapshot: editing or deleting a fact never changes a version.
- `model` is never `null`: the model id the runner reported, or `"unknown"` when it reported
  none. `feedback` is `null` for `rewrite` and for a `redo` without text.
- Copy/download are client-side. Render every string as text, never HTML.

**diff** (`GET /jobs/:id/diff?from=1&to=3`): `{ from, to, sections: [{ id, change:
"added"|"removed"|"changed"|"same", from: section|null, to: section|null }] }`, in the `to`
order with removed sections last.

**fact** (My context; never expires; separate from jobs):

```
{ id: "f_…", topic, key, aliases: [], has, text, sourceJobId: string|null, sourceDate, createdAt, updatedAt }
```

- `sourceJobId` is `null` for a fact added by hand. `sourceDate` is never `null`: an ISO
  time, when the answer behind the fact was given (for a fact by hand, when it was added).

- A fact matches a question when the normalised keys are equal or the alias sets overlap.
  **Normalisation** (keys and aliases, wherever they are stored or compared): Unicode NFKC,
  lower case, every run of characters other than letters, digits, `+`, `#`, `.` and space
  becomes one space, then spaces are collapsed and trimmed. So hyphens, slashes and
  underscores become spaces: `CI-CD`, `ci/cd` and `ci_cd` all become `ci cd` (and match each
  other); `C++`, `C#` and `Node.js` keep their symbols (`c++`, `c#`, `node.js`). The stored
  `key` and `aliases` are the normalised forms; `topic` keeps what was typed.
- New jobs are pre-answered from matching facts; only facts matching the job's questions or
  keywords (≤ 40) go to a run. Facts count as evidence for the post-check.
- `POST /facts`: a fact by hand (`sourceJobId: null`); a fact with the same key or an
  overlapping alias is `409 fact_conflict` with its `factId` (edit that one). `PATCH`: changing
  the topic re-keys it (the old key becomes an alias); a clash with another fact's key is
  `409 { "ok": false, "error": "fact_conflict", "field": "topic", "factId": "<the other fact>" }`.

**status** (`GET /status`):

```json
{
  "ok": true,
  "runner": { "installed": true },
  "budget": { "verdict": "normal", "reason": "plan budget normal" },
  "model": "claude-opus-5-5",
  "today": { "runs": 3, "cap": 10, "resetsAt": "2026-12-03T08:00:00.000Z" },
  "active": { "jobId": "j_…", "phase": "rewrite", "since": "…" },
  "queued": 2,
  "waitReason": null,
  "counts": { "queued": 2, "rewriting": 1, "ready": 4, "needs_answers": 1 },
  "openQuestions": 3,
  "changeSeq": 41
}
```

- `openQuestions`: open questions summed over jobs in `needs_answers` (archived jobs never
  count): what waits on Ve. `0` when nothing does. Use it for a badge; open the jobs list
  (`?state=needs_answers`) for the detail.
- `model` is `null` only when the budget is `hold`; `active` is `null` when no run is out;
  `waitReason` is `null` when a run is out or nothing is queued.

- `budget.verdict`: `normal` (Opus), `no-opus` or `unknown` (missing, invalid or stale budget
  file: Sonnet), `hold` (nothing runs; `model: null`).
- **Live updates:** poll `GET /status` every 3 s while anything is queued or running, every
  30 s otherwise; refetch the list (and an open job) when `changeSeq` changes.

**Job `error`** (state `failed`): `timeout` (3 min), `max_turns`, `invalid_output`,
`invalid_job`, `claude_not_logged_in`, `runner_misconfigured`, `runner_failed`, and from the
runner's provider layer (none arises while the resume types list Claude models only):
`provider_not_allowed` (every provider the step may use is switched off for private data, see
"AI privacy"), `provider_off` (those providers are turned off in the runner), `provider_unavailable`
(not installed, not signed in, unreachable or out of allowance). Offer Retry.

**Errors** (body `{ "ok": false, "error": "<code>", ... }`):

| Status | `error`              | When                                                               |
| ------ | -------------------- | ------------------------------------------------------------------ |
| `400`  | `bad_request`        | malformed body or query; `field` names the first bad field         |
| `413`  | `input_too_large`    | a field over its limit; `field`, `max`                             |
| `403`  | `origin_not_allowed` | a present `Origin` that is not the private origin (Pages included) |
| `404`  | `not_found`          | unknown job or fact id, or unknown path                            |
| `409`  | `invalid_state`      | the action is not allowed in the job's state; `state`              |
| `409`  | `revision_cap`       | feedback/redo at the cap; `revisions`, `maxRevisions`              |
| `409`  | `version_not_found`  | no such version for `current` or `diff`                            |
| `409`  | `fact_conflict`      | a fact with that key/alias exists; `factId` (on `POST /facts`)     |

**AI privacy** (which AI providers may receive private data). The AI runner can run a job type
on more than one provider (Claude today; Codex on Ve's ChatGPT plan; a local Ollama model later).
Resume data is `private`: it goes to **Claude always**, and to another provider **only while Ve
has switched that provider on here**. Default: every non-Claude provider off. The runner checks
the switch on every run and fails closed (a missing, damaged or tampered switch = off); a private
run whose only providers are switched off ends `failed` with error `provider_not_allowed`. Today
the resume types list Claude models only, so the switch has no effect until a resume type names
another provider; show it anyway (it is the safety catch for that day).

| Method + path               | Body                     | Success                      |
| --------------------------- | ------------------------ | ---------------------------- |
| `GET /ai-privacy`           |                          | `200` privacy (below)        |
| `PUT /ai-privacy/:provider` | `{ "allowed": boolean }` | `200` privacy plus `changed` |

```json
{
  "ok": true,
  "installed": true,
  "providers": [
    { "id": "claude", "label": "Claude (Anthropic)", "privateData": true, "fixed": true, "enabled": true },
    { "id": "codex", "label": "Codex (OpenAI)", "privateData": false, "fixed": false, "enabled": true },
    {
      "id": "ollama",
      "label": "Ollama (local model)",
      "privateData": false,
      "fixed": false,
      "enabled": false
    }
  ],
  "updatedAt": "2026-12-04T19:00:00.000Z",
  "history": [{ "at": "2026-12-04T19:00:00.000Z", "provider": "codex", "allowed": false, "requestId": "…" }]
}
```

- `providers`: always Claude first, then `codex`, `ollama` (more may be added later: render the
  list, do not hard-code it). `fixed: true` means no switch (Claude is always allowed). `enabled`
  is whether the provider is turned on in the runner at all (an install setting, not this switch):
  show "not in use" next to a provider that is off, but keep its switch usable.
- `privateData`: the switch. `PUT` with `{ "allowed": true|false }` (exactly that key) sets it;
  `changed: false` when it already had that value. Turning one **on** is the risky direction:
  confirm first ("Resume text, answers and saved facts may be sent to OpenAI (Codex) when a
  resume step is set to use it."). Turning one off needs no confirmation.
- `installed: false`: the runner has not set the switch up yet; show the switches read-only with
  "Run the runner install to enable these switches" (a `PUT` answers `503 policy_not_installed`).
- `history`: the last 20 changes, newest first (also kept on server-pc next to the switch).
  `updatedAt` is `null` before the first change.
- Same rules as the rest of this app: private origin only, owner only, `PUT` needs `X-Commons-Token`.

| Status | `error`                | When                                                   |
| ------ | ---------------------- | ------------------------------------------------------ |
| `400`  | `bad_request`          | body is not exactly `{ "allowed": boolean }` (`field`) |
| `404`  | `not_found`            | unknown provider                                       |
| `409`  | `provider_fixed`       | `PUT /ai-privacy/claude` (always allowed)              |
| `503`  | `policy_not_installed` | the runner install has not created the switch yet      |
| `500`  | `policy_write_failed`  | the switch could not be written; nothing changed       |

**Privacy:** jobs, versions and facts live in commons.db on server-pc (tailnet only, owner
only). Archived jobs are deleted after 90 days; `DELETE` removes a job at once; facts stay
until Ve deletes them. Logs and usage records hold ids, phases, models, outcomes, sizes and
timings only, never text.

### `feedback`: live feedback inbox (owner only, private site only)

The back end of the **Live feedback** toolbar in the private Commons (a shell feature, not a
registry app: there is no `src/apps/feedback/` in the front end). Ve collects feedback items
(note, area, page route, viewport, optional screenshot) into a draft batch and submits it; the
API then hands the batch to the Commons loop through a spool folder on server-pc. **Private
build only**: the public build never shows or calls any of this. Plan:
`D:\projects\plans\2026-12-04-live-feedback\README.md`.

The same API also carries **app proposals** ("+ Propose a private/public app"): a batch with
`kind: "app-proposal"`, a `proposal` form, and optional sketches as items (see "App proposals"
below). A batch without `kind` is live feedback, so older clients and rows are unchanged.

All under `/api/apps/feedback/`. Same rules as `resume-tailor`: every answer has
`Cache-Control: no-store`; identity, Origin and CSRF errors come first; writes need
`X-Commons-Token`; **a present `Origin` must be the private origin** (loopback outside
production), so the Pages origin gets `403 { "ok": false, "error": "origin_not_allowed" }` on
every route. Success bodies are `{ "ok": true, ... }`; errors `{ "ok": false, "error", "field"?, "max"? }`.

**Endpoints**

| Method + path                                  | Body                                 | Success                                           |
| ---------------------------------------------- | ------------------------------------ | ------------------------------------------------- |
| `GET /batches[?status=draft\|submitted]`       |                                      | `200 { batches: [summary], limits }` (100 newest) |
| `POST /batches`                                | `{}` or `{ kind, proposal? }`        | `201 { batch }` (a new draft)                     |
| `GET /batches/:id`                             |                                      | `200 { batch }`                                   |
| `PATCH /batches/:id`                           | `{ proposal }` (app-proposal only)   | `200 { batch }` (draft only; replaces `proposal`) |
| `DELETE /batches/:id`                          |                                      | `200 {}` (draft only; items and images gone)      |
| `POST /batches/:id/items`                      | `{ note, area, route, viewport }`    | `201 { item }` (draft only)                       |
| `PATCH /batches/:id/items/:itemId`             | any of `note, area, route, viewport` | `200 { item }` (draft only)                       |
| `DELETE /batches/:id/items/:itemId`            |                                      | `200 {}` (draft only)                             |
| `PUT /batches/:id/items/:itemId/screenshot`    | raw PNG, `Content-Type: image/png`   | `200 { item }` (draft only; replaces any)         |
| `GET /batches/:id/items/:itemId/screenshot`    |                                      | `200` the PNG (`image/png`), any status           |
| `DELETE /batches/:id/items/:itemId/screenshot` |                                      | `200 { item }` (draft only)                       |
| `POST /batches/:id/submit`                     | none                                 | `200 { batch }` (now `submitted`, read-only)      |
| `GET /inbox`                                   |                                      | `200` inbox (below)                               |

**Shapes**

```jsonc
// batch (GET /batches/:id, POST /batches, submit)
{
  "id": "fbb_0123456789abcdef",          // fbb_ + 16 hex
  "kind": "feedback",                     // feedback | app-proposal (fixed at create)
  "status": "draft",                      // draft | submitted
  "proposal": null,                       // app-proposal: the proposal so far (below); feedback: null
  "createdAt": "…", "updatedAt": "…", "submittedAt": null,
  "items": [item],                        // by position
  "inbox": null                           // inboxStatus once submitted
}
// summary (GET /batches): the batch without items, plus "itemCount"
// item
{
  "id": "fbi_0123456789abcdef", "batchId": "fbb_…", "position": 1,   // 1-based, in order added
  "note": "…",                            // 1-4000 chars (control chars dropped, trimmed)
  "area": { "app": "server-map", "part": "legend" },  // app: kebab-case id (≤64); part: optional free text ≤120, or null
  "route": "#/apps/server-map",           // the page route or hash, 1-500 printable ASCII, no spaces
  "viewport": "desktop",                  // desktop | mobile
  "screenshot": null,                     // or { "bytes", "width", "height", "sha256" }
  "createdAt": "…", "updatedAt": "…"
}
// inboxStatus
{
  "state": "submitted",                   // submitted | picked-up | planned | done | rejected | failed
  "updatedAt": "…",                       // the loop's, or submittedAt
  "refs": ["vekbui96/ops-hub#12"],        // plan issues the loop recorded (owner/repo#n), may be []
  "reason": null,                         // "needs-ve" (with rejected / failed: Ve has to look) or null
  "note": null,                           // the loop's short note (ids and counts only, <= 200 printable ASCII) or null
  "spool": "outbox"                       // outbox | processed | missing (where the batch folder is now)
}
// GET /inbox
{
  "ok": true,
  "spoolReady": true,                     // false: submit answers 503 spool_not_ready
  "counts": { "draft": 0, "submitted": 1, "picked-up": 0, "planned": 0, "done": 0, "rejected": 0, "failed": 0 },
  "batches": [{ "id", "kind", "submittedAt", "itemCount", "proposal"?, "inbox": inboxStatus }]
  // 50 newest submitted; counts cover these. "proposal" only for app-proposal: { "name", "visibility" }
}
```

`limits` (in `GET /batches`): `{ items: 30, drafts: 20, note: 4000, areaPart: 120, route: 500,
screenshotBytes: 4194304, screenshotSide: 8192 }`.

**App proposals.** `POST /batches { "kind": "app-proposal", "proposal"?: {…} }` makes a
proposal draft; `PATCH /batches/:id { "proposal": {…} }` replaces its whole `proposal`
(`409 not_a_proposal` on a feedback batch). `proposal` on a feedback batch is `400`.

```jsonc
// proposal
{
  "visibility": "private", // private | public (from the tab)          required
  "name": "…", // 1-60 chars, one line                     required
  "summary": "…", // what it does, 1-1000 chars               required
  "audience": "me", // me | recruiters | anyone                 required
  "mustHaves": ["…"], // optional: at most 10, each 1-200 chars, one line
}
```

- Drafts may be half-filled: a field that is present is validated (`400`, `field`
  `proposal.<name>`), missing fields and empty strings are simply missing, empty must-haves
  are dropped. Text is cleaned like `note` (control chars dropped, trimmed).
- **Items are optional sketches** (screenshot plus note): `note` may be `""` or left out (stored
  as `""`), `area` may be `null` or left out (stored and returned as **`area: null`**; a sent
  area must still be valid); `route` and `viewport` stay required. Screenshots work as below.
- **Submit** needs a complete proposal (every required field) and may have zero items; a
  missing field answers `409 proposal_incomplete` with `field` (`proposal.visibility`, …).
  Feedback batches still need at least one item (`409 batch_empty`).

**Screenshots** are sent as the raw PNG body (not JSON, not base64), at most **4 MB**, width and
height 1-8192. The API checks the PNG signature, header and end chunk. Show one with
`GET …/screenshot` (it needs the owner's identity, so fetch it and use a blob URL).

**Submit** writes the batch to the spool first, then marks it `submitted`; if the spool write
fails, the batch stays a draft and can be submitted again. After submit, every write to the
batch answers `409 batch_submitted`.

| Status | `error`                                                                 | When                                                                                                                                      |
| ------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_body`                                                          | not an object, unknown keys, empty `PATCH`, `POST /batches` keys other than `kind`, `proposal`                                            |
| `400`  | `invalid_field` / `required` / `too_long` / `too_many`                  | a field is wrong (`field`: `note`, `area`, `area.app`, `area.part`, `route`, `viewport`, `status`, `kind`, `proposal`, `proposal.<name>`) |
| `400`  | `not_png` / `bad_dimensions`                                            | the screenshot is not a PNG, or too large in pixels                                                                                       |
| `404`  | `not_found`                                                             | unknown batch, item or screenshot                                                                                                         |
| `409`  | `batch_submitted`                                                       | a write to a submitted batch                                                                                                              |
| `409`  | `batch_empty`                                                           | submit of a feedback batch with no items                                                                                                  |
| `409`  | `proposal_incomplete`                                                   | submit of an app proposal missing a required field (`field`)                                                                              |
| `409`  | `not_a_proposal`                                                        | `PATCH /batches/:id` on a feedback batch                                                                                                  |
| `409`  | `too_many_items` / `too_many_drafts`                                    | over 30 items in a batch / 20 open drafts (`max`)                                                                                         |
| `409`  | `spool_conflict`                                                        | the spool already holds a different folder with this id                                                                                   |
| `413`  | `input_too_large` (no `ok`)                                             | screenshot over 4 MB, JSON over 1 MB (core error)                                                                                         |
| `415`  | `png_required`                                                          | screenshot `PUT` without `Content-Type: image/png`                                                                                        |
| `503`  | `spool_not_ready`                                                       | the spool folder is not set up on server-pc; still a draft                                                                                |
| `500`  | `spool_write_failed` / `screenshot_missing` / `screenshot_write_failed` | disk error; nothing changed                                                                                                               |

**Spool (server-pc only; what the Commons loop reads).** Root `COMMONS_FEEDBACK_SPOOL_DIR`,
default `D:\services\commons-feedback`, created by the deploy (`scripts/feedback-spool.ps1`):
inheritance off, SYSTEM and Administrators full control, `VeBui` modify, nobody else (no Users,
no `NT SERVICE\commons-public`).

- `outbox\<batchId>\batch.json` plus `<itemId>.png` for each item with a screenshot. Written
  into `outbox\.tmp-<batchId>-<rand>\` and renamed, so a folder without the `.tmp-` prefix is
  always complete. **Readers skip names starting with `.`.**
- `batch.json`:

  ```jsonc
  {
    "schema": 1,
    "kind": "commons-feedback-batch",     // the file type, unchanged: readers keep checking it
    "batchKind": "feedback",              // feedback | app-proposal; absent (older files) = feedback
    "batchId": "fbb_…",
    "createdAt": "…",
    "submittedAt": "…",
    "proposal": { "visibility", "name", "summary", "audience", "mustHaves": [] }, // app-proposal only (complete)
    "itemCount": 2,
    "items": [
      {
        "id": "fbi_…",
        "position": 1,
        "note": "…",
        "area": { "app": "server-map", "part": null },  // null for an app-proposal sketch
        "route": "#/apps/server-map",
        "viewport": "mobile",
        "screenshot": { "file": "fbi_….png", "bytes": 12345, "width": 390, "height": 844, "sha256": "…" }, // or null
        "createdAt": "…",
        "updatedAt": "…",
      },
    ],
  }
  ```

- Schema stays `1`: `batchKind` and `proposal` are additive. The batch's kind is `batchKind`,
  not `kind`, because `kind` was already the file-type tag that the loop and the Ops view check.
  An app-proposal batch may have `itemCount: 0`.
- **The loop reports back with a status file**, `status\<batchId>.json` (written as Ve; write a
  temp file in `status\` and rename it over the old one):

  ```json
  {
    "schema": 1,
    "batchId": "fbb_…",
    "state": "picked-up",
    "updatedAt": "2026-12-04T20:00:00Z",
    "refs": ["vekbui96/ops-hub#12"]
  }
  ```

  `state`: `picked-up` (the loop has read the batch), `planned` (plans filed), `done`,
  `rejected` (handled, nothing planned), or `failed` (the loop gave up on it, e.g. planning kept
  failing). Optional `reason` (`needs-ve`: Ve has to look) and `note` (a short line, ids and
  counts only, up to 200 printable ASCII characters) come with `rejected` and `failed`; an unknown
  reason or a bad note is dropped, the rest of the file still counts. `refs` (optional, up to 20, `owner/repo#n`) carries no feedback text. A file that
  is missing, over 16 KB, invalid, or names another batch is ignored (the batch shows
  `submitted`). The loop may move a handled batch folder to `processed\<batchId>\`; the inbox
  keeps tracking it (`spool: "processed"`).

**Privacy:** notes, areas, routes, screenshots and proposal text stay on server-pc: commons.db and
`D:\services\commons-api\data\feedback\` (private ACL), and the spool. They never go to GitHub,
logs or the public gateway (`commons-public` serves none of this). Logs and the audit table
(`feedback_events`) hold ids, actions, counts and sizes only, with the request id.

### `3d-studio`: 3D studio (owner only, private site only)

Ve's 3D model workflow, phase 1 (printing; Creality, so STL and 3MF). Ve adds a description and/or
pictures (a hand sketch with the specs written on it, a photo, a screenshot); Gemini reads them into a
**spec checklist**; Ve confirms or edits it; codex writes an **OpenSCAD script** whose key measurements are
named parameters; the server renders it (sandboxed OpenSCAD CLI: STL, 3MF, 4 previews); Gemini compares the
previews with the picture and the checklist and sends up to 2 automatic fix rounds back to codex. Sliders
re-render a version with new parameter values, **with no AI**. Plan:
`D:\projects\plans\2026-12-05-3d-studio\README.md`. **Private build only.**

All under `/api/apps/3d-studio/`. Same rules as `resume-tailor` and `feedback`: every answer has
`Cache-Control: no-store`; identity, Origin and CSRF errors come first; writes need `X-Commons-Token`;
**a present `Origin` must be the private origin** (loopback outside production), so the Pages origin gets
`403 { "ok": false, "error": "origin_not_allowed" }` on every route. JSON success bodies are
`{ "ok": true, ... }`; errors `{ "ok": false, "error", "field"?, "max"?, "statement"? }`. File routes
(images, STL, 3MF, PNG) answer the raw bytes on success and the JSON error otherwise.

**Endpoints**

| Method + path                              | Body                                       | Success                                                                     |
| ------------------------------------------ | ------------------------------------------ | --------------------------------------------------------------------------- |
| `GET /status`                              |                                            | `200` status (below)                                                        |
| `GET /projects`                            |                                            | `200 { projects: [projectSummary], limits }` (200 newest by `updatedAt`)    |
| `POST /projects`                           | `{ name, description? }`                   | `201 { project }` (state `draft`)                                           |
| `GET /projects/:id`                        |                                            | `200 { project }`                                                           |
| `PATCH /projects/:id`                      | any of `name, description`                 | `200 { project }`                                                           |
| `DELETE /projects/:id`                     |                                            | `200 {}` (versions, renders, uploads, presets and their files gone)         |
| `POST /projects/:id/uploads`               | the raw image (see below)                  | `201 { upload, project }` (metadata stripped; max 3 per project)            |
| `GET /projects/:id/uploads/:uploadId`      |                                            | `200` the image (its own type)                                              |
| `DELETE /projects/:id/uploads/:uploadId`   |                                            | `200 { project }` (not while `reading`/`modelling`/`reviewing`: `409 busy`) |
| `POST /projects/:id/read`                  | none                                       | `202 { project }` (queues `studio.spec`; state `reading`)                   |
| `PUT /projects/:id/spec`                   | `{ spec }` (checklist, below)              | `200 { project }` (Ve's edits; `spec.confirmed` back to false)              |
| `POST /projects/:id/generate`              | `{ spec? }`                                | `202 { project }` (confirms the spec, queues `studio.cad`; `modelling`)     |
| `POST /projects/:id/refine`                | `{ versionId, note }`                      | `202 { project }` (codex changes that version as the note asks)             |
| `POST /projects/:id/versions`              | `{ script }`                               | `201 { version, project }` (hand-written script; rendered, no AI)           |
| `POST /projects/:id/cancel`                | none                                       | `200 { project }` (stops the AI step; renders already queued still run)     |
| `POST /projects/:id/retry`                 | none                                       | `202 { project }` (a `failed` project: queues the step that failed)         |
| `POST /projects/:id/presets`               | `{ name, values }`                         | `201 { preset, project }`                                                   |
| `DELETE /presets/:presetId`                |                                            | `200 { project }`                                                           |
| `GET /versions/:versionId`                 |                                            | `200 { version }`                                                           |
| `POST /versions/:versionId/render`         | `{ values }`                               | `202 { version, render }`, or `200` when cached and ready                   |
| `POST /versions/:versionId/current`        | none                                       | `200 { project }` (the version the project opens on)                        |
| `GET /renders/:renderId`                   |                                            | `200 { render }`                                                            |
| `GET /renders/:renderId/model.stl`         |                                            | `200` binary STL, `Content-Disposition: attachment; filename="…"`           |
| `GET /renders/:renderId/model.3mf`         |                                            | `200` 3MF, `Content-Disposition: attachment; filename="…"`                  |
| `GET /renders/:renderId/preview/:view.png` | `view`: `iso` `front` `side` `top` `sheet` | `200` PNG (`sheet` = the 4 views in a 2x2 grid)                             |

Uploads: the raw bytes as the body with `Content-Type` `image/png`, `image/jpeg` or `image/webp`, at most
3 MB and 8192 px a side. Errors: another type `415 image_required`; too big `413 upload_too_large`;
bytes that are not that type `400 invalid_image`; a fourth upload `409 too_many_uploads`.

Download names: `<project-slug>-v<n>[-<values-hash6>].stl|3mf` (slug: the name lowercased, `a-z0-9` and
`-`, at most 40; `model` when empty; the hash only when the values differ from the script's defaults).

**Shapes**

```jsonc
// project (GET /projects/:id and every write that answers { project })
{
  "id": "stp_0123456789abcdef",               // stp_ + 16 hex
  "name": "Shelf bracket",                    // 1-120 chars
  "description": "…",                         // 0-4000 chars (what to make, sizes in words)
  "state": "draft",                           // draft | reading | spec_ready | modelling | rendering | reviewing | ready | failed
  "step": null,                               // while an AI step or the pipeline's render waits or runs, else null:
  //   { "kind": "spec" | "cad" | "render" | "review", "round": 0, "queuedAt": "…", "startedAt": "…" | null,
  //     "waitReason": null | "daily_cap" | "budget_hold" | "runner_busy" | "runner_unavailable" | "runner_not_installed" | "renderer_not_installed" }
  "error": null,                              // when failed: a code (below)
  "uploads": [upload],                        // 0-3, oldest first
  "spec": null,                               // the checklist once read or written (below)
  "currentVersionId": null,                   // "stv_…": the version the UI opens on (newest finished AI version by default)
  "versions": [versionSummary],               // oldest first
  "presets": [preset],
  "createdAt": "…", "updatedAt": "…"
}
// projectSummary (GET /projects)
{ "id", "name", "state", "error", "currentVersionId", "versionCount", "previewRenderId": "str_…" | null, "createdAt", "updatedAt" }
// upload
{ "id": "stu_0123456789abcdef", "mimeType": "image/png", "bytes": 123456, "width": 1200, "height": 900, "sha256": "…", "createdAt": "…" }
// spec (the checklist)
{
  "summary": "A wall bracket for a 20 mm shelf",   // <= 1000
  "parts": [{ "name": "base plate", "notes": "" }],    // <= 30; name 1-120, notes <= 500
  "features": [{ "name": "two countersunk screw holes", "notes": "" }],   // <= 50; same limits
  "measurements": [
    {
      "id": "m1",                             // m1, m2, … (server-assigned, kept across edits; new rows may omit it)
      "label": "Shelf thickness",             // 1-120
      "value": 20,                            // number, or null when missing
      "unit": "mm",                           // mm | cm | in | deg | count
      "source": "from-sketch",                // from-sketch (written on the picture) | estimated | missing | from-user (Ve typed it)
      "part": "base plate",                   // or null
      "notes": ""                             // <= 300
    }
  ],                                          // <= 60
  "questions": ["Is the bracket for the left or the right side?"],   // <= 10, each <= 300 (the reader's open questions)
  "confirmed": false,                         // true once POST /generate accepted it
  "source": "ai",                             // ai (studio.spec wrote it, maybe edited since) | user (written by hand)
  "updatedAt": "…"
}
// versionSummary
{ "id": "stv_0123456789abcdef", "n": 1, "origin": "ai", "round": 0, "renderStatus": "ready", "reviewVerdict": "fix", "previewRenderId": "str_…" | null, "createdAt": "…" }
// version (GET /versions/:id, POST /render)
{
  "id": "stv_…", "projectId": "stp_…", "n": 1,           // n: 1-based, per project
  "origin": "ai",                             // ai (from the checklist) | fix (an automatic review round) | refine (Ve's note) | manual (POST /versions)
  "round": 0,                                 // 0, then 1-2 for automatic fix rounds
  "parentId": null,                           // the version a fix/refine started from
  "note": null,                               // refine: Ve's note; fix: the review's fixes as text; else null
  "script": "…",                              // the OpenSCAD script (<= 100000 chars)
  "params": [param],                          // parsed from the script (below)
  "values": { "width": 40 },                  // the values of the latest render (defaults at first)
  "render": render | null,                    // the latest render of this version
  "review": null,                             // { "status": "pending" | "pass" | "fix" | "skipped" | "failed", "fixes": [{ "issue", "fix" }], "notes": "…", "model": "…" | null }
  "model": "codex:gpt-6.2-sol",               // who wrote the script: a runner model, or null for manual
  "notes": "…",                               // the modeller's short notes (<= 2000), or ""
  "createdAt": "…"
}
// param (one top-level assignment with a literal value, OpenSCAD Customizer style)
{
  "name": "width",                            // [A-Za-z_][A-Za-z0-9_]*, never $-variables
  "type": "number",                           // number | boolean | string | choice
  "default": 40,                              // the literal in the script
  "min": 10, "max": 120, "step": 1,           // from "// [10:1:120]" or "// [10:120]"; null when absent
  "unit": "mm",                               // mm | cm | in | deg, from the range comment's tail or the label "(mm)"; or null
  "label": "Overall width",                   // the comment line right above the assignment, or null
  "group": "Size",                            // the last "/* [Size] */" above it, or null
  "options": null                             // choice: [{ "value": 10 | "a", "label": "Small" }]; else null
}
// render
{
  "id": "str_0123456789abcdef", "versionId": "stv_…",
  "status": "queued",                         // queued | rendering | ready | failed
  "error": null,                              // when failed: script_forbidden | openscad_error | empty_geometry | timeout | output_too_large | renderer_failed
  "message": null,                            // when failed: OpenSCAD's first error lines (<= 500 printable chars), or null
  "values": { "width": 40 },                  // every parameter's value used (defaults filled in)
  "queuePosition": 1,                         // while queued: 1 = next; else null
  "stats": null,                              // when ready: { "triangles", "bbox": { "min": [x,y,z], "max": [x,y,z], "size": [x,y,z] } (mm), "renderMs", "stlBytes", "threemfBytes" }
  "files": null,                              // when ready: { "stl", "3mf", "previews": { "iso", "front", "side", "top", "sheet" } } relative paths: append to /api/apps/3d-studio/ (e.g. "renders/str_…/model.stl")
  "createdAt": "…", "finishedAt": null
}
// preset
{ "id": "sts_0123456789abcdef", "name": "Thick shelf", "values": { "width": 60 }, "createdAt": "…" }
// GET /status
{
  "ok": true,
  "renderer": { "installed": true, "openscad": "2026.11.20", "queued": 0, "active": null },   // active: renderId or null
  "runner": { "installed": true },
  "ai": { "queued": 0, "active": null },     // active: { "projectId", "kind", "since" } or null
  "today": { "spec": 0, "cad": 0, "review": 0 },   // runs started today (local day), per type
  "limits": limits
}
```

`limits`: `{ projects: 200, uploads: 3, uploadBytes: 3145728, uploadSide: 8192, description: 4000,
name: 120, note: 2000, scriptChars: 100000, params: 60, versions: 100, presets: 30, presetName: 80,
fixRounds: 2 }`.

**The pipeline.**

- `POST /read` needs a description or at least one upload (`409 nothing_to_read`). The `studio.spec`
  result replaces `spec` (`confirmed: false`) and the state becomes `spec_ready`. Measurements written on a
  sketch are `from-sketch` and win over estimates; `missing` always has `value: null`.
- `PUT /spec` stores Ve's checklist. The server normalizes: a `null` value makes the source `missing`; a
  value on a `missing` row makes it `from-user`. Allowed in `draft`, `spec_ready`, `ready` and `failed`
  (else `409 busy`); the state becomes `spec_ready`.
- `POST /generate` (body `{ spec }` stores it first, same rules) needs a spec whose every measurement has a
  value (`409 spec_incomplete`, `field: "measurements.<id>"`) and at least one part or measurement. It
  confirms the spec and queues `studio.cad` (round 0). Then: `modelling` (codex writes the script; a new
  version, `origin: "ai"`) → `rendering` (that version with its defaults) → `reviewing` (`studio.review`
  compares the previews with the uploads and the checklist) → `ready` on `pass`, or, while `round < 2`, a
  `fix` version (`studio.cad` again with the fixes and the previous script) and around again. After round 2
  the project is `ready` with the last review's fixes shown (`review.status: "fix"`).
- A script that fails the guard or does not render (`openscad_error`, `empty_geometry`) counts as a fix
  round too: the error goes back to codex (while `round < 2`), else the project fails with that error.
- `POST /refine` starts the same loop from a finished version, with Ve's note (1-2000 chars) as the
  first fix (`origin: "refine"`, round 0).
- `POST /versions` (hand-written) renders only: no review; the project's state does not change.
- Only one AI step per project at a time (`409 busy`); renders are queued, one at a time for the whole app.
- Project errors: `invalid_output` (the model's answer did not fit), `script_forbidden`, `openscad_error`,
  `empty_geometry`, `timeout`, `output_too_large`, `renderer_failed`, `provider_off`,
  `provider_unavailable`, `provider_not_allowed`, `runner_failed`, `runner_lost`, `cancelled`.
  `daily_cap` and `budget_hold` never fail a project: the step waits (`step.waitReason`).

**Sliders.** `POST /versions/:id/render { values }`: `values` maps parameter names to values; missing names
take the script's default. Each is checked against the version's `params`: unknown name `400
unknown_param`, wrong type or outside `min`/`max` (or not one of `options`) `400 invalid_value`, with
`field: "<name>"`. Renders are cached by script and values: an identical earlier render that is `ready`
answers `200` at once (`render.status: "ready"`); otherwise a new render is queued (`202`). No AI runs. The
version's `values` and `render` follow the newest request. Presets store `values` checked the same way
against the project's current version (`400 invalid_value` / `unknown_param`).

**Scripts** (from codex and from `POST /versions`, checked on the server before any render): at most
100000 characters; **refused** (`400 script_forbidden`, `statement` names it) when, outside comments and
strings, they use `include`, `use`, `import` (any form), `surface`, the `dxf_*` and `import_*` modules or
functions, or a `file =` argument: no file access of any kind. Parameters are the top-level assignments of
a literal (number, `true`/`false`, string) before the first `module` or `function`, except `$` variables;
a `/* [Hidden] */` group hides the ones after it.

**Polling.** While a project's `state` is `reading`, `modelling`, `rendering` or `reviewing`, or a render
is `queued`/`rendering`, the UI polls `GET /projects/:id` (or `GET /renders/:id`) every 2 s.

**Privacy and rules.** Uploads are stored under the API's data folder on server-pc
(`D:\services\commons-api\data\3d-studio\`, private ACL), never in GitHub or logs. Their EXIF/XMP/text
metadata (camera, GPS) is removed on upload. They go to **Gemini's free tier**, which may use them to
improve its models: the UI tells Ve not to photograph people or personal items. Logs and the audit table
hold ids, actions, counts and sizes only.

### `consulting`: consulting pipeline (owner only, private site only)

Ve's Consulting tab (phase 1: clients, pipeline, next steps, notes, engagements, time, tracked invoices).
Its UI is the `<consulting-desk>` micro-frontend in the private repo `vekbui96/consulting`, loaded by the
private Commons shell only. The full API contract is its own self-contained file,
[`docs/consulting-contract.md`](https://github.com/vekbui96/commons-api/blob/main/docs/consulting-contract.md)
in commons-api, kept identical in `vekbui96/consulting`. It is not copied into `vekbui96/commons`, which
holds only the tab's loader. Data lives in its own `consulting.db` (see `appDbs` in health).

### `plans`: plans board and "How it works" (owner only, private site only, read-only)

Every plan in `vekbui96/plans` and the hand-kept system map, read-only from the plans checkout on server-pc
(env `COMMONS_PLANS_DIR`, default `D:\projects\plans`). Plan: `D:\projects\plans\2026-12-05-plans-viewer\README.md`.
**Private build only.** No writes: every route is `GET`; any other method (with a valid CSRF token) answers `405 { "ok": false, "error": "read_only" }`.

Same rules as `consulting`: `Cache-Control: no-store`; a present `Origin` must be the private origin
(`403 origin_not_allowed` otherwise); success `{ "ok": true, ... }`, errors `{ "ok": false, "error" }`.

**Only git-tracked files are served.** The API reads the checkout's `.git/index` and serves a file only when
its path is in it (gitignored personal data is never in the index). Paths are repo-relative with `/`, must
end in `.md` (the map: `system/map.yaml`), may not contain `..`, a leading `/`, `\` or a drive, and must
not be a symlink. A path that is not tracked, missing or not allowed answers `404 not_found` (it never says
which). Files over **512 KB** answer `413 file_too_large`. No checkout or no `.git/index`:
`503 plans_not_ready`.

| Method + path      | Query                       | Success                                                 |
| ------------------ | --------------------------- | ------------------------------------------------------- |
| `GET /plans`       | `status=` (optional filter) | `200 { plans: [planSummary], statuses }` (newest first) |
| `GET /plans/:slug` |                             | `200 { plan: planSummary, markdown, docs: [docRef] }`   |
| `GET /doc`         | `path=<repo-relative .md>`  | `200 { path, title, markdown, frontmatter }`            |
| `GET /map`         |                             | `200 { map }` (below)                                   |

**Which files are plans.** A plan is either a top-level tracked folder with a tracked `README.md`
(`slug` = the folder name) or a top-level tracked `.md` file other than `README.md`, `CLAUDE.md`
(`slug` = the file name without `.md`). `:slug` is `[A-Za-z0-9._-]{1,120}`.

```jsonc
// planSummary
{
  "slug": "2026-12-05-consulting",
  "path": "2026-12-05-consulting/README.md",   // the plan's main file
  "kind": "folder",                             // folder | file
  "title": "Consulting tab (private Commons)",  // frontmatter title, else the first "# " heading, else the slug
  "date": "2026-12-05",                         // from the slug's YYYY-MM-DD prefix, else null
  "status": "approved",                         // frontmatter: idea | approved | in-progress | done | parked; else null
  "phase": "1",                                 // frontmatter phase as a string, else null
  "updated": "2026-12-05",                      // frontmatter updated (YYYY-MM-DD), else null
  "openQuestions": 5,                           // list items under an "Open questions" heading (below)
  "docs": 0                                     // other tracked .md files in the folder
}

// docRef (GET /plans/:slug): the folder's other tracked markdown, by path
{ "path": "2026-11-27-nfc-controls/backend.md", "title": "…" }
```

- `statuses`: `{ "idea": n, "approved": n, "in-progress": n, "done": n, "parked": n, "none": n }` over all plans.
- Order: `date` descending (no date last), then `slug`.
- `markdown` is the file **without** its frontmatter block. A frontmatter value that is not valid YAML, or a
  `status` outside the list, makes those fields `null`; it is never an error.
- **Open questions:** the list items (`-`, `*`, `+` or `1.` at the start of a line, not indented) under the
  first heading whose text contains "open question" (any level, any case), up to the next heading of the same
  or a higher level.
- **Links between plans:** relative links in the markdown (`../2026-12-02-x/README.md`, `backend.md`) resolve
  against the file's own path; the UI turns them into `GET /plans/:slug` (a plan's main file) or
  `GET /doc?path=` (any other `.md`). Links to anything else are shown as plain text.
- `GET /doc` `frontmatter`: the parsed frontmatter object (only string, number and boolean values; `{}` when
  none).

**The map** (`system/map.yaml`, tracked, same 512 KB cap). Parsed YAML, checked, answered as JSON:

```jsonc
{
  "map": {
    "schema": 1,
    "updated": "2026-12-05", // string or null
    "groups": [{ "id": "server-pc", "label": "server-pc (Windows 10)", "summary": "…" }],
    "nodes": [
      {
        "id": "commons-api", // [a-z0-9-]+, unique
        "label": "Commons API",
        "kind": "service", // person | site | service | app | ai | loop | hub | vm | task | backup | repo | external
        "group": "server-pc", // a group id or null
        "summary": "…", // what it is
        "code": "D:\\projects\\commons-api (vekbui96/commons-api)", // string or null
        "deploy": "npm run deploy (elevated) → NSSM commons-api", // string or null
        "plan": "2026-12-05-consulting", // a plan slug or null
      },
    ],
    "edges": [{ "from": "commons-web", "to": "commons-api", "label": "/api via serve :8445" }],
    "flows": [
      {
        "id": "feedback-to-pr",
        "label": "Feedback batch → PR",
        "summary": "…",
        "steps": [{ "from": "ve", "to": "commons-web", "label": "Give feedback" }],
      },
    ],
  },
}
```

- Every `from`/`to`/`group` must name an existing node or group; ids unique; `label` and `kind` required on
  nodes. A step's `from → to` is highlighted along the edge between them when one exists (either direction);
  otherwise the UI draws the step on its own.
- Missing or untracked file: `503 map_not_ready`. Bad YAML or a failed check: `502 map_invalid` with a
  short `detail` (e.g. `"edge 3: unknown node 'x'"`), never a file system path.
- Optional fields missing in the YAML come back as `null` (`groups`, `edges`, `flows` as `[]`).

### `home`: home controls through Home Assistant (owner only, private site only)

The state of the home's devices and a few allowlisted controls, through a local Home Assistant (HA) hub.
Plan: `D:\projects\plans\2026-12-10-home-controls\README.md`. **Private build only; never in public
Commons.** The browser never talks to HA and never sees its token: commons-api holds the token and calls HA
over the LAN (REST for actions and snapshots, WebSocket for live state).

Same rules as `plans`: `Cache-Control: no-store`; a present `Origin` must be the private origin
(`403 origin_not_allowed` otherwise; env `COMMONS_HOME_PRIVATE_ORIGIN`, plus loopback outside production);
success `{ "ok": true, ... }`, errors `{ "ok": false, "error", ... }`. Writes need the CSRF token (core).

| Method + path               | Body / query                               | Success                                                                                              |
| --------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `GET /health`               |                                            | `200 { status, configured, alert, detail, since, hub, cache, allowlist }` (also when not configured) |
| `GET /devices`              |                                            | `200 { hub, rooms: [room], devices: [device], temperatureUnit, updatedAt }`                          |
| `POST /devices/:id/actions` | `{ "action": "<name>", "params"?: { … } }` | `200 { hub, device, result: "accepted" }`                                                            |
| `GET /cameras/:id/snapshot` | `refresh=1` (optional)                     | `200` the image bytes (`image/jpeg`, `image/png` or `image/webp`)                                    |
| `GET /events`               |                                            | `200 text/event-stream` (below)                                                                      |
| `GET /audit`                | `limit=` (1-200, default 50)               | `200 { entries: [auditEntry] }`, newest first                                                        |

`:id` is an HA entity id (`light.living_room_lamp`), `[a-z0-9_]+\.[a-z0-9_]+`.

**Hub status.** Every answer that carries device state carries `hub`, so the UI can mark every tile when
HA is away:

```jsonc
{
  "configured": true,
  "reachable": false, // live link to HA (WebSocket authenticated and answering pings)
  "lastSeen": "2026-12-10T18:02:11.000Z", // the last time HA answered; null if never since the API started
  "error": "hub_unreachable", // null when reachable; else hub_unreachable | hub_auth_failed | hub_misconfigured
}
```

While `reachable` is `false`, `GET /devices` still answers `200` with the **last-known** state (kept in the
app's own `home.db`, so it survives a restart), and every device has `"stale": true`. With no last-known
state at all, `devices` is `[]`.

**Devices.**

```jsonc
// room: an HA area that holds at least one listed device
{ "id": "living_room", "name": "Living room" }

// device
{
  "id": "light.living_room_lamp",
  "name": "Living room lamp",          // HA friendly name (or the entity id)
  "domain": "light",                   // light | switch | climate | media_player | camera | sensor | binary_sensor
  "roomId": "living_room",             // null = no area in HA
  "state": "on",                       // HA's raw state: on, off, heat, playing, paused, idle, unavailable, …
  "available": true,                   // false when HA says unavailable or unknown
  "attributes": { "brightness": 80 },  // per domain, below; only these keys, never HA's full attribute set
  "actions": ["turn_on", "turn_off", "set_brightness"], // what POST …/actions accepts for it now
  "lastUpdated": "2026-12-10T18:01:02.000Z",            // HA's last_updated
  "stale": false
}
```

| `domain`        | `attributes` (all optional; `null` when HA does not report them)                                 |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `light`         | `brightness` (0-100 %), `supportsBrightness` (boolean)                                           |
| `switch`        | none                                                                                             |
| `climate`       | `currentTemperature`, `targetTemperature`, `hvacMode`, `hvacModes` (array), `minTemp`, `maxTemp` |
| `media_player`  | `volume` (0-100 %), `muted`, `mediaTitle`                                                        |
| `camera`        | none (`GET /cameras/:id/snapshot` for a still)                                                   |
| `sensor`        | `unit`, `deviceClass` (the value is `state`)                                                     |
| `binary_sensor` | `deviceClass`                                                                                    |

`temperatureUnit` is HA's unit (`"°C"` or `"°F"`, `null` until known). Devices are sorted by room, then name.

**Actions: an allowlist, nothing else.** These are the only actions that exist:

| `domain`       | `action`          | `params`                                                                           | HA service called                |
| -------------- | ----------------- | ---------------------------------------------------------------------------------- | -------------------------------- |
| `light`        | `turn_on`         |                                                                                    | `light.turn_on`                  |
| `light`        | `turn_off`        |                                                                                    | `light.turn_off`                 |
| `light`        | `set_brightness`  | `{ "brightness": 1-100 }` (integer %)                                              | `light.turn_on` `brightness_pct` |
| `switch`       | `turn_on`         |                                                                                    | `switch.turn_on`                 |
| `switch`       | `turn_off`        |                                                                                    | `switch.turn_off`                |
| `climate`      | `set_temperature` | `{ "temperature": <number> }`, within the device's `minTemp`-`maxTemp` (HA's unit) | `climate.set_temperature`        |
| `climate`      | `set_hvac_mode`   | `{ "mode": "<one of the device's hvacModes>" }`                                    | `climate.set_hvac_mode`          |
| `media_player` | `set_volume`      | `{ "volume": 0-100 }` (integer %)                                                  | `media_player.volume_set`        |
| `media_player` | `pause`           |                                                                                    | `media_player.media_pause`       |
| `media_player` | `play`            |                                                                                    | `media_player.media_play`        |

- Other keys in `params` are refused (`400 invalid_params`).
- Locks, alarms, covers (doors, garage, blinds), scripts, scenes, automations, buttons and any other HA
  service are **always refused** (`403 action_not_allowed`) and written to the audit log and the app's log,
  whatever the configuration says.
- The server's configuration can only narrow this list: `COMMONS_HOME_ENTITIES` picks the listed entities
  (comma-separated `domain.*` or exact ids; default
  `light.*,switch.*,climate.*,media_player.*,camera.*`; `sensor.*` and `binary_sensor.*` may be added,
  read-only) and `COMMONS_HOME_ACTIONS` may narrow the actions (`domain.action`, comma-separated; default
  all of the table). An entry naming anything else is refused at start, logged, listed in
  `GET /health` `allowlist.refused`, and makes the app's health `degraded`.
- A device's `actions` lists what is allowed for it now (an on/off-only light has no `set_brightness`; a
  media player that does not support pause has no `pause`).
- `200` means HA accepted the call; `device` is the state HA sent back (or the last known state). The final
  state also arrives on `GET /events`.

**Rate limit.** At most **30 actions** and **60 snapshot requests** per minute (whole app, all callers);
over it: `429 rate_limited` with `Retry-After` (seconds). Refused requests count too.

**Camera snapshots.** Proxied from HA (`camera_proxy`), never stored on disk; each still is kept in memory
for **60 seconds** and served from there. `refresh=1` fetches a new one when the kept one is older than 10
seconds. Headers: `Content-Type` from HA (only `image/jpeg`, `image/png`, `image/webp`; anything else
`502 ha_rejected`), `Cache-Control: no-store`, `X-Snapshot-Taken-At` (ISO time). At most 5 MB. While HA is
unreachable a still under 60 seconds old is still served; otherwise `503 hub_unreachable`.

**Live state: `GET /events`** (Server-Sent Events, `text/event-stream`). Fed from HA's WebSocket. Events:

| `event:`   | `data:` (JSON)                                       | When                            |
| ---------- | ---------------------------------------------------- | ------------------------------- |
| `snapshot` | the same body as `GET /devices` (without `ok`)       | first, on connect               |
| `device`   | `{ "device": device }`                               | a listed device changed         |
| `removed`  | `{ "id": "<entity id>" }`                            | a listed device went away in HA |
| `hub`      | `{ "hub": hub }` (every device is now stale / fresh) | reachability changed            |

A comment line (`: ping`) comes every 25 seconds. On `hub` with `reachable: false` the UI marks every tile
stale; when it comes back a new `snapshot` follows. The browser's `EventSource` reconnects by itself. At
most **5** streams at once: `503 too_many_streams`. Not configured: `503 hub_not_configured` (no stream).

**Audit log.** Every `POST …/actions`, allowed or refused, is one entry in the app's own `home.db` (local
only, never offsite):

```jsonc
{
  "id": 42,
  "at": "2026-12-10T18:01:02.000Z",
  "who": "owner", // the caller (today always the owner)
  "deviceId": "light.living_room_lamp",
  "action": "set_brightness",
  "params": { "brightness": 80 }, // the validated params (numbers and short strings only), or null
  "result": "ok", // ok, or the error code returned
  "haStatus": 200, // HA's HTTP status, null when HA was not called
  "requestId": "…",
}
```

**Health: `GET /health`** (also when not configured; this app's detail, the same signal as
`/api/health` `appHealth.home`):

```jsonc
{
  "ok": true,
  "status": "down",                 // ok | starting | degraded | down | misconfigured | disabled
  "configured": true,
  "alert": true,                    // down or misconfigured for 5 minutes or more
  "detail": "Home Assistant unreachable for 7 min",
  "since": "2026-12-10T18:02:11.000Z",
  "hub": { … },                     // as above
  "cache": { "devices": 12, "updatedAt": "2026-12-10T18:02:10.000Z" },
  "allowlist": {
    "entities": ["light.*", "switch.*", "climate.*", "media_player.*", "camera.*"],
    "actions": ["light.turn_on", "…"],
    "refused": []                    // config entries refused at start
  }
}
```

`disabled` means `COMMONS_HOME_ASSISTANT_URL` or `COMMONS_HOME_ASSISTANT_TOKEN` is unset: every other route
answers `503 hub_not_configured`. `starting` is the first connection after a start (counted toward the
5 minutes).

**Errors** (all `{ "ok": false, "error": "<code>", … }`, all visible in the UI; none is retried silently):

| Status | `error`              | When                                                                                                              |
| ------ | -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_params`     | bad body, unknown action name, a param missing, out of range or extra (`detail` says which)                       |
| `403`  | `action_not_allowed` | the action or domain is not on the allowlist (locks, alarms, covers, scripts, …), or not supported by this device |
| `403`  | `origin_not_allowed` | a present `Origin` that is not the private origin                                                                 |
| `404`  | `device_unknown`     | not a listed entity, or HA does not know it                                                                       |
| `429`  | `rate_limited`       | over the rate limit (`Retry-After`)                                                                               |
| `502`  | `ha_rejected`        | HA answered the call with an error (`haStatus` has its HTTP status), or a bad snapshot                            |
| `503`  | `hub_not_configured` | the app is not configured yet                                                                                     |
| `503`  | `hub_unreachable`    | HA did not answer (down, timeout after 10 s, network)                                                             |
| `503`  | `hub_auth_failed`    | HA refused the token (401/403)                                                                                    |
| `503`  | `too_many_streams`   | `GET /events` over its limit                                                                                      |

### `nexus`: Project Nexus device state (operator key + owner, private site only)

State for Ve's ESP32 desk companion. The device never calls this API: it talks to `nexus-gateway`
(127.0.0.1:8794, public through the Cloudflare edge), which calls these routes with its **operator key**
(`Authorization: Bearer <key>`, hash in `COMMONS_NEXUS_OPERATOR_KEY_SHA256`, no `Origin`, no CSRF). This
section is the same as section 4 of `vekbui96/nexus` `docs/protocol.md`; change that first. Data lives in its
own `nexus.db` (see `appDbs` in health). Plan: `D:\projects\plans\2026-12-16-project-nexus\README.md`.

Every answer is JSON with `ok`. Times are ISO strings unless named `ts`/`at` in ms. Ids: device
`nx-` + 10 of `a-z2-7`; client ids (turn, note, task, outbox message) `[0-9A-Za-z_-]{8,64}` (ULIDs in practice).

**Gateway routes (operator key).** The owner gets `403 operator_only` on all of them except `POST /notes`,
`POST /tasks` and `GET /health`; the key gets `403 operator_scope` anywhere else.

| Method + path                                                             | Reply                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /devices/verify` `{device, nonce, ts, mac}`                         | `{ok:true, device:{id, name, character:{id, name}}}` or `{ok:false, reason}` (always `200`; `reason` is `unknown_device`, `revoked`, `stale_ts`, `bad_mac`, `replayed_nonce`, `secret_unreadable` or `not_configured`, for the gateway's log only: the device just gets `401 auth_failed`). `mac` = base64url HMAC-SHA256(secret, `nonce + "." + ts`); `\|ts - now\| <= 120 s`; a nonce verifies once. |
| `GET /devices/:id/context`                                                | `{character:{id, name, persona}, prefs:{notifyMinPriority, healthAlerts, maxSentences}, summary, recent:[{role:"user"\|"assistant", text}] (<= 12, oldest first), facts:[text] (<= 30, newest first)}`                                                                                                                                                                                                 |
| `POST /devices/:id/turns` `{turn, user, assistant, emotion?, summary?}`   | `201 {duplicate:false}` / `200 {duplicate:true}` (idempotent by `turn`). Texts <= 4000; `emotion` one of the protocol's names; `summary` (<= 4000) replaces the device's rolling summary.                                                                                                                                                                                                              |
| `POST /devices/:id/facts` `{facts:[text]}`                                | `{added, duplicate}`; <= 20 per call, <= 300 chars each, de-duplicated case-insensitively                                                                                                                                                                                                                                                                                                              |
| `POST /notes` `{device, id, text, tags?}`                                 | `201 {note, duplicate:false}` / `200 {note, duplicate:true}` (idempotent by `id`; the stored note wins). `text` <= 4000, <= 10 tags of <= 40 (lower-cased)                                                                                                                                                                                                                                             |
| `POST /tasks` `{device, id, text, kind}`                                  | `201 {task, status:"queued", duplicate:false}` / `200 {task, status, duplicate:true}` (idempotent by `id`). `kind:"ask"` = one tool-less Claude answer (runner type `nexus.ask`); `kind:"request"` = `501 not_implemented` for now (nothing stored). `text` <= 2000                                                                                                                                    |
| `GET /devices/:id/outbox?after=<cursor>`                                  | `{items:[{cursor, message}], cursor, more, health}`: undelivered server->device messages (`notify`, `task.update`, later `ui`) with `cursor > after` (default 0), <= 50 a page, oldest first. `message` is a full protocol envelope without `seq` (`{v:1, id, ts, type, …}`). `health` = the latest hub health message or `null`                                                                       |
| `POST /devices/:id/outbox/ack` `{ids:[…]}`                                | `{acked, unknown:[ids]}` (<= 200 ids). Acked messages are not returned again                                                                                                                                                                                                                                                                                                                           |
| `GET /devices/:id/events` (SSE)                                           | events `ready {device, pending}` on connect, then `outbox {cursor, message}` for each new message and `health <health message>` on each hub change (and once on connect when known); `: ping` every 25 s. At most 10 streams (`503 too_many_streams`). After a reconnect, page `GET …/outbox` from your last cursor                                                                                    |
| `POST /devices/:id/logs` `{entries:[{level:"warn"\|"error", msg, ctx?}]}` | `{stored}`; <= 50 entries, `msg` <= 300 (firmware diagnostics, never user text), `ctx` an object <= 1 KB. Each entry is a commons log line; an `error` in the last hour turns app health `degraded` with an alert                                                                                                                                                                                      |
| `GET /health`                                                             | `{ok, app:"nexus", status, alert, detail, since, checks, devices:{total, active}, outbox:{pending}, tasks:{<status>: n}, budget, hub}`; `ok` is `status == "ok"`; always `200`; `disabled` (no alert) until both keys are set up. The same signal is `appHealth.nexus` in `/api/health`                                                                                                                |

For every `/devices/:id/…` route: unknown device `404 device_unknown`, revoked `403 device_revoked`.

**Messages it queues.** Each task status change -> `task.update {task, status, title, detail?, result?}` for
the device that submitted it (`waiting` with `detail` = `plan budget hold`, `daily cap reached (n)`, `AI runner
not installed`, …); an answer -> also `notify {nid, priority:"normal", title:"Answer ready", body:<short>,
source:"task", reaction:"happy"}`; a failure -> `notify … "Task failed" … reaction:"worried"`. Notifications
below the `notifyMinPriority` pref are not queued (logged). A device keeps at most 500 undelivered messages
and each expires after 7 days; drops are logged and raise a health alert. Hub awareness: the app reads
`D:\hub\state\status.json` every 60 s and emits `health {overall:"ok"|"degraded"|"down", failing:[{id,
severity, detail}] (<= 5), at}` when `overall` or the failing ids change (unless `healthAlerts` is off); a
missing or stale (> 30 min) status reads as `degraded` with failing `hub:status`.

**Owner routes (the Nexus page; tailnet + CSRF; a present `Origin` must be the private origin).**

| Method + path                                                                                            | Reply                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /devices`                                                                                           | `{devices:[{id, name, character, createdAt, revokedAt, lastSeenAt}]}`                                                                                                                                                          |
| `POST /devices` `{name}`                                                                                 | `201 {device, secret}`: `secret` is the 32-byte device secret, base64url, **returned only here, once**. `503 not_configured` without the device key                                                                            |
| `POST /devices/:id/revoke`                                                                               | `{device, dropped}` (its undelivered messages are deleted)                                                                                                                                                                     |
| `GET /character`, `PUT /character` `{id?, name?, persona?}`                                              | `{character}`; default `{id:"vela", name:"Vela", persona:<calm navigator who lights up at wins>}`. The device never speaks: `voice` is gone (ignored if sent; dropped from stored rows on read)                                |
| `GET /prefs`, `PUT /prefs` `{notifyMinPriority?, healthAlerts?, maxSentences?}`                          | `{prefs}`; defaults `low`, `true`, `4` (1-8); unknown keys `400 invalid_field`                                                                                                                                                 |
| `GET /notes?device=&limit=`, `POST /notes` `{id, text, tags?, device?}`, `DELETE /notes/:id`             | `{notes}` newest first / as above / `{}`                                                                                                                                                                                       |
| `GET /tasks?status=&limit=`, `GET /tasks/:id`, `POST /tasks` (device optional), `POST /tasks/:id/cancel` | `{tasks}` / `{task:{id, device, kind, text, status, detail, result, answer, runId, submittedAt, createdAt, updatedAt, finishedAt}}` / as above / `{task}` (`409 task_running` once the runner claimed it, `409 task_finished`) |
| `GET /facts?limit=`, `DELETE /facts/:id`                                                                 | `{facts:[{id, text, device, at}]}` / `{}`                                                                                                                                                                                      |
| `GET /history?device=&limit=&before=`                                                                    | `{turns:[{turn, device, user, assistant, emotion, at}]}` newest first                                                                                                                                                          |
| `GET /logs?device=&limit=`                                                                               | `{entries:[{device, level, msg, ctx, at}]}` newest first (kept 14 days)                                                                                                                                                        |
| `POST /test-notification` `{device?, title?, body?, priority?}`                                          | `201 {queued:[{device, id, cursor}]}` to one device or every active one (`409 no_devices`)                                                                                                                                     |

`limit` is 1-200 (facts 1-500), default 50 (facts 100). Validation errors: `400 {ok:false, error:"invalid_field",
field}`; unknown ids `404 not_found`.

### `todo`: daily to-do list (owner only, private site only)

"To do": a private list of what to do on a day. All under `/api/apps/todo/`. Same rules as `feedback`:
every answer has `Cache-Control: no-store`; identity, Origin and CSRF errors come first; writes need
`X-Commons-Token`; **a present `Origin` must be the private origin** (loopback outside production), so the
Pages origin gets `403 origin_not_allowed`. Success bodies are `{ "ok": true, ... }`, errors
`{ "ok": false, "error", "field"?, "max"? }`. Data lives in commons.db (`todo_*` tables). To-do text is never logged.

**Days.** A day is a calendar date `YYYY-MM-DD` (a real one, 2000-01-01 to 2100-12-31). **The server never works
out "today"**: the client sends its own local date as `today`. Weekdays are ISO numbers, 1 = Monday to 7 = Sunday.
Fields ending in `At` are ISO instants set by the server.

**Ids.** The client makes the id of every item and repeat (`crypto.randomUUID()`; `[0-9A-Za-z_-]{8,64}`) and sends
the **same id again when it retries** a create. A known id answers `200` with `duplicate: true` and the stored
row, unchanged (its `deletedAt` is set if it has been deleted since); a new one answers `201`, `duplicate: false`.
Every other write can be repeated safely too.

**Endpoints**

| Method + path                | Body                                        | Success                                                  |
| ---------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| `GET /day/:day?today=<day>`  |                                             | `200` day view (below); `today` is required              |
| `PUT /day/:day/order`        | `{ ids: [itemId] }`                         | `200 { open: [item], ignored: [itemId] }`                |
| `POST /items`                | `{ id, text, day }`                         | `201`/`200 { item, duplicate }` (new: last in its day)   |
| `PATCH /items/:id`           | any of `text, day, done` (+ `today`)        | `200 { item }`                                           |
| `DELETE /items/:id`          |                                             | `200 { item }` (`deletedAt` set)                         |
| `POST /items/:id/restore`    |                                             | `200 { item }` (`deletedAt: null`, back where it was)    |
| `GET /repeats`               |                                             | `200 { repeats: [repeat] }` oldest first, ended included |
| `POST /repeats`              | `{ id, text, weekdays, startDay, endDay? }` | `201`/`200 { repeat, duplicate }`                        |
| `PATCH /repeats/:id`         | `today` and any of `text, weekdays, endDay` | `200 { repeat }`                                         |
| `DELETE /repeats/:id`        |                                             | `200 { repeat }` (`deletedAt` set)                       |
| `POST /repeats/:id/restore`  |                                             | `200 { repeat }`                                         |
| `PUT /repeats/:id/days/:day` | `{ done: boolean }`                         | `200 { occurrence }`                                     |

**Shapes**

```jsonc
// item
{ "id": "…", "text": "Water the plants", "day": "2026-12-27", "done": false,
  "doneDay": null, // the client's day it was ticked on
  "doneAt": null, "createdAt": "…", "updatedAt": "…", "deletedAt": null }
// repeat: text and weekdays are the current ones; endDay is the last day it can be due, or null
{ "id": "…", "text": "Stretch", "weekdays": [1, 2, 3, 4, 5], "startDay": "2026-12-01", "endDay": null,
  "createdAt": "…", "updatedAt": "…", "deletedAt": null }
// occurrence: one repeat on one day
{ "repeatId": "…", "text": "Stretch", "day": "2026-12-28", "due": true, "done": false, "doneAt": null }
// GET /day/:day
{ "ok": true, "day": "2026-12-27", "today": "2026-12-27",
  "open": [item],          // not done, planned for this day, in Ve's order
  "done": [item],          // ticked on this day, whatever day they were planned for, oldest tick first
  "repeats": [occurrence], // due on this day, done or not, oldest repeat first
  "leftover": [item] }     // only when day == today: not done, planned before today, oldest day first; else []
```

**Items**

- `text`: 1-500 characters (JavaScript string length) after trimming; line breaks and control characters become
  spaces.
- Tick with `{ "done": true, "today": "<day>" }` (`today` is required and becomes `doneDay`; ticking a done item
  again changes nothing). Untick with `{ "done": false }`: the item is open again on its planned day.
- Move with `{ "day": "<day>" }`; it goes last in that day. A done item can't be moved (`409 item_done`); untick it
  first or in the same call. Nothing moves by itself: leftovers keep their planned `day`.
- Reorder with the day's open item ids in the new order. Open items left out follow, in their old order. Ids that
  are not open items of that day (moved, ticked or deleted elsewhere) are skipped and listed in `ignored`.
- Delete is undoable for 30 days with `restore`. After that the row is gone (`404`). A deleted item is in no view
  and can't be patched (`404`).

**Repeats**

- Occurrences are worked out, never stored ahead; only ticks are stored, per repeat and day. A missed one is never
  a leftover. `text` as for items; `weekdays` is a non-empty list of 1-7 (every day: all seven). On create,
  `endDay` (optional, may be `null`) can't be before `startDay`. `startDay` can't be changed later.
- **Edits apply from `today` on** (from `startDay` if that is later): earlier days keep the text and weekdays they
  had. A ticked occurrence stays visible on its day even if the repeat is no longer due then (`due: false`).
- **Stop a repeat** with `endDay`: `today` to keep today's as the last one, or the day before `today` to drop today's
  too (the earliest value allowed). Past days and ticks stay. `null` removes the end. A repeat that ended earlier
  than the day before `today` can't be edited (`409 repeat_ended`); create a new one.
- **`DELETE` removes the repeat from every day, its past ticks included** (for one made by mistake). Undoable for
  30 days, like items.
- Ticking a day the repeat isn't due on is `409 not_due`; `done: false` always succeeds. Past and future days
  can be ticked.

**Errors** (besides identity, Origin and CSRF)

| Status | `error`            | When                                                                                                                                |
| ------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_field`    | `field` names the bad or missing field, path or query value; unknown keys are refused; `body` = not an object, or nothing to change |
| `404`  | `not_found`        | unknown, deleted (except for `DELETE` and `restore`) or purged id; unknown path                                                     |
| `409`  | `item_done`        | moving a done item                                                                                                                  |
| `409`  | `not_due`          | ticking a repeat on a day it isn't due                                                                                              |
| `409`  | `repeat_ended`     | editing a repeat that ended before the day before `today`                                                                           |
| `409`  | `too_many_items`   | `max` 200 open items in one day (create, move)                                                                                      |
| `409`  | `too_many_open`    | `max` 2000 open items in all (create)                                                                                               |
| `409`  | `too_many_repeats` | `max` 200 repeats, ended ones included                                                                                              |
| `413`  | `input_too_large`  | body over 64 KB                                                                                                                     |

## Key-value storage

- Each app gets a key-value store on the server, scoped to its id (JSON values).
- **No generic KV endpoint is exposed over HTTP.** Apps use the store inside
  their own routes.

## Errors

Every error body is JSON: `{ "error": "<code>" }`, with the codes above. App
endpoints may add `"ok": false` (the `server-map` errors do).

- A body that is not valid JSON, under `/api/apps/`: `400 { "error": "bad_request" }`; a body over
  1 MB: `413 { "error": "input_too_large" }`; an unexpected failure: `500 { "error": "internal_error" }`.
  None of these logs or echoes any part of the request body.
