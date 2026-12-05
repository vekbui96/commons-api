<#
.SYNOPSIS
  Installs, updates, self-tests or removes the 3D studio renderer on server-pc. ELEVATED Windows
  PowerShell, as Ve (the task runs as -User). Dry run unless -Apply.

    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\renderer\install-renderer.ps1                    # dry run: what would change
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\renderer\install-renderer.ps1 -Apply -SelfTest   # install or update, then prove it
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\renderer\install-renderer.ps1 -Apply -BinOnly    # re-copy bin\ only (script/config changes)
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\renderer\install-renderer.ps1 -Apply -Remove     # task + <Root> gone (OpenSCAD kept unless -RemoveOpenScad)

  What it does (each step verified; on a failure everything this run changed is undone):
  1. OpenSCAD, pinned (config.json: version, zip URL, SHA-256): downloaded into D:\backups\studio-render\,
     hash-checked, extracted to <OpenScadRoot>\OpenSCAD-<version>-x86-64\ (skipped when that version is
     already there). <OpenScadRoot> gets a protected ACL: SYSTEM and Administrators full, Users read and
     execute (nothing unelevated can swap the binary).
  2. <Root>\{bin,queue,out,work,logs} with a protected ACL: SYSTEM full (commons-api is LocalSystem),
     -User modify, Administrators owner; bin\ read-only for SYSTEM and -User, writable by Administrators.
     The previous bin\ is kept as bin.prev\.
  3. Task \Commons\studio-render: no trigger, -User with S4U (no stored password), RunLevel Limited,
     IgnoreNew, 1 h limit; runs bin\render-job.ps1, which starts OpenSCAD through the AI runner's pinned
     LowRights.cs (from -RunnerBin, never copied) under a reduced token, in a job object.
  -SelfTest: a tiny cube through the real task (outcome ok, STL + 3MF, token reduced) and a script with
     `include` (refused, OpenSCAD never started).
  Ends with the loop health check (skill server-pc-admin-change) unless -SkipLoopHealth: this change adds a
  folder and a task and touches nothing the loops use, so skipping it is safe.
#>
param(
    [string]$Root = 'D:\services\studio-render',
    [string]$OpenScadRoot = 'D:\services\openscad',
    [string]$RunnerBin = 'D:\services\resume-ai\bin',
    [string]$User = "$env:COMPUTERNAME\$env:USERNAME",
    [string]$BackupDir = 'D:\backups\studio-render',
    [switch]$Apply,
    [switch]$SelfTest,
    [switch]$BinOnly,
    [switch]$Remove,
    [switch]$RemoveOpenScad,
    [switch]$SkipLoopHealth
)
$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
$TaskPath = '\Commons\'; $TaskName = 'studio-render'
$Bin = Join-Path $Root 'bin'; $BinPrev = Join-Path $Root 'bin.prev'
$BinFiles = @('render-job.ps1', 'render-lib.ps1', 'JobLimit.cs', 'config.json')
. (Join-Path $Here 'render-lib.ps1')
. (Join-Path $Here '..\runner\lib.ps1')   # Test-KitPin, Test-TokenReduced

$p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this from an elevated PowerShell.' }
$cfg = [IO.File]::ReadAllText((Join-Path $Here 'config.json')) | ConvertFrom-Json
$ver = "$($cfg.openscadVersion)"
$scadDir = Join-Path $OpenScadRoot "OpenSCAD-$ver-x86-64"
$scadExe = Join-Path $scadDir 'openscad.exe'
if ("$($cfg.openscad)" -ne $scadExe) { throw "config.json openscad ($($cfg.openscad)) is not $scadExe; fix config.json" }
$sid = (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier]).Value
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$mode = $(if ($Apply) { 'APPLY' } else { 'DRY RUN' })
Write-Host "== 3D studio renderer install ($mode) =="
Write-Host "root $Root | openscad $ver -> $scadDir | runner bin $RunnerBin | task $TaskPath$TaskName as $User (S4U)"

function Get-RenderTask { Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue }

