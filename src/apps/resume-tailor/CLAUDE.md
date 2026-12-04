# resume-tailor (Commons API app)

Private AI rewrite for the `resume-tailor` app: saved jobs that move through phases, each phase one tool-less `claude -p` run on Ve's Max login. Mounted at `/api/apps/resume-tailor/`. Contract: `docs/api-contract.md`, "App: resume-tailor". Design: `D:\projects\plans\2026-12-02-resume-tailor\private-ai-rewrite.md`.

- **Routes:** `GET /status`; jobs `GET/POST /jobs`, `GET/PATCH/DELETE /jobs/:id`, `POST /jobs/:id/{answers,rewrite-now,feedback,redo,done,archive,cancel,retry}`, `POST /jobs/:id/versions/:n/current`, `GET /jobs/:id/diff`; facts `GET/POST /facts`, `PATCH/DELETE /facts/:id`; AI privacy `GET /ai-privacy`, `PUT /ai-privacy/:provider` (`aiPrivacy.ts`: writes the runner's `policy\private-data.json`, never creates `policy\`). A present `Origin` must be the private origin (Pages refused).
- **Data:** `resume_tailor_jobs`, `_versions`, `_events` (states only), `_facts` (My context; never expire), `_runs` (metadata only). Archived jobs deleted after 90 days. Migrations: `APP_MIGRATIONS` in `store.ts`, append-only.
- **Runner hand-off (`runnerFiles.ts`):** `jobs.ts` is the only scheduler: one run at a time, FIFO by `enqueued_at`; writes `queue\<runId>.json` under `COMMONS_RESUME_AI_DIR` (default `D:\services\resume-ai`), starts task `\Commons\resume-ai-runner`, applies `out\<runId>.json`. The runner (`runner/`, PowerShell, runs as Ve) never opens commons.db. Shapes move together with `runner/lib.ps1`.
- **Rules:** never log or return text in logs; facts/answers are the only evidence besides the resume; post-check (`postcheck.ts`) on every version; structured sections (`structure.ts`: `lines`/`kinds` are derived, never trusted from client or model); `resume.header` never goes to the model; budget `hold` and the daily cap keep jobs `queued`, never error.
- **Imports:** this folder and `../../core` only.
- **Test:** `npm run check:app -- resume-tailor`; runner tests in `test/resume-runner.test.ts` (fake claude only, never a real `claude -p`); `npm run verify` before commit. Runner docs: `runner/README.md`.

Keep this file to 15 lines or fewer.
