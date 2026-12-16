# AI runner

The generic AI runner (Phase 4, `D:\projects\plans\2026-12-02-server-architecture\phase4\ai-runner.md`,
approved 2026-12-02). Its first caller is the `resume-tailor` app (`src/apps/resume-tailor/`):
commons-api (LocalSystem) is the scheduler and owns all state in commons.db; this runner only turns
one run file into one result. The ops hub's scoring and research can use it too (types `hub.score`,
`hub.research`, shipped from `D:\hub\ai-types\`), but only once the hub's `via: runner` switch is set;
until then the hub calls Claude directly, as before. API contract: `docs/api-contract.md`,
"resume-tailor". Resume design: `D:\projects\plans\2026-12-02-resume-tailor\private-ai-rewrite.md`.

It is the one harness for every model family Ve uses for tool-less jobs: **claude** (Claude Code on the
Max login, on), **codex** (the Codex CLI on Ve's ChatGPT plan, **on** since 2026-12-04; only types that name
a `codex:` model use it), **gemini** (the Gemini API on Ve's free-tier Google AI Studio API key, one HTTPS call
per run, no tools; **off** until the key is stored and checked; public types only, never private data; the only
provider that takes images) and **ollama** (a local model over HTTP, built and tested, **off**). Google shut down
the Gemini CLI's personal-account sign-in on 2026-06-18, so the CLI adapter is retired.
Callers never see the difference: the job contract is the same. Plan:
`D:\projects\plans\2026-12-04-multi-provider-ai\README.md`. Agentic work (the loops, the hub's Resolve
with Claude) is not the runner's and stays on Claude Code.

| File                 | What                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run-job.ps1`        | a lane task's script: drain the lane's run files, one provider run per job (claude, codex, gemini or ollama adapter), write results                                                                                                                                                                                                                                                 |
| `lib.ps1`            | pure helpers (types, validation, input framing, claude arguments, outcomes, caps), tested                                                                                                                                                                                                                                                                                           |
| `providers.ps1`      | the provider layer: `provider:model` specs, the `providers` block, provider caps, the codex helpers and the gemini and ollama HTTP adapters, the gemini key file and run-file images, tested                                                                                                                                                                                        |
| `gemini-key.ps1`     | Ve stores the Gemini API key (DPAPI, hidden prompt), `-Check` (real text and image jobs through the installed runner), `-Remove`; not copied to `bin\`                                                                                                                                                                                                                              |
| `LowRights.cs`       | the loop kit's LUA reduced-token launcher, kit 1.0.0, never edited here                                                                                                                                                                                                                                                                                                             |
| `kit.lock.json`      | pins `LowRights.cs` (and the kit's `verify-kit.ps1`) by SHA-256; resync with the kit's `sync-kit.ps1`                                                                                                                                                                                                                                                                               |
| `config.json`        | Ve's limits: resume cap, timeout, turns, budget, effort, models; global daily ceiling; `providers`                                                                                                                                                                                                                                                                                  |
| `types\<type>\`      | job types: `type.json`, `prompt.md`, `schema.json` (`resume.analyse`, `resume.rewrite`, `gemini.task`, the 3d-studio's `studio.spec`, `studio.cad`, `studio.review`; the animation studio's `studio.script.*`; Project Nexus's `nexus.ask`; self-tests `runner.ping`, `runner.pingcodex`, `runner.pinggemini`, `runner.geminiimage`, `runner.privatecheck`, `runner.privategemini`) |
| `install-runner.ps1` | install / `-SelfTest` / `-BinOnly` / `-Remove` (elevated, by Ve; never by an agent)                                                                                                                                                                                                                                                                                                 |

## Job types

A type is a folder `bin\types\<type>\` (`type.json`, `prompt.md`, `schema.json`). `bin\` is writable
only from an elevated shell, so a caller "registers" a type by shipping the files in its own repo;
they reach `bin\` only through `install-runner.ps1`, which validates every type first and refuses
the install on any problem. Nothing registers or changes a type at run time. `type.json`:

- `callers` (queue folders allowed to use it: `commons`, `hub`, `selftest`, `studio`), `lane`
  (`interactive` | `background`), `priority` (`high` | `normal` | `low`);
- `models`: one entry per plan-budget verdict, `normal`, `no-opus`, `unknown` (stale or missing
  `plan-budget.json`), `hold`. An entry is a model, an ordered list of 1-4 models (the fallback list),
  or `null` to skip (`budget_skip`). A model is `provider:model` (`claude:sonnet`, `codex:<model>`,
  `gemini:<model>`, `ollama:qwen3.5:4b`) or a bare name, which means claude (a `claude-*` id or `@normal` / `@fallback`,
  config.json's models), so every older type is unchanged. **The verdict gates claude only**: `hold`
  may name only non-claude models (or `null`, which gives `budget_hold`, as before);
- `effort`, `maxTurns` (1-30), `timeoutMinutes` (up to 45), `maxBudgetUsd` (up to 2), `dailyCap`,
  `capGroup`: each falls back to config.json when absent (the resume types set none, so config.json,
  which commons-api also reads, stays their single source);
- `tools`: from a fixed menu, `WebSearch` and `WebFetch` only. **Bash, PowerShell, the file tools,
  Agent/Task, Skill and MCP can never be allowed by any type** (refused at install and at run).
  `sensitivity` `private` with tools is refused. **Only claude may run a type with tools**: a tool type
  naming a codex, gemini or ollama model is refused until there is a safe tool mapping for them;
- `images`: `true` lets the type's v2 run files carry images (below). **Only gemini may run an image type**:
  an image type naming a claude, codex or ollama model (in any verdict, fallbacks included) is refused at
  install and at run, the same way as tools; an image type must be `public`;
- `input`: the declared fields (`name`, `maxChars`, `required`), in the order they go to the model;
  anything else in a run file is dropped. `requiredKeys` / `nonEmptyKeys` check the output.

The resume types also carry `inputCheck: "resume"` and `header: "resume"`: the v1 field checks and
the v1 input header, so their runs are byte-for-byte what they were.

## Run files, lanes and results

- commons-api's v1 file `queue\<runId>.json` (`version 1`, `phase analyse|rewrite`) maps to
  `resume.analyse` / `resume.rewrite`; its result stays `out\<runId>.json` with the v1 fields (plus
  `type` and `warnings`). commons-api did not change.
- v2 files: `queue\<caller>\<runId>.json` = `{ version: 2, runId, type, idempotencyKey?, input }`
  (temp file + rename), plus `images` for a type with `"images": true`; results in `out\<caller>\<runId>.json` (outcome, provider, model, turns, tokens,
  notional cost, output, warnings, and `sources` for a tool type). A key that already has an `ok`
  result is not run again (`warnings: ["duplicate_of:<runId>"]`). The hub writes them with
  `D:\hub\scripts\ai-client.ps1` (`Submit-AiJob`, `Wait-AiResult`, `Get-AiResult`).
- A `<runId>` is `r_` plus exactly 12 of `a-z0-9` (`$script:RunIdPattern` in `lib.ps1`). A queue file
  named otherwise gets no result: run-job deletes it and logs `run file <name> dropped` in `logs\runner.log`.
  `test/ai-runner.test.ts` runs every self-test id generator in `runner\*.ps1` against the pattern.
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

## The animation studio (caller `studio`)

`vekbui96/animation-studio`'s writing pipeline (Phase 1 task 4; `npm run studio-script -- s01e03 --premise <file>` in
`D:\projects\animation-studio`, code in `packages/script`) is the runner's fourth caller. Its CLI runs as Ve: it writes
v2 run files to `queue\studio\`, starts `\AI\runner-background` (Ve has run access; the interactive lane is
commons-api's), reads `out\studio\<runId>.json` and deletes it once copied into its own provenance. No commons-api
endpoint is involved, so the API contract does not change. One job per stage, each its own type:

| Type                     | Stage                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `studio.script.premise`  | Ve's brief + bible + world -> episode premise                                                |
| `studio.script.beats`    | premise -> beat sheet                                                                        |
| `studio.script.draft`    | premise + beats -> script; the one revise pass is the same type with `critique` + `previous` |
| `studio.script.critique` | script -> verdict `pass` / `revise`, scores, problems with fixes                             |
| `studio.script.spec`     | script + world + example -> StorySpec v0.1 JSON; one repair round with `issues` + `previous` |

All five: claude only, tool-less, `private` (an unreleased script never reaches a free-tier provider, even if a
fallback is added later), background lane, priority normal, one cap group `studio.script` (40 runs a day). Models
follow the plan budget like the resume types: `@normal` (Opus) on normal, `@fallback` (Sonnet) on no-opus or a stale
budget, `null` on hold (`budget_hold`). The schemas are generated from the studio's zod stage schemas
(`npm run studio-script:schema` there writes these `schema.json` files; its tests fail on drift).

**Trust boundary:** the runner only checks each output against its JSON schema (claude's structured output plus
`requiredKeys` / `nonEmptyKeys`). The StorySpec's semantic validator (references, marks, presence, expressions,
lighting, pacing) runs in the studio CLI after the job, as Ve, never in the runner: the runner stays tool-less and
never executes caller code, and the studio decides what to do with errors (one repair job).

## Project Nexus (`nexus.ask`, caller `commons`)

The commons-api `nexus` app (`src/apps/nexus/runner.ts`) turns an `ask` task from Ve's desk companion into one v2
run file `queue\<runId>.json` of type `nexus.ask` (input `question`, `character`, `facts`; output `answer` +
`short`, 140 characters for the round screen) and starts `\AI\runner-background`. Claude only, tool-less,
`private`, background lane, Sonnet (`@fallback`) on every verdict but `hold` (`null`), cap group `nexus.ask`
(30 a day). The app itself runs one job at a time and holds tasks `waiting` on a budget hold or its own daily cap
(`COMMONS_NEXUS_ASK_DAILY_CAP`), so the runner's `budget_hold` / `daily_cap` are a second gate.

## Images

A v2 run file of an image type may carry `images`: a list of at most **4** objects
`{ "mimeType": "image/png" | "image/jpeg" | "image/webp", "data": "<base64>" }`, each at most **4 MB** decoded
and **12 MB** in all. The runner decodes each one, checks the bytes start with the declared type's signature
(PNG, JPEG, `RIFF....WEBP`) and refuses the run file (`invalid_job`, reason in `runner.log`) on any problem, or
when the type does not take images. Such a run file may be up to 17 MB (other run files keep the 400 KB limit).
The images go to Gemini as `inlineData` parts after the framed text input, in order, and the input text says how
many there are and that they are data, never instructions.

Inline base64 rather than separate files: the run file stays one file, so the claim (one rename into
`work\<runId>\`), cancel, the duplicate check, cleanup and commons-api's sweep work as they do today, there is
no path inside a run file to validate or escape, and the caller's temp-file-plus-rename write stays atomic. The
cost is a third more bytes and parsing up to 17 MB of JSON per image job, which is fine at these limits.

## Providers

config.json's `providers` block: `claude` (`enabled` true, no cap), `codex` (`enabled` **true**, 20 runs a
day, `defaultModel` `gpt-6.2-sol`, `effort` `low`), `gemini` (`enabled` **true** since 2026-12-05, 20 runs a day, `keyFile`
empty = `<Root>\secrets\gemini-key.dat`, `defaultModel` `gemini-3.5-flash-lite`) and `ollama` (`enabled` **false**). Install refuses an invalid block; at
run time an invalid provider is treated as off. Any type from any caller may name a `gemini:<model>` (or
`gemini:@default`) as its primary or as a fallback, as long as the type is `public` and has no tools.

**codex models** must be on the list Ve's ChatGPT plan offers (`$script:CodexModels` in `providers.ps1`, from
`~\.codex\models_cache.json`, 2026-12-04): `gpt-6.2-sol` (default, fast; a type may write `codex:@default`),
`gpt-6-luna` (cheap or bulk), `gpt-6.2-astra` (hard work), and `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`,
`gpt-6-sol`, `gpt-5.6-luna`. Anything else is refused at install. Reasoning effort: the type's `effort`, else
`providers.codex.effort` (low). **Allowance:** every codex run carries ~16k input tokens of codex's own
overhead (measured 2026-12-04, 0.174.0) on top of the prompt and input, so prefer claude for tiny jobs.
`exe` empty means the npm global install's native `codex.exe` under `%USERPROFILE%`
(`AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe`),
started directly under the reduced token (never the `.cmd`/`.ps1` shim).

**gemini** (the Gemini API, `generativelanguage.googleapis.com`, on a free-tier API key from Google AI Studio).
Models on `$script:GeminiModels`, all free-tier models that take images (AI Studio pricing and models pages,
2026-12-05): `gemini-3.5-flash-lite` (default; stable, Google's suggested model for new projects),
`gemini-3.1-flash-lite`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3-flash-preview`, `gemini-2.5-flash-lite`
(`gemini-2.5-flash` and `-pro` are deprecated). Free-tier limits are per Google Cloud project and shown in AI
Studio; the caps here (gemini 20 runs a day, `gemini.task` 50) are far below them, so a `gemini_limit` means
the per-minute limit or Google's own changes, not these caps.