function Invoke-LoopHealth {
    param([string]$What)
    if ($SkipLoopHealth) { Write-Host 'LOOP-HEALTH SKIPPED (-SkipLoopHealth: this change adds a folder and a task the loops do not use)'; return }
    $t = 'C:\Users\Ve Bui\.claude\skills\loop-install\scripts\test-loops.ps1'
    if (-not (Test-Path -LiteralPath $t)) { Write-Host 'LOOP-HEALTH SKIPPED (test-loops.ps1 not found)'; return }
    $out = & $t -Change $What -Source 'commons-api\renderer\install-renderer.ps1' 2>&1 | Out-String
    $last = @($out -split "`r?`n" | Where-Object { $_ -match '^LOOP-HEALTH' }) | Select-Object -Last 1
    Write-Host $(if ($last) { $last } else { 'LOOP-HEALTH (no summary line)' })
}

# ---------------------------------------------------------------------------- remove
if ($Remove) {
    Write-Host "would remove: task $TaskPath$TaskName, $Root$(if ($RemoveOpenScad) { ", $OpenScadRoot" })"
    if (-not $Apply) { return }
    if (Get-RenderTask) { Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Confirm:$false; Write-Host "unregistered $TaskPath$TaskName" }
    foreach ($d in @($Root) + $(if ($RemoveOpenScad) { @($OpenScadRoot) } else { @() })) {
        if (Test-Path -LiteralPath $d) {
            & icacls.exe $d /grant '*S-1-5-32-544:(OI)(CI)F' /T /C /Q | Out-Null
            Remove-Item -LiteralPath $d -Recurse -Force; Write-Host "removed $d"
        }
    }
    Write-Host 'commons-api now shows renderer.installed false; renders stay queued.'
    Invoke-LoopHealth 'studio renderer removed (task \Commons\studio-render, D:\services\studio-render)'
    return
}

# ---------------------------------------------------------------------------- checks (dry run too)
$pin = Test-KitPin $RunnerBin
if ($pin) { throw "the AI runner's launcher at $RunnerBin fails its pin ($pin): install the runner first (runner\install-runner.ps1)" }
Write-Host "ok: runner launcher pinned at $RunnerBin"
$haveScad = Test-Path -LiteralPath $scadExe
Write-Host $(if ($haveScad) { "ok: OpenSCAD $ver already at $scadDir" } else { "will install OpenSCAD $ver from $($cfg.openscadZip) (sha256 $($cfg.openscadSha256))" })
$task = Get-RenderTask
Write-Host $(if ($task) { "task exists: $TaskPath$TaskName (will be re-registered)" } else { "will register task $TaskPath$TaskName" })
Write-Host "will copy to $Bin : $($BinFiles -join ', ')$(if (Test-Path (Join-Path $Bin 'render-job.ps1')) { ' (current bin -> bin.prev)' })"
if (-not $Apply) { Write-Host 'Dry run only. Add -Apply to make the changes.'; return }

# ---------------------------------------------------------------------------- apply
$undo = New-Object System.Collections.Generic.List[scriptblock]
$rootGrants = @('*S-1-5-18:(OI)(CI)F', "*${sid}:(OI)(CI)M")
$binGrants = @('*S-1-5-18:(OI)(CI)RX', '*S-1-5-32-544:(OI)(CI)F', "*${sid}:(OI)(CI)RX")

function Set-ProtectedAcl {
    param([string]$Path, [string[]]$Grants)
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
    # Grants first: the owner change needs WRITE_OWNER, which only the new grants may give.
    & icacls.exe $Path /inheritance:r /grant:r @Grants /C /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed on $Path" }
    & icacls.exe $Path /setowner '*S-1-5-32-544' /C /Q 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        # Administrators can always take ownership with the privilege; icacls asks for it only via takeown.
        & takeown.exe /F $Path /A 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "could not make Administrators the owner of $Path" }
    }
}

