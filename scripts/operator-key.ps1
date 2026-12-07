<#
.SYNOPSIS
  Mints, rotates or revokes the Consulting operator key (docs/consulting-contract.md "Operator key").
  Dry run unless -Apply. -Apply needs an elevated shell.

.DESCRIPTION
  The operator key is a narrow bearer token: it reaches only the consulting app's workflow-run routes.
  The service keeps only its SHA-256 (COMMONS_CONSULTING_OPERATOR_KEY_SHA256 in the NSSM
  AppEnvironmentExtra, written to the private Parameters key through the shared ServiceOps module, never on
  a command line). The plaintext key is written ONCE to a file in the user's secret folder:

    %USERPROFILE%\.claude-secrets\commons-consulting-operator.key   (one line, no newline)

  The folder and the file get a protected ACL: the user (-User, default COMPUTERNAME\USERNAME) and SYSTEM
  only. The key is never printed, logged, put in a repo or passed on a command line.

  Each change: baseline health -> set or remove the hash -> restart -> health (same PID 3x) -> probe with
  the key (a workflow read on a made-up client must be 404 not_found, and GET /clients must be 403
  operator_scope) -> only then write or delete the key file. On any failure it puts the previous hash and
  key file back (held in memory, never written to a backup), restarts and re-checks health.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\operator-key.ps1 -Status
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\operator-key.ps1 -Mint            # dry run
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\operator-key.ps1 -Mint -Apply     # elevated
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\operator-key.ps1 -Rotate -Apply   # elevated
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\operator-key.ps1 -Revoke -Apply   # elevated
#>
param(
  [switch]$Mint,
  [switch]$Rotate,
  [switch]$Revoke,
  [switch]$Status,
  [switch]$Apply,
  [string]$User = "$env:COMPUTERNAME\$env:USERNAME",
  [string]$KeyFile = (Join-Path $env:USERPROFILE '.claude-secrets\commons-consulting-operator.key'),
  [switch]$SkipLoopHealth
)

$ErrorActionPreference = 'Stop'
$service = 'commons-api'
$nssm = 'C:\ProgramData\chocolatey\lib\NSSM\tools\nssm.exe'
$port = 8790
$base = "http://127.0.0.1:$port"
$envName = 'COMMONS_CONSULTING_OPERATOR_KEY_SHA256'
$probeClient = 'c000-operator-key-check'   # well-formed, never created

. (Join-Path $PSScriptRoot 'service-acl.ps1')

function Say([string]$m) { Write-Host "== $m" -ForegroundColor Cyan }
function Warn([string]$m) { Write-Host $m -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host "FAILED: $m" -ForegroundColor Red; exit 1 }

$modes = @($Mint, $Rotate, $Revoke, $Status | Where-Object { $_ })
if ($modes.Count -ne 1) { Fail 'pick exactly one of -Mint, -Rotate, -Revoke, -Status' }

function Wait-Healthy([int]$seconds = 45) {
  $h = Wait-HttpHealthy -Url "$base/api/health" -Test { param($text) Test-HealthOkBody $text 'commons' } -TimeoutSec $seconds -IntervalSec 1 -StableChecks 3 -Port $port
  return [bool]$h
}

function Invoke-Probe([string]$path, [string]$key) {
  # In-process HTTP (the key never appears on a command line). Returns { Status; Error }.
  $req = [System.Net.HttpWebRequest]::Create("$base$path")
  $req.Method = 'GET'
  $req.Timeout = 10000
  if ($key) { $req.Headers.Add('Authorization', "Bearer $key") }
  try { $res = $req.GetResponse() } catch [System.Net.WebException] { $res = $_.Exception.Response }
  if (-not $res) { return [pscustomobject]@{ Status = 0; Error = '' } }
  try {
    $reader = New-Object System.IO.StreamReader($res.GetResponseStream())
    $text = $reader.ReadToEnd()
    $code = ''
    try { $code = (ConvertFrom-Json $text).error } catch { }
    return [pscustomobject]@{ Status = [int]$res.StatusCode; Error = "$code" }
  } finally { $res.Close() }
}

function Test-KeyWorks([string]$key) {
  $inside = Invoke-Probe "/api/apps/consulting/clients/$probeClient/runs" $key
  $outside = Invoke-Probe '/api/apps/consulting/clients' $key
  Say "probe: workflow read on a made-up client -> $($inside.Status) $($inside.Error); GET /clients -> $($outside.Status) $($outside.Error)"
  return ($inside.Status -eq 404 -and $inside.Error -eq 'not_found' -and $outside.Status -eq 403 -and $outside.Error -eq 'operator_scope')
}

