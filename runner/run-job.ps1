<#
.SYNOPSIS
  The generic AI runner (first caller: resume-tailor). One lane per scheduled task, both as Ve (S4U,
  RunLevel Limited, no trigger, IgnoreNew):
    interactive  \Commons\resume-ai-runner   (commons-api starts it; resume types)
    background   \AI\runner-background        (the hub starts it; hub types, the self-test type)
  Drains the lane's run files from <Root>\queue (commons: queue\*.json; other callers:
  queue\<caller>\*.json), highest priority first, then oldest. For each: claims it, checks the type,
  the plan budget, the type's daily cap and the global notional ceiling, picks the first enabled
  provider candidate for the verdict (claude, codex, gemini or ollama; providers.ps1) under its own daily cap,
  and runs it ONCE through that provider's adapter: claude -p (or codex exec) under a reduced token on
  Ve's own login, or an ollama /api/chat call, always with the type's fixed prompt, schema and tool
  allowlist. A provider that is unavailable (not installed, not signed in, unreachable, out of
  allowance) hands over to the next candidate. Writes out\[<caller>\]<runId>.json and deletes the
  run's work dir. Then waits up to GraceSeconds for the next run file before exiting. Never opens
  commons.db. Logs carry metadata only.

  Design: D:\projects\plans\2026-12-02-server-architecture\phase4\ai-runner.md

.PARAMETER Lane
  interactive (default) or background. Each lane runs one job at a time and only its own types.
.PARAMETER Direct
  Tests only: start claude with this process's token instead of the reduced one.
.PARAMETER ClaudePrefix
  Tests only: arguments put before claude's own (e.g. a fake claude script run by node.exe).
.PARAMETER CodexExe
  Tests only: the codex executable (default: config.json providers.codex.exe).
.PARAMETER CodexPrefix
  Tests only: arguments put before codex's own (e.g. a fake codex script run by node.exe).
.PARAMETER GeminiExe
  Tests only: the executable gemini runs under (default: providers.gemini.exe, else %ProgramFiles%\nodejs\node.exe).
.PARAMETER GeminiPrefix
  Tests only: arguments put before gemini's own instead of the gemini.js path (e.g. a fake gemini script).
.PARAMETER ConfigPath
  Tests only: another config.json (default: the one next to this script).
.PARAMETER TypesPath
  Tests only: another types folder (default: types\ next to this script).
