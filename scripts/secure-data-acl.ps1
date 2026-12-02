<#
.SYNOPSIS
  Makes commons-api's data folder private. Run from an ELEVATED Windows PowerShell; never by an agent.

    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\scripts\secure-data-acl.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\scripts\secure-data-acl.ps1 -Check
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\scripts\secure-data-acl.ps1 -Restore <file.sddl>

  Why: D:\services\commons-api\data inherits Read for Authenticated Users and Users from
  D:\services, so every local and NT SERVICE account (ollama, ...) can read commons.db. With the
  resume-tailor app it holds postings, resume text, answers and saved facts.

  What: a protected DACL on the folder: SYSTEM and Administrators full (commons-api runs as
  LocalSystem; deploys run elevated), -ReadUser read (default the installing user, Ve: the hub's
  off-site backup runs as Ve and snapshots commons.db). Explicit entries already on the folder
  (the DENY for NT SERVICE\commons-public) are kept. The old ACL is saved as SDDL (no data) in
  D:\backups\commons-api\ first, for -Restore. Changes nothing else; no restart needed.
#>
param(
    [string]$DataDir = 'D:\services\commons-api\data',
    # COMPUTERNAME, not USERDOMAIN: USERDOMAIN is empty over SSH. Ve's account is local to server-pc.
    [string]$ReadUser = "$env:COMPUTERNAME\$env:USERNAME",
    [string]$BackupDir = 'D:\backups\commons-api',
    [switch]$Check,
    [string]$Restore = ''
)
$ErrorActionPreference = 'Stop'
$Broad = @('BUILTIN\Users', 'NT AUTHORITY\Authenticated Users', 'Everyone')

function Get-BroadRead([string]$Path) {
    @((Get-Acl -LiteralPath $Path).Access | Where-Object {
            $_.AccessControlType -eq 'Allow' -and $Broad -contains "$($_.IdentityReference)"
        })
}

if (-not (Test-Path -LiteralPath $DataDir)) { throw "no folder $DataDir" }
if ($Check) {
    $b = Get-BroadRead $DataDir
    & icacls.exe $DataDir
    if ($b.Count) { Write-Host "NOT private: readable by $(($b | ForEach-Object { $_.IdentityReference }) -join ', ')"; exit 1 }
    Write-Host 'private: no Users / Authenticated Users / Everyone entries'; exit 0
}

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Run this from an elevated PowerShell.' }

if ($Restore) {
    $acl = Get-Acl -LiteralPath $DataDir
    $acl.SetSecurityDescriptorSddlForm([IO.File]::ReadAllText($Restore).Trim())
    Set-Acl -LiteralPath $DataDir -AclObject $acl
    Write-Host "restored the ACL on $DataDir from $Restore"; & icacls.exe $DataDir
    return
}

New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
$saved = Join-Path $BackupDir ("data-acl-{0}.sddl" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
[IO.File]::WriteAllText($saved, (Get-Acl -LiteralPath $DataDir).Sddl)
Write-Host "saved the old ACL to $saved"

$sid = (New-Object Security.Principal.NTAccount($ReadUser)).Translate([Security.Principal.SecurityIdentifier]).Value
# /inheritance:r drops the inherited entries and keeps explicit ones (the commons-public DENY).
& icacls.exe $DataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)RX" /C /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed on $DataDir" }
& icacls.exe "$DataDir\*" /reset /T /C /Q | Out-Null   # files inherit the folder's entries again
$b = Get-BroadRead $DataDir
& icacls.exe $DataDir
if ($b.Count) { throw "still readable by $(($b | ForEach-Object { $_.IdentityReference }) -join ', ')" }
Write-Host "private. Undo: -Restore $saved"