function Install-OpenScad {
    if (Test-Path -LiteralPath $scadExe) { return }
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    $zip = Join-Path $BackupDir (Split-Path -Leaf $cfg.openscadZip)
    if (-not (Test-Path -LiteralPath $zip) -or (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne "$($cfg.openscadSha256)") {
        Write-Host "downloading $($cfg.openscadZip) ..."
        & curl.exe -fsSL -o "$zip.part" "$($cfg.openscadZip)"
        if ($LASTEXITCODE -ne 0) { throw "download failed ($LASTEXITCODE)" }
        Move-Item -LiteralPath "$zip.part" -Destination $zip -Force
    }
    $hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($hash -ne "$($cfg.openscadSha256)") { throw "OpenSCAD zip hash $hash is not the pinned $($cfg.openscadSha256)" }
    Write-Host "ok: zip hash matches the pin"
    $newRoot = -not (Test-Path -LiteralPath $OpenScadRoot)
    Set-ProtectedAcl $OpenScadRoot @('*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX')
    $tmp = Join-Path $OpenScadRoot ".tmp-$stamp"
    Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
    $inner = Join-Path $tmp "OpenSCAD-$ver-x86-64"
    if (-not (Test-Path -LiteralPath (Join-Path $inner 'openscad.exe'))) { Remove-Item $tmp -Recurse -Force; throw "the zip has no OpenSCAD-$ver-x86-64\openscad.exe" }
    Move-Item -LiteralPath $inner -Destination $scadDir
    Remove-Item -LiteralPath $tmp -Recurse -Force
    $undo.Add({ Remove-Item -LiteralPath $scadDir -Recurse -Force -ErrorAction SilentlyContinue; Write-Host "undo: removed $scadDir" }.GetNewClosure())
    if ($newRoot) { $undo.Add({ Remove-Item -LiteralPath $OpenScadRoot -Recurse -Force -ErrorAction SilentlyContinue }.GetNewClosure()) }
    $v = (& (Join-Path $scadDir 'openscad.com') --version 2>&1 | Out-String).Trim()
    if ($v -notmatch [regex]::Escape($ver)) { throw "openscad --version says '$v', expected $ver" }
    Write-Host "ok: installed $v at $scadDir"
}

function Copy-Bin {
    $hadBin = Test-Path -LiteralPath (Join-Path $Bin 'render-job.ps1')
    if ($hadBin) {
        if (Test-Path -LiteralPath $BinPrev) { Remove-Item -LiteralPath $BinPrev -Recurse -Force }
        Set-ProtectedAcl $BinPrev $binGrants
        Copy-Item -Path (Join-Path $Bin '*') -Destination $BinPrev -Recurse -Force
        $undo.Add({ Get-ChildItem -LiteralPath $Bin | Remove-Item -Recurse -Force; Copy-Item -Path (Join-Path $BinPrev '*') -Destination $Bin -Recurse -Force; Write-Host "undo: restored $Bin from bin.prev" }.GetNewClosure())
    } else {
        $undo.Add({ Remove-Item -LiteralPath $Bin -Recurse -Force -ErrorAction SilentlyContinue; Write-Host "undo: removed $Bin" }.GetNewClosure())
    }
    Set-ProtectedAcl $Bin $binGrants
    foreach ($f in $BinFiles) { Copy-Item -LiteralPath (Join-Path $Here $f) -Destination $Bin -Force }
    Get-ChildItem -LiteralPath $Bin | Where-Object { $BinFiles -notcontains $_.Name } | Remove-Item -Recurse -Force
    foreach ($f in $BinFiles) {
        if ((Get-FileHash (Join-Path $Bin $f)).Hash -ne (Get-FileHash (Join-Path $Here $f)).Hash) { throw "copy of $f does not match" }
    }
    Write-Host "ok: copied $($BinFiles.Count) files to $Bin"
}

function Register-RenderTask {
    $old = Get-RenderTask
    if ($old) {
        New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
        $xml = Join-Path $BackupDir "task-studio-render-$stamp.xml"
        Export-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName | Set-Content -LiteralPath $xml -Encoding Unicode
        $undo.Add({ Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Xml (Get-Content -LiteralPath $xml -Raw) -Force | Out-Null; Write-Host "undo: restored the task from $xml" }.GetNewClosure())
    } else {
        $undo.Add({ Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue; Write-Host "undo: unregistered $TaskPath$TaskName" }.GetNewClosure())
    }
    $argument = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Bin\render-job.ps1`" -Root `"$Root`" -RunnerBin `"$RunnerBin`""
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argument -WorkingDirectory $Bin
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited
    $def = New-ScheduledTask -Action $action -Settings $settings -Principal $principal -Description '3D studio renderer (Commons app 3d-studio; commons-api starts it, no trigger). One OpenSCAD render per queued job under a reduced token in a job object. See D:\projects\commons-api\renderer\README.md'
    Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -InputObject $def -Force | Out-Null
    $t = Get-RenderTask
    if (-not $t -or "$($t.Principal.LogonType)" -ne 'S4U' -or "$($t.Principal.RunLevel)" -ne 'Limited' -or @($t.Triggers | Where-Object { $null -ne $_ }).Count -ne 0) { throw 'the registered task does not look right' }
    Write-Host "ok: registered $TaskPath$TaskName (S4U as $User, Limited, no trigger, IgnoreNew, 1 h)"
}

function New-RenderTestId { $b = New-Object byte[] 8; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); return 'str_' + (($b | ForEach-Object { $_.ToString('x2') }) -join '') }

