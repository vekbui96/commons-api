<#
.SYNOPSIS
  Deploys the Commons API to D:\services\commons-api as the NSSM service
  `commons-api` (node on the compiled dist\index.js, 127.0.0.1:8790), or rolls
  the last deploy back. Needs an elevated shell. Only Ve asks for a deploy.

.DESCRIPTION
  Deploy: verify + build here, stop the service, swap dist\ (the old one is kept
  as dist.prev\), `npm ci --omit=dev` when the lockfile changed, start, and poll
  http://127.0.0.1:8790/api/health. If health does not come up, it rolls back
  by itself.

  Layout of D:\services\commons-api:
    dist\  dist.prev\  node_modules\  package.json  package-lock.json  DEPLOYED.txt
    data\commons.db      the database (never in the repo; never touched here)
    data\identity.json   owner login cache, written by the service from tailscale status

  -Serve sets this API's two `tailscale serve` handlers on 8445 (tailnet only):
    /     -> D:\services\commons-web (the private front-end build)
    /api  -> http://127.0.0.1:8790/api (the target keeps /api; without it serve strips the mount)
  It never resets serve/funnel and never touches another port. It is additive:
  the ops hub's /ops and /ops/api handlers on 8445 (vekbui96/ops-hub) stay.

.EXAMPLE
  npm run deploy                       # verify, build, deploy, health check
  npm run deploy -- -Serve             # also (re)apply the 8445 serve handlers
  npm run deploy -- -Rollback          # put dist.prev back and restart
  npm run deploy -- -SetSecret COMMONS_NFC_BACKUP_TOKEN  # prompt for an allowlisted secret, keep it on the service, restart
  npm run deploy -- -SetSecret COMMONS_HOME_ASSISTANT_URL    # home app: HA base URL (not secret; set the same way)
  npm run deploy -- -SetSecret COMMONS_HOME_ASSISTANT_TOKEN  # home app: the HA commons user's long-lived token
  npm run deploy -- -SetProfilesToken  # the same as -SetSecret COMMONS_PROFILES_TOKEN
  npm run deploy -- -SecureKey         # only make the Parameters key private (backup ACL first), restart, health check
  npm run deploy -- -RestoreKeyAcl D:\backups\commons-api\commons-api-params-acl-<time>.sddl   # undo that, restart

  The service's Parameters registry key holds AppEnvironmentExtra (secrets included).
  Every path here that installs the service or rewrites its settings (deploy,
  -SetSecret, -Rollback, -SecureKey) leaves that key private: SYSTEM and Administrators
  only, backing up the old ACL to -BackupDir the first time, and fails loudly if it is
  still broadly readable or a non-admin token can open it. scripts/check-key-acl.ps1 is
  the unelevated after-check. That logic, the env editor and the health probe come from
  the shared ServiceOps module (vendor/ps-service-ops, loaded by scripts/service-acl.ps1).

  Every deploy keeps extra service variables it does not manage (such as
  COMMONS_PROFILES_TOKEN) and prints variable names only, never values. Variables are
  written straight to the registry (never on an nssm command line, where any local
  process could read them), and empty-valued ones are dropped: NSSM 2.24 ignores every
  variable after an empty one.
