# Consulting API contract (phase 1)

The agreement between the **Consulting tab** (the `<consulting-desk>` micro-frontend, private repo
`vekbui96/consulting`) and the **Commons API** app `consulting` (`vekbui96/commons-api`,
`src/apps/consulting/`). This file is self-contained and kept **identical** in both repos: change it in
both, in the same piece of work. The Commons shell repo (`vekbui96/commons`) holds only the loader
contract, not this file. Plan and Ve's decisions: `D:\projects\plans\2026-12-05-consulting\README.md`.

Status: **phase 1, 2026-12-06** (replaces the 2026-12-05 draft in `docs/api-contract.md`). Phase 1 is the
tab only: clients, pipeline, next steps, notes, engagements, time, tracked invoices. No client planes, no AI.
**Client metadata** (free-form `metadata` object on every client) was added on 2026-12-06; the change is
additive. **Workflow runs** (step tracking: steps, gates, check results, preview links, Ve's minutes, an event
log) and the **operator key** were added later on 2026-12-06; also additive (`badge` gained `idleSteps`,
`today` gained `gatesWaiting` and `idleSteps`). Runs are **tracked, never launched**: Ve runs each step himself
in his own Claude Code session (plan decision "No automated Claude runs on client work for now").

## Where it runs and who may call it

- Base: **`/api/apps/consulting/`** on the private Commons origin
  `https://server-pc.tail0e4194.ts.net:8445` (same origin as the shell that loads the element, so calls are
  relative: `/api/apps/consulting/...`). Tailnet only, through `tailscale serve`; **never Funnel**, never on
  the public gateway (`commons-public`), never called from the public Pages build.
- **Owner only**, with one narrow exception. The Commons core checks the owner's Tailscale identity before
  this app runs: `401 identity_required`, `403 not_owner | self_request | wrong_host | not_via_tailscale`,
  `503 identity_not_ready` (see `docs/api-contract.md` "Identity" in commons-api for the full table). The
  exception is the **operator key** (see "Operator key" below): a bearer token that reaches only the
  workflow-run routes, for the Consulting operator agent in Ve's own Claude Code sessions.
- **Writes** (`POST`, `PATCH`, `DELETE`) also need an allowed `Origin` (`403 origin_required`) and the CSRF
  token in **`X-Commons-Token`** (`403 csrf_token_invalid`). The token comes from `GET /api/session`
  (`{ ok, login, csrfToken }`); it changes when the API restarts, so on `csrf_token_invalid` fetch a new
  session and retry once.
- **Private origin only:** a present `Origin` must be the private origin (or `http://localhost:*` /
  `http://127.0.0.1:*` outside production). Anything else, the public Pages origin included, gets
  `403 { "ok": false, "error": "origin_not_allowed" }` on every route.
- Every answer has `Cache-Control: no-store` and an `X-Request-Id` header (quote it when reporting a problem).

## Conventions

- Request and response bodies are JSON. Success: `{ "ok": true, ... }`. Error:
  `{ "ok": false, "error": "<code>", "field"?: "<name>" }`.
- **Money:** integer **cents, USD** only (`currency: "USD"` on engagements). Amounts are `0` to
  `100000000000`.
- **Dates:** `YYYY-MM-DD` calendar days, no time zone. **Timestamps** (`createdAt`, `updatedAt`, `at`) are
  ISO 8601 UTC.
- **Time:** whole **minutes**, `1`-`1440` per entry. The UI shows hours (`minutes / 60`).
- **`?date=YYYY-MM-DD`:** every route that reports "today", "this week" or "this month" takes the browser's
  local date. Send it. Without it the server's local date is used. A bad value: `400 invalid_date`.
- **Ids:**
  - client: **`c<NNN>-<slug>`**, e.g. `c001-acme-bakery`. This is the stable client id used everywhere later
    (repo names, environment name). `NNN` comes from a counter (at least 3 digits, `c1000-…` after 999) and
    is **never reused**, even after a delete. `slug` is `[a-z0-9]+(-[a-z0-9]+)*`, at most 24 characters. It
    is the optional `slug` sent on create, or else it is made from `company` (or `name` when there is no
    company): accents are dropped, the text is lowercased, runs of other characters become `-`, and it is
    cut to 24 characters at a `-` where possible (`client` if nothing is left). **The id never changes**,
    not even when the client is renamed. Pattern: `^c\d{3,}-[a-z0-9]+(-[a-z0-9]+)*$`.
  - others: `dl_`, `nt_`, `en_`, `te_`, `iv_`, `wr_` + 16 hex (deals, notes, engagements, time entries,
    invoices, workflow runs).
  - An unknown or malformed id in the path: `404 not_found`.
- **Validation:** `400 invalid_field` with `field` naming the first bad field. That covers a wrong type, an
  empty required string, a string that is too long, a bad date or amount, or an unknown enum value. Unknown
  fields are ignored. Strings are trimmed; in a PATCH, `null` or `""` clears an optional field. A
  `clientId`/`dealId`/`engagementId` in a body that does not exist: `400 invalid_field` with that field.

