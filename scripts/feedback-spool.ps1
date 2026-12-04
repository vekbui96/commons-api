<#
.SYNOPSIS
  Creates (or checks) the live-feedback spool folder with its protected ACL:
  D:\services\commons-feedback\{outbox,processed,status}.

.DESCRIPTION
  commons-api (NSSM, LocalSystem) writes submitted feedback batches to outbox\<batchId>\.
  Ve's account reads them, and the Commons loop (running as Ve) moves processed batches to
  processed\ and writes status\<batchId>.json. Feedback is private, so the folder does NOT
  inherit D:\services' read-for-everyone ACL.

  Target ACL on the root (inheritance off; subfolders and files inherit it):
    NT AUTHORITY\SYSTEM       Full control
    BUILTIN\Administrators    Full control
    <COMPUTERNAME>\VeBui      Modify  (read, write status files, move/delete processed batches)
  No Users, Authenticated Users or Everyone; NT SERVICE\commons-public gets nothing.

  Dry run by default: prints the current and target ACL. -Apply backs the current ACL up
  (icacls /save, when the folder exists) to D:\backups\commons-api\, makes the change,
  verifies it and rolls back by itself when the verify fails. -Check verifies only (no
  elevation needed). Undo: -Rollback <backup file> (restores the saved ACL), or -Remove
  (deletes the folder tree only if it holds no batch).

  This change cannot affect the innovation loops (a new folder nothing else uses yet);
  -SkipLoopHealth skips the loop-health check (deploy.ps1 passes it).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\feedback-spool.ps1            # dry run
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\feedback-spool.ps1 -Apply     # elevated
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\feedback-spool.ps1 -Check
#>
param(
  [switch]$Apply,
  [switch]$Check,
  [string]$Rollback,
  [switch]$Remove,
  [switch]$SkipLoopHealth,
  [string]$Root = 'D:\services\commons-feedback',
  [string]$User = "$env:COMPUTERNAME\VeBui",
  [string]$BackupDir = 'D:\backups\commons-api'
)

$ErrorActionPreference = 'Stop'
$subdirs = 'outbox', 'processed', 'status'
function Say([string]$m) { Write-Host "== $m" -ForegroundColor Cyan }
function Fail([string]$m) { Write-Host "FAILED: $m" -ForegroundColor Red; exit 1 }
function Test-Elevated {
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$sidSystem = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
$sidAdmins = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
try { $sidUser = (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier]) }
catch { Fail "cannot resolve $User (pass -User COMPUTER\name)" }
# Everyone, Users, Authenticated Users, Interactive, NT SERVICE\ALL SERVICES-ish broad groups: never here.
$broad = 'S-1-1-0', 'S-1-5-32-545', 'S-1-5-11', 'S-1-5-4', 'S-1-5-80-0'

function Show-Acl([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { Write-Host "  (missing) $path"; return }
  $acl = Get-Acl -LiteralPath $path
  Write-Host "  $path  inheritance $(if ($acl.AreAccessRulesProtected) { 'off' } else { 'on' })"
  foreach ($r in $acl.Access) { Write-Host "    $($r.AccessControlType) $($r.IdentityReference) $($r.FileSystemRights)$(if ($r.IsInherited) { ' (inherited)' })" }
}

# Returns a list of problems (empty = good).
function Test-SpoolAcl {
  $problems = @()
  foreach ($p in @($Root) + ($subdirs | ForEach-Object { Join-Path $Root $_ })) {
    if (-not (Test-Path -LiteralPath $p)) { $problems += "missing: $p"; continue }
    $acl = Get-Acl -LiteralPath $p
    if ($p -eq $Root -and -not $acl.AreAccessRulesProtected) { $problems += "inheritance is on at $p" }
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    foreach ($r in $rules) {
      if ($broad -contains $r.IdentityReference.Value -and $r.AccessControlType -eq 'Allow') { $problems += "broad grant $($r.IdentityReference.Value) on $p" }
      $known = @($sidSystem.Value, $sidAdmins.Value, $sidUser.Value, 'S-1-3-0') -contains $r.IdentityReference.Value
      if (-not $known -and $r.AccessControlType -eq 'Allow') { $problems += "unexpected grant $($r.IdentityReference.Value) on $p" }
    }
    $has = {
      param($sid, [Security.AccessControl.FileSystemRights]$want)
      @($rules | Where-Object { $_.IdentityReference.Value -eq $sid.Value -and $_.AccessControlType -eq 'Allow' -and (($_.FileSystemRights -band $want) -eq $want) }).Count -gt 0
    }
    if (-not (& $has $sidSystem 'FullControl')) { $problems += "SYSTEM lacks full control on $p" }
    if (-not (& $has $sidAdmins 'FullControl')) { $problems += "Administrators lack full control on $p" }
    if (-not (& $has $sidUser 'Modify')) { $problems += "$User lacks modify on $p" }
  }
  return , $problems
}

function Set-SpoolAcl {
  New-Item -ItemType Directory -Force -Path $Root | Out-Null
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner($sidAdmins)
  $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $none = [Security.AccessControl.PropagationFlags]::None
  foreach ($g in @(@($sidSystem, 'FullControl'), @($sidAdmins, 'FullControl'), @($sidUser, 'Modify'))) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($g[0], [Security.AccessControl.FileSystemRights]$g[1], $inherit, $none, 'Allow')))
  }
  Set-Acl -LiteralPath $Root -AclObject $acl
  foreach ($d in $subdirs) {
    $p = Join-Path $Root $d
    New-Item -ItemType Directory -Force -Path $p | Out-Null
    # Subfolders: inherit only (drop any explicit ACEs a pre-existing folder may carry).
    $sub = Get-Acl -LiteralPath $p
    $sub.SetAccessRuleProtection($false, $false)
    foreach ($r in @($sub.Access | Where-Object { -not $_.IsInherited })) { [void]$sub.RemoveAccessRuleSpecific($r) }
    Set-Acl -LiteralPath $p -AclObject $sub
  }
}

