<#
.SYNOPSIS
  Sets up the commons-api `nexus` app's two secrets on the live service (Project Nexus). Dry run unless
  -Apply. -Apply needs an elevated shell. Idempotent: a finished setup re-runs as a check.

.DESCRIPTION
  1. COMMONS_NEXUS_OPERATOR_KEY_SHA256: the SHA-256 of a new operator key for nexus-gateway (a narrow bearer
     token that reaches only the nexus gateway routes; src/core/operator.ts). The service keeps only the hash.
     The key itself is written ONCE, DPAPI-protected, to the gateway's key file (below).
  2. COMMONS_NEXUS_DEVICE_KEY: a random 32-byte key (base64) that seals device secrets in nexus.db
     (AES-256-GCM). Created only when absent and NEVER rotated here: a new key would make every provisioned
     device's secret unreadable (re-provision them all).

  Both go into the service's private NSSM Parameters key through the shared ServiceOps module (never on a
  command line, never printed). Then: restart -> health (same PID 3x) -> probes with the new key
  (GET /api/apps/nexus/health = 200 with both keys reported ok; GET /api/apps/nexus/devices = 403
  operator_scope) -> only then the key file is written. On any failure the previous values and key file
  are put back (held in memory only), the service restarts and health is re-checked.

  The gateway's key file (-KeyFile, default C:\ProgramData\nexus\secrets\commons-operator-key.dat):
    - content: DPAPI LocalMachine scope (System.Security.Cryptography.ProtectedData, no extra entropy) of the
      key's UTF-8 bytes. Any process on this machine could unprotect the bytes, so the ACL is the real gate;
      DPAPI keeps a copied file (a backup, another machine) useless.
    - ACL (protected, no inheritance): SYSTEM and Administrators full; the gateway's service SID
      (NT SERVICE\<GatewayService>, computed with `sc.exe showsid`, valid before the service exists) read.
    - read it in the gateway with:
      [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect(
        [IO.File]::ReadAllBytes($file), $null, 'LocalMachine'))   (Add-Type -AssemblyName System.Security)

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\nexus-setup.ps1 -Status
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\nexus-setup.ps1                      # dry run
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\nexus-setup.ps1 -Apply               # elevated
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\nexus-setup.ps1 -RotateOperatorKey -Apply
#>
param(
  [switch]$Apply,
  [switch]$Status,
  [switch]$RotateOperatorKey,
  [string]$GatewayService = 'nexus-gateway',
  [string]$KeyFile = 'C:\ProgramData\nexus\secrets\commons-operator-key.dat',
  [string]$BackupDir = 'D:\backups\commons-api'
)

$ErrorActionPreference = 'Stop'
$service = 'commons-api'
$port = 8790
$base = "http://127.0.0.1:$port"
$hashName = 'COMMONS_NEXUS_OPERATOR_KEY_SHA256'
$deviceKeyName = 'COMMONS_NEXUS_DEVICE_KEY'

. (Join-Path $PSScriptRoot 'service-acl.ps1')
Add-Type -AssemblyName System.Security

function Say([string]$m) { Write-Host "== $m" -ForegroundColor Cyan }
function Warn([string]$m) { Write-Host $m -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host "FAILED: $m" -ForegroundColor Red; exit 1 }

function Wait-Healthy([int]$seconds = 45) {
  $h = Wait-HttpHealthy -Url "$base/api/health" -Test { param($text) Test-HealthOkBody $text 'commons' } -TimeoutSec $seconds -IntervalSec 1 -StableChecks 3 -Port $port
  return [bool]$h
}

function Invoke-Get([string]$path, [string]$key) {
  # In-process HTTP: the key never appears on a command line. Returns { Status; Json }.
  $req = [System.Net.HttpWebRequest]::Create("$base$path")
  $req.Method = 'GET'
  $req.Timeout = 10000
  if ($key) { $req.Headers.Add('Authorization', "Bearer $key") }
  try { $res = $req.GetResponse() } catch [System.Net.WebException] { $res = $_.Exception.Response }
  if (-not $res) { return [pscustomobject]@{ Status = 0; Json = $null } }
  try {
    $text = (New-Object System.IO.StreamReader($res.GetResponseStream())).ReadToEnd()
    $json = $null
    try { $json = ConvertFrom-Json $text } catch { }
    return [pscustomobject]@{ Status = [int]$res.StatusCode; Json = $json }
  } finally { $res.Close() }
}

