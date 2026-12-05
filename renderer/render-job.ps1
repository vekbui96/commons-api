<#
.SYNOPSIS
  The 3D studio's renderer: drains <Root>\queue\str_*.json, one OpenSCAD render at a time, and writes
  <Root>\out\<renderId>\ (result.json, model.stl, model.3mf). Run by the on-demand task
  \Commons\studio-render (as Ve, S4U, RunLevel Limited; commons-api starts it). README.md has the design.

  Sandbox, per render:
  - the script and every -D pair are checked again here (render-lib.ps1: no include/use/import/surface,
    no dxf_*/import_*, no `file =`; -D values are plain literals only);
  - OpenSCAD runs in an empty work dir (work\<renderId>\: only model.scad), started by the AI runner's
    launcher, the loop kit's LowRights.cs from the runner's bin\ (pinned by its kit.lock.json; never
    copied): a reduced token (elevated=0, Administrators deny-only, Medium integrity, standard
    privileges), checked before the process runs and again here;
  - a job object (JobLimit.cs): memory cap per process, at most 2 processes, everything killed when
    the job closes;
  - a time limit (config timeoutSeconds, 120) and output caps (work dir size, polled; stdout/stderr
    included), else the job is killed and the outcome is timeout / output_too_large.
  Logs (logs\render.log) hold ids, outcomes, sizes and timings, never the script.

  -Direct (tests only): OpenSCAD is started directly, without the reduced token or the job object.
#>
param(
    [string]$Root = 'D:\services\studio-render',
    [string]$RunnerBin = 'D:\services\resume-ai\bin',
    [string]$ConfigPath = '',
    [switch]$Direct,
    [int]$IdleSeconds = 30,
    [int]$MaxMinutes = 50,
    [switch]$Once
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'render-lib.ps1')
# The runner's helpers: ConvertTo-CmdArg, Test-KitPin, Test-TokenReduced (dot-sourced, never copied).
. (Join-Path $RunnerBin 'lib.ps1')

