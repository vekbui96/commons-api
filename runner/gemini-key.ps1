<#
.SYNOPSIS
  Stores, checks or removes the AI runner's Gemini API key (a free-tier key from Google AI Studio).
  Run as Ve (the account the runner's tasks run as), from a normal, NOT elevated PowerShell:

    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-key.ps1           # store (prompts, input hidden)
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-key.ps1 -Check    # real jobs through the installed runner
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\gemini-key.ps1 -Remove   # delete the key file

  Store: reads the key with Read-Host -AsSecureString (never an argument, so it stays out of the shell
  history), encrypts it with DPAPI (LocalMachine scope plus the runner's entropy; the tasks log on with
  S4U, which has no password to unlock a CurrentUser blob) and writes it to providers.gemini.keyFile
  (default D:\services\resume-ai\secrets\gemini-key.dat) with a protected ACL: Ve, SYSTEM and
  Administrators only. Nothing about the key goes in a repo, config.json, a log or this window.

  -Check: two real jobs through the INSTALLED runner (D:\services\resume-ai\bin\run-job.ps1) with a scratch
  root and providers.gemini.enabled forced on for these runs only: runner.pinggemini (text; the reply must
  be PING) and runner.geminiimage (a generated red PNG; the reply must be red). PASS only when both end ok
  on provider gemini with no warnings and the work dirs are gone. It changes no config: turning gemini on
  for real is config.json providers.gemini.enabled = true plus install-runner.ps1 -BinOnly -SelfTest
  (elevated), whose self-test runs the same two jobs through the real S4U task.
#>
param(
    [switch]$Check,
    [switch]$Remove,
    [string]$Root = 'D:\services\resume-ai'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$Bin = Join-Path $Root 'bin'
$cfgPath = Join-Path $Bin 'config.json'
if (-not (Test-Path -LiteralPath $cfgPath)) { $cfgPath = Join-Path $PSScriptRoot 'config.json' }
$cfg = [IO.File]::ReadAllText($cfgPath) | ConvertFrom-Json
$keyPath = Get-GeminiKeyFile (Get-ProviderSettings $cfg 'gemini') $Root
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = ([Security.Principal.WindowsPrincipal]$me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# Ve, SYSTEM and Administrators full; inheritance off; owner Ve.
function Set-PrivateAcl {
    param([string]$Path, [bool]$Dir)
    $acl = $(if ($Dir) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity })
    $acl.SetAccessRuleProtection($true, $false)
    $inh = $(if ($Dir) { [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None })
    foreach ($sid in @($me.User.Value, 'S-1-5-18', 'S-1-5-32-544')) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $sid), 'FullControl', $inh, 'None', 'Allow')
        $acl.AddAccessRule($rule)
    }
    $acl.SetOwner($me.User)
    Set-Acl -LiteralPath $Path -AclObject $acl
}

if ($Remove) {
    if (Test-Path -LiteralPath $keyPath) { Remove-Item -LiteralPath $keyPath -Force; Write-Host "removed $keyPath" } else { Write-Host "no key file at $keyPath" }
    Write-Host 'Gemini runs now end provider_unavailable (gemini_no_key). Also delete the key in Google AI Studio if it should stop working everywhere.'
    return
}