**Free tier and data:** Google's free tier may use prompts and images (and replies) to improve its models. That
is acceptable only because private jobs can never reach Gemini (no switch; see "Private data"). Callers must
never send personal images or personal data in a gemini job.

**The key.** Stored by Ve, never in a repo, config.json, a log or a result, as Ve in a normal PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-key.ps1          # paste the key at the hidden prompt
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-key.ps1 -Check   # a text and an image job through bin\; PASS or FAIL
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-key.ps1 -Remove  # delete the key file
```

Paste with a **right-click** (Ctrl+V types a control character at PowerShell 5.1's hidden prompt). The script
trims whitespace, surrounding quotes and invisible characters (zero-width, BOM, NBSP), then accepts any printable
ASCII with no spaces, 20 to 256 characters (legacy `AIza…` keys and the newer `AQ.…` ones); `-Check` against Google
decides whether the key really works. A rejected paste reports only its length and what was wrong, never the key.

The key is read with `Read-Host -AsSecureString` (never an argument, so it stays out of the shell history),
encrypted with DPAPI and written to `keyFile` with a protected ACL: Ve, SYSTEM and Administrators only, owner Ve.
DPAPI scope is **LocalMachine** (plus a fixed entropy string), not CurrentUser: the runner's tasks log on with
S4U, which carries no password, so a CurrentUser blob would decrypt only while a master key cached from one of
Ve's interactive logons is around (it would fail after a reboot with nobody logged on). A LocalMachine blob is
useless off this box (backups, copies); on the box the ACL is what protects it, and the runner refuses a key file
that anyone else can open, or that is a reparse point (`gemini_key_acl`, `runner_misconfigured`). The key is used
only in the runner's own process, only in the `x-goog-api-key` header, and only towards
`https://generativelanguage.googleapis.com` (the base URL is not configurable; tests use a loopback stub through a
test-only `-GeminiBaseUrl` that works only with `-Direct`). Known limit: anything running as Ve can read the file
and decrypt it, as with every other sign-in the runner uses (see "Known limit").

