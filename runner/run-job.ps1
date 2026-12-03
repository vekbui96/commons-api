<#
.SYNOPSIS
  The generic AI runner (first caller: resume-tailor). One lane per scheduled task, both as Ve (S4U,
  RunLevel Limited, no trigger, IgnoreNew):
    interactive  \Commons\resume-ai-runner   (commons-api starts it; resume types)
    background   \AI\runner-background        (the hub starts it; hub types, the self-test type)
  Drains the lane's run files from <Root>\queue (commons: queue\*.json; other callers:
  queue\<caller>\*.json), highest priority first, then oldest. For each: claims it, checks the type,
  the plan budget, the type's daily cap and the global notional ceiling, runs ONE `claude -p` under a
  reduced token on Ve's Claude Max login with the type's fixed prompt, schema and tool allowlist,
  writes out\[<caller>\]<runId>.json and deletes the run's work dir. Then waits up to GraceSeconds for
  the next run file before exiting. Never opens commons.db. Logs carry metadata only.

  Design: D:\projects\plans\2026-12-02-server-architecture\phase4\ai-runner.md

.PARAMETER Lane
  interactive (default) or background. Each lane runs one job at a time and only its own types.
.PARAMETER Direct
  Tests only: start claude with this process's token instead of the reduced one.
.PARAMETER ClaudePrefix
  Tests only: arguments put before claude's own (e.g. a fake claude script run by node.exe).
.PARAMETER ConfigPath
  Tests only: another config.json (default: the one next to this script).
.PARAMETER TypesPath
  Tests only: another types folder (default: types\ next to this script).
