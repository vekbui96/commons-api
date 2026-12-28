# todo (Commons API app)

Daily to-do list, private Commons only (front end: `src/apps/todo/` in `vekbui96/commons`). Mounted at `/api/apps/todo/`. Contract: `docs/api-contract.md`, "`todo`".

- **Routes:** `GET /day/:day?today=`, `PUT /day/:day/order`; `POST /items`, `PATCH/DELETE /items/:id`, `POST /items/:id/restore`; `GET/POST /repeats`, `PATCH/DELETE /repeats/:id`, `POST /repeats/:id/restore`, `PUT /repeats/:id/days/:day`. A present `Origin` must be the private origin.
- **No "today" on the server.** Days are the client's local dates, compared as strings. The server clock only stamps `*_at` and drives the purge.
- **History never changes.** A repeat's text and weekdays are rules by `from_day`; an edit adds a rule from `today`. An end day can't go back past yesterday, and a repeat that ended before yesterday is read-only.
- **GET has no side effects.** Rows deleted over 30 days ago are purged on start, on writes and by a 6 h timer.
- **Creates are idempotent** by the client's id (the stored row wins, deleted or not). Keep every other write repeatable.
- **Data:** commons.db (so it is in the local and offsite backups): `todo_items`, `todo_repeats`, `todo_repeat_rules`, `todo_repeat_done`. Migrations: `APP_MIGRATIONS` in `store.ts`, append-only (count in KV `schemaVersion`; health's `schemaVersion` is core's).
- **Privacy:** never log to-do text; ids, field names and counts only.
- **Imports:** this folder and `../../core` only.
- **Test:** `npm run check:app -- todo`; core security and the migration of an existing database in `test/todo.test.ts`; `npm run verify` before commit.