if ($Check) {
    $runJob = Join-Path $Bin 'run-job.ps1'
    if (-not (Test-Path -LiteralPath $runJob)) { throw "no installed runner at $Bin (install-runner.ps1 first)" }
    if (-not (Test-Path -LiteralPath (Join-Path $Bin 'types\runner.geminiimage\type.json'))) { throw "$Bin has the old gemini adapter: reinstall with install-runner.ps1 -BinOnly (elevated)" }
    $k = Read-GeminiKey -Path $keyPath -CheckAcl $true
    if ($k.Problem) { throw "FAIL: $($k.Problem) $($k.Detail) at $keyPath (store the key first: run this script without -Check)" }
    $k.Key = $null
    $root2 = Join-Path ([IO.Path]::GetTempPath()) ('gemini-check-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    try {
        foreach ($d in 'queue\selftest', 'out', 'work', 'state', 'logs') { New-Item -ItemType Directory -Path (Join-Path $root2 $d) -Force | Out-Null }
        $c = [IO.File]::ReadAllText((Join-Path $Bin 'config.json')) | ConvertFrom-Json
        $c.providers.gemini.enabled = $true
        $c.providers.gemini | Add-Member -NotePropertyName keyFile -NotePropertyValue $keyPath -Force
        $c.graceSeconds = 0
        [IO.File]::WriteAllText("$root2\config.json", (ConvertTo-Json -InputObject $c -Depth 10), (New-Object Text.UTF8Encoding $false))
        $id = { 'r_gemcheck' + (-join (1..2 | ForEach-Object { 'abcdefghijklmnopqrstuvwxyz0123456789'[(Get-Random -Maximum 36)] })) }
        $textId = & $id; $imageId = & $id
        while ($imageId -eq $textId) { $imageId = & $id }
        $jobs = @(
            [ordered]@{ version = 2; runId = $textId; type = 'runner.pinggemini'; idempotencyKey = $textId; input = @{ word = 'ping' } },
            [ordered]@{ version = 2; runId = $imageId; type = 'runner.geminiimage'; idempotencyKey = $imageId; input = @{ question = 'What colour is this image?' }
                images = @(@{ mimeType = 'image/png'; data = (New-SolidColourPng 'Red') }) })
        foreach ($j in $jobs) { [IO.File]::WriteAllText("$root2\queue\selftest\$($j.runId).json", (ConvertTo-Json -InputObject $j -Depth 6 -Compress)) }
        Write-Host "running $textId (runner.pinggemini) and $imageId (runner.geminiimage) through $runJob ..."
        & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $runJob -Root $root2 -Lane background -GraceSeconds 0 -ConfigPath "$root2\config.json"
        $bad = 0
        foreach ($pair in @(@($textId, 'reply PING', { param($o) "$($o.reply)" -match '(?i)^\s*ping\s*$' }), @($imageId, 'colour red', { param($o) "$($o.colour)" -match '(?i)^\s*red\s*$' }))) {
            $runId = $pair[0]
            $out = "$root2\out\selftest\$runId.json"
            if (-not (Test-Path -LiteralPath $out)) { Write-Host "[$runId] no result"; $bad++; continue }
            $r = [IO.File]::ReadAllText($out) | ConvertFrom-Json
            Write-Host "[$runId] $($r.type): outcome=$($r.outcome) provider=$($r.provider) model=$($r.model) ms=$($r.durationMs) tokens=$($r.usage.inputTokens)/$($r.usage.outputTokens) warnings=$(@($r.warnings) -join ',')"
            $checks = [ordered]@{
                'outcome ok'                         = ($r.outcome -eq 'ok')
                'provider gemini'                    = ("$($r.provider)" -eq 'gemini')
                'no warnings (no tool, no fallback)' = (@($r.warnings).Count -eq 0)
                $pair[1]                             = ($null -ne $r.output -and (& $pair[2] $r.output))
                'work dir removed'                   = (-not (Test-Path -LiteralPath "$root2\work\$runId"))
            }
            foreach ($x in $checks.Keys) { if (-not $checks[$x]) { $bad++ }; Write-Host ("  [{0}] {1}" -f $(if ($checks[$x]) { 'ok' } else { 'FAIL' }), $x) }
            $w = @($r.warnings)
            if ($w -contains 'gemini_key_invalid' -or $w -contains 'gemini_key_rejected') { Write-Host '  Google refused the key: check it in Google AI Studio and store it again.' }
            if ($w -contains 'gemini_limit') { Write-Host '  The key is out of free-tier quota right now (429); try again later.' }
            if ($w -contains 'gemini_not_available') { Write-Host '  Google says the free tier is not available for this key or region.' }
        }
        if ($bad) {
            Write-Host (Get-Content "$root2\logs\runner.log" -Raw -ErrorAction SilentlyContinue)
            throw "FAIL ($bad check(s))"
        }
        Write-Host 'PASS: the stored key works for text and images through the installed runner. To turn gemini on: set providers.gemini.enabled to true in runner\config.json, commit, then install-runner.ps1 -BinOnly -SelfTest (elevated).'
    } finally { Remove-Item -LiteralPath $root2 -Recurse -Force -ErrorAction SilentlyContinue }
    return
}

# ---- store ----------------------------------------------------------------------------------------
if ($admin) {
    Write-Warning 'This shell is elevated. A normal PowerShell as Ve is expected; continuing (the ACL is the same).'
}
if (-not (Test-Path -LiteralPath $Root -PathType Container)) { throw "$Root does not exist (install the runner first)" }
Write-Host "Key file: $keyPath"
Write-Host 'Paste the Gemini API key from Google AI Studio (input is hidden), then press Enter.'
$sec = Read-Host -AsSecureString 'Gemini API key'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
    $plain = ConvertTo-GeminiKeyInput ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr))
    $problem = Get-GeminiKeyInputProblem $plain
    if ($problem) { throw "That does not look like a Gemini API key. $problem Nothing was stored." }
    $blob = Protect-GeminiKey $plain
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $plain = $null; $sec.Dispose()
}
$dir = Split-Path -Parent $keyPath
if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
Set-PrivateAcl $dir $true
$tmp = "$keyPath.tmp"
[IO.File]::WriteAllBytes($tmp, $blob)
Set-PrivateAcl $tmp $false
Move-Item -LiteralPath $tmp -Destination $keyPath -Force
Set-PrivateAcl $keyPath $false
$k = Read-GeminiKey -Path $keyPath -CheckAcl $true
$ok = -not $k.Problem
$k.Key = $null
if (-not $ok) { throw "stored, but it does not read back: $($k.Problem) $($k.Detail)" }
Write-Host "Stored (DPAPI, this machine only; readable by Ve, SYSTEM and Administrators). Now run: powershell -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Check"
