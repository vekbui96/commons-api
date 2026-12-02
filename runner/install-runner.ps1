<#
.SYNOPSIS
  Installs, updates, self-tests or removes the resume-tailor AI runner on server-pc.
  Run from an ELEVATED Windows PowerShell, as Ve (the task runs as the user who installs it
  unless -User says otherwise). Never run by an agent.

    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -SelfTest
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -BinOnly
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -Remove

  Install: creates <Root>\{bin,queue,out,work,state,logs} with a tight, protected ACL before any
  file goes in: SYSTEM full (commons-api runs as LocalSystem today, so this entry covers it);
  the task user (Ve) modify; -ServiceAccount modify when it is not SYSTEM; nobody else (no Users,
  no Authenticated Users, no Administrators entry; Administrators is the owner, so an elevated
  shell can still re-ACL or remove it). bin\ is read-only for SYSTEM, Ve and the service account
  and writable only by Administrators (elevated), so nothing running as Ve unelevated can change
  the prompts, flags or limits. Copies runner\ into bin\, and registers the task \Commons\resume-ai-runner:
  NO trigger (commons-api, as LocalSystem, starts it with schtasks /run), runs as -User with
  -LogonType S4U (default, no stored password) or Password (prompts), RunLevel Limited,
  MultipleInstances IgnoreNew, 30 min limit. The runner starts claude under a reduced token itself.

  -SelfTest: one canned, fake-data analyse run through the task. Checks the outcome is ok
  (so no tools but StructuredOutput, no MCP, apiKeySource none), the claude token was reduced,
  and the work dir is gone. Counts one run toward the runner's daily cap.
  -BinOnly: re-copy bin\ (scripts, prompts, schemas, config) and nothing else.
  -Remove: unregister the task and delete <Root> (transient files only; jobs live in commons.db).
#>
param(
    [string]$Root = 'D:\services\resume-ai',
    # COMPUTERNAME, not USERDOMAIN: USERDOMAIN is empty over SSH. Ve's account is local to server-pc.
    [string]$User = "$env:COMPUTERNAME\$env:USERNAME",
    [ValidateSet('S4U', 'Password')][string]$LogonType = 'S4U',
    [switch]$SelfTest,
    [switch]$BinOnly,
    [switch]$Remove,
    # commons-api's account (it writes queue\, reads out\ and bin\config.json). LocalSystem today;
    # pass e.g. 'NT SERVICE\commons-api' once the service moves off LocalSystem (plan R8).
    [string]$ServiceAccount = 'SYSTEM'
)
$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
$TaskPath = '\Commons\'
$TaskName = 'resume-ai-runner'
$Bin = Join-Path $Root 'bin'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Run this from an elevated PowerShell.' }

if ($Remove) {
    if (Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Confirm:$false
        Write-Host "unregistered $TaskPath$TaskName"
    }
    if (Test-Path -LiteralPath $Root) {
        & icacls.exe $Root /grant '*S-1-5-32-544:(OI)(CI)F' /T /C /Q | Out-Null   # owner (Administrators) re-grants itself first
        Remove-Item -LiteralPath $Root -Recurse -Force; Write-Host "removed $Root"
    }
    Write-Host 'commons-api now shows runner_not_installed; jobs stay queued.'
    return
}

function Copy-Bin {
    New-Item -ItemType Directory -Path $Bin -Force | Out-Null
    foreach ($f in 'run-job.ps1', 'lib.ps1', 'LowRights.cs', 'config.json') { Copy-Item -LiteralPath (Join-Path $Here $f) -Destination $Bin -Force }
    foreach ($d in 'prompts', 'schemas') {
        New-Item -ItemType Directory -Path (Join-Path $Bin $d) -Force | Out-Null
        Copy-Item -Path (Join-Path $Here "$d\*") -Destination (Join-Path $Bin $d) -Force
    }
    $null = [IO.File]::ReadAllText((Join-Path $Bin 'config.json')) | ConvertFrom-Json
    Write-Host "copied runner files to $Bin"
}

