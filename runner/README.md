# AI runner

The generic AI runner (Phase 4, `D:\projects\plans\2026-12-02-server-architecture\phase4\ai-runner.md`,
approved 2026-12-02). Its first caller is the `resume-tailor` app (`src/apps/resume-tailor/`):
commons-api (LocalSystem) is the scheduler and owns all state in commons.db; this runner only turns
one run file into one result. The ops hub's scoring and research can use it too (types `hub.score`,
`hub.research`, shipped from `D:\hub\ai-types\`), but only once the hub's `via: runner` switch is set;
until then the hub calls Claude directly, as before. API contract: `docs/api-contract.md`,
"resume-tailor". Resume design: `D:\projects\plans\2026-12-02-resume-tailor\private-ai-rewrite.md`.

| File                 | What                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| `run-job.ps1`        | a lane task's script: drain the lane's run files, one `claude -p` per run, write results               |
| `lib.ps1`            | pure helpers (types, validation, input framing, claude arguments, outcomes, caps), tested              |
| `LowRights.cs`       | the loop kit's LUA reduced-token launcher, kit 1.0.0, never edited here                                |
| `kit.lock.json`      | pins `LowRights.cs` (and the kit's `verify-kit.ps1`) by SHA-256; resync with the kit's `sync-kit.ps1`  |
| `config.json`        | Ve's limits: resume cap, timeout, turns, budget, effort, models; global daily ceiling                  |
| `types\<type>\`      | job types: `type.json`, `prompt.md`, `schema.json` (`resume.analyse`, `resume.rewrite`, `runner.ping`) |
| `install-runner.ps1` | install / `-SelfTest` / `-BinOnly` / `-Remove` (elevated, by Ve; never by an agent)                    |

## Job types

A type is a folder `bin\types\<type>\` (`type.json`, `prompt.md`, `schema.json`). `bin\` is writable
only from an elevated shell, so a caller "registers" a type by shipping the files in its own repo;
they reach `bin\` only through `install-runner.ps1`, which validates every type first and refuses
the install on any problem. Nothing registers or changes a type at run time. `type.json`:

- `callers` (queue folders allowed to use it: `commons`, `hub`, `selftest`), `lane`
  (`interactive` | `background`), `priority` (`high` | `normal` | `low`);
- `models`: one entry per plan-budget verdict, `normal`, `no-opus`, `unknown` (stale or missing
  `plan-budget.json`), `hold`: a model, `@normal` / `@fallback` (config.json's models), or `null` to
  skip (`budget_skip`; `hold` must be `null` and gives `budget_hold`);
- `effort`, `maxTurns` (1-30), `timeoutMinutes` (up to 45), `maxBudgetUsd` (up to 2), `dailyCap`,
  `capGroup`: each falls back to config.json when absent (the resume types set none, so config.json,
  which commons-api also reads, stays their single source);
- `tools`: from a fixed menu, `WebSearch` and `WebFetch` only. **Bash, PowerShell, the file tools,
  Agent/Task, Skill and MCP can never be allowed by any type** (refused at install and at run).
  `sensitivity` `private` with tools is refused;
- `input`: the declared fields (`name`, `maxChars`, `required`), in the order they go to the model;
  anything else in a run file is dropped. `requiredKeys` / `nonEmptyKeys` check the output.

The resume types also carry `inputCheck: "resume"` and `header: "resume"`: the v1 field checks and
the v1 input header, so their runs are byte-for-byte what they were.

## Run files, lanes and results

- commons-api's v1 file `queue\<runId>.json` (`version 1`, `phase analyse|rewrite`) maps to
  `resume.analyse` / `resume.rewrite`; its result stays `out\<runId>.json` with the v1 fields (plus
  `type` and `warnings`). commons-api did not change.
- v2 files: `queue\<caller>\<runId>.json` = `{ version: 2, runId, type, idempotencyKey?, input }`
  (temp file + rename); results in `out\<caller>\<runId>.json` (outcome, model, turns, tokens,
  notional cost, output, warnings, and `sources` for a tool type). A key that already has an `ok`
  result is not run again (`warnings: ["duplicate_of:<runId>"]`). The hub writes them with
  `D:\hub\scripts\ai-client.ps1` (`Submit-AiJob`, `Wait-AiResult`, `Get-AiResult`).
- Two lanes, each its own on-demand task (as Ve, S4U, RunLevel Limited, no trigger, IgnoreNew):
  `\Commons\resume-ai-runner` = `-Lane interactive` (commons-api starts it; 30 min limit) and
  `\AI\runner-background` = `-Lane background` (the hub starts it; 2 h limit). A lane runs one job at a
  time, only its own types, highest priority first, then oldest; no preemption; then waits 20 s.
- Caps: per type or `capGroup` per local day (resume 10, from config.json), plus a global notional
  ceiling (`globalDailyUsd`, $15); background types stop at `backgroundShare` (70%) of it. Over a cap
  the outcome is `daily_cap` (`warnings`: `type_cap` or `global_ceiling`). `state\daily.json` =
  `{ day, runs, groups, costUsd }`, written under `state\daily.lock` by both lanes.

## How a run goes

1. The caller writes a run file and starts its lane's task.
2. The task claims the file by moving it into `work\<runId>\job.json`, checks it against its type,
   reads the plan budget (`D:\hub\state\plan-budget.json`) and picks the type's model for the
   verdict, checks the caps and reserves the run.
3. It writes `work\<runId>\input.txt`: each declared field JSON-encoded between
   `<<<DATA name NONCE>>>` and `<<<END name NONCE>>>` with a random nonce, control characters stripped.
4. It removes `ANTHROPIC_*` and `CLAUDE*` variables (keeps `CLAUDE_CONFIG_DIR`) and starts claude
   under a reduced token, in the empty work dir. The launcher is the loop kit's `LowRights.cs`, loaded
   only when it matches `kit.lock.json` (else every run is `runner_misconfigured` and claude never
   starts): CreateRestrictedToken(LUA) + Medium integrity, child created suspended and resumed only
   when its own token reads `elevated=0`, Administrators deny-only, Medium, standard privileges;
   `run-job.ps1` re-checks the same on the logged token state. Command line:
   `-p --model <m> --effort <e> --max-turns <n> --max-budget-usd <usd> --output-format stream-json --verbose --tools "" --disallowedTools <all built-ins> --safe-mode --setting-sources "" --strict-mcp-config --no-session-persistence --disable-slash-commands --permission-mode dontAsk --permission-prompts none --system-prompt-file <type prompt> --json-schema <inline>`
   (a tool type: `--tools WebSearch,WebFetch --allowedTools WebSearch,WebFetch` and every other
   built-in disallowed). Flags checked against Claude Code 2.1.334.
5. It refuses the session (`runner_misconfigured`) unless `init.tools` is exactly the type's tools
   plus `StructuredOutput` (a subset of `[StructuredOutput]` for a tool-less type), no MCP servers, and
   `apiKeySource` is `none` (the Max login). A `queue\[<caller>\]<runId>.cancel` marker kills it within 2 s.
6. It writes the result, deletes the work dir, keeps only the transcript's `rate_limit_event` lines
   in `state\ratelimit\<runId>.jsonl` (no text; the hub's `budget.ps1` reads them), logs one metadata
   line to `logs\runner.log` and `state\usage.jsonl` (never text: type, caller, lane, priority,
   verdict, model, outcome, timings, tokens, notional cost, tool call counts, 5-hour and weekly %).
   The post-check stays with the caller (commons-api's `postcheck.ts`, the hub's score and brief checks).

## Folders (`D:\services\resume-ai`)

Created by `install-runner.ps1` with a protected ACL before anything goes in: SYSTEM full
(commons-api is LocalSystem), Ve modify, `-ServiceAccount` modify if it is not SYSTEM, nobody
else; Administrators own it (so an elevated shell can re-ACL it). `bin\` and `bin.prev\` are
read-only for SYSTEM, Ve and the service account, writable only by Administrators (elevated).

`bin\` code, config, types · `bin.prev\` the previous `bin\` · `queue\` commons run files, `queue\hub\`,
`queue\selftest\` · `out\` (same layout) results · `work\` one dir per run, deleted after ·
`state\` locks, `daily.json`, `usage.jsonl`, `ratelimit\` · `logs\` `runner.log`.

## Install, test, remove (elevated PowerShell, as Ve)

The Phase 4 step 1 upgrade is one command with backup, verify and rollback:
`D:\projects\plans\2026-12-02-server-architecture\phase4\install-ai-runner.ps1 -Apply`. By hand:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1            # folders, ACLs, bin\ + types, both tasks (S4U)
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -SelfTest  # one fake-data run per lane through the real tasks
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -BinOnly   # after changing types, config or scripts (here or in D:\hub\ai-types)
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -Remove    # tasks and folder gone; jobs stay queued (runner_not_installed)
```

If `-SelfTest` reports `claude_not_logged_in` under S4U although `claude` works for Ve
interactively, reinstall with `-LogonType Password`.

## Tests

`test/resume-runner.test.ts` (the v1 resume behaviour) and `test/ai-runner.test.ts` (types, lanes,
priority, caps, the global ceiling, stale budget, tool allowlists, idempotency) dot-source `lib.ps1`
and run `run-job.ps1 -Direct` against `test/fixtures/fake-claude.mjs` (no real claude, no reduced
token). `-SelfTest` covers the real claude and the reduced token on the box.

## Known limit

Ve's own account can read and write the queue and results, so anything running as Ve (the
innovation loops included, reduced token or not) could too. commons.db is readable by Ve for the
hub's off-site backup for the same reason. The runner adds no power beyond Ve's own; moving
commons-api off LocalSystem (plan R8) is a separate change.