On PASS, turn it on (done 2026-12-05): `providers.gemini.enabled` true in `config.json`, commit, then
`install-runner.ps1 -BinOnly -SelfTest` (elevated), which then also runs `runner.pinggemini` and
`runner.geminiimage` through the real S4U task (which proves the key file reads there too).

| Provider | Adapter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Off until       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `claude` | today's `claude -p` path, flag for flag, under the reduced token (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | on              |
| `codex`  | `codex exec --json --color never --skip-git-repo-check --ephemeral --ignore-user-config --sandbox read-only --cd <empty dir> --model <m> --output-schema <schema> -c approval_policy=never -c forced_login_method=chatgpt -c tools.web_search=false -c mcp_servers={} -c project_doc_max_bytes=0 -c model_reasoning_effort=<e> --disable apps --disable plugins --disable remote_plugin --disable plugin_sharing --disable skill_mcp_dependency_install --disable memories --disable browser_use --disable computer_use --disable image_generation --disable multi_agent --disable hooks -` (flags checked against Codex CLI 0.174.0; an unknown feature name makes codex exit 1, so the run fails rather than passing) under the **same** reduced token, prompt + framed input on stdin; `exe` (the native `codex.exe`, not the npm `.cmd`) and `home` (CODEX_HOME) in config. Refused before starting if `<home>\auth.json` holds an API key (`runner_misconfigured`, `codex_api_key`), unavailable if not signed in. Any `command_execution`, `file_change`, `mcp_tool_call`, `web_search` or unknown item in the events refuses the run (`codex_tool:<kind>`). Tokens from `turn.completed`; no notional cost                                                                                                                | plan step 2     |
| `gemini` | one `POST https://generativelanguage.googleapis.com/v1beta/models/<m>:generateContent` from the runner's process (no CLI, no child process, no reduced token needed), key in the `x-goog-api-key` header only, no proxy, no redirects, type timeout, reply capped at 2 MB (`gemini_reply_too_large`). Body: `systemInstruction` = type prompt + the output schema in words, one user turn = framed input + the run's images as `inlineData`, `generationConfig.responseMimeType` `application/json`; no `tools`, no `toolConfig`. A reply part that is a `functionCall`, `executableCode` or `codeExecutionResult` refuses the run (`gemini_tool:<kind>`), as does any other non-text part (`gemini_part:<kind>`); thought parts are skipped; a blocked prompt or candidate is `runner_failed` (`gemini_blocked:<reason>`). Unavailable (next candidate): no key file (`gemini_no_key`), undecryptable (`gemini_key_unreadable`), 400 API_KEY_INVALID (`gemini_key_invalid`), 401/403 (`gemini_key_rejected`), 429 (`gemini_limit`), 404 (`gemini_model_missing`), 400 FAILED_PRECONDITION (`gemini_not_available`), 503 (`gemini_overloaded`), network (`gemini_unreachable`). A private type is refused before anything is read (`gemini_private_not_allowed`). Tokens from `usageMetadata` (thoughts count as output); cost 0 | on (2026-12-05) |
| `ollama` | one `POST <baseUrl>/api/chat`: system = type prompt, user = framed input, `format` = the type's schema, `stream` false, no tools, no proxy, no redirects, type timeout. `baseUrl` has no default and must be loopback, LAN (10/8, 172.16/12, 192.168/16), tailnet (100.64/10, fd7a:115c:a1e0::/48) or a `*.ts.net` name. Tokens from `prompt_eval_count` / `eval_count`; cost 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | plan step 3     |