function New-OperatorKey {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return 'cop_' + ([Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'))
}

function Get-Sha256Hex([string]$text) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $h = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text)) } finally { $sha.Dispose() }
  return (($h | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Get-UserSid {
  try { return (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier]) }
  catch { Fail "cannot resolve user '$User' (over SSH pass -User $env:COMPUTERNAME\<name>)" }
}

function Set-PrivateAcl([string]$path, [bool]$isDir) {
  # Protected ACL: the user and SYSTEM only, full control.
  $sid = Get-UserSid
  $system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
  if ($isDir) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  } else {
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $inherit = [System.Security.AccessControl.InheritanceFlags]::None
  }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($who in @($sid, $system)) {
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($who, 'FullControl', $inherit, 'None', 'Allow')))
  }
  $acl.SetOwner($sid)
  Set-Acl -LiteralPath $path -AclObject $acl
  $got = @((Get-Acl -LiteralPath $path).Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
  $want = @($sid.Value, 'S-1-5-18' | Sort-Object -Unique)
  if (($got -join ',') -ne ($want -join ',')) { throw "ACL on $path is not user + SYSTEM only (has: $($got -join ', '))" }
}

function Write-KeyFile([string]$key) {
  $dir = Split-Path -Parent $KeyFile
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
  Set-PrivateAcl $dir $true
  $tmp = "$KeyFile.new"
  [IO.File]::WriteAllText($tmp, $key, (New-Object Text.ASCIIEncoding))
  Set-PrivateAcl $tmp $false
  Move-Item -LiteralPath $tmp -Destination $KeyFile -Force
  Set-PrivateAcl $KeyFile $false
  if ([IO.File]::ReadAllText($KeyFile) -cne $key) { throw "key file did not read back as written" }
}

function Get-HashState {
  # $null = not elevated (cannot read the private key); otherwise the stored hash (never printed).
  if (-not (Test-IsElevated)) { return $null }
  $line = @(Get-NssmServiceEnv $service | Where-Object { $_ -like "$envName=*" }) | Select-Object -First 1
  if ($line) { return ($line -split '=', 2)[1] }
  return ''
}

function Restart-Api {
  & $nssm stop $service | Out-Null
  (Get-Service $service).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
  & $nssm start $service | Out-Null
}

function Invoke-LoopHealth([string]$change) {
  if ($SkipLoopHealth) { Warn 'loop health skipped (-SkipLoopHealth)'; return }
  $t = 'C:\Users\Ve Bui\.claude\skills\loop-install\scripts\test-loops.ps1'
  if (-not (Test-Path $t)) { Warn "loop health: $t not found"; return }
  $out = & $t -Change $change -Source 'commons-api/scripts/operator-key.ps1' 2>&1 | Out-String
  $last = ($out -split "`r?`n" | Where-Object { $_ -match '^LOOP-HEALTH' } | Select-Object -Last 1)
  if ($last) { Say $last } else { Warn 'loop health: no LOOP-HEALTH line' }
}

# ---------------------------------------------------------------- status
$fileExists = Test-Path -LiteralPath $KeyFile
if ($Status) {
  Say "key file: $KeyFile ($(if ($fileExists) { 'present' } else { 'absent' }))"
  if ($fileExists) {
    $ids = @((Get-Acl -LiteralPath $KeyFile).Access | ForEach-Object { "$($_.IdentityReference) $($_.FileSystemRights) $($_.AccessControlType)" })
    Say "key file ACL: $($ids -join '; ')"
  }
  $h = Get-HashState
  if ($null -eq $h) { Say "service hash ($envName): unknown (run elevated to read the private Parameters key)" }
  else { Say "service hash ($envName): $(if ($h) { 'set' } else { 'not set' })" }
  if ($fileExists) {
    $ok = Test-KeyWorks ([IO.File]::ReadAllText($KeyFile).Trim())
    Say "the key in the file works against the live service: $ok"
  }
  exit 0
}