$utf8 = New-Object Text.UTF8Encoding $false
if (-not $ConfigPath) { $ConfigPath = Join-Path $PSScriptRoot 'config.json' }
$Config = [IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json
$Dirs = @{}
foreach ($d in 'queue', 'out', 'work', 'logs') { $Dirs[$d] = Join-Path $Root $d; New-Item -ItemType Directory -Path $Dirs[$d] -Force | Out-Null }
$Exe = "$($Config.openscad)"
$TimeoutSec = [Math]::Max(10, [int]$Config.timeoutSeconds)
$MaxWorkBytes = [long]$Config.maxWorkBytes
$MaxStl = [long]$Config.maxStlBytes
$Max3mf = [long]$Config.max3mfBytes
$MemoryBytes = [long]$Config.memoryMb * 1MB

function Write-Log {
    param([string]$Text)
    $line = "$((Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')) $Text"
    try { [IO.File]::AppendAllText((Join-Path $Dirs.logs 'render.log'), $line + "`n", $utf8) } catch { }
}

# The launcher: the AI runner's pinned LowRights.cs (refuse anything else), plus our job-object helper.
$launcherProblem = ''
if (-not $Direct) {
    $launcherProblem = Test-KitPin $RunnerBin
    if (-not $launcherProblem -and -not ('InnovationLoopLowRights' -as [type])) {
        try { Add-Type -Path (Join-Path $RunnerBin 'LowRights.cs') } catch { $launcherProblem = "LowRights.cs did not load: $($_.Exception.Message)" }
    }
    if (-not $launcherProblem -and -not ('StudioRenderJobLimit' -as [type])) {
        try { Add-Type -Path (Join-Path $PSScriptRoot 'JobLimit.cs') } catch { $launcherProblem = "JobLimit.cs did not load: $($_.Exception.Message)" }
    }
    if ($launcherProblem) { Write-Log "launcher refused: $launcherProblem" }
}
if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { $launcherProblem = "openscad not found at $Exe"; Write-Log $launcherProblem }

function Get-DirBytes { param([string]$Dir) $t = 0L; foreach ($f in @(Get-ChildItem -LiteralPath $Dir -File -Force -ErrorAction SilentlyContinue)) { $t += $f.Length }; return $t }

# Runs OpenSCAD once in $Work. Returns @{ ExitCode; TimedOut; TooLarge; Token; PeakMb }.
function Invoke-OpenScad {
    param([string]$Work, [object[]]$Defines)
    $argList = Get-OpenScadArgs $Defines
    $stdout = Join-Path $Work 'stdout.txt'; $stderr = Join-Path $Work 'stderr.txt'
    $r = @{ ExitCode = $null; TimedOut = $false; TooLarge = $false; Token = ''; PeakMb = $null }
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $argString = Join-CmdArgs $argList
    if ($Direct) {
        $psi = New-Object Diagnostics.ProcessStartInfo
        $psi.FileName = $Exe; $psi.Arguments = $argString; $psi.WorkingDirectory = $Work
        $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
        $p = [Diagnostics.Process]::Start($psi)
        $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
        $r.Token = 'direct (test mode)'
        while (-not $p.WaitForExit(250)) {
            if ((Get-Date) -gt $deadline) { $r.TimedOut = $true }
            elseif ((Get-DirBytes $Work) -gt $MaxWorkBytes) { $r.TooLarge = $true }
            if ($r.TimedOut -or $r.TooLarge) { & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null; $p.WaitForExit(5000) | Out-Null; break }
        }
        [IO.File]::WriteAllText($stdout, $o.Result, $utf8); [IO.File]::WriteAllText($stderr, $e.Result, $utf8)
        if (-not ($r.TimedOut -or $r.TooLarge)) { $r.ExitCode = $p.ExitCode }
        return $r
    }
    if ($launcherProblem) { throw "launcher refused: $launcherProblem" }
    $cmdLine = (ConvertTo-CmdArg $Exe) + ' ' + $argString
    # Created SUSPENDED, resumed only when its own token reads back reduced (LowRights.cs).
    $s = [InnovationLoopLowRights]::Start($Exe, $cmdLine, $Work, '', $stdout, $stderr) -split '\|', 3
    $childPid = [int]$s[0]; $h = [long]$s[1]; $job = 0L
    try {
        try { $job = [StudioRenderJobLimit]::Attach($h, $MemoryBytes, 2) }
        catch { & taskkill.exe /PID $childPid /T /F 2>&1 | Out-Null; throw "job object: $($_.Exception.Message)" }
        try { $r.Token = [InnovationLoopLowRights]::Inspect($childPid) } catch { $r.Token = "unreadable: $($_.Exception.Message)" }
        if (-not (Test-TokenReduced $r.Token)) {
            & taskkill.exe /PID $childPid /T /F 2>&1 | Out-Null
            throw "TOKEN_NOT_REDUCED $($r.Token)"
        }
        while ($true) {
            $code = [InnovationLoopLowRights]::Wait($h, 250)
            if ($code -ne -1) { $r.ExitCode = [int]$code; break }
            if ((Get-Date) -gt $deadline) { $r.TimedOut = $true }
            elseif ((Get-DirBytes $Work) -gt $MaxWorkBytes) { $r.TooLarge = $true }
            if ($r.TimedOut -or $r.TooLarge) {
                & taskkill.exe /PID $childPid /T /F 2>&1 | Out-Null
                [InnovationLoopLowRights]::Wait($h, 5000) | Out-Null
                break
            }
        }
        $peak = [StudioRenderJobLimit]::PeakMemory($job)
        if ($peak -ge 0) { $r.PeakMb = [Math]::Round($peak / 1MB) }
    } finally {
        [StudioRenderJobLimit]::Close($job)
        [InnovationLoopLowRights]::CloseProcess($h)
    }
    return $r
}

function Invoke-Render {
    param([IO.FileInfo]$File)
    $id = $File.BaseName
    if ($id -notmatch $script:RenderIdPattern) { Remove-Item -LiteralPath $File.FullName -Force -ErrorAction SilentlyContinue; Write-Log "queue file $($File.Name) dropped"; return }
    $work = Join-Path $Dirs.work $id
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
    New-Item -ItemType Directory -Path $work | Out-Null
    $jobFile = Join-Path $Dirs.work "$id.job.json"
    # Claim: one rename out of queue\ (the job file stays outside the work dir OpenSCAD sees).
    try { Move-Item -LiteralPath $File.FullName -Destination $jobFile -Force } catch { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue; return }
    $started = Get-Date
    $res = [ordered]@{ version = 1; renderId = $id; outcome = 'renderer_failed'; exitCode = $null; durationMs = 0; message = ''; token = ''; openscadVersion = "$($Config.openscadVersion)"; peakMemoryMb = $null; stlBytes = 0; threemfBytes = 0 }
    try {
        try { $job = [IO.File]::ReadAllText($jobFile, $utf8).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { $job = $null }
        $check = Test-RenderJob $job $id
        if (-not $check.Ok) {
            $res.outcome = $(if ($check.Reason -like 'forbidden:*') { 'script_forbidden' } else { 'invalid_job' })
            $res.message = $(if ($check.Reason -like 'forbidden:*') { "forbidden statement: $($check.Reason.Substring(10))" } else { '' })
            Write-Log "render $id refused: $($check.Reason)"
            return
        }
        [IO.File]::WriteAllText((Join-Path $work 'model.scad'), $check.Script, $utf8)
        $run = Invoke-OpenScad -Work $work -Defines $check.Defines
        $res.token = $run.Token; $res.exitCode = $run.ExitCode; $res.peakMemoryMb = $run.PeakMb
        $errText = ''
        try { $errText = [IO.File]::ReadAllText((Join-Path $work 'stderr.txt'), $utf8) } catch { }
        if ($errText.Length -gt 262144) { $errText = $errText.Substring(0, 262144) }
        $res.message = Get-RenderMessage $errText $work
        $stl = Join-Path $work 'model.stl'; $tmf = Join-Path $work 'model.3mf'
        if ($run.TimedOut) { $res.outcome = 'timeout'; return }
        if ($run.TooLarge) { $res.outcome = 'output_too_large'; return }
        if ($run.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $stl) -or -not (Test-Path -LiteralPath $tmf)) { $res.outcome = 'openscad_error'; return }
        $res.stlBytes = (Get-Item -LiteralPath $stl).Length; $res.threemfBytes = (Get-Item -LiteralPath $tmf).Length
        if ($res.stlBytes -gt $MaxStl -or $res.threemfBytes -gt $Max3mf) { $res.outcome = 'output_too_large'; return }
        $res.outcome = 'ok'
    } catch {
        $res.outcome = 'renderer_failed'
        Write-Log "render $id failed: $($_.Exception.Message)"
    } finally {
        $res.durationMs = [int]((Get-Date) - $started).TotalMilliseconds
        # out\<id>\ appears in one rename: a temp folder with result.json (+ the two models when ok).
        $tmp = Join-Path $Dirs.out ".tmp-$id"
        try {
            if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
            New-Item -ItemType Directory -Path $tmp | Out-Null
            if ($res.outcome -eq 'ok') {
                Copy-Item -LiteralPath (Join-Path $work 'model.stl') -Destination $tmp
                Copy-Item -LiteralPath (Join-Path $work 'model.3mf') -Destination $tmp
            }
            [IO.File]::WriteAllText((Join-Path $tmp 'result.json'), (ConvertTo-Json -InputObject $res -Depth 4 -Compress), $utf8)
            $final = Join-Path $Dirs.out $id
            if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final -Recurse -Force }
            Move-Item -LiteralPath $tmp -Destination $final
        } catch { Write-Log "render ${id}: could not write the result: $($_.Exception.Message)" }
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $jobFile -Force -ErrorAction SilentlyContinue
        $reduced = $(if ($Direct) { 'direct' } elseif (Test-TokenReduced $res.token) { 'yes' } else { 'no' })
        Write-Log "render $id outcome $($res.outcome) exit $($res.exitCode) ms $($res.durationMs) stl $($res.stlBytes) 3mf $($res.threemfBytes) peakMb $($res.peakMemoryMb) reduced $reduced"
    }
}

# Housekeeping: stale work dirs (a killed worker) and results nobody collected within a day.
Get-ChildItem -LiteralPath $Dirs.work -Force -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-1) } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
Get-ChildItem -LiteralPath $Dirs.out -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }

$deadline = (Get-Date).AddMinutes($MaxMinutes)
$idleSince = Get-Date
while ((Get-Date) -lt $deadline) {
    $next = Get-ChildItem -LiteralPath $Dirs.queue -Filter 'str_*.json' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime, Name | Select-Object -First 1
    if ($next) { Invoke-Render $next; $idleSince = Get-Date; continue }
    if ($Once -or ((Get-Date) - $idleSince).TotalSeconds -ge $IdleSeconds) { break }
    Start-Sleep -Milliseconds 500
}
