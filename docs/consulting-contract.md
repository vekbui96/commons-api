# Consulting API contract (phase 1)

The agreement between the **Consulting tab** (the `<consulting-desk>` micro-frontend, private repo
`vekbui96/consulting`) and the **Commons API** app `consulting` (`vekbui96/commons-api`,
`src/apps/consulting/`). This file is self-contained and kept **identical** in both repos: change it in
both, in the same piece of work. The Commons shell repo (`vekbui96/commons`) holds only the loader
contract, not this file. Plan and Ve's decisions: `D:\projects\plans\2026-12-05-consulting\README.md`.

Status: **phase 1, 2026-12-06** (replaces the 2026-12-05 draft in `docs/api-contract.md`). Phase 1 is the
tab only: clients, pipeline, next steps, notes, engagements, time, tracked invoices. No workflow runs, no
client planes, no AI. **Client metadata** (free-form `metadata` object on every client) was added on
2026-12-06; the change is additive.

## Where it runs and who may call it

- Base: **`/api/apps/consulting/`** on the private Commons origin
  `https://server-pc.tail0e4194.ts.net:8445` (same origin as the shell that loads the element, so calls are
  relative: `/api/apps/consulting/...`). Tailnet only, through `tailscale serve`; **never Funnel**, never on
  the public gateway (`commons-public`), never called from the public Pages build.
- **Owner only.** The Commons core checks the owner's Tailscale identity before this app runs:
  `401 identity_required`, `403 not_owner | self_request | wrong_host | not_via_tailscale`,
  `503 identity_not_ready` (see `docs/api-contract.md` "Identity" in commons-api for the full table).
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
  - others: `dl_`, `nt_`, `en_`, `te_`, `iv_` + 16 hex (deals, notes, engagements, time entries, invoices).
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
| `GET /today?date=`                  |                                                                                                                    | `200 { date, overdue, dueToday, needsNextStep }` (arrays of `deal`)                    |
| `GET /summary?date=`                |                                                                                                                    | `200 { summary }`                                                                      |
| `GET /badge?date=`                  |                                                                                                                    | `200 { date, count, overdue, gates }`                                                  |
| `GET /clients`                      |                                                                                                                    | `200 { clients: [client] }` (by name)                                                  |
| `POST /clients`                     | `{ name, company?, source?, email?, phone?, contact?, slug?, workspaceRepo?, siteRepo?, environment?, metadata? }` | `201 { client }`                                                                       |
| `GET /clients/:id`                  |                                                                                                                    | `200 { client, deals: [deal], notes: [note] }`                                         |
| `PATCH /clients/:id`                | any create field except `slug`; `metadata` **replaces** the whole object                                           | `200 { client }`                                                                       |
| `PATCH /clients/:id/metadata`       | `{ metadata: { key: value \| null } }`: **merges** top-level keys, `null` deletes a key                            | `200 { client }`                                                                       |
| `DELETE /clients/:id`               |                                                                                                                    | `200 {}` (its deals, notes, engagements, time and invoices go too)                     |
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

Responses that carry an `engagement` compute its week totals for the ISO week of `?date=`.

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
{ "date": "2026-12-06", "count": 1, "overdue": 1, "gates": 0 }
// count = overdue + gates. overdue = open deals with nextDate before `date`.
// gates (workflow gates waiting on Ve) is always 0 until the workflow phase.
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
- **Summary strip:** `openDeals` + `openValueCents`, `minutesThisMonth`, `owedCents`.
- **Badge:** poll `GET /badge` (e.g. when the tab gains focus, at most once a minute) and emit the element's
  count event from `count`.
- **Hours:** `engagement.totals.weekMinutes` for this week; `weeks` on `GET /engagements/:id` for earlier
  weeks.
- **Money per engagement:** `engagement.totals` (`invoicedCents`, `paidCents`, `owedCents`).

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