# ---------------------------------------------------------------- modes
if ($Check) {
  Show-Acl $Root
  $pr = Test-SpoolAcl
  if ($pr.Count) { $pr | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }; Fail 'spool ACL check' }
  Say "spool ACL OK: SYSTEM + Administrators full, $User modify, inheritance off"
  exit 0
}

if ($Rollback) {
  if (-not (Test-Elevated)) { Fail 'run elevated' }
  if (-not (Test-Path -LiteralPath $Rollback)) { Fail "no such backup: $Rollback" }
  & icacls.exe (Split-Path -Parent $Root) /restore $Rollback /c | Out-Host
  if ($LASTEXITCODE -ne 0) { Fail "icacls /restore (exit $LASTEXITCODE)" }
  Show-Acl $Root
  Say "ACL restored from $Rollback"
  exit 0
}

if ($Remove) {
  if (-not (Test-Elevated)) { Fail 'run elevated' }
  if (-not (Test-Path -LiteralPath $Root)) { Say 'nothing to remove'; exit 0 }
  $batches = @(Get-ChildItem -LiteralPath $Root -Recurse -File -Force -ErrorAction SilentlyContinue)
  if ($batches.Count) { Fail "$Root still holds $($batches.Count) file(s); move them out first" }
  Remove-Item -LiteralPath $Root -Recurse -Force
  Say "removed $Root"
  exit 0
}

Say 'current'
Show-Acl $Root
$before = Test-SpoolAcl
if ($before.Count -eq 0) { Say 'spool folder and ACL already as wanted; nothing to do'; exit 0 }
$before | ForEach-Object { Write-Host "  - $_" }
Say "target: $Root\{$($subdirs -join ',')}, inheritance off, SYSTEM + Administrators full, $User modify"
if (-not $Apply) { Say 'dry run: pass -Apply (elevated) to make the change'; exit 0 }
if (-not (Test-Elevated)) { Fail 'run elevated' }

$existed = Test-Path -LiteralPath $Root
$backup = $null
if ($existed) {
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  $backup = Join-Path $BackupDir "feedback-spool-acl-$(Get-Date -Format yyyyMMdd-HHmmss).txt"
  & icacls.exe $Root /save $backup /t /c | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail "icacls /save (exit $LASTEXITCODE)" }
  Say "old ACL saved to $backup (undo: -Rollback `"$backup`")"
}

try {
  Set-SpoolAcl
  $after = Test-SpoolAcl
} catch {
  $after = @("apply threw: $($_.Exception.Message)")
}
if ($after.Count) {
  $after | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }
  if ($backup) { & icacls.exe (Split-Path -Parent $Root) /restore $backup /c | Out-Null; Write-Host 'rolled back to the saved ACL' -ForegroundColor Yellow }
  elseif (-not $existed) { Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue; Write-Host 'rolled back: removed the new folder' -ForegroundColor Yellow }
  Fail 'spool ACL verify'
}
Show-Acl $Root
Say "spool ready: $Root$(if (-not $existed) { ' (new; undo: -Remove)' })"

if ($SkipLoopHealth) { Say 'loop health skipped: a new folder nothing else uses cannot affect the loops' }
else {
  $t = 'C:\Users\Ve Bui\.claude\skills\loop-install\scripts\test-loops.ps1'
  if (Test-Path $t) {
    $out = & $t -Change "commons-api feedback spool folder $Root created/ACL set" -Source 'commons-api/scripts/feedback-spool.ps1' 2>&1
    Write-Host ($out | Select-Object -Last 1)
  } else { Write-Host 'LOOP-HEALTH skipped: test-loops.ps1 not found' }
}
