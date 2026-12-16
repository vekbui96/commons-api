<#
.SYNOPSIS
  Installs (or removes) the nightly local backup of commons.db, consulting.db and nexus.db (the consulting
  app's own database, which is NOT in the hub's unencrypted offsite job): task \commons-api-backup,
  SYSTEM, daily 02:20 (after cardlens-backup at 02:00, before the hub's off-site job at 02:47).
  Run from an ELEVATED Windows PowerShell. Never run by an agent.

    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\scripts\install-backup-task.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\scripts\install-backup-task.ps1 -RunNow
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\scripts\install-backup-task.ps1 -Remove

  - Copies scripts\backup-db.mjs to <BinDir> (default D:\services\commons-api-backup) and gives
    that folder a protected ACL (SYSTEM and Administrators full, nobody else), because SYSTEM
    runs it: a file other accounts could edit would be a way to run code as SYSTEM.
  - Creates <Dest> (default D:\services\backups\commons-api) with the same protected ACL: the
    copies hold resume text, postings and saved facts, and D:\services\backups is readable by
    Authenticated Users.
  - Registers the task: node.exe --no-warnings backup-db.mjs --db <Db> [--db <ExtraDb>]... --dest <Dest> --keep <Keep>.
    Each database rotates on its own (commons-<stamp>.db, consulting-<stamp>.db). A listed database
    that is missing fails the run (task result 1), never a silent skip.
    The script opens commons.db read-only, takes VACUUM INTO, integrity-checks the copy, skips
    it when unchanged and keeps the newest <Keep>.
  - -RunNow: also start the task once and print its result.
  - -Remove: unregister the task and delete <BinDir>. The backups in <Dest> are kept.
#>
param(
    [string]$Db = 'D:\services\commons-api\data\commons.db',
    [string[]]$ExtraDb = @('D:\services\commons-api\data\consulting.db', 'D:\services\commons-api\data\nexus.db'),
    [string]$Dest = 'D:\services\backups\commons-api',
    [string]$BinDir = 'D:\services\commons-api-backup',
    [int]$Keep = 30,
    [string]$At = '02:20',
    [switch]$RunNow,
    [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$TaskName = 'commons-api-backup'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Run this from an elevated PowerShell.' }

if ($Remove) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "unregistered \$TaskName"
    }
    if (Test-Path -LiteralPath $BinDir) { Remove-Item -LiteralPath $BinDir -Recurse -Force; Write-Host "removed $BinDir" }
    Write-Host "backups kept in $Dest"
    return
}

function Set-PrivateAcl([string]$Path) {
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
    & icacls.exe $Path /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed on $Path" }
    & icacls.exe $Path /setowner '*S-1-5-32-544' /T /C /Q | Out-Null
}

$node = (Get-Command node.exe -ErrorAction Stop).Source
$src = Join-Path $PSScriptRoot 'backup-db.mjs'
if (-not (Test-Path -LiteralPath $src)) { throw "missing $src" }

Set-PrivateAcl $BinDir
Copy-Item -LiteralPath $src -Destination (Join-Path $BinDir 'backup-db.mjs') -Force
Set-PrivateAcl $Dest
Write-Host "ACL on ${BinDir}:"; & icacls.exe $BinDir
Write-Host "ACL on ${Dest}:"; & icacls.exe $Dest

$script = Join-Path $BinDir 'backup-db.mjs'
$dbArgs = (@($Db) + @($ExtraDb | Where-Object { $_ }) | ForEach-Object { "--db `"$_`"" }) -join ' '
$argument = "--no-warnings `"$script`" $dbArgs --dest `"$Dest`" --keep $Keep"
$action = New-ScheduledTaskAction -Execute $node -Argument $argument -WorkingDirectory $BinDir
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 15) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description "Nightly local backup of commons.db + app databases (VACUUM INTO, integrity check, keep $Keep) into $Dest. Source: D:\projects\commons-api\scripts\backup-db.mjs"
Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null
Write-Host "registered \$TaskName (SYSTEM, daily $At): $node $argument"

if ($RunNow) {
    Start-ScheduledTask -TaskName $TaskName
    $until = (Get-Date).AddMinutes(3)
    do { Start-Sleep -Seconds 2; $info = Get-ScheduledTask -TaskName $TaskName } while ($info.State -eq 'Running' -and (Get-Date) -lt $until)
    $res = (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult
    Write-Host "last result: $res (0 = ok)"
    Get-ChildItem -LiteralPath $Dest -Filter '*-*.db' | Sort-Object LastWriteTime -Descending | Select-Object -First 4 Name, Length, LastWriteTime | Format-Table -AutoSize
    if ($res -ne 0) { throw "backup task failed (last result $res)" }
}