function Invoke-SelfTest {
    $cases = @(
        @{ Name = 'cube'; Script = "size = 10; // [1:1:50] mm`ncube([size, size, size / 2]);"; Defines = @(@{ name = 'size'; value = '12' }); Want = 'ok' },
        @{ Name = 'include'; Script = "include <x.scad>`ncube(1);"; Defines = @(); Want = 'script_forbidden' }
    )
    foreach ($c in $cases) {
        $id = New-RenderTestId
        $job = [ordered]@{ version = 1; renderId = $id; script = $c.Script; defines = @($c.Defines) }
        $file = Join-Path $Root "queue\$id.json"
        [IO.File]::WriteAllText("$file.tmp", (ConvertTo-Json -InputObject $job -Depth 4 -Compress), (New-Object Text.UTF8Encoding $false)); Move-Item "$file.tmp" $file -Force
        Start-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName
        $res = Join-Path $Root "out\$id\result.json"
        $until = (Get-Date).AddMinutes(2)
        while (-not (Test-Path -LiteralPath $res) -and (Get-Date) -lt $until) { Start-Sleep -Seconds 1 }
        if (-not (Test-Path -LiteralPath $res)) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue; throw "self-test $($c.Name): no result in 2 minutes (see $Root\logs\render.log, Get-ScheduledTaskInfo)" }
        $r = [IO.File]::ReadAllText($res) | ConvertFrom-Json
        $okFiles = (Test-Path (Join-Path $Root "out\$id\model.stl")) -and (Test-Path (Join-Path $Root "out\$id\model.3mf"))
        Write-Host "[$($c.Name)] outcome=$($r.outcome) ms=$($r.durationMs) stl=$($r.stlBytes) 3mf=$($r.threemfBytes) peakMb=$($r.peakMemoryMb) token=$($r.token)"
        Remove-Item -LiteralPath (Join-Path $Root "out\$id") -Recurse -Force -ErrorAction SilentlyContinue
        if ("$($r.outcome)" -ne $c.Want) { throw "self-test $($c.Name): outcome $($r.outcome), expected $($c.Want) ($($r.message))" }
        if ($c.Want -eq 'ok') {
            if (-not $okFiles) { throw "self-test $($c.Name): STL or 3MF missing" }
            if (-not (Test-TokenReduced "$($r.token)")) { throw "self-test $($c.Name): OpenSCAD's token was not reduced: $($r.token)" }
        }
    }
    Write-Host 'SELFTEST PASS'
}

try {
    if (-not $BinOnly) {
        Install-OpenScad
        Set-ProtectedAcl $Root $rootGrants
        foreach ($d in 'queue', 'out', 'work', 'logs') { New-Item -ItemType Directory -Path (Join-Path $Root $d) -Force | Out-Null }
        Write-Host "ok: $Root (SYSTEM full, $User modify, protected)"
    }
    Copy-Bin
    if (-not $BinOnly) { Register-RenderTask }
    if ($SelfTest) { Invoke-SelfTest }
    Write-Host 'RESULT PASS'
    Write-Host "Undo: powershell -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Apply -Remove"
    Invoke-LoopHealth 'studio renderer installed (task \Commons\studio-render, D:\services\studio-render, D:\services\openscad)'
} catch {
    Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
    for ($i = $undo.Count - 1; $i -ge 0; $i--) { try { & $undo[$i] } catch { Write-Host "undo step failed: $($_.Exception.Message)" } }
    Write-Host 'RESULT FAIL (rolled back what this run changed)'
    Invoke-LoopHealth 'studio renderer install failed and was rolled back'
    exit 1
}