#>
param(
  [switch]$Rollback,
  [switch]$SetProfilesToken,
  [ValidateSet('COMMONS_PROFILES_TOKEN', 'COMMONS_NFC_BACKUP_TOKEN', 'COMMONS_HOME_ASSISTANT_URL', 'COMMONS_HOME_ASSISTANT_TOKEN')]
  [string]$SetSecret,
  [switch]$Serve,
  [switch]$SecureKey,
  [string]$RestoreKeyAcl,
  [string]$BackupDir = 'D:\backups\commons-api',
  [switch]$SkipVerify,
  [switch]$AllowDirty,
  [string]$Target = 'D:\services\commons-api'
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$service = 'commons-api'
$nssm = 'C:\ProgramData\chocolatey\lib\NSSM\tools\nssm.exe'
$node = 'C:\Program Files\nodejs\node.exe'
$tailscale = 'C:\Program Files\Tailscale\tailscale.exe'
$webDir = 'D:\services\commons-web'
$logDir = 'D:\services\logs'
$port = 8790
$healthUrl = "http://127.0.0.1:$port/api/health"
# nfc-controls hand-off files, shared with the public gateway (vekbui96/commons-public, D:\services\commons-public).
$nfcSnapshot = 'D:\services\commons-public\snapshot\public-tags.json'
$nfcPublicDb = 'D:\services\commons-public\data\public.db'
# feedback spool (submitted live-feedback batches for the Commons loop); scripts\feedback-spool.ps1 owns its ACL.
$feedbackSpool = 'D:\services\commons-feedback'

. (Join-Path $PSScriptRoot 'service-acl.ps1')

function PrevName([string]$f) { $f -replace '\.(json|txt)$', '.prev.$1' }
function Say([string]$msg) { Write-Host "== $msg" -ForegroundColor Cyan }
function Fail([string]$msg) { Write-Host "FAILED: $msg" -ForegroundColor Red; exit 1 }
function Exec([string]$what, [scriptblock]$cmd) {
  & $cmd
  if ($LASTEXITCODE -ne 0) { Fail "$what (exit $LASTEXITCODE)" }
}

if (-not (Test-IsElevated)) { Fail 'run this from an elevated shell (NSSM needs it)' }

function Wait-Healthy([int]$seconds = 40) {
  # ok: true and service: commons, 3 answers in a row from the same listener PID; the parsed body.
  $h = Wait-HttpHealthy -Url $healthUrl -Test { param($text) Test-HealthOkBody $text 'commons' } -TimeoutSec $seconds -IntervalSec 1 -StableChecks 3 -Port $port
  if ($h) { return (ConvertFrom-HealthBody $h.Body) }
  return $null
}

function Stop-Api {
  if (Get-Service $service -ErrorAction SilentlyContinue) {
    & $nssm stop $service | Out-Null
    (Get-Service $service).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
  }
}

function Sync-Dependencies {
  # node_modules matches package-lock.json; reinstall only when it changed.
  $lock = Join-Path $Target 'package-lock.json'
  $stamp = Join-Path $Target 'node_modules\.deployed-lock'
  $same = (Test-Path $stamp) -and ((Get-FileHash $lock).Hash -eq (Get-Content -Raw $stamp).Trim())
  if ($same) { return }
  Say 'npm ci --omit=dev (lockfile changed)'
  Push-Location $Target
  try { Exec 'npm ci' { npm.cmd ci --omit=dev --no-audit --no-fund --ignore-scripts } } finally { Pop-Location }
  Set-Content -Path $stamp -Value (Get-FileHash $lock).Hash -Encoding ascii
}

function Install-Service {
  $entry = Join-Path $Target 'dist\index.js'
  if (-not (Get-Service $service -ErrorAction SilentlyContinue)) {
    Say "installing NSSM service $service"
    Exec 'nssm install' { & $nssm install $service $node }
  }
  # Idempotent: (re)apply every setting on each deploy so the service matches this script.
  $settings = @(
    @('AppParameters', "--enable-source-maps --max-semi-space-size=1 --max-old-space-size=96 --v8-pool-size=1 `"$entry`""),
    @('AppDirectory', $Target),
    @('DisplayName', 'commons-api (Commons API, tailnet only)'),
    @('Description', 'Commons API: node dist\index.js on 127.0.0.1:8790; tailscale serve :8445 /api (never Funnel)'),
    @('Start', 'SERVICE_AUTO_START'),
    @('ObjectName', 'LocalSystem'),
    @('AppExit', 'Default', 'Restart'),
    @('AppRestartDelay', '5000'),
    @('AppThrottle', '10000'),
    @('AppStdout', (Join-Path $logDir 'commons-api.out.log')),
    @('AppStderr', (Join-Path $logDir 'commons-api.err.log')),
    @('AppRotateFiles', '1'),
    @('AppRotateOnline', '1'),
    @('AppRotateBytes', '10485760')
  )
  foreach ($s in $settings) { Exec "nssm set $($s[0])" { & $nssm set $service @s | Out-Null } }
  $managed = @(
    'NODE_ENV=production', "COMMONS_PORT=$port", 'COMMONS_HOST=127.0.0.1',
    "COMMONS_DB_PATH=$(Join-Path $Target 'data\commons.db')",
    'COMMONS_ARCH_PATH=D:\hub\state\architecture.json', 'COMMONS_WORK_VIEW_PATH=D:\hub\state\work-view.json',
    'COMMONS_INBOX_REQUESTS_DIR=D:\hub\state\inbox-requests', 'COMMONS_INBOX_RESULTS_DIR=D:\hub\state\inbox-results',
    "COMMONS_NFC_SNAPSHOT_PATH=$nfcSnapshot", "COMMONS_NFC_PUBLIC_DB=$nfcPublicDb",
    "COMMONS_FEEDBACK_SPOOL_DIR=$feedbackSpool"
  )
  Protect-Key | Out-Null   # private before anything is written (nssm install creates it readable)
  Set-ServiceEnv $managed
  Protect-Key | Out-Null
}

function Protect-Key {
  # Idempotent: SYSTEM + Administrators only (LocalSystem is the only account the service runs as).
  # Backup, restrict, re-read, non-admin probe; restores the old ACL itself if the probe fails.
  try { $b = Protect-ServiceParamsKey -Service $service -BackupDir $BackupDir }
  catch { Fail "Parameters key: $($_.Exception.Message)" }
  if ($b) { Say "Parameters key made private; old ACL saved to $b (undo: -RestoreKeyAcl `"$b`")" }
  else { Say 'Parameters key is private (SYSTEM, Administrators)' }
  return $b
}

function Set-ServiceEnv([string[]]$entries) {
  # Sets these entries and keeps every other extra variable already on the service
  # (e.g. COMMONS_PROFILES_TOKEN from -SetProfilesToken), so a deploy never drops a secret.
  # Registry, not nssm set; names only are printed.
  try { Set-NssmServiceEnv -Service $service -List (Merge-NssmEnvList -Current (Get-NssmServiceEnv $service) -Entries $entries) }
  catch { Fail "AppEnvironmentExtra: $($_.Exception.Message)" }
}

function Set-Secret([string]$name) {
  # Prompts (never a parameter): the value stays out of history, scrollback and transcripts.
  if (-not (Get-Service $service -ErrorAction SilentlyContinue)) { Fail "service $service is not installed; deploy first" }
  # Over a non-interactive ssh command Read-Host reads EOF, which would REMOVE the secret.
  if (-not [Environment]::UserInteractive -or [Console]::IsInputRedirected) { Fail 'needs an interactive console (use ssh -t or a console)' }
  Protect-Key | Out-Null   # private before the value is written
  $secure = Read-Host -AsSecureString -Prompt "$name (Enter alone removes it)"
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $value = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if ($value -match '\s') { Fail "$name contains whitespace" }
  try { Set-NssmServiceEnvValue -Service $service -Key $name -Value $value }
  catch { $value = $null; Fail "AppEnvironmentExtra: $($_.Exception.Message)" }
  $value = $null
  Protect-Key | Out-Null
  Stop-Api
  if (-not (Restart-Api "secret $name")) { Fail "$healthUrl is not healthy after the restart; see $logDir\commons-api.err.log" }
}

function Set-Serve {
  Say 'tailscale serve status (before)'
  & $tailscale serve status
  if (-not (Test-Path $webDir)) { New-Item -ItemType Directory -Path $webDir | Out-Null }
  if (-not (Get-ChildItem $webDir -Force | Select-Object -First 1)) {
    Set-Content -Path (Join-Path $webDir 'index.html') -Encoding utf8 -Value @'
<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Commons</title><body style="font-family:system-ui;margin:2rem">
<h1>Commons</h1><p>The private build has not been deployed yet. API health: <a href="/api/health">/api/health</a>.</p></body></html>
'@
  }
  # Only this API's handlers on 8445; never `serve reset` / `funnel reset`, never another port.
  Exec 'tailscale serve /' { & $tailscale serve --bg --https=8445 $webDir | Out-Null }
  Exec 'tailscale serve /api' { & $tailscale serve --bg --https=8445 --set-path=/api "http://127.0.0.1:$port/api" | Out-Null }
  Say 'tailscale serve status (after)'
  & $tailscale serve status
}

function Restart-Api([string]$label) {
  Say "starting $service ($label)"
  Exec 'nssm start' { & $nssm start $service | Out-Null }
  $h = Wait-Healthy
  if ($h) { Say "healthy: schemaVersion $($h.schemaVersion), apps [$($h.apps -join ', ')]" }
  return $h
}

function Invoke-Rollback {
  $prev = Join-Path $Target 'dist.prev'
  if (-not (Test-Path $prev)) { Fail 'no dist.prev to roll back to' }
  Stop-Api
  $cur = Join-Path $Target 'dist'
  $bad = Join-Path $Target 'dist.bad'
  if (Test-Path $bad) { Remove-Item -Recurse -Force $bad }
  if (Test-Path $cur) { Rename-Item $cur 'dist.bad' }
  Rename-Item $prev 'dist'
  foreach ($f in 'package.json', 'package-lock.json', 'DEPLOYED.txt') {
    $p = Join-Path $Target (PrevName $f)
    if (Test-Path $p) { Copy-Item $p (Join-Path $Target $f) -Force }
  }
  Sync-Dependencies
  Protect-Key | Out-Null
  if (-not (Restart-Api 'rollback')) { Fail "rolled back, but $healthUrl is still not healthy; see $logDir\commons-api.err.log" }
  Say 'rolled back (the failed build is in dist.bad)'
}

function Invoke-SecureKey {
  if (-not (Get-Service $service -ErrorAction SilentlyContinue)) { Fail "service $service is not installed; deploy first" }
  $b = Protect-Key
  $rollback = $null
  if ($b) { $rollback = { Write-Host 'restoring the old key ACL' -ForegroundColor Yellow; Restore-ServiceParamsKey $service $b } }
  $r = Invoke-RestartVerifyRollback -Label 'private Parameters key' -Restart { Stop-Api; Say "starting $service (private Parameters key)"; & $nssm start $service | Out-Null } -Verify { $h = Wait-Healthy; if ($h) { Say "healthy: schemaVersion $($h.schemaVersion)" }; [bool]$h } -Rollback $rollback
  if ($r.Ok) { return }
  Fail "$healthUrl is not healthy after the restart$(if ($r.RolledBack) { "; old ACL restored from $b" }); see $logDir\commons-api.err.log"
}

function Invoke-RestoreKeyAcl([string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { Fail "no such backup: $file" }
  Restore-ServiceParamsKey $service $file
  Write-Host "WARNING: the Parameters key has the ACL from $file again; if that is the old inherited one, any local account can read the secrets" -ForegroundColor Yellow
  Stop-Api
  if (-not (Restart-Api 'key ACL restored')) { Fail "$healthUrl is not healthy after the restart; see $logDir\commons-api.err.log" }
}

if ($Rollback) { Invoke-Rollback; exit 0 }
if ($SecureKey) { Invoke-SecureKey; exit 0 }
if ($RestoreKeyAcl) { Invoke-RestoreKeyAcl $RestoreKeyAcl; exit 0 }
if ($SetProfilesToken) { Set-Secret 'COMMONS_PROFILES_TOKEN'; exit 0 }
if ($SetSecret) { Set-Secret $SetSecret; exit 0 }

# ---------------------------------------------------------------- build
Set-Location $repo
$dirty = git status --porcelain
if ($dirty -and -not $AllowDirty) { Fail 'working tree has uncommitted changes (commit first, or pass -AllowDirty)' }
$commit = (git rev-parse --short HEAD).Trim()
if (-not (Test-Path (Join-Path $repo 'node_modules'))) { Exec 'npm install' { npm.cmd install --no-audit --no-fund } }
if (-not $SkipVerify) { Say 'npm run verify'; Exec 'verify' { npm.cmd run verify } }
Say 'npm run build'
Exec 'build' { npm.cmd run build }

# ---------------------------------------------------------------- feedback spool
# Idempotent: creates D:\services\commons-feedback\{outbox,processed,status} with a protected ACL (backup, verify,
# auto-rollback inside the script). Before the service stops, so a failure leaves the running build alone.
Say 'feedback spool folder'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'feedback-spool.ps1') -Apply -SkipLoopHealth -Root $feedbackSpool -BackupDir $BackupDir
if ($LASTEXITCODE -ne 0) { Fail "feedback spool (exit $LASTEXITCODE)" }

# ---------------------------------------------------------------- stage
New-Item -ItemType Directory -Force -Path $Target, (Join-Path $Target 'data'), $logDir | Out-Null
$new = Join-Path $Target 'dist.new'
if (Test-Path $new) { Remove-Item -Recurse -Force $new }
Copy-Item -Recurse (Join-Path $repo 'dist') $new

# ---------------------------------------------------------------- swap
Stop-Api
$cur = Join-Path $Target 'dist'
$prev = Join-Path $Target 'dist.prev'
$hadPrevious = Test-Path $cur
if ($hadPrevious) {
  if (Test-Path $prev) { Remove-Item -Recurse -Force $prev }
  Rename-Item $cur 'dist.prev'
  foreach ($f in 'package.json', 'package-lock.json', 'DEPLOYED.txt') {
    $p = Join-Path $Target $f
    if (Test-Path $p) { Copy-Item $p (Join-Path $Target (PrevName $f)) -Force }
  }
}
Rename-Item $new 'dist'
Copy-Item (Join-Path $repo 'package.json'), (Join-Path $repo 'package-lock.json') $Target -Force
Sync-Dependencies
Set-Content -Path (Join-Path $Target 'DEPLOYED.txt') -Encoding ascii -Value "$commit $(Get-Date -Format o)"
Install-Service
if ($Serve) { Set-Serve }

if (-not (Restart-Api "deploy $commit")) {
  if ($hadPrevious) {
    Write-Host "health did not come up; rolling back" -ForegroundColor Yellow
    Invoke-Rollback
    Fail "deploy of $commit rolled back"
  }
  Fail "first deploy of $commit is not healthy; see $logDir\commons-api.err.log"
}
Get-Service $service | Format-Table Name, Status, StartType
Say "deployed $commit to $Target"