## Pipeline rules

**Stages:** open `lead` → `talking` → `proposal_sent` → `active`; closed `done`, `lost`.

**Allowed moves** (`POST /deals/:id/stage`). Anything else is `409 invalid_transition`; the same stage is
`409 same_stage`:

| From            | To                                           |
| --------------- | -------------------------------------------- |
| `lead`          | `talking`, `proposal_sent`, `active`, `lost` |
| `talking`       | `lead`, `proposal_sent`, `active`, `lost`    |
| `proposal_sent` | `talking`, `active`, `lost`                  |
| `active`        | `done`, `lost`                               |
| `done`          | `active` (reopen)                            |
| `lost`          | `lead`, `talking` (the lead came back)       |

- Every deal carries `nextStages` (the allowed targets) so the UI only offers valid moves.
- **`lost` needs `lostReason`**, one of `price`, `timing`, `no_reply`, `not_a_fit`, `other`
  (`400 invalid_field`, `field: "lostReason"`), plus an optional `lostNote`. Leaving `lost` clears both.
- A new deal starts in an open stage other than `active`: `lead` (default), `talking` or `proposal_sent`.
  It records a first history entry (`from: null`). Every move is appended to the deal's history with a
  timestamp.
- Moving to `done` or `lost` sets `closedAt`; reopening clears it. Closed deals keep `nextStep`/`nextDate`
  but are never flagged and never in Today.
- **Engagements** can be created only on a deal in `active` (`409 deal_not_active`). Existing engagements,
  time and invoices stay when the deal moves on, and time and invoices can still be recorded on them.

## Endpoints

All paths are relative to `/api/apps/consulting`.

| Method + path                       | Body / query                                                                                                       | Success                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `GET /today?date=`                  |                                                                                                                    | `200 { date, overdue, dueToday, needsNextStep, gatesWaiting, idleSteps }`              |
| `GET /summary?date=`                |                                                                                                                    | `200 { summary }`                                                                      |
| `GET /badge?date=`                  |                                                                                                                    | `200 { date, count, overdue, gates, idleSteps }`                                       |
| `GET /clients`                      |                                                                                                                    | `200 { clients: [client] }` (by name)                                                  |
| `POST /clients`                     | `{ name, company?, source?, email?, phone?, contact?, slug?, workspaceRepo?, siteRepo?, environment?, metadata? }` | `201 { client }`                                                                       |
| `GET /clients/:id`                  |                                                                                                                    | `200 { client, deals: [deal], notes: [note] }`                                         |
| `PATCH /clients/:id`                | any create field except `slug`; `metadata` **replaces** the whole object                                           | `200 { client }`                                                                       |
| `PATCH /clients/:id/metadata`       | `{ metadata: { key: value \| null } }`: **merges** top-level keys, `null` deletes a key                            | `200 { client }`                                                                       |
| `DELETE /clients/:id`               |                                                                                                                    | `200 {}` (its deals, notes, engagements, time, invoices and workflow runs go too)      |
| `GET /deals?stage=&clientId=`       | `stage`: a stage, `open` or `closed`                                                                               | `200 { deals: [deal] }` (newest `updatedAt` first)                                     |
| `POST /deals`                       | `{ clientId, title, valueCents?, stage?, nextStep?, nextDate? }`                                                   | `201 { deal }`                                                                         |
| `GET /deals/:id?date=`              |                                                                                                                    | `200 { deal, history: [stageChange], notes: [note], engagements: [engagement] }`       |
| `PATCH /deals/:id`                  | any of `title, valueCents, nextStep, nextDate`                                                                     | `200 { deal }`                                                                         |
| `POST /deals/:id/stage`             | `{ stage, lostReason?, lostNote? }`                                                                                | `200 { deal, history }`                                                                |
| `DELETE /deals/:id`                 |                                                                                                                    | `200 {}` (its engagements, time and invoices go too; its notes stay, unlinked)         |
| `POST /notes`                       | `{ clientId, dealId?, kind?, body, at? }`                                                                          | `201 { note }`                                                                         |
| `PATCH /notes/:id`                  | any of `kind, body, at, dealId` (`dealId: null` unlinks)                                                           | `200 { note }`                                                                         |
| `DELETE /notes/:id`                 |                                                                                                                    | `200 {}`                                                                               |
| `GET /engagements?dealId=&date=`    |                                                                                                                    | `200 { week, engagements: [engagement] }` (newest `startDate` first)                   |
| `POST /engagements?date=`           | `{ dealId, title?, billing, rateCents?, totalCents?, startDate, endDate? }`                                        | `201 { engagement }`                                                                   |
| `GET /engagements/:id?date=`        |                                                                                                                    | `200 { week, engagement, weeks: [weekTotal], time: [timeEntry], invoices: [invoice] }` |
| `PATCH /engagements/:id?date=`      | any create field except `dealId`                                                                                   | `200 { engagement }`                                                                   |
| `DELETE /engagements/:id`           |                                                                                                                    | `200 {}` (its time and invoices go too)                                                |
| `GET /time?engagementId=&from=&to=` | all optional; `from`/`to` inclusive dates                                                                          | `200 { entries: [timeEntry], totalMinutes }` (newest `date` first)                     |
| `POST /time?date=`                  | `{ engagementId, date, minutes, note? }`                                                                           | `201 { entry, engagement }`                                                            |
| `PATCH /time/:id?date=`             | any of `date, minutes, note`                                                                                       | `200 { entry, engagement }`                                                            |
| `DELETE /time/:id?date=`            |                                                                                                                    | `200 { engagement }`                                                                   |
| `POST /invoices?date=`              | `{ engagementId, number, issuedDate, amountCents, paidDate?, note? }`                                              | `201 { invoice, engagement }`                                                          |
| `PATCH /invoices/:id?date=`         | any of `number, issuedDate, amountCents, paidDate, note`                                                           | `200 { invoice, engagement }`                                                          |
| `DELETE /invoices/:id?date=`        |                                                                                                                    | `200 { engagement }`                                                                   |

