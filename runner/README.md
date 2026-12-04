# AI runner

The generic AI runner (Phase 4, `D:\projects\plans\2026-12-02-server-architecture\phase4\ai-runner.md`,
approved 2026-12-02). Its first caller is the `resume-tailor` app (`src/apps/resume-tailor/`):
commons-api (LocalSystem) is the scheduler and owns all state in commons.db; this runner only turns
one run file into one result. The ops hub's scoring and research can use it too (types `hub.score`,
`hub.research`, shipped from `D:\hub\ai-types\`), but only once the hub's `via: runner` switch is set;
until then the hub calls Claude directly, as before. API contract: `docs/api-contract.md`,
"resume-tailor". Resume design: `D:\projects\plans\2026-12-02-resume-tailor\private-ai-rewrite.md`.

It is the one harness for every model family Ve uses for tool-less jobs: **claude** (Claude Code on the
Max login, on today), **codex** (the Codex CLI on Ve's ChatGPT plan, built and tested, **off**) and
**ollama** (a local model over HTTP, built and tested, **off**). Gemini and API-key providers come later,
behind the integration gateway. Callers never see the difference: the job contract is the same. Plan:
`D:\projects\plans\2026-12-04-multi-provider-ai\README.md`. Agentic work (the loops, the hub's Resolve
with Claude) is not the runner's and stays on Claude Code.

| File                 | What                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `run-job.ps1`        | a lane task's script: drain the lane's run files, one provider run per job (claude, codex or ollama adapter), write results |
| `lib.ps1`            | pure helpers (types, validation, input framing, claude arguments, outcomes, caps), tested                                   |
| `providers.ps1`      | the provider layer: `provider:model` specs, the `providers` block, provider caps, codex and ollama helpers, tested          |
| `LowRights.cs`       | the loop kit's LUA reduced-token launcher, kit 1.0.0, never edited here                                                     |
| `kit.lock.json`      | pins `LowRights.cs` (and the kit's `verify-kit.ps1`) by SHA-256; resync with the kit's `sync-kit.ps1`                       |
| `config.json`        | Ve's limits: resume cap, timeout, turns, budget, effort, models; global daily ceiling; `providers`                          |
| `types\<type>\`      | job types: `type.json`, `prompt.md`, `schema.json` (`resume.analyse`, `resume.rewrite`, `runner.ping`)                      |
| `install-runner.ps1` | install / `-SelfTest` / `-BinOnly` / `-Remove` (elevated, by Ve; never by an agent)                                         |

## Job types

A type is a folder `bin\types\<type>\` (`type.json`, `prompt.md`, `schema.json`). `bin\` is writable
only from an elevated shell, so a caller "registers" a type by shipping the files in its own repo;
they reach `bin\` only through `install-runner.ps1`, which validates every type first and refuses
the install on any problem. Nothing registers or changes a type at run time. `type.json`:

- `callers` (queue folders allowed to use it: `commons`, `hub`, `selftest`), `lane`
  (`interactive` | `background`), `priority` (`high` | `normal` | `low`);
- `models`: one entry per plan-budget verdict, `normal`, `no-opus`, `unknown` (stale or missing
  `plan-budget.json`), `hold`. An entry is a model, an ordered list of 1-4 models (the fallback list),
  or `null` to skip (`budget_skip`). A model is `provider:model` (`claude:sonnet`, `codex:<model>`,
  `ollama:qwen3.5:4b`) or a bare name, which means claude (a `claude-*` id or `@normal` / `@fallback`,
  config.json's models), so every older type is unchanged. **The verdict gates claude only**: `hold`
  may name only non-claude models (or `null`, which gives `budget_hold`, as before);
- `effort`, `maxTurns` (1-30), `timeoutMinutes` (up to 45), `maxBudgetUsd` (up to 2), `dailyCap`,
  `capGroup`: each falls back to config.json when absent (the resume types set none, so config.json,
  which commons-api also reads, stays their single source);
- `tools`: from a fixed menu, `WebSearch` and `WebFetch` only. **Bash, PowerShell, the file tools,
  Agent/Task, Skill and MCP can never be allowed by any type** (refused at install and at run).
  `sensitivity` `private` with tools is refused. **Only claude may run a type with tools**: a tool type
  naming a codex or ollama model is refused until there is a safe tool mapping for them;
- `input`: the declared fields (`name`, `maxChars`, `required`), in the order they go to the model;
  anything else in a run file is dropped. `requiredKeys` / `nonEmptyKeys` check the output.

The resume types also carry `inputCheck: "resume"` and `header: "resume"`: the v1 field checks and
the v1 input header, so their runs are byte-for-byte what they were.

## Run files, lanes and results

- commons-api's v1 file `queue\<runId>.json` (`version 1`, `phase analyse|rewrite`) maps to
  `resume.analyse` / `resume.rewrite`; its result stays `out\<runId>.json` with the v1 fields (plus
  `type` and `warnings`). commons-api did not change.
- v2 files: `queue\<caller>\<runId>.json` = `{ version: 2, runId, type, idempotencyKey?, input }`
  (temp file + rename); results in `out\<caller>\<runId>.json` (outcome, provider, model, turns, tokens,
  notional cost, output, warnings, and `sources` for a tool type). A key that already has an `ok`
  result is not run again (`warnings: ["duplicate_of:<runId>"]`). The hub writes them with
  `D:\hub\scripts\ai-client.ps1` (`Submit-AiJob`, `Wait-AiResult`, `Get-AiResult`).
- Two lanes, each its own on-demand task (as Ve, S4U, RunLevel Limited, no trigger, IgnoreNew):
  `\Commons\resume-ai-runner` = `-Lane interactive` (commons-api starts it; 30 min limit) and
  `\AI\runner-background` = `-Lane background` (the hub starts it; 2 h limit). A lane runs one job at a
  time, only its own types, highest priority first, then oldest; no preemption; then waits 20 s.
- Caps: per type or `capGroup` per local day (resume 10, from config.json), plus a global notional
  ceiling (`globalDailyUsd`, $15, over every provider); background types stop at `backgroundShare`
  (70%) of it; plus a daily run cap per provider (`providers.<p>.dailyRuns`, 0 = none). Over a cap the
  outcome is `daily_cap` (`warnings`: `type_cap`, `global_ceiling`, or `provider_cap` with
  `<p>_cap` for each capped provider). `state\daily.json` = `{ day, runs, groups, providers, costUsd }`,
  written under `state\daily.lock` by both lanes; `providers` counts attempts (a fallback counts on
  the provider it fell back to as well).

## Providers

config.json's `providers` block: `claude` (`enabled` true, no cap), `codex` and `ollama` (`enabled`
**false**). Install refuses an invalid block; at run time an invalid provider is treated as off.

| Provider | Adapter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Off until   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `claude` | today's `claude -p` path, flag for flag, under the reduced token (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | on          |
| `codex`  | `codex exec --json --sandbox read-only --skip-git-repo-check --cd <empty dir> --model <m> --output-schema <schema> -c approval_policy=never -c forced_login_method=chatgpt -c tools.web_search=false -c mcp_servers={} -c project_doc_max_bytes=0 -c model_reasoning_effort=<e> -` under the **same** reduced token, prompt + framed input on stdin; `exe` (the native `codex.exe`, not the npm `.cmd`) and `home` (CODEX_HOME) in config. Refused before starting if `<home>\auth.json` holds an API key (`runner_misconfigured`, `codex_api_key`), unavailable if not signed in. Any `command_execution`, `file_change`, `mcp_tool_call`, `web_search` or unknown item in the events refuses the run (`codex_tool:<kind>`). Tokens from `turn.completed`; no notional cost | plan step 2 |
| `ollama` | one `POST <baseUrl>/api/chat`: system = type prompt, user = framed input, `format` = the type's schema, `stream` false, no tools, no proxy, no redirects, type timeout. `baseUrl` has no default and must be loopback, LAN (10/8, 172.16/12, 192.168/16), tailnet (100.64/10, fd7a:115c:a1e0::/48) or a `*.ts.net` name. Tokens from `prompt_eval_count` / `eval_count`; cost 0                                                                                                                                                                                                                                                                                                                                                                                              | plan step 3 |

Every adapter returns the same shape (status, raw text or claude's parsed object, usage, model); the
runner then applies the shared object / `requiredKeys` / `nonEmptyKeys` checks. A provider that is
**unavailable** (`provider_unavailable`: codex not installed, not signed in or out of allowance; ollama
unreachable or model missing) hands the run to the next candidate under its own cap (`warnings`:
the reason, then `fallback:<from>><to>`); any other failure ends the run. Disabled providers are
skipped (`<p>_disabled`); when none is left the outcome is `provider_off`. New outcomes
(`provider_off`, `provider_unavailable`) only arise for types that name a non-claude model.

## How a run goes

1. The caller writes a run file and starts its lane's task.
2. The task claims the file by moving it into `work\<runId>\job.json`, checks it against its type,
   reads the plan budget (`D:\hub\state\plan-budget.json`), takes the type's candidates for the
   verdict (claude dropped on `hold`), drops disabled providers, checks the caps and reserves the run
   on the first candidate whose provider is under its cap. Steps 4-5 below are the claude adapter;
   codex and ollama are in "Providers".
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
   verdict, provider, model, outcome, timings, tokens, notional cost, tool call counts, 5-hour and
   weekly %). The v1 result file (`out\<runId>.json`) keeps exactly its v1 keys (no `provider`).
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
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -BinOnly -SelfTest  # same, then self-test both lanes; on failure bin\ goes back to bin.prev\
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -Remove    # tasks and folder gone; jobs stay queued (runner_not_installed)
```

If `-SelfTest` reports `claude_not_logged_in` under S4U although `claude` works for Ve
interactively, reinstall with `-LogonType Password`.

## Tests

`test/resume-runner.test.ts` (the v1 resume behaviour), `test/ai-runner.test.ts` (types, lanes,
priority, caps, the global ceiling, stale budget, tool allowlists, idempotency) and
`test/ai-providers.test.ts` (provider specs and fallback lists, the providers block, provider caps,
the codex and ollama adapters, and the v1 resume run pinned byte for byte) dot-source `lib.ps1` and
run `run-job.ps1 -Direct` against `test/fixtures/fake-claude.mjs`, `fake-codex.mjs` and the stub
Ollama server `fake-ollama.mjs` (no real claude, codex or Ollama, no reduced token). `-SelfTest`
covers the real claude and the reduced token on the box; codex and ollama get theirs when enabled.

## Known limit

Ve's own account can read and write the queue and results, so anything running as Ve (the
innovation loops included, reduced token or not) could too. commons.db is readable by Ve for the
hub's off-site backup for the same reason. The runner adds no power beyond Ve's own; moving
commons-api off LocalSystem (plan R8) is a separate change.