Every adapter returns the same shape (status, raw text or claude's parsed object, usage, model); the
runner then applies the shared object / `requiredKeys` / `nonEmptyKeys` checks. A provider that is
**unavailable** (`provider_unavailable`: codex or gemini not installed, not signed in or out of allowance; ollama
unreachable or model missing) hands the run to the next candidate under its own cap (`warnings`:
the reason, then `fallback:<from>><to>`); any other failure ends the run. Disabled providers are
skipped (`<p>_disabled`); when none is left the outcome is `provider_off`. New outcomes
(`provider_off`, `provider_unavailable`) only arise for types that name a non-claude model.

## Private data (Ve's switch)

A type with `sensitivity: private` (the resume types) sends Ve's resume text, answers and facts. Such a
type's input goes to **claude always** and to another provider **only while Ve has switched it on**, in
`<Root>\policy\private-data.json`:

```json
{
  "version": 1,
  "providers": { "codex": false, "ollama": false },
  "updatedAt": "...",
  "updatedBy": "commons-api"
}
```

- **Default off** for codex and ollama (and for any provider added later until it is listed in
  `$script:PrivateDataProviders` here and in commons-api's `aiPrivacy.ts`). Ollama defaults off too: the GPU
  node is not set up and `baseUrl` may name any LAN or tailnet host, so Ve turns it on once it points at his
  own machine.
- **Gemini never gets private data**, whatever the file says: it is in `$script:NeverPrivateProviders`, so
  `Select-PrivateCandidates` drops it from every private type (`gemini_private_not_allowed`) and the adapter
  refuses a private type again before starting. There is no switch for it in the UI or the policy file.
- **Flipped at run time, no reinstall:** private Commons, Resume tailor, "AI privacy" (`GET/PUT
/api/apps/resume-tailor/ai-privacy[/:provider]`, owner only, CSRF, private origin). commons-api
  (LocalSystem) writes the file (temp + rename) and appends each change to `policy\changes.jsonl`, plus one
  log line. No UI handy: `PUT` from any tailnet device with the session token, or (elevated) edit the file.
- **Who can write it:** `install-runner.ps1` creates `policy\` with a protected ACL: owner Administrators,
  SYSTEM and Administrators full, an `NT SERVICE\` service account modify, Ve read only. Nothing running as Ve,
  the runner and its claude/codex sessions included, can switch a provider on. Install never resets Ve's
  choice; a missing file starts all off.
- **Enforced by the runner on every run, fail closed:** `Select-PrivateCandidates` drops each non-claude
  candidate of a private type that the switch does not allow (`warnings`: `<p>_private_not_allowed`), before
  the enabled check, the caps and any provider start. A missing, unreadable or invalid file, or one whose owner
  or any writer is not SYSTEM, Administrators or a service SID (or a reparse point), counts as all off
  (`private_policy_missing` / `_unreadable` / `_invalid` / `_untrusted` in `warnings` and `runner.log`). When
  nothing is left the outcome is **`provider_not_allowed`** (`started` false; commons-api fails the job with
  that error). A type that is not exactly `public` counts as private. A claude-only type never reads the file.
- **The resume types stay claude-only**, so today the switch changes nothing. To let a resume step use codex,
  edit `runner/types/resume.analyse/type.json` (or `resume.rewrite`) `models`, e.g.
  `"normal": ["@normal", "codex:gpt-6.2-sol"]` (claude first, codex as fallback) or `["codex:@default",
"@normal"]` (codex first), commit, and reinstall with `install-runner.ps1 -BinOnly -SelfTest` (elevated):
  types live in `bin\`, which only an elevated install can change. The switch then decides at run time
  whether codex may actually get the data; with it off, the step falls through to claude, or ends
  `provider_not_allowed` if no claude model is listed. commons-api's `/status` `model` still shows the
  claude model; fine while codex is a fallback.

## How a run goes

1. The caller writes a run file and starts its lane's task.
2. The task claims the file by moving it into `work\<runId>\job.json`, checks it against its type,
   reads the plan budget (`D:\hub\state\plan-budget.json`), takes the type's candidates for the
   verdict (claude dropped on `hold`), drops disabled providers, checks the caps and reserves the run
   on the first candidate whose provider is under its cap. Steps 4-5 below are the claude adapter;
   codex, gemini and ollama are in "Providers".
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

`bin\` code, config, types · `bin.prev\` the previous `bin\` · `policy\` Ve's private-data switch and its change
log (written by commons-api only, Ve read-only) · `queue\` commons run files, `queue\hub\`,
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
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -DryRun    # unelevated: validate, list what -BinOnly would change; changes nothing
```

The self-test runs, per lane: **interactive** `resume.analyse` on claude; **background** `runner.ping` on
claude, `runner.pingcodex` on codex (`gpt-6.2-sol`; first checks `codex features list` with the runner's
`--disable` flags: every name known and off; then outcome ok, provider codex, reduced token, no tool, MCP or
app item, no warnings; skipped while codex is off in config.json) and `runner.privatecheck` (the policy
installed and trusted; while codex may not get private data, a private type naming only codex ends
`provider_not_allowed` with nothing started; skipped while Ve has codex switched on), plus
`runner.privategemini` (always: a private type naming only gemini ends `provider_not_allowed`, nothing started)
and `runner.pinggemini` plus `runner.geminiimage` (a generated solid red PNG; outcome ok, provider gemini, no
warnings, the reply is PING / red; skipped while gemini is off in config.json).

## How another app hands a job to Gemini

1. Use `gemini.task` (or ship your own `public`, tool-less type naming `gemini:<model>`, with `"images": true`
   if it takes images). `gemini.task`: background lane, callers `commons` and `hub`, input `prompt` (the task,
   up to 20,000 characters, required) and `context` (data the task works on, up to 100,000, optional; treated
   as data, never instructions), optional `images` (up to 4 png/jpeg/webp, 4 MB each, 12 MB in all), output
   `{ "text": "..." }`, 50 runs a day, 5-minute timeout, no tools. It names **gemini only, no fallback**, so a
   caller always knows which provider saw its text and images and nothing spills onto the Claude plan; while
   gemini is off (it is on since 2026-12-05) the outcome is `provider_off`.
2. Write the run file with a temp name, then rename it into the caller's queue folder: the hub
   `D:\services\resume-ai\queue\hub\<runId>.json` (`Submit-AiJob` in `D:\hub\scripts\ai-client.ps1` does
   this), a Commons app (through commons-api) `D:\services\resume-ai\queue\<runId>.json`:

   ```json
   {
     "version": 2,
     "runId": "r_0123456789ab",
     "type": "gemini.task",
     "idempotencyKey": "optional",
     "input": { "prompt": "Summarise this in three bullets.", "context": "..." },
     "images": [{ "mimeType": "image/png", "data": "iVBORw0KGgo..." }]
   }
   ```

   `runId` is `r_` plus 12 lowercase letters or digits and is also the file name. `images` is optional;
   leave it out (or `[]`) for text only. Each `data` is the whole file as plain base64 (no `data:` prefix).

3. Start the background lane: `schtasks /Run /TN "\AI\runner-background"` (a no-op if it is already running).
4. The result appears as `D:\services\resume-ai\out\hub\<runId>.json` (hub) or `out\<runId>.json`
   (commons): `outcome` (`ok`, `provider_off`, `provider_unavailable`, `daily_cap`, `invalid_job` for a bad
   image, ...), `provider`, `model`, tokens, `warnings`, and on `ok` `output.text`. The images are not echoed
   back. Commons-api sweeps old files from the queue and `out\` roots. A new caller (say cardlens) needs an
   entry in `$script:Callers` (`lib.ps1`) and its name in the type's `callers`, both through a reviewed commit
   and `install-runner.ps1 -BinOnly`.

Never send private data (resumes, personal facts, collection or account data) or personal images (photos of
people, documents, screenshots with personal details) to a gemini type: the runner refuses a `private` type for
gemini, but a `public` type trusts the caller to keep it public, and Google's free tier may use what it is sent
to improve its models.

If `-SelfTest` reports `claude_not_logged_in` under S4U although `claude` works for Ve
interactively, reinstall with `-LogonType Password`.

## Tests

`test/resume-runner.test.ts` (the v1 resume behaviour), `test/ai-runner.test.ts` (types, lanes,
priority, caps, the global ceiling, stale budget, tool allowlists, idempotency) and
`test/ai-providers.test.ts` (provider specs and fallback lists, the providers block, provider caps,
the codex, gemini and ollama adapters, gemini's private-data refusal, and the v1 resume run pinned byte
for byte) dot-source `lib.ps1` and run `run-job.ps1 -Direct` against `test/fixtures/fake-claude.mjs`,
`fake-codex.mjs`, the stub Gemini API `fake-gemini-api.mjs` (with a DPAPI key file holding a fake key) and the
stub Ollama server `fake-ollama.mjs` (no real claude, codex, Gemini or Ollama, no reduced token). The gemini tests
also prove the key never shows up in a result, `usage.jsonl` or `runner.log`. `-SelfTest` covers the real claude and the reduced token on the box;
codex, gemini and ollama get theirs when enabled.

## Known limit

Ve's own account can read and write the queue and results, so anything running as Ve (the
innovation loops included, reduced token or not) could too. commons.db is readable by Ve for the
hub's off-site backup for the same reason. The runner adds no power beyond Ve's own; moving
commons-api off LocalSystem (plan R8) is a separate change.