Responses that carry an `engagement` compute its week totals for the ISO week of `?date=`. The workflow-run
endpoints are listed in "Workflow runs" below. Deleting a deal keeps its workflow runs (their `dealId` becomes
`null`).

## Shapes

```jsonc
// client
{
  "id": "c001-acme-bakery",          // stable, never changes (see Ids)
  "name": "Ann Example",             // 1-200 chars
  "company": "Acme Bakery",          // null or 1-200 chars; same for source, email, phone
  "source": "referral",              // free text: how they found Ve
  "email": "ann@example.com",        // free text, not validated beyond length
  "phone": null,
  "contact": null,                   // other contact details, null or up to 2000 chars
  "workspaceRepo": null,             // later: "<org>/c001-acme-bakery-workspace"; null or owner/name
  "siteRepo": null,                  // later: "<org>/c001-acme-bakery-site"; null or owner/name
  "environment": null,               // later: the client's cloud environment name or id; null or 1-200 chars
  "metadata": { "tier": "small" },   // always a JSON object, {} when empty (see Client metadata)
  "openDeals": 1,                    // deals in an open stage
  "createdAt": "2026-12-06T18:00:00.000Z",
  "updatedAt": "2026-12-06T18:00:00.000Z"
}
// workspaceRepo / siteRepo: GitHub "owner/name", ^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$

// deal
{
  "id": "dl_0123456789abcdef",
  "clientId": "c001-acme-bakery",
  "clientName": "Ann Example",
  "title": "New website",            // 1-200 chars
  "stage": "talking",                // lead | talking | proposal_sent | active | done | lost
  "open": true,                      // stage is lead, talking, proposal_sent or active
  "nextStages": ["lead", "proposal_sent", "active", "lost"],
  "valueCents": 450000,              // null = not known yet
  "lostReason": null,                // price | timing | no_reply | not_a_fit | other; only when lost
  "lostNote": null,                  // null or up to 2000 chars; only when lost
  "nextStep": "Send the proposal",   // null or 1-300 chars
  "nextDate": "2026-12-08",          // null or a date
  "needsNextStep": false,            // open and (nextStep or nextDate is null)
  "stageChangedAt": "2026-12-06T18:00:00.000Z",
  "closedAt": null,                  // when it last moved to done or lost; null while open
  "createdAt": "2026-12-06T18:00:00.000Z",
  "updatedAt": "2026-12-06T18:00:00.000Z"
}

// stageChange (history, oldest first; the first one has from: null)
{ "from": "lead", "to": "talking", "lostReason": null, "at": "2026-12-06T18:00:00.000Z" }

// note (client timeline, newest `at` first)
{
  "id": "nt_0123456789abcdef",
  "clientId": "c001-acme-bakery",
  "dealId": null,                    // or a deal of the same client (else 400 invalid_field, field dealId)
  "kind": "call",                    // call | email | decision | other (default other)
  "body": "…",                       // 1-10000 chars
  "at": "2026-12-06T18:00:00.000Z",  // when it happened: ISO time or YYYY-MM-DD (midnight UTC); default now
  "createdAt": "…", "updatedAt": "…"
}

// engagement
{
  "id": "en_0123456789abcdef",
  "dealId": "dl_0123456789abcdef",
  "clientId": "c001-acme-bakery",
  "clientName": "Ann Example",
  "dealTitle": "New website",
  "title": "Website build",          // default: the deal's title
  "billing": "hourly",               // hourly | fixed
  "rateCents": 12000,                // hourly: required, per hour; fixed: must be absent/null
  "totalCents": null,                // fixed: required; hourly: must be absent/null
  "currency": "USD",
  "startDate": "2026-12-08",
  "endDate": null,                   // null or a date on/after startDate
  "totals": {
    "minutes": 330,                  // all its time entries
    "weekMinutes": 90,               // in the ISO week (Mon-Sun) of ?date=
    "earnedCents": 66000,            // hourly: round(minutes * rateCents / 60); fixed: totalCents
    "invoicedCents": 60000,          // sum of its invoices
    "paidCents": 30000,              // sum of its invoices with a paidDate
    "owedCents": 30000,              // invoiced - paid
    "uninvoicedCents": 6000          // max(0, earned - invoiced)
  },
  "createdAt": "…", "updatedAt": "…"
}
// Changing billing in a PATCH clears the other amount unless the same PATCH sets it, and needs the
// matching amount (in the PATCH or already stored).

// week (top level on engagement reads): the ISO week of ?date=
{ "from": "2026-12-07", "to": "2026-12-13" }

// weekTotal (GET /engagements/:id `weeks`: every week with time on it, newest first)
{ "from": "2026-12-07", "to": "2026-12-13", "minutes": 90 }

// timeEntry
{ "id": "te_…", "engagementId": "en_…", "date": "2026-12-08", "minutes": 90, "note": null, "createdAt": "…" }

// invoice (tracked only: sent from a real invoicing tool; no PDF here)
{
  "id": "iv_…", "engagementId": "en_…",
  "number": "2026-001",              // 1-60 chars, unique across all invoices (else 409 duplicate_number)
  "issuedDate": "2026-12-15", "amountCents": 60000,
  "paidDate": null,                  // null or a date on/after issuedDate (else 400 invalid_field)
  "note": null,                      // null or up to 2000 chars
  "createdAt": "…", "updatedAt": "…"
}
// invoices list newest issuedDate first

// summary
{
  "date": "2026-12-06",
  "openDeals": 3,
  "openValueCents": 1250000,         // sum of valueCents over open deals (null counts 0)
  "byStage": { "lead": { "count": 1, "valueCents": 0 }, "talking": { … }, "proposal_sent": { … },
               "active": { … }, "done": { … }, "lost": { … } },
  "minutesThisMonth": 600,           // time entries dated in the month of `date`
  "minutesThisWeek": 90,             // in the ISO week of `date`
  "invoicedCents": 90000,            // all invoices ever
  "paidCents": 60000,                // all invoices with a paidDate
  "owedCents": 30000,                // invoiced - paid (all unpaid invoices)
  "paidThisMonthCents": 30000,       // invoices with paidDate in the month of `date`
  "followUpsDue": 2,                 // overdue + dueToday counts, as in /today
  "needsNextStep": 1,
  "backup": { "file": "consulting.db", "local": true, "offsite": false }
}

// badge (GET /badge): the tab badge, like Ops's "needs you" count
{ "date": "2026-12-06", "count": 3, "overdue": 1, "gates": 1, "idleSteps": 1 }
// count = overdue + gates + idleSteps. overdue = open deals with nextDate before `date`.
// gates = gates waiting on Ve; idleSteps = in-progress steps idle past the threshold (see "Workflow runs").
```

