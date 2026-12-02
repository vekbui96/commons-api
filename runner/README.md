# resume-tailor AI runner

The other half of the `resume-tailor` app (`src/apps/resume-tailor/`). commons-api (LocalSystem)
is the scheduler and owns all state in commons.db; this runner only turns one run file into one
result. Design: `D:\projects\plans\2026-12-02-resume-tailor\private-ai-rewrite.md`. API contract:
`docs/api-contract.md`, "resume-tailor".

| File                 | What                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `run-job.ps1`        | the task's script: drain `queue\`, one tool-less `claude -p` per run, write `out\`       |
| `lib.ps1`            | pure helpers (validation, input framing, claude arguments, outcome mapping), unit-tested |
| `LowRights.cs`       | the loop kit's reduced-token launcher (copied, not imported)                             |
| `config.json`        | Ve's limits: daily cap, timeout, turns, budget, effort, models; commons-api reads it too |
| `prompts\*.md`       | the fixed system prompts (`analyse`, `rewrite`)                                          |
| `schemas\*.json`     | the structured-output schemas (passed inline with `--json-schema`)                       |
| `install-runner.ps1` | install / `-SelfTest` / `-BinOnly` / `-Remove` (elevated, by Ve; never by an agent)      |

## How a run goes

1. commons-api writes `queue\<runId>.json` (temp + rename) and runs `schtasks /run /tn \Commons\resume-ai-runner`.
2. The task (as Ve, S4U, RunLevel Limited, no trigger, IgnoreNew, 30 min limit) claims the file by
   moving it into `work\<runId>\job.json`, validates it, then checks the plan budget
   (`D:\hub\state\plan-budget.json`: `hold` refuses, `normal` Opus 5.5, anything else Sonnet 5.5)
   and the daily cap (10 per local day).
3. It writes `work\<runId>\input.txt`: each field JSON-encoded between `<<<DATA name NONCE>>>` and
   `<<<END name NONCE>>>` with a random nonce, control characters stripped.
4. It removes `ANTHROPIC_*` and `CLAUDE*` variables (keeps `CLAUDE_CONFIG_DIR`) and starts claude
   under a reduced token (Administrators deny-only, Medium integrity; killed if not), in the empty
   work dir, with:
   `-p --model <m> --effort medium --max-turns 3 --max-budget-usd 1.00 --output-format stream-json --verbose --tools "" --disallowedTools <all built-ins> --safe-mode --setting-sources "" --strict-mcp-config --no-session-persistence --disable-slash-commands --permission-mode dontAsk --permission-prompts none --system-prompt-file <prompt> --json-schema <inline>`
   (flags checked against Claude Code 2.1.334; `--max-turns` and `--system-prompt-file` are hidden
   flags present in the binary).
5. It refuses the session (`runner_misconfigured`) unless `init.tools` ⊆ `[StructuredOutput]`, no
   MCP servers, and `apiKeySource` is `none` (the Max login). Time limit 3 min; a
   `queue\<runId>.cancel` marker kills it within 2 s.
6. It writes `out\<runId>.json` (outcome, model, turns, tokens, notional cost, the structured
   output), deletes the work dir, logs one metadata line to `logs\runner.log` and
   `state\usage.jsonl` (never text), then waits up to 20 s for the next run file before exiting.

## Folders (`D:\services\resume-ai`)

Created by `install-runner.ps1` with a protected ACL before anything goes in: SYSTEM full
(commons-api is LocalSystem), Ve modify, `-ServiceAccount` modify if it is not SYSTEM, nobody
else; Administrators own it (so an elevated shell can re-ACL it). `bin\` is read-only for SYSTEM,
Ve and the service account, writable only by Administrators (elevated).

`bin\` code and config · `queue\` run files and cancel markers · `out\` results · `work\` one dir
per run, deleted after · `state\` lock, `daily.json`, `usage.jsonl` · `logs\` `runner.log`.

## Install, test, remove (elevated PowerShell, as Ve)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1            # folders, ACLs, bin\, task (S4U)
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -SelfTest  # one fake-data run through the real task
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -BinOnly   # after changing prompts, schemas, config or scripts
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -Remove    # task and folder gone; jobs stay queued (runner_not_installed)
```

If `-SelfTest` reports `claude_not_logged_in` under S4U although `claude` works for Ve
interactively, reinstall with `-LogonType Password`.

## Tests

`test/resume-runner.test.ts` dot-sources `lib.ps1` and runs `run-job.ps1 -Direct` against
`test/fixtures/fake-claude.mjs` (no real claude, no reduced token). `-SelfTest` covers the real
claude and the reduced token on the box.

## Known limit

Ve's own account can read and write the queue and results, so anything running as Ve (the
innovation loops included, reduced token or not) could too. commons.db is readable by Ve for the
hub's off-site backup for the same reason. The runner adds no power beyond Ve's own; moving
commons-api off LocalSystem (plan R8) is a separate change.
