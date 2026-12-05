<#
.SYNOPSIS
  One-time Google sign-in for the AI runner's gemini provider, and the check that proves it works.
  Run as Ve (the account the runner's tasks run as), from a normal, NOT elevated PowerShell:

    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-signin.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-signin.ps1 -NoBrowser   # over SSH
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-signin.ps1 -Check

  Sign-in: starts the Gemini CLI interactively with GEMINI_CLI_HOME set to the runner's own home
  (providers.gemini.home, default %USERPROFILE%\.gemini-runner; never Ve's ~\.gemini), the runner's
  settings (Login with Google only, no telemetry, no extensions, MCP, skills or hooks) and the runner's
  deny-all tool policy, in an empty folder. Choose "Sign in with Google", finish in the browser (or, with
  -NoBrowser, open the printed link on any device and paste the code back), then type /quit. The sign-in
  lands in <home>\.gemini\oauth_creds.json, which only Ve's account can read; it never goes in a repo.

  -Check: one real runner.pinggemini job through the INSTALLED runner (D:\services\resume-ai\bin\run-job.ps1)
  with a scratch root and providers.gemini.enabled forced on for this run only: the reduced token, the per-run
  home, the deny-all policy, the JSON output. Prints PASS only when the outcome is ok, the provider is gemini,
  the token is reduced, there are no warnings (no tool call, no fallback) and the reply is PING. It changes no
  config: turning gemini on for real is config.json providers.gemini.enabled = true plus
  install-runner.ps1 -BinOnly -SelfTest (elevated).
#>
param(
    [switch]$Check,
    [switch]$NoBrowser,
    [string]$Bin = 'D:\services\resume-ai\bin'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$cfgPath = Join-Path $Bin 'config.json'
if (-not (Test-Path -LiteralPath $cfgPath)) { $cfgPath = Join-Path $PSScriptRoot 'config.json' }
$cfg = [IO.File]::ReadAllText($cfgPath) | ConvertFrom-Json
$set = Get-ProviderSettings $cfg 'gemini'
$gHome = Get-GeminiHome $set
$node = Get-GeminiExe $set
$js = Get-GeminiScript $set

if ($Check) {
    $runJob = Join-Path $Bin 'run-job.ps1'
    if (-not (Test-Path -LiteralPath $runJob)) { throw "no installed runner at $Bin (install-runner.ps1 first)" }
    if (-not (Test-Path -LiteralPath (Join-Path $Bin $script:GeminiPolicyFile))) { throw "$Bin has no $($script:GeminiPolicyFile): reinstall with install-runner.ps1 -BinOnly (elevated)" }
    $root = Join-Path ([IO.Path]::GetTempPath()) ('gemini-check-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    try {
        foreach ($d in 'queue\selftest', 'out', 'work', 'state', 'logs') { New-Item -ItemType Directory -Path (Join-Path $root $d) -Force | Out-Null }
        $c = [IO.File]::ReadAllText((Join-Path $Bin 'config.json')) | ConvertFrom-Json
        $c.providers.gemini.enabled = $true
        $c.graceSeconds = 0
        [IO.File]::WriteAllText("$root\config.json", (ConvertTo-Json -InputObject $c -Depth 10), (New-Object Text.UTF8Encoding $false))
        $runId = 'r_gemcheck' + (-join (1..4 | ForEach-Object { 'abcdefghijklmnopqrstuvwxyz0123456789'[(Get-Random -Maximum 36)] }))
        $job = [ordered]@{ version = 2; runId = $runId; type = 'runner.pinggemini'; idempotencyKey = $runId; input = @{ word = 'ping' } }
        [IO.File]::WriteAllText("$root\queue\selftest\$runId.json", (ConvertTo-Json -InputObject $job -Compress))
        Write-Host "running $runId (runner.pinggemini) through $runJob ..."
        & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $runJob -Root $root -Lane background -GraceSeconds 0 -ConfigPath "$root\config.json"
        $out = "$root\out\selftest\$runId.json"
        if (-not (Test-Path -LiteralPath $out)) { Write-Host (Get-Content "$root\logs\runner.log" -Raw -ErrorAction SilentlyContinue); throw 'FAIL: no result' }
        $r = [IO.File]::ReadAllText($out) | ConvertFrom-Json
        Write-Host "outcome=$($r.outcome) provider=$($r.provider) model=$($r.model) turns=$($r.turns) ms=$($r.durationMs) warnings=$(@($r.warnings) -join ',')"
        Write-Host "token: $($r.tokenState)"
        $checks = [ordered]@{
            'outcome ok'                         = ($r.outcome -eq 'ok')
            'provider gemini'                    = ("$($r.provider)" -eq 'gemini')
            'reduced token'                      = (Test-TokenReduced "$($r.tokenState)")
            'no warnings (no tool, no fallback)' = (@($r.warnings).Count -eq 0)
            'reply PING'                         = ("$($r.output.reply)" -match '(?i)^\s*ping\s*$')
            'work dir removed'                   = (-not (Test-Path -LiteralPath "$root\work\$runId"))
        }
        $bad = 0
        foreach ($k in $checks.Keys) { if (-not $checks[$k]) { $bad++ }; Write-Host ("  [{0}] {1}" -f $(if ($checks[$k]) { 'ok' } else { 'FAIL' }), $k) }
        if ($bad) {
            if (@($r.warnings) -contains 'gemini_not_logged_in') { Write-Host 'Not signed in (or the sign-in expired): run this script without -Check first.' }
            if (@($r.warnings) -contains 'gemini_limit') { Write-Host 'Signed in, but the Google account is out of Gemini quota right now.' }
            throw "FAIL ($bad check(s))"
        }
        Write-Host 'PASS: a signed-in, hardened gemini job returned text. To turn gemini on: set providers.gemini.enabled to true in runner\config.json, then install-runner.ps1 -BinOnly -SelfTest (elevated).'
    } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
    return
}

if ($admin) { Write-Warning 'This shell is elevated. Sign in from a normal (not elevated) PowerShell as the runner account, so the files are owned like the runner expects. Continuing anyway.' }
if (-not (Test-Path -LiteralPath $node)) { throw "node.exe not found at $node" }
if (-not (Test-Path -LiteralPath $js)) { throw "Gemini CLI not found at $js (npm i -g @google/gemini-cli@<pinned version>)" }
$policy = Join-Path $Bin $script:GeminiPolicyFile
if (-not (Test-Path -LiteralPath $policy)) { $policy = Join-Path $PSScriptRoot $script:GeminiPolicyFile }
New-Item -ItemType Directory -Path (Join-Path $gHome '.gemini') -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $gHome '.gemini\settings.json'), $script:GeminiSettingsJson, (New-Object Text.UTF8Encoding $false))
$empty = Join-Path ([IO.Path]::GetTempPath()) ('gemini-signin-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $empty -Force | Out-Null
foreach ($n in @(Get-ChildItem env: | ForEach-Object { $_.Name } | Where-Object { $_ -match $script:GeminiEnvScrub })) { Remove-Item -LiteralPath "env:$n" }
$env:GEMINI_CLI_HOME = $gHome
$env:GEMINI_TELEMETRY_ENABLED = 'false'
if ($NoBrowser) { $env:NO_BROWSER = 'true' }
Write-Host "Runner Gemini home: $gHome"
Write-Host 'Choose "Sign in with Google" and finish the sign-in. When the prompt appears, type /quit.'
Push-Location $empty
try {
    & $node $js --skip-trust --approval-mode default --extensions none --allowed-mcp-server-names __none__ --admin-policy $policy
} finally { Pop-Location; Remove-Item -LiteralPath $empty -Recurse -Force -ErrorAction SilentlyContinue }
$credsText = $null
try { $credsText = [IO.File]::ReadAllText((Join-Path $gHome '.gemini\oauth_creds.json')) } catch { }
$state = Test-GeminiAuth $credsText
$credsText = $null
if ($state -eq 'ok') { Write-Host "Signed in (Login with Google). Now run: powershell -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Check" }
else { throw "No usable sign-in in $gHome\.gemini\oauth_creds.json ($state). Run this again and choose Sign in with Google." }