# ---------------------------------------------------------------- plan
$action = if ($Mint) { 'mint' } elseif ($Rotate) { 'rotate' } else { 'revoke' }
if (-not (Get-Service $service -ErrorAction SilentlyContinue)) { Fail "service $service is not installed" }
Say "baseline health"
if (-not (Wait-Healthy 15)) { Fail "$base/api/health is not healthy before the change; fix that first" }
$oldHash = Get-HashState
if ($null -eq $oldHash -and $Apply) { Fail 'run elevated (the Parameters key is private)' }
Say "plan: $action; key file $KeyFile ($(if ($fileExists) { 'present' } else { 'absent' })); service hash: $(if ($null -eq $oldHash) { 'unknown (not elevated)' } elseif ($oldHash) { 'set' } else { 'not set' })"
if ($Mint -and ($oldHash -or $fileExists)) { Fail 'a key already exists (hash or file); use -Rotate to replace it or -Revoke first' }
if ($Revoke -and -not $oldHash -and -not $fileExists -and $null -ne $oldHash) { Say 'nothing to revoke'; exit 0 }
if (-not $Apply) {
  if ($Revoke) { Say "would remove $envName from $service, restart, check health, delete the key file" }
  else { Say "would set $envName on $service (hash only), restart, check health, probe with the new key, write the key file (user + SYSTEM only)" }
  Say 'dry run: nothing changed (add -Apply in an elevated shell)'
  exit 0
}

# ---------------------------------------------------------------- change
$oldFile = if ($fileExists) { [IO.File]::ReadAllText($KeyFile) } else { $null }
$newKey = $null
$newHash = $null
if (-not $Revoke) { $newKey = New-OperatorKey; $newHash = Get-Sha256Hex $newKey }

function Restore-Previous {
  Warn 'restoring the previous hash and key file'
  try {
    Protect-ServiceParamsKey -Service $service -BackupDir 'D:\backups\commons-api' | Out-Null
    Set-NssmServiceEnvValue -Service $service -Key $envName -Value $(if ($oldHash) { $oldHash } else { $null })
    Protect-ServiceParamsKey -Service $service -BackupDir 'D:\backups\commons-api' | Out-Null
  } catch { Warn "could not restore the hash: $($_.Exception.Message)" }
  try {
    if ($null -ne $oldFile) { Write-KeyFile $oldFile } elseif (Test-Path -LiteralPath $KeyFile) { Remove-Item -LiteralPath $KeyFile -Force }
  } catch { Warn "could not restore the key file: $($_.Exception.Message)" }
  Restart-Api
  if (Wait-Healthy) { Say 'restored and healthy' } else { Warn "restored, but $base/api/health is NOT healthy; see D:\services\logs\commons-api.err.log" }
}

try {
  Protect-ServiceParamsKey -Service $service -BackupDir 'D:\backups\commons-api' | Out-Null
  Set-NssmServiceEnvValue -Service $service -Key $envName -Value $newHash   # $null removes it
  Protect-ServiceParamsKey -Service $service -BackupDir 'D:\backups\commons-api' | Out-Null
  Say "restarting $service"
  Restart-Api
  if (-not (Wait-Healthy)) { throw "$base/api/health is not healthy after the restart" }
  Say 'healthy'
  if ($Revoke) {
    if ($oldFile) {
      $p = Invoke-Probe "/api/apps/consulting/clients/$probeClient/runs" $oldFile.Trim()
      Say "probe with the revoked key -> $($p.Status) $($p.Error)"
      if ($p.Status -ne 401) { throw 'the revoked key still works' }
    }
    if (Test-Path -LiteralPath $KeyFile) { Remove-Item -LiteralPath $KeyFile -Force }
    Say "revoked: $envName removed, key file deleted"
  } else {
    if (-not (Test-KeyWorks $newKey)) { throw 'the new key does not behave as the contract says' }
    if ($Rotate -and $oldFile) {
      $p = Invoke-Probe "/api/apps/consulting/clients/$probeClient/runs" $oldFile.Trim()
      Say "probe with the old key -> $($p.Status) $($p.Error)"
      if ($p.Status -ne 401) { throw 'the old key still works after rotation' }
    }
    Write-KeyFile $newKey
    Say "$action done: hash on $service, key written once to $KeyFile (user + SYSTEM only)"
  }
} catch {
  Write-Host "step failed: $($_.Exception.Message)" -ForegroundColor Red
  Restore-Previous
  $newKey = $null
  Invoke-LoopHealth "commons-api operator key $action failed and was rolled back"
  Fail "$action rolled back"
}
$newKey = $null
Invoke-LoopHealth "commons-api restarted: consulting operator key $action"
Say 'done'
Write-Host "undo: $(if ($Revoke) { 'scripts\operator-key.ps1 -Mint -Apply' } else { 'scripts\operator-key.ps1 -Revoke -Apply' })"