function Invoke-SelfTest {
    if (-not (Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue)) { throw 'The task is not registered; install first.' }
    . (Join-Path $Bin 'lib.ps1')
    $chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
    $rnd = New-Object Random
    $sfx = -join (1..10 | ForEach-Object { $chars[$rnd.Next($chars.Length)] })
    $runId = "r_st$sfx"
    $job = [ordered]@{ version = 1; runId = $runId; jobId = "j_selftest$($sfx.Substring(0, 4))"; phase = 'analyse'; createdAt = (Get-Date).ToString('o')
        input = [ordered]@{ company = 'Example Widgets'; title = 'Backend Engineer'
            posting = 'Example Widgets is hiring a backend engineer. Must have: TypeScript, Node.js, SQL. Nice to have: Kubernetes.'
            resume = @{ text = 'Sam Example. Software engineer. Built Node.js and TypeScript services at Acme Corp.'; roles = @(@{ employer = 'Acme Corp'; title = 'Software Engineer'; dates = '2021-2024' }) }
            keywords = @{ matched = @('TypeScript', 'Node.js'); missing = @('SQL', 'Kubernetes') }; coverage = @{ score = 50 }
            draft = @{ sections = @(@{ id = 'summary'; heading = 'Summary'; lines = @('Software engineer building Node.js services.') }) }
            gapQuestions = @(@{ id = 'q1'; topic = 'SQL'; prompt = 'Have you used SQL?' }); answers = @(); facts = @() } }
    $file = Join-Path $Root "queue\$runId.json"
    [IO.File]::WriteAllText("$file.tmp", ($job | ConvertTo-Json -Depth 20 -Compress)); Move-Item "$file.tmp" $file -Force
    Write-Host "self-test run $runId queued; starting the task"
    Start-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName
    $out = Join-Path $Root "out\$runId.json"
    $until = (Get-Date).AddMinutes(5)
    while (-not (Test-Path -LiteralPath $out) -and (Get-Date) -lt $until) { Start-Sleep -Seconds 2 }
    if (-not (Test-Path -LiteralPath $out)) {
        Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
        throw "no result within 5 minutes; see $Root\logs\runner.log and the task's last result (Get-ScheduledTaskInfo)"
    }
    $r = [IO.File]::ReadAllText($out) | ConvertFrom-Json
    Remove-Item -LiteralPath $out -Force
    $checks = [ordered]@{
        'outcome ok (tools, MCP and apiKeySource checked by the runner)' = ($r.outcome -eq 'ok')
        'claude was started'                                             = ($r.started -eq $true)
        'claude token reduced'                                           = (Test-TokenReduced "$($r.tokenState)")
        'work dir removed'                                               = (-not (Test-Path -LiteralPath (Join-Path $Root "work\$runId")))
        'analyse output has questions'                                   = ($null -ne $r.output -and $r.output.PSObject.Properties.Name -contains 'questions')
    }
    Write-Host "outcome=$($r.outcome) model=$($r.model) budget=$($r.budget) turns=$($r.turns) ms=$($r.durationMs)"
    Write-Host "token: $($r.tokenState)"
    $bad = 0
    foreach ($k in $checks.Keys) { $ok = $checks[$k]; if (-not $ok) { $bad++ }; Write-Host ("  [{0}] {1}" -f $(if ($ok) { 'ok' } else { 'FAIL' }), $k) }
    if ($bad) {
        if ($r.outcome -eq 'claude_not_logged_in') { Write-Host "Claude Code is not logged in for $User. Run 'claude' as that user, /login with the Max account, and try again." }
        if ($LogonType -eq 'S4U') { Write-Host 'If the login exists but the task cannot read it, reinstall with -LogonType Password.' }
        throw "self-test failed ($bad check(s))"
    }
    Write-Host 'self-test passed'
}

if ($BinOnly) { Copy-Bin; return }
if ($SelfTest) { Invoke-SelfTest; return }

# ---- folders and ACLs ------------------------------------------------------------------------------
New-Item -ItemType Directory -Path $Root -Force | Out-Null
New-Item -ItemType Directory -Path $Bin -Force | Out-Null
$sid = (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier]).Value
$svcSid = (New-Object Security.Principal.NTAccount($ServiceAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
$rootGrants = @('*S-1-5-18:(OI)(CI)F', "*${sid}:(OI)(CI)M")
$binGrants = @('*S-1-5-18:(OI)(CI)RX', '*S-1-5-32-544:(OI)(CI)F', "*${sid}:(OI)(CI)RX")
if ($svcSid -ne 'S-1-5-18') { $rootGrants += "*${svcSid}:(OI)(CI)M"; $binGrants += "*${svcSid}:(OI)(CI)RX" }
& icacls.exe $Root /setowner '*S-1-5-32-544' /C /Q | Out-Null
& icacls.exe $Root /inheritance:r /grant:r @rootGrants /C /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed on $Root" }
& icacls.exe $Bin /inheritance:r /grant:r @binGrants /C /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed on $Bin" }
foreach ($p in @($Root, $Bin)) {
    $broad = (Get-Acl -LiteralPath $p).Access | Where-Object { @('BUILTIN\Users', 'NT AUTHORITY\Authenticated Users', 'Everyone') -contains "$($_.IdentityReference)" }
    if ($broad) { throw "$p is still readable by $($broad[0].IdentityReference)" }
}
foreach ($d in 'queue', 'out', 'work', 'state', 'logs') { New-Item -ItemType Directory -Path (Join-Path $Root $d) -Force | Out-Null }
Copy-Bin
Write-Host "ACL on ${Root}:"; & icacls.exe $Root
Write-Host "ACL on ${Bin}:"; & icacls.exe $Bin

# ---- the task ----------------------------------------------------------------------------------------
$claude = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
if (-not (Test-Path -LiteralPath $claude)) { Write-Warning "claude.exe not found at $claude (the runner looks there under $User's profile)" }
$argument = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Bin\run-job.ps1`" -Root `"$Root`""
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argument -WorkingDirectory $Bin
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType $LogonType -RunLevel Limited
$task = New-ScheduledTask -Action $action -Settings $settings -Principal $principal `
    -Description 'Resume tailor AI runner (commons-api starts it; no trigger). Runs one tool-less claude -p per queued run on the owner''s Claude login. See D:\projects\commons-api\runner\README.md'
if ($LogonType -eq 'Password') {
    $sec = Read-Host -AsSecureString "Password for $User (stored by Task Scheduler)"
    $pw = (New-Object System.Net.NetworkCredential('', $sec)).Password
    Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -InputObject $task -User $User -Password $pw -Force | Out-Null
} else {
    Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -InputObject $task -Force | Out-Null
}
Write-Host "registered $TaskPath$TaskName (no trigger, $LogonType as $User, IgnoreNew, 30 min)"
Write-Host "Next: powershell -NoProfile -ExecutionPolicy Bypass -File `"$Here\install-runner.ps1`" -SelfTest"