## Client metadata

Every client carries **`metadata`**: a free-form JSON object (string keys, any JSON values) for whatever Ve
decides to track later. Fields that prove useful may later become real columns.

- **Always an object** in every client read (`GET /clients`, `GET /clients/:id`, and every write that returns
  a client): never `null`, a string or an array. A client without metadata has `{}`.
- **Create:** `metadata` is optional. Absent or `null` means `{}`.
- **Replace:** `PATCH /clients/:id` with `metadata` stores exactly that object (`null` or `{}` clears it).
  Without `metadata` the stored object is untouched.
- **Merge:** `PATCH /clients/:id/metadata` with `{ "metadata": { ... } }` (required, an object) changes only
  the top-level keys it names: a key set to `null` is deleted (deleting a missing key is not an error), any
  other value replaces that key's value whole (nested objects are not merged). Other keys stay. An empty
  object changes nothing but still bumps `updatedAt`. The caps apply to the merged result.
- A `null` nested inside a value is kept as a value; only top-level `null` in a merge means "delete".
- **Caps** (checked on the object that would be stored; nothing is stored when one fails):

  | Rule                                                         | Error                                                        |
  | ------------------------------------------------------------ | ------------------------------------------------------------ |
  | `metadata` is not a JSON object (array, string, number, ...) | `400 { error: "invalid_field", field: "metadata" }`          |
  | a key, at any depth, is empty or longer than 100 characters  | `400 { error: "metadata_key_invalid", field: "metadata" }`   |
  | more than 100 top-level keys                                 | `400 { error: "metadata_too_many_keys", field: "metadata" }` |
  | nested deeper than 8 levels (the object itself is level 1)   | `400 { error: "metadata_too_deep", field: "metadata" }`      |
  | more than 16384 bytes as compact JSON (UTF-8)                | `413 { error: "metadata_too_large", field: "metadata" }`     |