function Test-KeyWorks([string]$key) {
  $h = Invoke-Get '/api/apps/nexus/health' $key
  $out = Invoke-Get '/api/apps/nexus/devices' $key
  $hs = if ($h.Json) { "$($h.Json.status) deviceKey=$($h.Json.checks.deviceKey) operatorKey=$($h.Json.checks.operatorKey)" } else { '' }
  Say "probe: nexus health -> $($h.Status) $hs; GET /devices with the key -> $($out.Status) $(if ($out.Json) { $out.Json.error })"
  return ($h.Status -eq 200 -and $h.Json.app -eq 'nexus' -and $h.Json.checks.deviceKey -eq 'ok' -and
    $h.Json.checks.operatorKey -eq 'ok' -and $out.Status -eq 403 -and $out.Json.error -eq 'operator_scope')
}

function New-RandomBytes([int]$n) {
  $b = New-Object byte[] $n
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($b) } finally { $rng.Dispose() }
  return , $b
}
function New-OperatorKey { 'nxo_' + ([Convert]::ToBase64String((New-RandomBytes 32)).TrimEnd('=').Replace('+', '-').Replace('/', '_')) }
function Get-Sha256Hex([string]$text) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $h = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text)) } finally { $sha.Dispose() }
  return (($h | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Get-GatewaySid {
  $out = (& sc.exe showsid $GatewayService) -join "`n"
  if ($out -notmatch 'SERVICE SID:\s*(S-1-5-80-[0-9-]+)') { Fail "sc.exe showsid $GatewayService gave no service SID" }
  return New-Object Security.Principal.SecurityIdentifier($Matches[1])
}

function Set-KeyAcl([string]$path, [bool]$isDir) {
  $gw = Get-GatewaySid
  $system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
  $admins = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
  if ($isDir) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  } else {
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $inherit = [System.Security.AccessControl.InheritanceFlags]::None
  }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($who in @($system, $admins)) {
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($who, 'FullControl', $inherit, 'None', 'Allow')))
  }
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($gw, 'ReadAndExecute', $inherit, 'None', 'Allow')))
  $acl.SetOwner($admins)
  Set-Acl -LiteralPath $path -AclObject $acl
  $got = @((Get-Acl -LiteralPath $path).Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
  $want = @($system.Value, $admins.Value, $gw.Value | Sort-Object -Unique)
  if (($got -join ',') -ne ($want -join ',')) { throw "ACL on $path is not SYSTEM + Administrators + the gateway SID only" }
}

function Write-KeyFile([string]$key) {
  $dir = Split-Path -Parent $KeyFile
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  Set-KeyAcl $dir $true
  $blob = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($key), $null, 'LocalMachine')
  $tmp = "$KeyFile.new"
  [IO.File]::WriteAllBytes($tmp, $blob)
  Set-KeyAcl $tmp $false
  Move-Item -LiteralPath $tmp -Destination $KeyFile -Force
  Set-KeyAcl $KeyFile $false
  if ((Read-KeyFile) -cne $key) { throw 'key file did not read back as written' }
}

function Read-KeyFile {
  if (-not (Test-Path -LiteralPath $KeyFile)) { return $null }
  try {
    return [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($KeyFile), $null, 'LocalMachine'))
  } catch { return $null }
}

function Get-EnvValue([string]$name) {
  # $null = not elevated (the Parameters key is private); '' = not set. Values are never printed.
  if (-not (Test-IsElevated)) { return $null }
  $line = @(Get-NssmServiceEnv $service | Where-Object { $_ -like "$name=*" }) | Select-Object -First 1
  if ($line) { return ($line -split '=', 2)[1] }
  return ''
}

function Restart-Api {
  $nssm = 'C:\ProgramData\chocolatey\lib\NSSM\tools\nssm.exe'
  & $nssm stop $service | Out-Null
  (Get-Service $service).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
  & $nssm start $service | Out-Null
}

function Set-Env([string]$name, $value) {
  Protect-ServiceParamsKey -Service $service -BackupDir $BackupDir | Out-Null
  Set-NssmServiceEnvValue -Service $service -Key $name -Value $value
  Protect-ServiceParamsKey -Service $service -BackupDir $BackupDir | Out-Null
}

# ---------------------------------------------------------------- state
if (-not (Get-Service $service -ErrorAction SilentlyContinue)) { Fail "service $service is not installed" }
$fileKey = Read-KeyFile
$fileState = if (-not (Test-Path -LiteralPath $KeyFile)) { 'absent' } elseif ($fileKey) { 'present' } else { 'present but unreadable by this user' }
$oldHash = Get-EnvValue $hashName
$oldDeviceKey = Get-EnvValue $deviceKeyName
$elevated = $null -ne $oldHash
$gwSid = Get-GatewaySid
Say "gateway service SID ($GatewayService): $($gwSid.Value)"
Say "key file: $KeyFile ($fileState)"
if ($elevated) {
  Say "service: $hashName $(if ($oldHash) { 'set' } else { 'not set' }); $deviceKeyName $(if ($oldDeviceKey) { 'set' } else { 'not set' })"
} else { Say 'service variables: unknown (run elevated to read the private Parameters key)' }

