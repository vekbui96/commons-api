<#
.SYNOPSIS
  Checks that this loop's kit-owned files are exactly the pinned innovation-loop kit release (no hand edits,
  no hand-ported forks). Read-only. Last line: KIT PASS <version> (<n> files) | KIT FAIL <version> (<n> problems)

.DESCRIPTION
  innovation\kit.lock.json pins one kit release and lists the files the kit owns in this loop, each with the
  SHA-256 of its LF-normalized text (CRLF -> LF first, so a Windows checkout and a Linux CI checkout agree).
  Every listed file must exist and match. Files not listed are this loop's own (config, hooks, LOOP.md, ...).

  -KitHome <dir> (optional, e.g. the loop-scaffold skill's kit\ folder): also checks that the lock itself
  matches releases\<version>\manifest.json there, so a lock edited to bless a hand edit is caught too.

  Fix a FAIL with the kit's sync tool (never by editing the file or the lock by hand):
     powershell -ExecutionPolicy Bypass -File <KitHome>\tools\sync-kit.ps1 -Destination <this dir> -Version <v>
  A change a loop needs goes into a new kit release first, then every loop syncs to it.
  Generic (from the innovation-loop kit).

.EXIT CODES
  0 pass | 1 fail | 2 no or unreadable lock
#>
[CmdletBinding()]
param(
    [string]$Path = '',
    [string]$KitHome = ''
)
$ErrorActionPreference = 'Stop'
# $PSScriptRoot is empty in param() defaults under `powershell -File` on PS 5.1: resolve here.
if (-not $Path) { $Path = $PSScriptRoot; if (-not $Path) { $Path = Split-Path -Parent $MyInvocation.MyCommand.Path } }

function Get-KitHash([string]$File) {
    $text = [IO.File]::ReadAllText($File) -replace "`r`n", "`n"
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))) -replace '-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

$lockPath = Join-Path $Path 'kit.lock.json'
if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) { Write-Output "KIT FAIL ? (no kit.lock.json in $Path)"; exit 2 }
try { $lock = [IO.File]::ReadAllText($lockPath) | ConvertFrom-Json } catch { Write-Output "KIT FAIL ? (kit.lock.json is not valid JSON: $_)"; exit 2 }
$version = "$($lock.version)"
if ("$($lock.kit)" -ne 'innovation-loop-kit' -or $version -notmatch '^\d+\.\d+\.\d+$' -or -not $lock.files) { Write-Output "KIT FAIL $version (kit.lock.json: needs kit=innovation-loop-kit, a x.y.z version and files)"; exit 2 }

$problems = New-Object System.Collections.ArrayList
$names = @($lock.files.PSObject.Properties | ForEach-Object { $_.Name })
foreach ($n in $names) {
    if ($n -notmatch '^[A-Za-z0-9._-]+$') { [void]$problems.Add("bad file name in lock: $n"); continue }
    $f = Join-Path $Path $n
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { [void]$problems.Add("$n missing"); continue }
    $want = "$($lock.files.$n)".ToLowerInvariant()
    $got = Get-KitHash $f
    if ($got -ne $want) { [void]$problems.Add("$n differs from kit $version (hand edit? sync it from the kit)") }
}
if ($names -notcontains 'verify-kit.ps1') { [void]$problems.Add('verify-kit.ps1 is not in the lock (it must pin itself)') }

if ($KitHome) {
    $man = Join-Path $KitHome "releases\$version\manifest.json"
    if (-not (Test-Path -LiteralPath $man -PathType Leaf)) { [void]$problems.Add("kit release $version not found under $KitHome") }
    else {
        $m = [IO.File]::ReadAllText($man) | ConvertFrom-Json
        foreach ($n in $names) {
            $rel = $m.files.PSObject.Properties | Where-Object { $_.Name -ceq $n } | Select-Object -First 1
            if (-not $rel) { [void]$problems.Add("$n is not a file of kit release $version"); continue }
            if ("$($rel.Value)".ToLowerInvariant() -ne "$($lock.files.$n)".ToLowerInvariant()) { [void]$problems.Add("lock hash of $n does not match kit release $version (lock edited by hand?)") }
        }
    }
}

foreach ($p in $problems) { Write-Output "  PROBLEM: $p" }
if ($problems.Count) { Write-Output "KIT FAIL $version ($($problems.Count) problems)"; exit 1 }
Write-Output "KIT PASS $version ($($names.Count) files)"
exit 0