- Metadata is client data: it lives only in `consulting.db`, is never logged (logs say only that a client's
  metadata changed), and tests use made-up keys only.

## Views

- **Today:** over open deals: `overdue` = `nextDate` before `date` (oldest first), `dueToday` = `nextDate`
  equal to `date`, `needsNextStep` = open deals with `needsNextStep: true` (oldest `updatedAt` first). A
  deal can be both overdue and in `needsNextStep` (a date with no step text). Closed deals never appear.
  Plus, from workflow runs: `gatesWaiting` (array of `waitingGate`, longest waiting first) and `idleSteps`
  (array of `idleStep`, longest idle first); see "Workflow runs".
- **Summary strip:** `openDeals` + `openValueCents`, `minutesThisMonth`, `owedCents`.
- **Badge:** poll `GET /badge` (e.g. when the tab gains focus, at most once a minute) and emit the element's
  count event from `count`.
- **Hours:** `engagement.totals.weekMinutes` for this week; `weeks` on `GET /engagements/:id` for earlier
  weeks.
- **Money per engagement:** `engagement.totals` (`invoicedCents`, `paidCents`, `owedCents`).

## Workflow runs (step tracking)

A client can have **workflow runs**: one run is one pass of a workflow template (for example
`small-business-website` at a pinned version) for that client. The tab and the operator agent **track** the
run: step states, Ve's minutes per step, notes, check results, preview links and Ve's gate decisions. Nothing
here starts an agent or runs anything.

The API is **template-agnostic**. Templates live in the private repo `vekbui96/consulting-workflows`
(`workflows/<id>/workflow.ts`, versions pinned by tags such as `small-business-website/v1.1.0`). Whoever starts
a run (the tab, or the operator agent) sends the template's steps and gates in the start request; the API
stores that copy with the run and never reads the template itself. A later template change never alters a
running run.

### Rules

- **Run status:** `active` | `paused` | `done` | `cancelled`. Moves (`PATCH /runs/:runId`, anything else is
  `409 invalid_transition`, the same status `409 same_status`):

  | From        | To                            |
  | ----------- | ----------------------------- |
  | `active`    | `paused`, `done`, `cancelled` |
  | `paused`    | `active`, `done`, `cancelled` |
  | `done`      | `active` (reopen)             |
  | `cancelled` | (none)                        |

  `done` needs every non-optional step `done` or `skipped` (`409 steps_open`). `done` and `cancelled` set
  `endedAt`; reopening clears it.

- **One open run per workflow per client:** starting a run while the client has an `active` or `paused` run of
  the same `workflowId` is `409 run_already_active`.
- **Step and gate writes need an `active` run** (`409 run_not_active`). Appending a free note event works in
  any status.
- **Step state:** `todo` | `in_progress` | `done` | `skipped`, any move allowed, except:
  - **A step at or after a gate that is not approved cannot be started:** moving a step to `in_progress`,
    `done` or `skipped` while any gate whose `beforeStep` is at or before it (by `order`) is `pending` or
    `sent_back` is **`409 { ok: false, error: "gate_pending", gate: <number> }`** (the lowest such gate).
    Moving a step back to `todo` is always allowed.
  - `startedAt` is set the first time a step leaves `todo` for `in_progress` or `done` (kept after that);
    `doneAt` is set on `done` and cleared when the step leaves `done`.