Say 'baseline health'
if (-not (Wait-Healthy 15)) { Fail "$base/api/health is not healthy; fix that first" }
$h = Invoke-Get '/api/health' $null
$deployed = @($h.Json.apps) -contains 'nexus'
if (-not $deployed) {
  if ($Apply) { Fail 'the deployed commons-api has no nexus app yet: deploy it first (npm run deploy)' }
  Warn 'the deployed commons-api has no nexus app yet: -Apply will refuse until it is deployed (npm run deploy)'
} else { Say "nexus app health: $($h.Json.appHealth.nexus.status) ($($h.Json.appHealth.nexus.detail))" }

if ($Status) {
  if ($fileKey -and $deployed) { Say "the key in the file works against the live service: $(Test-KeyWorks $fileKey)" }
  exit 0
}

if ($deployed -and $fileKey -and -not $RotateOperatorKey -and (Test-KeyWorks $fileKey)) {
  if ($elevated -and -not $oldDeviceKey) { Fail "$deviceKeyName is missing although the key works; investigate (never re-create it silently: devices would need re-provisioning)" }
  Say 'already set up: the gateway key file works and both keys are on the service. Nothing to do.'
  exit 0
}
if (-not $RotateOperatorKey -and $elevated -and $oldHash -and -not $fileKey) {
  Fail "$hashName is set but the key file is missing or unreadable: re-run with -RotateOperatorKey -Apply to mint a new key"
}

$plan = @()
$plan += "$(if ($oldHash) { 'replace' } else { 'set' }) $hashName (hash only) with a new operator key"
if ($elevated -and $oldDeviceKey) { $plan += "keep $deviceKeyName" } else { $plan += "create $deviceKeyName if absent (32 random bytes)" }
$plan += "restart $service, health, probe with the new key, then write $KeyFile (DPAPI LocalMachine; SYSTEM, Administrators, $GatewayService read)"
foreach ($p in $plan) { Say "plan: $p" }
if (-not $Apply) { Say 'dry run: nothing changed (add -Apply in an elevated shell)'; exit 0 }
if (-not $elevated) { Fail 'run elevated (the Parameters key is private)' }

# ---------------------------------------------------------------- change
$oldFileBytes = if (Test-Path -LiteralPath $KeyFile) { [IO.File]::ReadAllBytes($KeyFile) } else { $null }
$newKey = New-OperatorKey
$newHash = Get-Sha256Hex $newKey
$createdDeviceKey = $false

function Restore-Previous {
  Warn 'restoring the previous values and key file'
  try {
    Set-Env $hashName $(if ($oldHash) { $oldHash } else { $null })
    if ($createdDeviceKey) { Set-Env $deviceKeyName $null }
  } catch { Warn "could not restore the service variables: $($_.Exception.Message)" }
  try {
    if ($null -ne $oldFileBytes) { [IO.File]::WriteAllBytes($KeyFile, $oldFileBytes); Set-KeyAcl $KeyFile $false }
    elseif (Test-Path -LiteralPath $KeyFile) { Remove-Item -LiteralPath $KeyFile -Force }
  } catch { Warn "could not restore the key file: $($_.Exception.Message)" }
  Restart-Api
  if (Wait-Healthy) { Say 'restored and healthy' } else { Warn "restored, but $base/api/health is NOT healthy; see D:\services\logs\commons-api.err.log" }
}

try {
  if (-not $oldDeviceKey) {
    Set-Env $deviceKeyName ([Convert]::ToBase64String((New-RandomBytes 32)))
    $createdDeviceKey = $true
    Say "$deviceKeyName created"
  }
  Set-Env $hashName $newHash
  Say "restarting $service"
  Restart-Api
  if (-not (Wait-Healthy)) { throw "$base/api/health is not healthy after the restart" }
  if (-not (Test-KeyWorks $newKey)) { throw 'the new key does not behave as the contract says' }
  if ($fileKey -and $fileKey -cne $newKey) {
    $p = Invoke-Get '/api/apps/nexus/health' $fileKey
    Say "probe with the old key -> $($p.Status)"
    if ($p.Status -ne 401) { throw 'the old key still works after rotation' }
  }
  Write-KeyFile $newKey
  Say "done: hash on $service, key written once to $KeyFile"
} catch {
  Write-Host "step failed: $($_.Exception.Message)" -ForegroundColor Red
  Restore-Previous
  $newKey = $null
  Fail 'nexus setup rolled back'
}
$newKey = $null
Say 'the gateway reads the key from the file above; restart nexus-gateway if it is already running'
Write-Host "rotate later: scripts\nexus-setup.ps1 -RotateOperatorKey -Apply (the device key is never rotated here)"