#>
param(
    [string]$Root = 'D:\services\resume-ai',
    [string]$ClaudeExe = (Join-Path $env:USERPROFILE '.local\bin\claude.exe'),
    [string[]]$ClaudePrefix = @(),
    [string]$CodexExe = '',
    [string[]]$CodexPrefix = @(),
    [string]$GeminiExe = '',
    [string[]]$GeminiPrefix = @(),
    [switch]$Direct,
    [ValidateSet('interactive', 'background')][string]$Lane = 'interactive',
    [int]$GraceSeconds = -1,
    [int]$MaxMinutes = 25,
    [string]$ConfigPath = '',
    [string]$TypesPath = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$Bin = $PSScriptRoot
if (-not $ConfigPath) { $ConfigPath = Join-Path $Bin 'config.json' }
if (-not $TypesPath) { $TypesPath = Join-Path $Bin 'types' }
$Config = [IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json
if ($GraceSeconds -lt 0) { $GraceSeconds = [int]$Config.graceSeconds }
$Ceiling = 15.0; if ($null -ne $Config.globalDailyUsd) { $Ceiling = [double]$Config.globalDailyUsd }
$BgShare = 0.7; if ($null -ne $Config.backgroundShare) { $BgShare = [double]$Config.backgroundShare }
$Dirs = @{}
foreach ($d in 'queue', 'out', 'work', 'state', 'logs') {
    $Dirs[$d] = Join-Path $Root $d
    if (-not (Test-Path -LiteralPath $Dirs[$d])) { New-Item -ItemType Directory -Path $Dirs[$d] -Force | Out-Null }
}
$Dirs.ratelimit = Join-Path $Dirs.state 'ratelimit'
# Read only, never created here: install-runner.ps1 makes it (protected ACL), commons-api writes it.
$Dirs.policy = Join-Path $Root 'policy'
foreach ($c in $script:Callers.Values) {
    if (-not $c.Dir) { continue }
    foreach ($base in $Dirs.queue, $Dirs.out) {
        $p = Join-Path $base $c.Dir
        if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null }
    }
}
if (-not (Test-Path -LiteralPath $Dirs.ratelimit)) { New-Item -ItemType Directory -Path $Dirs.ratelimit -Force | Out-Null }
$LogFile = Join-Path $Dirs.logs 'runner.log'
$utf8 = New-Object Text.UTF8Encoding $false

function Write-Log {
    param([string]$Msg)
    $line = "$((Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')) [$Lane] $Msg"
    try { [IO.File]::AppendAllText($LogFile, $line + "`r`n", $utf8) } catch { }
}

# One runner per lane (the task's IgnoreNew also ensures it; this covers manual starts). The
# interactive lane keeps v1's lock name, so an old runner still draining blocks a new one.
$lockName = $(if ($Lane -eq 'interactive') { 'runner.lock' } else { "runner-$Lane.lock" })
$lockPath = Join-Path $Dirs.state $lockName
try { $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') } catch { exit 0 }

try {
    foreach ($n in (Get-ScrubbedEnvNames @(Get-ChildItem env: | ForEach-Object { $_.Name }))) { Remove-Item -LiteralPath "env:$n" }

    # Leftovers from a crash: this lane's work dirs are unknown, so only dirs older than an hour (longer
    # than any type's time limit); results nobody collected within a day; rate-limit lines past the
    # hub's 8-day look-back.
    $old = (Get-Date).AddHours(-1)
    Get-ChildItem -LiteralPath $Dirs.work -Directory -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt $old } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
    Get-ChildItem -LiteralPath $Dirs.out -File -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    Get-ChildItem -LiteralPath $Dirs.ratelimit -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-9) } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }

    $loaded = Get-AiTypes $TypesPath
    $Types = $loaded.Types
    foreach ($pr in $loaded.Problems) { Write-Log "type refused: $pr" }

    # The launcher is the loop kit's LowRights.cs, pinned by hash in kit.lock.json: refuse to load anything else.
    $launcherProblem = ''
    if (-not $Direct) {
        $launcherProblem = Test-KitPin $Bin
        if (-not $launcherProblem -and -not ('InnovationLoopLowRights' -as [type])) {
            try { Add-Type -Path (Join-Path $Bin 'LowRights.cs') } catch { $launcherProblem = "LowRights.cs did not load: $($_.Exception.Message)" }
        }
        if ($launcherProblem) { Write-Log "launcher refused: $launcherProblem" }
    }

    foreach ($pr in @(Test-ProviderConfig $Config)) { Write-Log "provider config refused (provider treated as off): $pr" }

    # Starts one provider process (claude or codex) under the reduced token, or directly with -Direct.
    function Start-Reduced {
        param([string]$Exe, [string[]]$Prefix, [string[]]$ArgList, [string]$WorkDir, [string]$StdIn, [string]$StdOut, [string]$StdErr, [string]$CancelPath, [int]$TimeoutSec)
        $argString = Join-CmdArgs (@($Prefix) + @($ArgList))
        $r = @{ TimedOut = $false; Cancelled = $false; ExitCode = $null; Token = '' }
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        if ($Direct) {
            $psi = New-Object Diagnostics.ProcessStartInfo
            $psi.FileName = $Exe; $psi.Arguments = $argString; $psi.WorkingDirectory = $WorkDir
            $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
            $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
            $psi.StandardOutputEncoding = $utf8; $psi.StandardErrorEncoding = $utf8
            $p = [Diagnostics.Process]::Start($psi)
            $outTask = $p.StandardOutput.ReadToEndAsync(); $errTask = $p.StandardError.ReadToEndAsync()
            $p.StandardInput.Write([IO.File]::ReadAllText($StdIn, $utf8)); $p.StandardInput.Close()
            $r.Token = 'direct (test mode)'
            while (-not $p.WaitForExit(2000)) {
                if (Test-Path -LiteralPath $CancelPath) { $r.Cancelled = $true }
                elseif ((Get-Date) -gt $deadline) { $r.TimedOut = $true }
                if ($r.Cancelled -or $r.TimedOut) { & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null; $p.WaitForExit(5000) | Out-Null; break }
            }
            [IO.File]::WriteAllText($StdOut, $outTask.Result, $utf8); [IO.File]::WriteAllText($StdErr, $errTask.Result, $utf8)
            if (-not ($r.Cancelled -or $r.TimedOut)) { $r.ExitCode = $p.ExitCode }
            return $r
        }
        if ($launcherProblem) { throw "TOKEN_NOT_REDUCED launcher refused: $launcherProblem" }
        $cmdLine = (ConvertTo-CmdArg $Exe) + ' ' + $argString
        # Start creates the child SUSPENDED and resumes it only if its own token passes the kit's check.
        try { $s = [InnovationLoopLowRights]::Start($Exe, $cmdLine, $WorkDir, $StdIn, $StdOut, $StdErr) -split '\|', 3 }
        catch { throw "TOKEN_NOT_REDUCED $($_.Exception.Message)" }
        $childPid = [int]$s[0]; $h = [long]$s[1]
        try {
            try { $r.Token = [InnovationLoopLowRights]::Inspect($childPid) } catch { $r.Token = "unreadable: $($_.Exception.Message)" }
            if (-not (Test-TokenReduced $r.Token)) {
                & taskkill.exe /PID $childPid /T /F 2>&1 | Out-Null
                throw "TOKEN_NOT_REDUCED $($r.Token)"
            }
            while ($true) {
                $code = [InnovationLoopLowRights]::Wait($h, 2000)
                if ($code -ne -1) { $r.ExitCode = [int]$code; break }
                if (Test-Path -LiteralPath $CancelPath) { $r.Cancelled = $true }
                elseif ((Get-Date) -gt $deadline) { $r.TimedOut = $true }
                if ($r.Cancelled -or $r.TimedOut) { & taskkill.exe /PID $childPid /T /F 2>&1 | Out-Null; break }
            }
        } finally { [InnovationLoopLowRights]::CloseProcess($h) }
        return $r
    }

    # An earlier ok result for the same caller, type and idempotency key (results are kept a day).
    function Find-Duplicate {
        param([string]$OutDir, [string]$TypeName, [string]$Key, [string]$RunId)
        foreach ($f in @(Get-ChildItem -LiteralPath $OutDir -Filter 'r_*.json' -File -ErrorAction SilentlyContinue)) {
            if ($f.BaseName -eq $RunId) { continue }
            try { $o = [IO.File]::ReadAllText($f.FullName, $utf8) | ConvertFrom-Json } catch { continue }
            if ("$($o.idempotencyKey)" -eq $Key -and "$($o.type)" -eq $TypeName -and "$($o.outcome)" -eq 'ok') { return $o }
        }
        return $null
    }

    # The claude adapter: today's claude -p path, flag for flag.
    function Invoke-ClaudeAdapter {
        param($Cand, $Type, $Limits, [string]$Work, [string]$InputPath, [string]$CancelPath)
        $a = New-AdapterResult 'claude' $Cand.Model
        $tools = @($Type.toolList)
        $claudeArgs = Get-ClaudeArgs -Config $Limits -Model $Cand.Model -PromptFile $Type.promptPath -SchemaJson (Get-CompactSchema $Type.schemaPath) -Tools $tools
        $outPath = Join-Path $Work 'stdout.jsonl'; $errPath = Join-Path $Work 'stderr.txt'
        $p = Start-Reduced -Exe $ClaudeExe -Prefix $ClaudePrefix -ArgList $claudeArgs -WorkDir $Work -StdIn $InputPath -StdOut $outPath -StdErr $errPath `
            -CancelPath $CancelPath -TimeoutSec ([int]([double]$Limits.timeoutMinutes * 60))
        $a.TokenState = $p.Token
        $lines = @(); if (Test-Path -LiteralPath $outPath) { $lines = [IO.File]::ReadAllLines($outPath, $utf8) }
        $errText = ''; if (Test-Path -LiteralPath $errPath) { $errText = [IO.File]::ReadAllText($errPath, $utf8) }
        $stream = Read-ClaudeStream $lines
        $s = Get-ClaudeStatus -Stream $stream -TimedOut $p.TimedOut -Cancelled $p.Cancelled -ErrText $errText -Tools $tools
        $a.Status = $s.Outcome; $a.Object = $s.Output
        if ($stream.Result) {
            $a.Turns = [int]$stream.Result.num_turns; $a.Usage = Get-Usage $stream.Result
            if ($stream.Result.usage) { $a.CacheRead = [int]$stream.Result.usage.cache_read_input_tokens; $a.CacheWrite = [int]$stream.Result.usage.cache_creation_input_tokens }
        }
        if ($stream.Init -and $stream.Init.model) { $a.Model = "$($stream.Init.model)" }
        $a.ToolCounts = Get-ToolCounts $stream
        $a.FiveHour = $stream.FiveHourUtil; $a.SevenDay = $stream.SevenDayUtil
        if ($tools.Count -gt 0) { $a.Sources = Get-RunSources $stream }
        $a.RateLimitLines = @($stream.RateLimitLines)
        if ($s.Outcome -eq 'runner_misconfigured') { $a.Log = "misconfigured: $((Get-InitProblems -Init $stream.Init -Tools $tools) -join ', ')" }
        if ($s.Outcome -eq 'runner_failed' -and -not $stream.Result) { $a.Log = "claude exit $($p.ExitCode), no result event (stderr $($errText.Length) chars, not logged)" }
        return $a
    }

    # The codex adapter: codex exec on Ve's ChatGPT sign-in, under the same reduced token, in an empty
    # per-run dir, read-only sandbox, approvals never, no web search, no MCP, no user config, no session
    # files, JSON events parsed. Tool-less types only. On since plan step 2 (2026-12-04).
    function Invoke-CodexAdapter {
        param($Cand, $Type, $Limits, [string]$Work, [string]$InputPath, [string]$CancelPath)
        $a = New-AdapterResult 'codex' $Cand.Model
        $set = Get-ProviderSettings $Config 'codex'
        $exe = $(if ($CodexExe) { $CodexExe } else { Get-CodexExe $set })
        if (-not $exe -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { $a.Status = 'provider_unavailable'; $a.Warnings = @('codex_not_installed'); return $a }
        $codexHome = $(if ("$($set.home)") { "$($set.home)" } else { Join-Path $env:USERPROFILE '.codex' })
        $authText = $null
        try { $authText = [IO.File]::ReadAllText((Join-Path $codexHome 'auth.json')) } catch { }
        $auth = Test-CodexAuth $authText
        $authText = $null
        if ($auth -eq 'api_key') { $a.Status = 'runner_misconfigured'; $a.Warnings = @('codex_api_key'); $a.Log = 'misconfigured: codex is set up with an API key, not the ChatGPT sign-in'; return $a }
        if ($auth -ne 'ok') { $a.Status = 'provider_unavailable'; $a.Warnings = @('codex_not_logged_in'); return $a }
        $cwd = Join-Path $Work 'codex'
        New-Item -ItemType Directory -Path $cwd -Force | Out-Null
        $schemaPath = Join-Path $Work 'schema.json'
        [IO.File]::WriteAllText($schemaPath, (Get-CompactSchema $Type.schemaPath), $utf8)
        $promptPath = Join-Path $Work 'codex-input.txt'
        [IO.File]::WriteAllText($promptPath, (New-CodexPrompt -SystemPrompt ([IO.File]::ReadAllText($Type.promptPath, $utf8)) -InputText ([IO.File]::ReadAllText($InputPath, $utf8))), $utf8)
        # Reasoning effort: the type's own effort when it sets one, else providers.codex.effort (low).
        $effort = $(if (Test-HasProp $Type 'effort') { "$($Type.effort)" } else { "$($set.effort)" })
        $codexArgs = Get-CodexArgs -Model $Cand.Model -Effort $effort -WorkDir $cwd -SchemaPath $schemaPath -Tools @($Type.toolList)
        $outPath = Join-Path $Work 'codex-stdout.jsonl'; $errPath = Join-Path $Work 'codex-stderr.txt'
        $hadHome = Test-Path env:CODEX_HOME; $oldHome = $env:CODEX_HOME
        $env:CODEX_HOME = $codexHome
        try {
            $p = Start-Reduced -Exe $exe -Prefix $CodexPrefix -ArgList $codexArgs -WorkDir $cwd -StdIn $promptPath -StdOut $outPath -StdErr $errPath `
                -CancelPath $CancelPath -TimeoutSec ([int]([double]$Limits.timeoutMinutes * 60))
        } finally { if ($hadHome) { $env:CODEX_HOME = $oldHome } else { Remove-Item env:CODEX_HOME -ErrorAction SilentlyContinue } }
        $a.TokenState = $p.Token
        $lines = @(); if (Test-Path -LiteralPath $outPath) { $lines = [IO.File]::ReadAllLines($outPath, $utf8) }
        $errText = ''; if (Test-Path -LiteralPath $errPath) { $errText = [IO.File]::ReadAllText($errPath, $utf8) }
        $stream = Read-CodexStream $lines
        $s = Get-CodexStatus -Stream $stream -TimedOut $p.TimedOut -Cancelled $p.Cancelled -ErrText $errText
        $a.Status = $s.Status; $a.Text = $s.Text; $a.Warnings = @($s.Warnings)
        $a.Turns = [int]$stream.Completed
        $a.Usage = @{ inputTokens = [int]$stream.Usage.inputTokens; outputTokens = [int]$stream.Usage.outputTokens; costUsdNotional = 0 }
        $a.CacheRead = [int]$stream.Usage.cachedInputTokens
        if ($s.Status -eq 'runner_misconfigured') { $a.Log = "misconfigured: codex used $(@($stream.ToolItems) -join ', ')" }
        if ($s.Status -eq 'runner_failed') { $a.Log = "codex exit $($p.ExitCode), no usable turn (stderr $($errText.Length) chars, not logged)" }
        return $a
    }

    # The gemini adapter: the Gemini CLI on Ve's Google sign-in (Login with Google), node.exe gemini.js
    # under the same reduced token, headless (-p, -o json), in an empty per-run dir with a fresh per-run
    # GEMINI_CLI_HOME (the runner's settings + a copy of the sign-in), every tool denied by the admin-tier
    # policy in bin\, no extensions, no MCP, no telemetry. Tool-less, public types only. Off by default.
    function Invoke-GeminiAdapter {
        param($Cand, $Type, $Limits, [string]$Work, [string]$InputPath, [string]$CancelPath)
        $a = New-AdapterResult 'gemini' $Cand.Model
        $set = Get-ProviderSettings $Config 'gemini'
        # Never private data (the policy layer already dropped it; this is the second lock).
        if (Test-PrivateType $Type) { $a.Status = 'provider_not_allowed'; $a.Warnings = @('gemini_private_not_allowed'); return $a }
        $exe = $(if ($GeminiExe) { $GeminiExe } else { Get-GeminiExe $set })
        [string[]]$prefix = @(Get-GeminiScript $set)
        if ($GeminiPrefix.Count -gt 0) { [string[]]$prefix = @($GeminiPrefix) }
        if (-not $exe -or -not (Test-Path -LiteralPath $exe -PathType Leaf) -or -not $prefix[0] -or -not (Test-Path -LiteralPath $prefix[0] -PathType Leaf)) {
            $a.Status = 'provider_unavailable'; $a.Warnings = @('gemini_not_installed'); return $a
        }
        $policy = Join-Path $Bin $script:GeminiPolicyFile
        if (-not (Test-Path -LiteralPath $policy -PathType Leaf)) { $a.Status = 'runner_misconfigured'; $a.Warnings = @('gemini_policy'); $a.Log = "misconfigured: $($script:GeminiPolicyFile) missing from bin"; return $a }
        $signIn = Get-GeminiHome $set
        $credsText = $null
        try { $credsText = [IO.File]::ReadAllText((Join-Path $signIn '.gemini\oauth_creds.json')) } catch { }
        $auth = Test-GeminiAuth $credsText
        $credsText = $null
        if ($auth -eq 'not_oauth') { $a.Status = 'runner_misconfigured'; $a.Warnings = @('gemini_not_oauth'); $a.Log = 'misconfigured: the gemini home holds service-account or ADC credentials, not Login with Google'; return $a }
        if ($auth -ne 'ok') { $a.Status = 'provider_unavailable'; $a.Warnings = @('gemini_not_logged_in'); return $a }
        $cwd = Join-Path $Work 'gemini'
        $runHome = Join-Path $Work 'gemini-home'
        New-Item -ItemType Directory -Path $cwd -Force | Out-Null
        New-Item -ItemType Directory -Path (Join-Path $runHome '.gemini') -Force | Out-Null
        # A .env anywhere the CLI looks could switch it to an API key: refuse instead.
        foreach ($f in @(Get-GeminiEnvFileCandidates $cwd) + @("$signIn\.env", "$signIn\.gemini\.env")) {
            if (Test-Path -LiteralPath $f) { $a.Status = 'runner_misconfigured'; $a.Warnings = @('gemini_env_file'); $a.Log = "misconfigured: $f exists (the Gemini CLI would load it)"; return $a }
        }
        [IO.File]::WriteAllText((Join-Path $runHome '.gemini\settings.json'), $script:GeminiSettingsJson, $utf8)
        Copy-Item -LiteralPath (Join-Path $signIn '.gemini\oauth_creds.json') -Destination (Join-Path $runHome '.gemini\oauth_creds.json') -Force
        $promptPath = Join-Path $Work 'gemini-input.txt'
        [IO.File]::WriteAllText($promptPath, [IO.File]::ReadAllText($InputPath, $utf8), $utf8)
        $systemPath = Join-Path $Work 'gemini-system.md'
        [IO.File]::WriteAllText($systemPath, (New-GeminiSystemPrompt -SystemPrompt ([IO.File]::ReadAllText($Type.promptPath, $utf8)) -SchemaJson (Get-CompactSchema $Type.schemaPath)), $utf8)
        $gArgs = Get-GeminiArgs -Model $Cand.Model -PolicyPath $policy -Tools @($Type.toolList)
        $outPath = Join-Path $Work 'gemini-stdout.txt'; $errPath = Join-Path $Work 'gemini-stderr.txt'
        # The CLI's environment: nothing GEMINI_/GOOGLE_/NODE_OPTIONS from ours, then only the runner's values.
        $saved = @{}
        foreach ($n in @(Get-ChildItem env: | ForEach-Object { $_.Name } | Where-Object { $_ -match $script:GeminiEnvScrub })) { $saved[$n] = [Environment]::GetEnvironmentVariable($n); Remove-Item -LiteralPath "env:$n" }
        $mine = [ordered]@{ GEMINI_CLI_HOME = $runHome; GEMINI_SYSTEM_MD = $systemPath; GEMINI_TELEMETRY_ENABLED = 'false'; NO_COLOR = '1' }
        $hadNoColor = Test-Path env:NO_COLOR; $oldNoColor = $env:NO_COLOR
        foreach ($k in $mine.Keys) { Set-Item -LiteralPath "env:$k" -Value $mine[$k] }
        try {
            $p = Start-Reduced -Exe $exe -Prefix $prefix -ArgList $gArgs -WorkDir $cwd -StdIn $promptPath -StdOut $outPath -StdErr $errPath `
                -CancelPath $CancelPath -TimeoutSec ([int]([double]$Limits.timeoutMinutes * 60))
        } finally {
            foreach ($k in $mine.Keys) { Remove-Item -LiteralPath "env:$k" -ErrorAction SilentlyContinue }
            if ($hadNoColor) { $env:NO_COLOR = $oldNoColor }
            foreach ($n in $saved.Keys) { [Environment]::SetEnvironmentVariable($n, $saved[$n]) }
        }
        $a.TokenState = $p.Token
        $outText = ''; if (Test-Path -LiteralPath $outPath) { $outText = [IO.File]::ReadAllText($outPath, $utf8) }
        $errText = ''; if (Test-Path -LiteralPath $errPath) { $errText = [IO.File]::ReadAllText($errPath, $utf8) }
        $g = Read-GeminiOutput -StdOut $outText -StdErr $errText -ExitCode $p.ExitCode -TimedOut $p.TimedOut -Cancelled $p.Cancelled
        $a.Status = $g.Status; $a.Text = $g.Text; $a.Warnings = @($g.Warnings); $a.Turns = [int]$g.Turns
        $a.Usage = @{ inputTokens = [int]$g.Usage.inputTokens; outputTokens = [int]$g.Usage.outputTokens; costUsdNotional = 0 }
        $a.CacheRead = [int]$g.Usage.cachedInputTokens
        if ($g.Model) { $a.Model = $g.Model }
        if ($g.Status -eq 'runner_misconfigured') { $a.Log = "misconfigured: gemini $(@($g.Warnings) -join ', ')" }
        if ($g.Status -eq 'runner_failed') { $a.Log = "gemini exit $($p.ExitCode), no usable reply (stdout $($outText.Length) / stderr $($errText.Length) chars, not logged)" }
        return $a
    }

    # The ollama adapter: one /api/chat call with format = the type's schema, no tools, a deadline.
    # Disabled by default; the GPU node later (plan step 3).
    function Invoke-OllamaAdapter {
        param($Cand, $Type, $Limits, [string]$Work, [string]$InputPath, [string]$CancelPath)
        $a = New-AdapterResult 'ollama' $Cand.Model
        $set = Get-ProviderSettings $Config 'ollama'
        $a.TokenState = 'n/a (http)'
        $body = New-OllamaBody -Model $Cand.Model -SystemPrompt ([IO.File]::ReadAllText($Type.promptPath, $utf8)) -InputText ([IO.File]::ReadAllText($InputPath, $utf8)) `
            -SchemaJson (Get-CompactSchema $Type.schemaPath) -NumCtx ([int]$set.numCtx) -KeepAlive "$($set.keepAlive)"
        $h = Invoke-OllamaChat -BaseUrl "$($set.baseUrl)" -Body $body -TimeoutSec ([int]([double]$Limits.timeoutMinutes * 60)) -CancelPath $CancelPath
        if ($h.Cancelled) { $a.Status = 'cancelled'; return $a }
        if ($h.TimedOut) { $a.Status = 'timeout'; return $a }
        if ($h.Unreachable) { $a.Status = 'provider_unavailable'; $a.Warnings = @('ollama_unreachable'); return $a }
        $r = Read-OllamaReply -StatusCode $h.StatusCode -Body $h.Body
        $a.Status = $r.Status; $a.Text = $r.Text; $a.Usage = $r.Usage; $a.Warnings = @($r.Warnings); $a.Turns = 1
        if ($r.Model) { $a.Model = $r.Model }
        if ($r.Status -eq 'runner_failed') { $a.Log = "ollama http $($h.StatusCode), no usable reply (body not logged)" }
        return $a
    }

    function Invoke-Adapter {
        param($Cand, $Type, $Limits, [string]$Work, [string]$InputPath, [string]$CancelPath)
        switch ($Cand.Provider) {
            'claude' { return (Invoke-ClaudeAdapter $Cand $Type $Limits $Work $InputPath $CancelPath) }
            'codex' { return (Invoke-CodexAdapter $Cand $Type $Limits $Work $InputPath $CancelPath) }
            'gemini' { return (Invoke-GeminiAdapter $Cand $Type $Limits $Work $InputPath $CancelPath) }
            'ollama' { return (Invoke-OllamaAdapter $Cand $Type $Limits $Work $InputPath $CancelPath) }
        }
        throw "no adapter for provider $($Cand.Provider)"
    }

    function Invoke-Run {
        param($Entry)
        $File = $Entry.File
        $caller = $Entry.Caller
        $cdir = $script:Callers[$caller].Dir
        $qDir = $(if ($cdir) { Join-Path $Dirs.queue $cdir } else { $Dirs.queue })
        $oDir = $(if ($cdir) { Join-Path $Dirs.out $cdir } else { $Dirs.out })
        $runId = [IO.Path]::GetFileNameWithoutExtension($File.Name)
        if ($runId -notmatch $script:RunIdPattern) { Remove-Item -LiteralPath $File.FullName -Force -ErrorAction SilentlyContinue; return }
        $queuedMs = [int][Math]::Max(0, ((Get-Date) - $File.LastWriteTime).TotalMilliseconds)
        $work = Join-Path $Dirs.work $runId
        try {
            New-Item -ItemType Directory -Path $work -Force | Out-Null
            Move-Item -LiteralPath $File.FullName -Destination (Join-Path $work 'job.json')   # the claim
        } catch { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue; return }

        $cancelPath = Join-Path $qDir "$runId.cancel"
        $started = Get-Date
        $version = $(if ($caller -eq 'commons') { 1 } else { 2 })
        $res = [ordered]@{ version = $version; runId = $runId; jobId = ''; phase = 'analyse'; type = $null; outcome = 'runner_failed'; started = $false
            model = $null; durationMs = 0; turns = 0; usage = @{ inputTokens = 0; outputTokens = 0; costUsdNotional = 0 }
            output = $null; tokenState = $null; budget = $null; warnings = @() }
        $meta = @{ priority = $null; lane = $Lane; cacheRead = 0; cacheWrite = 0; tools = [ordered]@{}; fiveHour = $null; sevenDay = $null; key = $null; sources = $null; provider = $null }
        try {
            $check = ConvertTo-RunJob -Text ([IO.File]::ReadAllText((Join-Path $work 'job.json'), $utf8)) -Caller $caller -Types $Types
            if (-not $check.Ok) { $res.outcome = 'invalid_job'; Write-Log "run $runId invalid: $($check.Reason)"; return }
            $run = $check.Run; $type = $check.Type
            $res.version = [int]$run.version
            $res.type = "$($run.type)"; $res.jobId = "$($run.jobId)"; $res.phase = "$($run.phase)"
            $meta.priority = "$($type.priority)"; $meta.key = $run.idempotencyKey
            if ("$($type.lane)" -ne $Lane) { $res.outcome = 'invalid_job'; Write-Log "run $runId type $($run.type) belongs to the $($type.lane) lane"; return }
            $limits = Get-TypeLimits $type $Config

            if ($run.idempotencyKey) {
                $dup = Find-Duplicate -OutDir $oDir -TypeName $res.type -Key $run.idempotencyKey -RunId $runId
                if ($dup) {
                    $res.outcome = 'ok'; $res.output = $dup.output; $res.model = $dup.model
                    $res.warnings = @("duplicate_of:$($dup.runId)"); return
                }
            }

            $budgetText = $null
            try { $budgetText = [IO.File]::ReadAllText("$($Config.budgetFile)") } catch { }
            $verdict = Get-BudgetVerdict $budgetText
            $res.budget = $verdict
            $dailyPath = Join-Path $Dirs.state 'daily.json'
            $dailyLock = Join-Path $Dirs.state 'daily.lock'
            # The type's candidates for this verdict (the verdict gates claude only: on hold only
            # non-claude candidates remain, and a type without any gets budget_hold as before).
            $cands = @(Resolve-TypeCandidates $type $verdict $Config)
            if ($cands.Count -eq 0) {
                if ($verdict -eq 'hold') { $res.outcome = 'budget_hold'; return }
                $res.outcome = 'budget_skip'; $res.warnings = @("verdict_$verdict"); return
            }
            $warn = New-Object System.Collections.Generic.List[string]
            # Private data goes only to claude and to the providers Ve allowed in policy\private-data.json
            # (read per run, so a switch takes effect on the next run; missing or untrusted = none allowed).
            $priv = Select-PrivateCandidates -Candidates $cands -Type $type -PolicyDir $Dirs.policy -CheckAcl (-not $Direct)
            foreach ($w in @($priv.Warnings)) { $warn.Add($w) }
            if ($priv.Problem -and @($priv.Warnings).Count -gt 0) { Write-Log "run ${runId}: private-data policy $($priv.Problem) $($priv.Detail) (non-claude providers treated as not allowed)" }
            $cands = @($priv.Allowed)
            if ($cands.Count -eq 0) { $res.outcome = 'provider_not_allowed'; $res.warnings = @($warn); return }
            $pick = Select-ProviderCandidates $cands $Config
            foreach ($w in @($pick.Warnings)) { $warn.Add($w) }
            $cands = @($pick.Enabled)
            if ($cands.Count -eq 0) { $res.outcome = 'provider_off'; $res.warnings = @($warn); return }
            $capWhy = Test-DailyCaps -State (Read-DailyState $dailyPath) -Group $limits.capGroup -Cap ([int]$limits.dailyCap) -Lane $Lane -Ceiling $Ceiling -BackgroundShare $BgShare
            if ($capWhy) { $res.outcome = 'daily_cap'; $res.warnings = @($capWhy); return }
            if (Test-Path -LiteralPath $cancelPath) { $res.outcome = 'cancelled'; return }

            $res.model = $cands[0].Model; $meta.provider = $cands[0].Provider
            $inputPath = Join-Path $work 'input.txt'
            $fields = @($type.input | ForEach-Object { "$($_.name)" })
            $header = $(if ("$($type.header)" -eq 'resume') { 'resume' } else { 'type' })
            [IO.File]::WriteAllText($inputPath, (New-InputText -Run $run -Nonce (New-Nonce) -Fields $fields -Header $header), $utf8)
            # No proven launcher, no claude or codex (and no cap spent).
            if ($launcherProblem -and $script:ProviderNeedsLauncher[$cands[0].Provider]) { $res.outcome = 'runner_misconfigured'; Write-Log "run ${runId}: refused, launcher not usable"; return }
            # Reserve the run under the lock (the other lane may be checking the same counters): the type's
            # cap and the global ceiling once, then the first candidate whose provider is under its own cap.
            $resv = Invoke-WithFileLock $dailyLock {
                $s = Read-DailyState $dailyPath
                $why = Test-DailyCaps -State $s -Group $limits.capGroup -Cap ([int]$limits.dailyCap) -Lane $Lane -Ceiling $Ceiling -BackgroundShare $BgShare
                $idx = -1; $skipped = @()
                if (-not $why) {
                    for ($i = 0; $i -lt $cands.Count; $i++) {
                        $pn = $cands[$i].Provider
                        if (Test-ProviderCap $s $pn (Get-ProviderCap $Config $pn)) { if ($skipped -notcontains "${pn}_cap") { $skipped += "${pn}_cap" }; continue }
                        $idx = $i; break
                    }
                    if ($idx -lt 0) { $why = 'provider_cap' }
                    else {
                        $s.runs++
                        if ($s.groups.ContainsKey($limits.capGroup)) { $s.groups[$limits.capGroup]++ } else { $s.groups[$limits.capGroup] = 1 }
                        $pn = $cands[$idx].Provider
                        if ($s.providers.ContainsKey($pn)) { $s.providers[$pn]++ } else { $s.providers[$pn] = 1 }
                        Write-DailyState $dailyPath $s
                    }
                }
                @{ Why = $why; Index = $idx; Skipped = $skipped }
            }
            foreach ($w in @($resv.Skipped)) { $warn.Add($w) }
            if ($resv.Why) { $res.outcome = 'daily_cap'; $res.warnings = @(@($resv.Why) + @($warn)); return }
            $res.started = $true
            $i = [int]$resv.Index
            while ($true) {
                $cand = $cands[$i]
                $res.model = $cand.Model; $meta.provider = $cand.Provider
                if ($launcherProblem -and $script:ProviderNeedsLauncher[$cand.Provider]) { $res.outcome = 'runner_misconfigured'; Write-Log "run ${runId}: refused, launcher not usable"; break }
                $a = Invoke-Adapter $cand $type $limits $work $inputPath $cancelPath
                $res.tokenState = $a.TokenState
                $o = Complete-AdapterResult -Status $a.Status -Text $a.Text -Object $a.Object -RequiredKeys @($type.requiredKeys) -NonEmptyKeys @($type.nonEmptyKeys)
                $res.outcome = $o.Outcome
                $res.output = $o.Output
                $res.turns = [int]$a.Turns; $res.usage = $a.Usage
                if ($a.Model) { $res.model = $a.Model }
                $meta.cacheRead = $a.CacheRead; $meta.cacheWrite = $a.CacheWrite; $meta.tools = $a.ToolCounts
                $meta.fiveHour = $a.FiveHour; $meta.sevenDay = $a.SevenDay
                if ($a.Sources) { $meta.sources = $a.Sources }
                foreach ($w in @($a.Warnings)) { $warn.Add($w) }
                if (@($a.RateLimitLines).Count -gt 0) {
                    try { [IO.File]::WriteAllText((Join-Path $Dirs.ratelimit "$runId.jsonl"), ((@($a.RateLimitLines) -join "`n") + "`n"), $utf8) } catch { }
                }
                if ($a.Log) { Write-Log "run $runId $($cand.Provider) $($a.Log)" }
                if ($o.Outcome -ne 'provider_unavailable') { break }
                # Unavailable (not installed, not signed in, unreachable, out of allowance): the next
                # candidate whose provider is under its cap, counted on that provider.
                $from = $i
                $next = Invoke-WithFileLock $dailyLock {
                    $s = Read-DailyState $dailyPath
                    $n = -1
                    for ($j = $from + 1; $j -lt $cands.Count; $j++) {
                        $pn = $cands[$j].Provider
                        if (Test-ProviderCap $s $pn (Get-ProviderCap $Config $pn)) { continue }
                        $n = $j
                        if ($s.providers.ContainsKey($pn)) { $s.providers[$pn]++ } else { $s.providers[$pn] = 1 }
                        Write-DailyState $dailyPath $s
                        break
                    }
                    $n
                }
                if ([int]$next -lt 0) { break }
                $warn.Add("fallback:$($cand.Provider)>$($cands[[int]$next].Provider)")
                $i = [int]$next
            }
            $res.warnings = @($warn)
        } catch {
            $msg = "$($_.Exception.Message)"
            if ($msg -like 'TOKEN_NOT_REDUCED*') { $res.outcome = 'runner_misconfigured'; Write-Log "run ${runId}: refused to run claude without a reduced token ($($msg.Substring(18).Trim()))" }
            else { $res.outcome = 'runner_failed'; Write-Log "run ${runId}: $($_.Exception.GetType().Name)" }
        } finally {
            $res.durationMs = [int]((Get-Date) - $started).TotalMilliseconds
            if ($res.started) {
                try { Invoke-WithFileLock (Join-Path $Dirs.state 'daily.lock') { $s = Read-DailyState (Join-Path $Dirs.state 'daily.json'); $s.costUsd += [double]$res.usage.costUsdNotional; Write-DailyState (Join-Path $Dirs.state 'daily.json') $s } | Out-Null }
                catch { Write-Log "run ${runId}: could not add its cost to daily.json" }
            }
            $outObj = $res
            if ($res.version -ge 2) {
                $outObj = [ordered]@{ version = 2; runId = $runId; type = $res.type; idempotencyKey = $meta.key; caller = $caller; lane = $Lane
                    outcome = $res.outcome; started = $res.started; provider = $meta.provider; model = $res.model; durationMs = $res.durationMs; turns = $res.turns
                    usage = $res.usage; output = $res.output; tokenState = $res.tokenState; budget = $res.budget; warnings = @($res.warnings) }
                if ($res.jobId) { $outObj.jobId = $res.jobId }
                if ($meta.sources) { $outObj.sources = $meta.sources }
            }
            $outFile = Join-Path $oDir "$runId.json"
            [IO.File]::WriteAllText("$outFile.tmp", (ConvertTo-Json -InputObject $outObj -Depth 40 -Compress), $utf8)
            Move-Item -LiteralPath "$outFile.tmp" -Destination $outFile -Force
            Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $cancelPath -Force -ErrorAction SilentlyContinue
            Write-Log "run $runId caller $caller type $($res.type) job $($res.jobId) phase $($res.phase) outcome $($res.outcome) provider $($meta.provider) model $($res.model) started $($res.started) ms $($res.durationMs) turns $($res.turns)"
            $pct = { param($u) if ($null -eq $u) { $null } else { [Math]::Round([double]$u * 100, 1) } }
            $usage = [ordered]@{ ts = (Get-Date).ToString('o'); runId = $runId; jobId = $res.jobId; phase = $res.phase; outcome = $res.outcome
                started = $res.started; provider = $meta.provider; model = $res.model; budget = $res.budget; durationMs = $res.durationMs; turns = $res.turns
                inputTokens = $res.usage.inputTokens; outputTokens = $res.usage.outputTokens; costUsdNotional = $res.usage.costUsdNotional
                type = $res.type; caller = $caller; lane = $Lane; priority = $meta.priority; verdict = $res.budget; queuedMs = $queuedMs
                cacheReadTokens = $meta.cacheRead; cacheWriteTokens = $meta.cacheWrite; toolCalls = $meta.tools
                fiveHourPct = (& $pct $meta.fiveHour); weeklyPct = (& $pct $meta.sevenDay); warnings = @($res.warnings) }
            try { [IO.File]::AppendAllText((Join-Path $Dirs.state 'usage.jsonl'), (ConvertTo-Json -InputObject $usage -Compress) + "`n", $utf8) } catch { }
        }
    }

    $deadline = (Get-Date).AddMinutes($MaxMinutes)
    $idleSince = Get-Date
    while ((Get-Date) -lt $deadline) {
        $next = Select-NextJob -Entries @(Get-QueueEntries -QueueRoot $Dirs.queue -Types $Types) -Lane $Lane
        if ($next) { Invoke-Run $next; $idleSince = Get-Date; continue }
        if (((Get-Date) - $idleSince).TotalSeconds -ge $GraceSeconds) { break }
        Start-Sleep -Milliseconds 1000
    }
} finally {
    $lock.Dispose()
}
