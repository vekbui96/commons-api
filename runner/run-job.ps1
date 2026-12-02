<#
.SYNOPSIS
  The resume-tailor AI runner. Runs as Ve (scheduled task \Commons\resume-ai-runner, no trigger;
  commons-api starts it). Drains <Root>\queue: claims each run file, checks budget and the daily
  cap, runs ONE tool-less `claude -p` under a reduced token on Ve's Claude Max login, writes
  <Root>\out\<runId>.json and deletes the run's work dir. Then waits up to GraceSeconds for the
  next run file before exiting. Never opens commons.db. Logs carry metadata only.

  Design: D:\projects\plans\2026-12-02-resume-tailor\private-ai-rewrite.md (section 2, 5).

.PARAMETER Direct
  Tests only: start claude with this process's token instead of the reduced one.
.PARAMETER ClaudePrefix
  Tests only: arguments put before claude's own (e.g. a fake claude script run by node.exe).
.PARAMETER ConfigPath
  Tests only: another config.json (default: the one next to this script).
#>
param(
    [string]$Root = 'D:\services\resume-ai',
    [string]$ClaudeExe = (Join-Path $env:USERPROFILE '.local\bin\claude.exe'),
    [string[]]$ClaudePrefix = @(),
    [switch]$Direct,
    [int]$GraceSeconds = -1,
    [int]$MaxMinutes = 25,
    [string]$ConfigPath = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$Bin = $PSScriptRoot
if (-not $ConfigPath) { $ConfigPath = Join-Path $Bin 'config.json' }
$Config = [IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json
if ($GraceSeconds -lt 0) { $GraceSeconds = [int]$Config.graceSeconds }
$Dirs = @{}
foreach ($d in 'queue', 'out', 'work', 'state', 'logs') {
    $Dirs[$d] = Join-Path $Root $d
    if (-not (Test-Path -LiteralPath $Dirs[$d])) { New-Item -ItemType Directory -Path $Dirs[$d] -Force | Out-Null }
}
$LogFile = Join-Path $Dirs.logs 'runner.log'
$utf8 = New-Object Text.UTF8Encoding $false

function Write-Log {
    param([string]$Msg)
    $line = "$((Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')) $Msg"
    try { [IO.File]::AppendAllText($LogFile, $line + "`r`n", $utf8) } catch { }
}

# One runner at a time (the task's IgnoreNew also ensures it; this covers manual starts).
$lockPath = Join-Path $Dirs.state 'runner.lock'
try { $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') } catch { exit 0 }

try {
    foreach ($n in (Get-ScrubbedEnvNames @(Get-ChildItem env: | ForEach-Object { $_.Name }))) { Remove-Item -LiteralPath "env:$n" }

    # Leftovers from a crash: work dirs older than an hour; results nobody collected within a day.
    $old = (Get-Date).AddHours(-1)
    Get-ChildItem -LiteralPath $Dirs.work -Directory -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt $old } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
    Get-ChildItem -LiteralPath $Dirs.out -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }

    if (-not $Direct) {
        if (-not ('CommonsLowRights' -as [type])) { Add-Type -Path (Join-Path $Bin 'LowRights.cs') }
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
        $cmdLine = (ConvertTo-CmdArg $ClaudeExe) + ' ' + $argString
        $s = [CommonsLowRights]::Start($ClaudeExe, $cmdLine, $WorkDir, $StdIn, $StdOut, $StdErr) -split '\|', 3
        $childPid = [int]$s[0]; $h = [long]$s[1]
        try {
            try { $r.Token = [CommonsLowRights]::Inspect($childPid) } catch { $r.Token = "unreadable: $($_.Exception.Message)" }
            if (-not (Test-TokenReduced $r.Token)) {
                & taskkill.exe /PID $childPid /T /F 2>&1 | Out-Null
                throw "TOKEN_NOT_REDUCED $($r.Token)"
            }
            while ($true) {
                $code = [CommonsLowRights]::Wait($h, 2000)
                if ($code -ne -1) { $r.ExitCode = [int]$code; break }
                if (Test-Path -LiteralPath $CancelPath) { $r.Cancelled = $true }
                elseif ((Get-Date) -gt $deadline) { $r.TimedOut = $true }
                if ($r.Cancelled -or $r.TimedOut) { & taskkill.exe /PID $childPid /T /F 2>&1 | Out-Null; break }
            }
        } finally { [CommonsLowRights]::CloseProcess($h) }
        return $r
    }

    function Invoke-Run {
        param([IO.FileInfo]$File)
        $runId = [IO.Path]::GetFileNameWithoutExtension($File.Name)
        if ($runId -notmatch $script:RunIdPattern) { Remove-Item -LiteralPath $File.FullName -Force -ErrorAction SilentlyContinue; return }
        $work = Join-Path $Dirs.work $runId
        try {
            New-Item -ItemType Directory -Path $work -Force | Out-Null
            Move-Item -LiteralPath $File.FullName -Destination (Join-Path $work 'job.json')   # the claim
        } catch { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue; return }

        $cancelPath = Join-Path $Dirs.queue "$runId.cancel"
        $started = Get-Date
        $res = [ordered]@{ version = 1; runId = $runId; jobId = ''; phase = 'analyse'; outcome = 'runner_failed'; started = $false
            model = $null; durationMs = 0; turns = 0; usage = @{ inputTokens = 0; outputTokens = 0; costUsdNotional = 0 }
            output = $null; tokenState = $null; budget = $null }
        try {
            $check = Test-RunFile ([IO.File]::ReadAllText((Join-Path $work 'job.json'), $utf8))
            if (-not $check.Ok) { $res.outcome = 'invalid_job'; Write-Log "run $runId invalid: $($check.Reason)"; return }
            $run = $check.Run
            $res.jobId = "$($run.jobId)"; $res.phase = "$($run.phase)"
            $budgetText = $null
            try { $budgetText = [IO.File]::ReadAllText("$($Config.budgetFile)") } catch { }
            $verdict = Get-BudgetVerdict $budgetText
            $res.budget = $verdict
            $dailyPath = Join-Path $Dirs.state 'daily.json'
            if ($verdict -eq 'hold') { $res.outcome = 'budget_hold'; return }
            if ((Get-DailyCount $dailyPath) -ge [int]$Config.dailyCap) { $res.outcome = 'daily_cap'; return }
            if (Test-Path -LiteralPath $cancelPath) { $res.outcome = 'cancelled'; return }

            $model = Get-ModelFor $verdict $Config
            $res.model = $model
            $inputPath = Join-Path $work 'input.txt'
            [IO.File]::WriteAllText($inputPath, (New-InputText -Run $run -Nonce (New-Nonce)), $utf8)
            $phase = "$($run.phase)"
            $claudeArgs = Get-ClaudeArgs -Config $Config -Model $model -PromptFile (Join-Path $Bin "prompts\$phase.md") `
                -SchemaJson (Get-CompactSchema (Join-Path $Bin "schemas\$phase.schema.json"))
            $outPath = Join-Path $work 'stdout.jsonl'; $errPath = Join-Path $work 'stderr.txt'
            [void](Add-DailyCount $dailyPath)
            $res.started = $true
            $p = Start-Claude -ClaudeArgs $claudeArgs -WorkDir $work -StdIn $inputPath -StdOut $outPath -StdErr $errPath `
                -CancelPath $cancelPath -TimeoutSec ([int]([double]$Config.timeoutMinutes * 60))
            $res.tokenState = $p.Token
            $lines = @(); if (Test-Path -LiteralPath $outPath) { $lines = [IO.File]::ReadAllLines($outPath, $utf8) }
            $errText = ''; if (Test-Path -LiteralPath $errPath) { $errText = [IO.File]::ReadAllText($errPath, $utf8) }
            $stream = Read-ClaudeStream $lines
            $o = Get-RunOutcome -Stream $stream -Phase $phase -TimedOut $p.TimedOut -Cancelled $p.Cancelled -ErrText $errText
            $res.outcome = $o.Outcome
            $res.output = $o.Output
            if ($stream.Result) { $res.turns = [int]$stream.Result.num_turns; $res.usage = Get-Usage $stream.Result }
            if ($stream.Init -and $stream.Init.model) { $res.model = "$($stream.Init.model)" }
            if ($o.Outcome -eq 'runner_misconfigured') { Write-Log "run $runId misconfigured: $((Get-InitProblems $stream.Init) -join ', ')" }
            if ($o.Outcome -eq 'runner_failed' -and -not $stream.Result) { Write-Log "run ${runId}: claude exit $($p.ExitCode), no result event (stderr $($errText.Length) chars, not logged)" }
        } catch {
            $msg = "$($_.Exception.Message)"
            if ($msg -like 'TOKEN_NOT_REDUCED*') { $res.outcome = 'runner_misconfigured'; Write-Log "run ${runId}: child token not reduced; killed" }
            else { $res.outcome = 'runner_failed'; Write-Log "run ${runId}: $($_.Exception.GetType().Name)" }
        } finally {
            $res.durationMs = [int]((Get-Date) - $started).TotalMilliseconds
            $outFile = Join-Path $Dirs.out "$runId.json"
            [IO.File]::WriteAllText("$outFile.tmp", (ConvertTo-Json -InputObject $res -Depth 40 -Compress), $utf8)
            Move-Item -LiteralPath "$outFile.tmp" -Destination $outFile -Force
            Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $cancelPath -Force -ErrorAction SilentlyContinue
            Write-Log "run $runId job $($res.jobId) phase $($res.phase) outcome $($res.outcome) model $($res.model) started $($res.started) ms $($res.durationMs) turns $($res.turns)"
            $usage = [ordered]@{ ts = (Get-Date).ToString('o'); runId = $runId; jobId = $res.jobId; phase = $res.phase; outcome = $res.outcome
                started = $res.started; model = $res.model; budget = $res.budget; durationMs = $res.durationMs; turns = $res.turns
                inputTokens = $res.usage.inputTokens; outputTokens = $res.usage.outputTokens; costUsdNotional = $res.usage.costUsdNotional }
            try { [IO.File]::AppendAllText((Join-Path $Dirs.state 'usage.jsonl'), (ConvertTo-Json -InputObject $usage -Compress) + "`n", $utf8) } catch { }
        }
    }

    $deadline = (Get-Date).AddMinutes($MaxMinutes)
    $idleSince = Get-Date
    while ((Get-Date) -lt $deadline) {
        $next = Get-ChildItem -LiteralPath $Dirs.queue -Filter 'r_*.json' -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime, Name | Select-Object -First 1
        if ($next) { Invoke-Run $next; $idleSince = Get-Date; continue }
        if (((Get-Date) - $idleSince).TotalSeconds -ge $GraceSeconds) { break }
        Start-Sleep -Milliseconds 1000
    }
} finally {
    $lock.Dispose()
}