- **Minutes (Ve's time on the step):** `addMinutes` (`1`-`1440`) adds to the step's total; `minutes`
  (`0`-`100000`) sets the total (corrections). Not both in one request (`400 invalid_field`, `field: "minutes"`).
  A run's `totalMinutes` is the sum over its steps: the time-per-template picture.
- **Preview URL:** absolute `http:` or `https:` URL, at most 2000 characters, no user name or password in it;
  `null` or `""` clears it. Anything else: `400 invalid_field`, `field: "previewUrl"`.
- **Check results** (`checks` on a step): an object keyed by check group id
  (`^[a-z0-9]+(-[a-z0-9]+)*$`, at most 60 characters). A PATCH **merges** by group: `{ "<group>": { result,
summary? } }` sets that group (stamped with `at`), `{ "<group>": null }` removes it, other groups stay.
  `result` is `pass` | `fail` | `warn` | `manual_ok`; `summary` is optional text, at most 1000 characters.
  When the step was started with a `checkGroups` list, only those ids are accepted
  (`400 invalid_field`, `field: "checks"`). Caps on the merged result: at most 30 groups
  (`400 invalid_field`), at most 8192 bytes as compact JSON (`413 { error: "checks_too_large", field:
"checks" }`). Nothing is stored when a cap fails.
- **Gates:** `pending` | `approved` | `sent_back`, plus a `round` (starts at `1`).
  - **Request** (`POST /runs/:runId/gates/:number/request`): asks Ve to decide. From `pending` it sets
    `requestedAt`; from `sent_back` it goes back to `pending` with `round + 1`; from `approved` it is allowed
    only when the gate `repeats` (a new round: `pending`, `round + 1`), else `409 gate_already_approved`.
  - **Decision** (`POST /runs/:runId/gates/:number/decision`), from `pending` or `sent_back`
    (`approved` is `409 gate_already_approved`):
    - `approved`: needs the gate's `afterStep` to be `done` or `skipped` (`409 gate_not_ready`). Steps from
      `beforeStep` on can start (if no later gate blocks them).
    - `sent_back`: `returnTo` is a step id at or before `afterStep` (`400 invalid_field`, `field: "returnTo"`);
      absent, the gate's `onSendBack` is used, and with neither it is `400 invalid_field`. **The target step is
      reopened:** it and every step after it up to `afterStep` that is `done` or `skipped` goes back to `todo`
      (`doneAt` cleared). Any other gate that is `approved` and whose `beforeStep` lies after `returnTo` and at
      or before `afterStep` goes back to `pending` (its work is being redone, so it must be approved again).
      `returnedTo` records the target.
    - `decidedAt` is set and `note` (optional, at most 2000 characters) is stored with the decision.
- **Waiting on Ve:** a gate is `waiting` when its run is `active`, it is `pending`, and it was requested or
  its `afterStep` is `done` or `skipped`. These are the badge's `gates` and Today's `gatesWaiting`.
- **Idle steps (nothing fails silently):** a step is `idle` when its run is `active`, it is `in_progress`, and
  nothing changed on it for longer than the threshold (`COMMONS_CONSULTING_STEP_IDLE_HOURS`, default `72`
  hours; measured from the step's `lastActivityAt`). These are the badge's `idleSteps` and Today's
  `idleSteps`. Any write to the step clears it.
- **Event log:** every change appends an event (who: `owner` or `operator`; what; when). Events are never
  edited or deleted, except with their run or client. The client's Activity view reads them.
- Ids: run `wr_` + 16 hex; steps are addressed by their template `id`, gates by their `number`. An unknown
  run, step or gate in the path: `404 not_found`.

### Endpoints

All paths are relative to `/api/apps/consulting`. **Operator** marks the routes the operator key may call;
every other route, in this app and outside it, refuses it (see "Operator key").

| Method + path                              | Body / query                                                             | Success                                                          | Operator |
| ------------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------- | -------- |
| `GET /clients/:id/runs`                    |                                                                          | `200 { runs: [run] }` (newest `startedAt` first)                 | yes      |
| `POST /clients/:id/runs`                   | `{ workflowId, version, dealId?, steps: [stepDef], gates?: [gateDef] }`  | `201 { run, steps, gates, events }`                              | yes      |
| `GET /clients/:id/workflow-events?limit=`  | `limit` `1`-`500`, default `100`                                         | `200 { events: [event] }` (all runs of the client, newest first) | yes      |
| `GET /runs/:runId`                         |                                                                          | `200 { run, steps, gates, events }`                              | yes      |
| `PATCH /runs/:runId`                       | `{ status }`                                                             | `200 { run }`                                                    | yes      |
| `PATCH /runs/:runId/steps/:stepId`         | any of `state, addMinutes, minutes, note, previewUrl, checks`            | `200 { run, step }`                                              | yes      |
| `POST /runs/:runId/gates/:number/request`  | `{ note? }`                                                              | `200 { run, gate }`                                              | yes      |
| `POST /runs/:runId/gates/:number/decision` | `{ decision, note?, returnTo? }` (`decision`: `approved` \| `sent_back`) | `200 { run, gate, steps }`                                       | yes      |
| `POST /runs/:runId/events`                 | `{ message }` (1-2000 characters)                                        | `201 { event }`                                                  | yes      |
| `DELETE /runs/:runId`                      |                                                                          | `200 {}` (its steps, gates and events go too)                    | no       |

- `POST /clients/:id/runs` with `dealId` from the operator key is `403 { error: "operator_not_allowed",
field: "dealId" }` (the operator never sees deals); the owner's `dealId` must be a deal of that client
  (`400 invalid_field`).
- `stepDef`: `{ id, name, order?, agents?, checkGroups?, optional? }`. 1-50 steps. `id`
  `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 60 characters, unique; `name` 1-200 characters; `order` an integer
  `1`-`1000`, unique, default the step's position in the array (1-based); `agents` and `checkGroups` up to 20
  ids each (same id pattern); `optional` a boolean (default `false`). Steps are returned by `order`.
- `gateDef`: `{ number, title, afterStep, beforeStep, repeats?, onSendBack? }`. 0-20 gates. `number` an
  integer `1`-`99`, unique; `title` 1-300 characters; `afterStep` and `beforeStep` step ids with
  `afterStep`'s order lower than `beforeStep`'s; `repeats` a boolean (default `false`); `onSendBack` an
  optional step id at or before `afterStep`.
- `workflowId` `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 60 characters. `version` 1-100 characters of
  `[A-Za-z0-9._/+-]` (e.g. `1.1.0` or `small-business-website/v1.1.0`).
- Field errors use the request's field names with an index where it helps: `steps[2].id`, `gates[0].afterStep`.

Small example (made-up), starting a run from the `small-business-website` template:

```jsonc
// POST /clients/c001-acme-bakery/runs
{
  "workflowId": "small-business-website",
  "version": "1.1.0",
  "steps": [
    { "id": "intake", "name": "Intake" },
    { "id": "plan", "name": "Plan", "agents": ["planner", "copywriter"] },
    { "id": "build", "name": "Build", "agents": ["site-builder", "skin-designer"] },
    { "id": "checks", "name": "Automatic checks", "checkGroups": ["layout", "accessibility", "speed"] },
  ],
  "gates": [
    {
      "number": 1,
      "title": "You approve the direction and copy",
      "afterStep": "plan",
      "beforeStep": "build",
      "onSendBack": "plan",
    },
  ],
}
```

### Shapes

```jsonc
// run
{
  "id": "wr_0123456789abcdef",
  "clientId": "c001-acme-bakery",
  "dealId": null,                     // or a deal of the same client; null when the deal is deleted
  "workflowId": "small-business-website",
  "version": "1.1.0",                 // the pinned template version, as sent at start
  "status": "active",                 // active | paused | done | cancelled
  "startedAt": "2026-12-06T18:00:00.000Z",
  "endedAt": null,                    // set on done / cancelled
  "updatedAt": "2026-12-06T18:00:00.000Z",
  "totalMinutes": 95,                 // sum of the steps' minutes
  "stepCounts": { "total": 8, "todo": 5, "inProgress": 1, "done": 2, "skipped": 0 },
  "currentStep": "build",             // first in_progress step by order, else first todo, else null
  "gatesWaiting": 0,                  // gates of this run waiting on Ve
  "idleSteps": 0                      // in-progress steps of this run idle past the threshold
}

// step (in `steps`, by order)
{
  "id": "checks",
  "name": "Automatic checks",
  "order": 4,
  "agents": ["checks-runner"],
  "checkGroups": ["layout", "accessibility", "speed"],   // [] = any group id accepted
  "optional": false,
  "state": "in_progress",             // todo | in_progress | done | skipped
  "startedAt": "2026-12-08T09:00:00.000Z",
  "doneAt": null,
  "minutes": 40,                      // Ve's minutes on this step
  "note": null,                       // null or up to 4000 chars
  "previewUrl": null,                 // null or an http(s) URL
  "checks": {
    "layout": { "result": "pass", "summary": "390 + 1440 clean", "at": "2026-12-08T10:00:00.000Z" },
    "speed": { "result": "warn", "summary": null, "at": "2026-12-08T10:00:00.000Z" }
  },
  "blockedByGate": null,              // the gate number that stops this step from starting, or null
  "idle": false,
  "lastActivityAt": "2026-12-08T10:00:00.000Z"
}

// gate (in `gates`, by number)
{
  "number": 1,
  "title": "You approve the direction and copy",
  "afterStep": "plan",
  "beforeStep": "build",
  "repeats": false,
  "onSendBack": "plan",               // or null
  "state": "pending",                 // pending | approved | sent_back
  "round": 1,
  "requestedAt": null,                // when the operator or Ve last asked for a decision
  "decidedAt": null,
  "note": null,                       // the last decision's note
  "returnedTo": null,                 // the step a send-back returned to (kept until the next decision)
  "waiting": false                    // see "Waiting on Ve"
}

// event (in `events`, oldest first on GET /runs/:runId; newest first on /clients/:id/workflow-events)
{
  "id": 12,                           // increasing integer
  "runId": "wr_0123456789abcdef",
  "at": "2026-12-08T10:00:00.000Z",
  "actor": "operator",                // owner | operator
  "kind": "step_state",               // see below
  "stepId": "checks",                 // or null
  "gateNumber": null,                 // or a gate number
  "detail": { "from": "todo", "to": "in_progress" }
}
// kinds and their detail:
//   run_started    { workflowId, version }
//   run_status     { from, to }
//   step_state     { from, to }
//   step_minutes   { added?, set?, total }
//   step_note      { cleared: boolean }            (the text is on the step, not copied into the log)
//   step_preview   { url }                         (url null when cleared)
//   step_checks    { set: { group: result }, removed: [group] }
//   step_reopened  { from }                        (by a send-back)
//   gate_requested { round, note }                  (note: the request's note or null)
//   gate_approved  { round, note }
//   gate_sent_back { round, returnTo, note }
//   gate_reset     { round }                       (an approved gate back to pending by a later send-back)
//   note           { message }

// waitingGate (GET /today gatesWaiting)
{
  "runId": "wr_…", "clientId": "c001-acme-bakery", "clientName": "Ann Example",
  "workflowId": "small-business-website", "number": 1, "title": "You approve the direction and copy",
  "round": 1, "since": "2026-12-08T10:00:00.000Z"    // requestedAt, else when afterStep was finished
}

// idleStep (GET /today idleSteps)
{
  "runId": "wr_…", "clientId": "c001-acme-bakery", "clientName": "Ann Example",
  "workflowId": "small-business-website", "stepId": "build", "name": "Build",
  "lastActivityAt": "2026-12-01T10:00:00.000Z", "idleHours": 120
}
```

The owner-only Today view carries `clientName`; nothing the operator key can read carries client names or any
other client field.

## Operator key

A **narrow bearer token** for the Consulting operator agent, which helps Ve operate one client's workflow in
his own Claude Code session (plan decision 2026-12-06, option 1). It works from server-pc itself and over the
tailnet; it is never reachable from the internet.

- **Send it as `Authorization: Bearer <key>`** with no `Origin` header (the operator is never a browser) and
  no CSRF token. Bases:
  - on server-pc: `http://127.0.0.1:8790/api/apps/consulting`
  - over the tailnet: `https://server-pc.tail0e4194.ts.net:8445/api/apps/consulting`
    The owner routes' `self_request` rule does not apply to it: this key is the deliberate exception, for the
    routes marked **Operator** above only.
- **Scope:** only the workflow-run routes marked **Operator** in "Workflow runs". Every other path under
  `/api/apps/` (this app's clients, deals, notes, engagements, time, invoices, metadata, today, summary, badge,
  run deletion, and every other app) and `/api/session` refuse it. The operator never reads a client's
  contact data, deals, money, notes or metadata. Events it writes carry `actor: "operator"`.
- **Refusals** (core, before the app runs; `{ "ok": false, "error": "<code>" }`):

  | Status | `error`                   | When                                                                                                                                    |
  | ------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
  | `401`  | `operator_key_invalid`    | the header is not `Bearer <key>`, the key is wrong, or no operator key is configured                                                    |
  | `403`  | `operator_scope`          | a valid key on a route outside its scope                                                                                                |
  | `403`  | `operator_origin_refused` | the request carries an `Origin` header                                                                                                  |
  | `403`  | `operator_via_funnel`     | the request came through Tailscale Funnel (`Tailscale-Funnel-Request` present)                                                          |
  | `403`  | `operator_wrong_host`     | `Host` is neither the 8445 name nor `127.0.0.1` / `localhost`                                                                           |
  | `429`  | `operator_rate_limited`   | more than 10 refused keys in a minute (every bearer call waits), or more than 300 calls a minute with the key; `Retry-After` in seconds |

  Inside its scope the app's own answers apply as usual: an unknown client is `404 not_found`, not `401`.
  `GET /api/session` with only the key is the owner check's usual refusal (`401`/`403`).

- **Stored as a hash only:** the service has `COMMONS_CONSULTING_OPERATOR_KEY_SHA256` (hex SHA-256 of the
  key) in its NSSM environment; the plaintext is never in a repo, a log or the service config. Comparison is
  constant-time. Every refused call is logged (code, method, path, request id; never the key).
- **The key file:** `%USERPROFILE%\.claude-secrets\commons-consulting-operator.key` on server-pc (one line,
  the key; ACL: Ve's account and SYSTEM only). Written once by the mint script. To use the operator from the
  laptop, copy that file to the same place there.
- **Mint, rotate, revoke** (commons-api `scripts/operator-key.ps1`, elevated; dry run without `-Apply`):
  `-Mint` (new key, refuses when one exists), `-Rotate` (new key; the old one stops working at the restart),
  `-Revoke` (removes the hash and deletes the key file; every call is then `401`). Each one restarts the
  service, checks health and puts the previous hash back by itself when health fails (the hash is held in
  memory for that, never written to a backup file). `-Status` (no elevation needed for the file part) says
  whether a key file exists and whether the service has a hash.

## Storage, backups, privacy

- Data is in the app's **own SQLite file `consulting.db`** next to commons.db
  (`D:\services\commons-api\data\consulting.db`), never in commons.db, which is copied nightly, unencrypted,
  into a private GitHub repo.
- Backups: local nightly `VACUUM INTO` copies (task `commons-api-backup`, 02:20, kept 30, skipped when
  unchanged) in `D:\services\backups\commons-api\`. **No offsite copy yet**: `summary.backup.offsite` is
  `false`, and `/api/health` carries the warning `"consulting.db has no offsite copy (local nightly backups
only)"`, which Ops shows. An encrypted offsite copy comes later.
- Client data is never logged (ids, stages and counts only), never in GitHub, issues or PRs, and never sent
  to any AI in phase 1. Tests, fixtures and stories use **made-up clients only**: the Commons repos are
  public.
- The Commons innovation loop never edits this app or the tab. Feedback on the tab goes to the agents
  directly.