#>
param(
    [string]$Root = 'D:\services\resume-ai',
    [string]$ClaudeExe = (Join-Path $env:USERPROFILE '.local\bin\claude.exe'),
    [string[]]$ClaudePrefix = @(),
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

    function Start-Claude {
        param([string[]]$ClaudeArgs, [string]$WorkDir, [string]$StdIn, [string]$StdOut, [string]$StdErr, [string]$CancelPath, [int]$TimeoutSec)
        $argString = Join-CmdArgs (@($ClaudePrefix) + @($ClaudeArgs))
        $r = @{ TimedOut = $false; Cancelled = $false; ExitCode = $null; Token = '' }
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        if ($Direct) {
            $psi = New-Object Diagnostics.ProcessStartInfo
            $psi.FileName = $ClaudeExe; $psi.Arguments = $argString; $psi.WorkingDirectory = $WorkDir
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
        $cmdLine = (ConvertTo-CmdArg $ClaudeExe) + ' ' + $argString
        # Start creates the child SUSPENDED and resumes it only if its own token passes the kit's check.
        try { $s = [InnovationLoopLowRights]::Start($ClaudeExe, $cmdLine, $WorkDir, $StdIn, $StdOut, $StdErr) -split '\|', 3 }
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
        $meta = @{ priority = $null; lane = $Lane; cacheRead = 0; cacheWrite = 0; tools = [ordered]@{}; fiveHour = $null; sevenDay = $null; key = $null; sources = $null }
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
            if ($verdict -eq 'hold') { $res.outcome = 'budget_hold'; return }
            $model = Resolve-TypeModel $type $verdict $Config
            if (-not $model) { $res.outcome = 'budget_skip'; $res.warnings = @("verdict_$verdict"); return }
            $capWhy = Test-DailyCaps -State (Read-DailyState $dailyPath) -Group $limits.capGroup -Cap ([int]$limits.dailyCap) -Lane $Lane -Ceiling $Ceiling -BackgroundShare $BgShare
            if ($capWhy) { $res.outcome = 'daily_cap'; $res.warnings = @($capWhy); return }
            if (Test-Path -LiteralPath $cancelPath) { $res.outcome = 'cancelled'; return }

            $res.model = $model
            $inputPath = Join-Path $work 'input.txt'
            $fields = @($type.input | ForEach-Object { "$($_.name)" })
            $header = $(if ("$($type.header)" -eq 'resume') { 'resume' } else { 'type' })
            [IO.File]::WriteAllText($inputPath, (New-InputText -Run $run -Nonce (New-Nonce) -Fields $fields -Header $header), $utf8)
            $tools = @($type.toolList)
            $claudeArgs = Get-ClaudeArgs -Config $limits -Model $model -PromptFile $type.promptPath -SchemaJson (Get-CompactSchema $type.schemaPath) -Tools $tools
            $outPath = Join-Path $work 'stdout.jsonl'; $errPath = Join-Path $work 'stderr.txt'
            # No proven launcher, no claude (and no cap spent).
            if ($launcherProblem) { $res.outcome = 'runner_misconfigured'; Write-Log "run ${runId}: refused, launcher not usable"; return }
            # Reserve the run under the lock (the other lane may be checking the same counters).
            $capWhy = Invoke-WithFileLock $dailyLock {
                $s = Read-DailyState $dailyPath
                $why = Test-DailyCaps -State $s -Group $limits.capGroup -Cap ([int]$limits.dailyCap) -Lane $Lane -Ceiling $Ceiling -BackgroundShare $BgShare
                if (-not $why) {
                    $s.runs++
                    if ($s.groups.ContainsKey($limits.capGroup)) { $s.groups[$limits.capGroup]++ } else { $s.groups[$limits.capGroup] = 1 }
                    Write-DailyState $dailyPath $s
                }
                $why
            }
            if ($capWhy) { $res.outcome = 'daily_cap'; $res.warnings = @($capWhy); return }
            $res.started = $true
            $p = Start-Claude -ClaudeArgs $claudeArgs -WorkDir $work -StdIn $inputPath -StdOut $outPath -StdErr $errPath `
                -CancelPath $cancelPath -TimeoutSec ([int]([double]$limits.timeoutMinutes * 60))
            $res.tokenState = $p.Token
            $lines = @(); if (Test-Path -LiteralPath $outPath) { $lines = [IO.File]::ReadAllLines($outPath, $utf8) }
            $errText = ''; if (Test-Path -LiteralPath $errPath) { $errText = [IO.File]::ReadAllText($errPath, $utf8) }
            $stream = Read-ClaudeStream $lines
            $o = Get-RunOutcome -Stream $stream -TimedOut $p.TimedOut -Cancelled $p.Cancelled -ErrText $errText `
                -RequiredKeys @($type.requiredKeys) -NonEmptyKeys @($type.nonEmptyKeys) -Tools $tools
            $res.outcome = $o.Outcome
            $res.output = $o.Output
            if ($stream.Result) {
                $res.turns = [int]$stream.Result.num_turns; $res.usage = Get-Usage $stream.Result
                if ($stream.Result.usage) { $meta.cacheRead = [int]$stream.Result.usage.cache_read_input_tokens; $meta.cacheWrite = [int]$stream.Result.usage.cache_creation_input_tokens }
            }
            if ($stream.Init -and $stream.Init.model) { $res.model = "$($stream.Init.model)" }
            $meta.tools = Get-ToolCounts $stream
            $meta.fiveHour = $stream.FiveHourUtil; $meta.sevenDay = $stream.SevenDayUtil
            if ($tools.Count -gt 0) { $meta.sources = Get-RunSources $stream }
            if (@($stream.RateLimitLines).Count -gt 0) {
                try { [IO.File]::WriteAllText((Join-Path $Dirs.ratelimit "$runId.jsonl"), ((@($stream.RateLimitLines) -join "`n") + "`n"), $utf8) } catch { }
            }
            if ($o.Outcome -eq 'runner_misconfigured') { Write-Log "run $runId misconfigured: $((Get-InitProblems -Init $stream.Init -Tools $tools) -join ', ')" }
            if ($o.Outcome -eq 'runner_failed' -and -not $stream.Result) { Write-Log "run ${runId}: claude exit $($p.ExitCode), no result event (stderr $($errText.Length) chars, not logged)" }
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
                    outcome = $res.outcome; started = $res.started; model = $res.model; durationMs = $res.durationMs; turns = $res.turns
                    usage = $res.usage; output = $res.output; tokenState = $res.tokenState; budget = $res.budget; warnings = @($res.warnings) }
                if ($res.jobId) { $outObj.jobId = $res.jobId }
                if ($meta.sources) { $outObj.sources = $meta.sources }
            }
            $outFile = Join-Path $oDir "$runId.json"
            [IO.File]::WriteAllText("$outFile.tmp", (ConvertTo-Json -InputObject $outObj -Depth 40 -Compress), $utf8)
            Move-Item -LiteralPath "$outFile.tmp" -Destination $outFile -Force
            Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $cancelPath -Force -ErrorAction SilentlyContinue
            Write-Log "run $runId caller $caller type $($res.type) job $($res.jobId) phase $($res.phase) outcome $($res.outcome) model $($res.model) started $($res.started) ms $($res.durationMs) turns $($res.turns)"
            $pct = { param($u) if ($null -eq $u) { $null } else { [Math]::Round([double]$u * 100, 1) } }
            $usage = [ordered]@{ ts = (Get-Date).ToString('o'); runId = $runId; jobId = $res.jobId; phase = $res.phase; outcome = $res.outcome
                started = $res.started; model = $res.model; budget = $res.budget; durationMs = $res.durationMs; turns = $res.turns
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
