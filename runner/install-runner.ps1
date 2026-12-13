<#
.SYNOPSIS
  Installs, updates, self-tests or removes the AI runner on server-pc (resume-tailor today; hub types
  are installed too but stay unused until the hub's `via: runner` switch). Run from an ELEVATED
  Windows PowerShell, as Ve (the tasks run as the user who installs them unless -User says
  otherwise). Never run by an agent.

    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -SelfTest
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -BinOnly
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -BinOnly -SelfTest
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -Remove

  Install: creates <Root>\{bin,queue,out,work,state,logs} with a tight, protected ACL before any
  file goes in: SYSTEM full (commons-api runs as LocalSystem today, so this entry covers it);
  the task user (Ve) modify; -ServiceAccount modify when it is not SYSTEM; nobody else (no Users,
  no Authenticated Users, no Administrators entry; Administrators is the owner, so an elevated
  shell can still re-ACL or remove it). bin\ is read-only for SYSTEM, Ve and the service account
  and writable only by Administrators (elevated), so nothing running as Ve unelevated can change
  the prompts, schemas, types, flags or limits. Copies the runner and every job type into bin\
  (bin\types\<type>\ from this repo's runner\types and from each extra -TypeSources folder, all
  validated first: a type asking for Bash, PowerShell, file, agent or MCP tools stops the install).
  The previous bin\ is kept as bin.prev\ (same ACL).

  Registers two on-demand tasks, both with NO trigger, as -User with -LogonType S4U (default, no
  stored password) or Password (prompts), RunLevel Limited, MultipleInstances IgnoreNew:
    \Commons\resume-ai-runner   -Lane interactive, 30 min limit (commons-api starts it as LocalSystem)
    \AI\runner-background        -Lane background, 2 h limit (the hub starts it as Ve; Ve gets run access)
  The runner starts claude under a reduced token itself: the loop kit's LUA launcher (LowRights.cs,
  pinned by hash in kit.lock.json), which must read back elevated=0, Administrators deny-only and
  Medium integrity, or claude is never resumed.

  -SelfTest [-Lane interactive|background|both]: canned, fake-data runs through the real tasks
  (interactive: resume.analyse; background: runner.ping on Haiku, runner.pingcodex on codex when codex is
  on, and runner.privatecheck: a private type naming only codex must end provider_not_allowed while codex
  may not receive private data; runner.pinggemini and runner.geminiimage (a generated red PNG) on gemini
  when gemini is on; runner.privategemini, a
  private type naming only gemini, must always end provider_not_allowed). Checks the outcome is ok
  (so the tools, MCP and apiKeySource checks passed), the claude token was reduced and the work dir
  is gone. Each counts one run toward its type's daily cap.
  Every install and -BinOnly also (re)creates <Root>\policy\ (Ve's private-data switch; Install-PrivacyPolicy)
  with its protected ACL, keeping Ve's current choice.
  -BinOnly: re-copy bin\ (scripts, config, types), the policy folder's ACL and any missing caller folders
  (queue\<caller>, out\<caller> for each caller in lib.ps1), nothing else.
  -DryRun: validate the types, config.json and the launcher pin, and list what -BinOnly would add, change
  or remove. Changes nothing; needs no elevation:
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-api\runner\install-runner.ps1 -DryRun
  -BinOnly -SelfTest: re-copy bin\, then the self-test on -Lane (default both); if any check fails,
  bin\ is restored from bin.prev\ (the bin\ that was there before) and the script stops with an error.
  Copy-Bin refuses a config.json whose providers block is invalid (unknown provider, bad cap, an
  ollama baseUrl that is not loopback / LAN / tailnet, a codex exe that is not an absolute .exe).
  -Remove: unregister both tasks and delete <Root> (transient files only; jobs live in commons.db).
#>
param(
    [string]$Root = 'D:\services\resume-ai',
    # COMPUTERNAME, not USERDOMAIN: USERDOMAIN is empty over SSH. Ve's account is local to server-pc.
    [string]$User = "$env:COMPUTERNAME\$env:USERNAME",
    [ValidateSet('S4U', 'Password')][string]$LogonType = 'S4U',
    [switch]$SelfTest,
    [ValidateSet('interactive', 'background', 'both')][string]$Lane = 'both',
    [switch]$BinOnly,
    # Validate and list what -BinOnly would change; changes nothing, needs no elevation.
    [switch]$DryRun,
    [switch]$Remove,
    # Extra job-type folders (other callers' repos). Types from these may only serve the hub caller.
    [string[]]$TypeSources = @('D:\hub\ai-types'),
    # commons-api's account (it writes queue\, reads out\ and bin\config.json). LocalSystem today;
    # pass e.g. 'NT SERVICE\commons-api' once the service moves off LocalSystem (plan R8).
    [string]$ServiceAccount = 'SYSTEM'
)
$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
$Tasks = @{
    interactive = @{ Path = '\Commons\'; Name = 'resume-ai-runner'; LimitMinutes = 30; MaxMinutes = 25
        Description = 'AI runner, interactive lane (resume tailor; commons-api starts it, no trigger). One claude -p per queued run on the owner''s Claude login, reduced token. See D:\projects\commons-api\runner\README.md' }
    background  = @{ Path = '\AI\'; Name = 'runner-background'; LimitMinutes = 120; MaxMinutes = 60
        Description = 'AI runner, background lane (hub jobs; the hub starts it, no trigger). One claude -p per queued run on the owner''s Claude login, reduced token. See D:\projects\commons-api\runner\README.md' }
}
$Bin = Join-Path $Root 'bin'
$BinPrev = Join-Path $Root 'bin.prev'
. (Join-Path $Here 'lib.ps1')

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin -and -not $DryRun) { throw 'Run this from an elevated PowerShell (or use -DryRun).' }

function Get-Task { param($t) Get-ScheduledTask -TaskPath $t.Path -TaskName $t.Name -ErrorAction SilentlyContinue }

if ($Remove) {
    foreach ($t in $Tasks.Values) {
        if (Get-Task $t) { Unregister-ScheduledTask -TaskPath $t.Path -TaskName $t.Name -Confirm:$false; Write-Host "unregistered $($t.Path)$($t.Name)" }
    }
    if (Test-Path -LiteralPath $Root) {
        & icacls.exe $Root /grant '*S-1-5-32-544:(OI)(CI)F' /T /C /Q | Out-Null   # owner (Administrators) re-grants itself first
        Remove-Item -LiteralPath $Root -Recurse -Force; Write-Host "removed $Root"
    }
    Write-Host 'commons-api now shows runner_not_installed; jobs stay queued.'
    return
}

$sid = (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier]).Value
$svcSid = (New-Object Security.Principal.NTAccount($ServiceAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
$rootGrants = @('*S-1-5-18:(OI)(CI)F', "*${sid}:(OI)(CI)M")
$binGrants = @('*S-1-5-18:(OI)(CI)RX', '*S-1-5-32-544:(OI)(CI)F', "*${sid}:(OI)(CI)RX")
if ($svcSid -ne 'S-1-5-18') { $rootGrants += "*${svcSid}:(OI)(CI)M"; $binGrants += "*${svcSid}:(OI)(CI)RX" }

function Set-BinAcl {
    param([string]$Path)
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
    & icacls.exe $Path /inheritance:r /grant:r @binGrants /C /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed on $Path" }
}

# <Root>\policy\: Ve's private-data switch (private-data.json) and its change log (changes.jsonl), written
# by commons-api only. Protected ACL: SYSTEM and Administrators full, the service account modify when it is
# an NT SERVICE\ account, Ve read and execute. Never resets Ve's choice: an existing private-data.json is
# kept; a missing one starts with every provider off. Verified with the runner's own trust check.
function Install-PrivacyPolicy {
    $dir = Join-Path $Root 'policy'
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $inh = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $prop = [Security.AccessControl.PropagationFlags]::None
    $ds = New-Object Security.AccessControl.DirectorySecurity
    $ds.SetAccessRuleProtection($true, $false)
    $ds.SetOwner((New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544'))
    $grant = { param([string]$s, [string]$r)
        $ds.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $s), [Security.AccessControl.FileSystemRights]$r, $inh, $prop, 'Allow'))) }
    & $grant 'S-1-5-18' 'FullControl'
    & $grant 'S-1-5-32-544' 'FullControl'
    & $grant $sid 'ReadAndExecute'
    if ($svcSid -ne 'S-1-5-18') {
        if ($svcSid -match '^S-1-5-80-') { & $grant $svcSid 'Modify' }
        else { & $grant $svcSid 'ReadAndExecute'; Write-Warning "$ServiceAccount is not SYSTEM or an NT SERVICE\ account: it may read the private-data switch but not change it" }
    }
    Set-Acl -LiteralPath $dir -AclObject $ds
    $file = Join-Path $dir 'private-data.json'
    if (-not (Test-Path -LiteralPath $file)) {
        $init = [ordered]@{ version = 1; providers = [ordered]@{ codex = $false; ollama = $false }; updatedAt = (Get-Date).ToUniversalTime().ToString('o'); updatedBy = 'install' }
        [IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $init -Depth 5), (New-Object Text.UTF8Encoding $false))
        Write-Host "created $file (every non-claude provider off)"
    }
    # Files inside take the folder's ACL and an Administrators owner (drops anything added by hand).
    foreach ($f in @(Get-ChildItem -LiteralPath $dir -Force)) {
        & icacls.exe $f.FullName /reset /C /Q | Out-Null
        & icacls.exe $f.FullName /setowner '*S-1-5-32-544' /C /Q | Out-Null
    }
    $pol = Read-PrivateDataPolicy -Dir $dir -CheckAcl $true
    if ($pol.Problem) { throw "private-data policy at $dir is not trusted after install: $($pol.Problem) $($pol.Detail)" }
    $state = @($script:PrivateDataProviders | ForEach-Object { "$_=$(if ($pol.Allowed[$_]) { 'allowed' } else { 'off' })" })
    Write-Host "private data (claude always): $($state -join ', ')  [$file; Ve flips it in private Commons]"
}

# Every type folder to install, validated. Returns @{ <name> = <dir> }; throws on any problem.
function Get-TypeFolders {
    $found = @{}; $problems = @()
    $sources = @(@{ Dir = (Join-Path $Here 'types'); Callers = @($script:Callers.Keys) }) +
        @($TypeSources | Where-Object { $_ } | ForEach-Object { @{ Dir = $_; Callers = @('hub') } })
    foreach ($s in $sources) {
        if (-not (Test-Path -LiteralPath $s.Dir -PathType Container)) { Write-Warning "no job types at $($s.Dir) (skipped)"; continue }
        foreach ($d in (Get-ChildItem -LiteralPath $s.Dir -Directory | Sort-Object Name)) {
            $r = Test-TypeDefinition $d.FullName
            if (-not $r.Ok) { $problems += @($r.Problems | ForEach-Object { "$($d.Name): $_" }); continue }
            foreach ($c in @($r.Type.callers)) { if ($s.Callers -notcontains "$c") { $problems += "$($d.Name): a type from $($s.Dir) may not serve caller '$c'" } }
            if ($found.ContainsKey($d.Name)) { $problems += "$($d.Name): defined twice ($($found[$d.Name]) and $($d.FullName))" }
            $found[$d.Name] = $d.FullName
        }
    }
    if ($problems.Count) { throw ("job types refused:`n  " + ($problems -join "`n  ")) }
    if (-not $found.ContainsKey('resume.analyse') -or -not $found.ContainsKey('resume.rewrite')) { throw 'the resume types are missing' }
    return $found
}

function Copy-Bin {
    $types = Get-TypeFolders
    $cfg = [IO.File]::ReadAllText((Join-Path $Here 'config.json')) | ConvertFrom-Json
    $provProblems = @(Test-ProviderConfig $cfg)
    if ($provProblems.Count) { throw ("config.json providers refused:`n  " + ($provProblems -join "`n  ")) }
    # The launcher is the loop kit's, pinned by hash: refuse to install a hand-edited LowRights.cs.
    $pin = Test-KitPin $Here
    if ($pin) { throw "launcher pin: $pin (resync with the kit's sync-kit.ps1, never edit by hand)" }
    # Keep the current bin\ as bin.prev\ (elevated-only, like bin\).
    if (Test-Path -LiteralPath (Join-Path $Bin 'run-job.ps1')) {
        if (Test-Path -LiteralPath $BinPrev) { Remove-Item -LiteralPath $BinPrev -Recurse -Force }
        Set-BinAcl $BinPrev
        Copy-Item -Path (Join-Path $Bin '*') -Destination $BinPrev -Recurse -Force
    }
    Set-BinAcl $Bin
    $want = @('run-job.ps1', 'lib.ps1', 'providers.ps1', 'LowRights.cs', 'kit.lock.json', 'verify-kit.ps1', 'config.json', 'types')
    foreach ($f in @($want | Where-Object { $_ -ne 'types' })) { Copy-Item -LiteralPath (Join-Path $Here $f) -Destination $Bin -Force }
    $tDir = Join-Path $Bin 'types'
    New-Item -ItemType Directory -Path $tDir -Force | Out-Null
    foreach ($n in $types.Keys) {
        $dst = Join-Path $tDir $n
        New-Item -ItemType Directory -Path $dst -Force | Out-Null
        foreach ($f in 'type.json', 'prompt.md', 'schema.json') { Copy-Item -LiteralPath (Join-Path $types[$n] $f) -Destination $dst -Force }
        Get-ChildItem -LiteralPath $dst | Where-Object { @('type.json', 'prompt.md', 'schema.json') -notcontains $_.Name } | Remove-Item -Recurse -Force
    }
    # Drop what is no longer shipped (v1's prompts\ and schemas\, removed types).
    Get-ChildItem -LiteralPath $tDir -Directory | Where-Object { -not $types.ContainsKey($_.Name) } | Remove-Item -Recurse -Force
    Get-ChildItem -LiteralPath $Bin | Where-Object { $want -notcontains $_.Name } | Remove-Item -Recurse -Force
    $check = Get-AiTypes $tDir
    if ($check.Problems.Count -or $check.Types.Count -ne $types.Count) { throw "installed types do not validate: $($check.Problems -join '; ')" }
    $pin = Test-KitPin $Bin
    if ($pin) { throw "installed launcher pin: $pin" }
    Write-Host "copied the runner and $($types.Count) job type(s) to $Bin ($((@($types.Keys) | Sort-Object) -join ', '))"
    $on = @($script:Providers | ForEach-Object { $s = Get-ProviderSettings $cfg $_; "$_=$(if ($s.enabled -eq $true) { 'on' } else { 'off' })" })
    Write-Host "providers: $($on -join ', ')"
}

# Puts bin.prev\ back as bin\ (after a failed -BinOnly -SelfTest).
function Restore-BinPrev {
    if (-not (Test-Path -LiteralPath (Join-Path $BinPrev 'run-job.ps1'))) { throw "no $BinPrev to restore from; bin\ left as is" }
    Get-ChildItem -LiteralPath $Bin | Remove-Item -Recurse -Force
    Copy-Item -Path (Join-Path $BinPrev '*') -Destination $Bin -Recurse -Force
    $pin = Test-KitPin $Bin
    if ($pin) { throw "restored bin\ fails its launcher pin: $pin" }
    Write-Host "restored $Bin from $BinPrev"
}

# Ve (unelevated, from the hub) must be able to start the background task: read + execute on it.
function Grant-TaskRun {
    param($t)
    $svc = New-Object -ComObject Schedule.Service; $svc.Connect()
    $comTask = $svc.GetFolder($t.Path.TrimEnd('\')).GetTask($t.Name)
    $sd = $comTask.GetSecurityDescriptor(4)   # DACL only
    if ($sd -notmatch [regex]::Escape(";;;$sid)")) {
        $comTask.SetSecurityDescriptor($sd + "(A;;GRGX;;;$sid)", 0)
        Write-Host "granted $User run access on $($t.Path)$($t.Name)"
    }
    if ($comTask.GetSecurityDescriptor(4) -notmatch [regex]::Escape(";;;$sid)")) { throw "could not grant $User run access on $($t.Path)$($t.Name)" }
}

function Register-LaneTask {
    param([string]$LaneName)
    $t = $Tasks[$LaneName]
    $argument = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Bin\run-job.ps1`" -Root `"$Root`" -Lane $LaneName -MaxMinutes $($t.MaxMinutes)"
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argument -WorkingDirectory $Bin
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes $t.LimitMinutes) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType $LogonType -RunLevel Limited
    $taskDef = New-ScheduledTask -Action $action -Settings $settings -Principal $principal -Description $t.Description
    if ($LogonType -eq 'Password') {
        if (-not $script:pw) {
            $sec = Read-Host -AsSecureString "Password for $User (stored by Task Scheduler)"
            $script:pw = (New-Object System.Net.NetworkCredential('', $sec)).Password
        }
        Register-ScheduledTask -TaskPath $t.Path -TaskName $t.Name -InputObject $taskDef -User $User -Password $script:pw -Force | Out-Null
    } else {
        Register-ScheduledTask -TaskPath $t.Path -TaskName $t.Name -InputObject $taskDef -Force | Out-Null
    }
    if ($LaneName -eq 'background') { Grant-TaskRun $t }
    Write-Host "registered $($t.Path)$($t.Name) (lane $LaneName, no trigger, $LogonType as $User, IgnoreNew, $($t.LimitMinutes) min)"
}

function Wait-Result {
    param([string]$Out, [string]$QueueFile, [int]$Minutes = 5)
    $until = (Get-Date).AddMinutes($Minutes)
    while (-not (Test-Path -LiteralPath $Out) -and (Get-Date) -lt $until) { Start-Sleep -Seconds 2 }
    if (-not (Test-Path -LiteralPath $Out)) {
        Remove-Item -LiteralPath $QueueFile -Force -ErrorAction SilentlyContinue
        throw "no result within $Minutes minutes; see $Root\logs\runner.log and the task's last result (Get-ScheduledTaskInfo)"
    }
    $r = [IO.File]::ReadAllText($Out) | ConvertFrom-Json
    Remove-Item -LiteralPath $Out -Force
    return $r
}

function Show-Checks {
    param($r, $checks, [string]$LaneName)
    Write-Host "[$LaneName] outcome=$($r.outcome) type=$($r.type) model=$($r.model) budget=$($r.budget) turns=$($r.turns) ms=$($r.durationMs)"
    Write-Host "[$LaneName] token: $($r.tokenState)"
    $bad = 0
    foreach ($k in $checks.Keys) { $ok = $checks[$k]; if (-not $ok) { $bad++ }; Write-Host ("  [{0}] {1}" -f $(if ($ok) { 'ok' } else { 'FAIL' }), $k) }
    if ($bad) {
        if ($r.outcome -eq 'claude_not_logged_in') { Write-Host "Claude Code is not logged in for $User. Run 'claude' as that user, /login with the Max account, and try again." }
        if ($r.outcome -eq 'budget_hold') { Write-Host 'The plan budget says hold; try again when it clears.' }
        if ($LogonType -eq 'S4U') { Write-Host 'If the login exists but the task cannot read it, reinstall with -LogonType Password.' }
        throw "self-test failed on the $LaneName lane ($bad check(s))"
    }
    Write-Host "[$LaneName] self-test passed"
}

function New-SelfTestId {
    $chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
    $rnd = New-Object Random
    return (-join (1..10 | ForEach-Object { $chars[$rnd.Next($chars.Length)] }))
}

function Invoke-SelfTestInteractive {
    $t = $Tasks.interactive
    if (-not (Get-Task $t)) { throw "$($t.Path)$($t.Name) is not registered; install first." }
    $sfx = New-SelfTestId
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
    Write-Host "[interactive] self-test run $runId queued; starting $($t.Path)$($t.Name)"
    Start-ScheduledTask -TaskPath $t.Path -TaskName $t.Name
    $r = Wait-Result -Out (Join-Path $Root "out\$runId.json") -QueueFile $file
    Show-Checks $r ([ordered]@{
            'outcome ok (tools, MCP and apiKeySource checked by the runner)' = ($r.outcome -eq 'ok')
            'claude was started'                                             = ($r.started -eq $true)
            'claude token elevated=0'                                        = ("$($r.tokenState)" -match '^elevated=0 ')
            'claude token Administrators deny-only'                          = ("$($r.tokenState)" -match '(^| )adminState=deny-only( |$)')
            'claude token reduced (Medium, standard privileges)'             = (Test-TokenReduced "$($r.tokenState)")
            'work dir removed'                                               = (-not (Test-Path -LiteralPath (Join-Path $Root "work\$runId")))
            'type resume.analyse'                                            = ("$($r.type)" -eq 'resume.analyse')
            'analyse output has questions'                                   = ($null -ne $r.output -and $r.output.PSObject.Properties.Name -contains 'questions')
        }) 'interactive'
}

# Queues one v2 self-test run of a type on the background lane, starts the lane and returns the result.
function Invoke-SelfTestRun {
    param([string]$TypeName, [string]$Tag, [hashtable]$RunInput = @{ word = 'ping' }, [object[]]$Images = @())
    $t = $Tasks.background
    if (-not (Get-Task $t)) { throw "$($t.Path)$($t.Name) is not registered; install first." }
    $runId = "r_st$(New-SelfTestId)"
    $job = [ordered]@{ version = 2; runId = $runId; type = $TypeName; idempotencyKey = $runId; input = $RunInput }
    if (@($Images).Count -gt 0) { $job.images = @($Images) }
    $dir = Join-Path $Root 'queue\selftest'
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $file = Join-Path $dir "$runId.json"
    [IO.File]::WriteAllText("$file.tmp", ($job | ConvertTo-Json -Depth 5 -Compress)); Move-Item "$file.tmp" $file -Force
    Write-Host "[$Tag] self-test run $runId ($TypeName) queued; starting $($t.Path)$($t.Name)"
    Start-ScheduledTask -TaskPath $t.Path -TaskName $t.Name
    $r = Wait-Result -Out (Join-Path $Root "out\selftest\$runId.json") -QueueFile $file
    $r | Add-Member -NotePropertyName selfTestRunId -NotePropertyValue $runId -Force
    return $r
}

function Invoke-SelfTestBackground {
    $r = Invoke-SelfTestRun 'runner.ping' 'background'
    $runId = $r.selfTestRunId
    Show-Checks $r ([ordered]@{
            'outcome ok (tools, MCP and apiKeySource checked by the runner)' = ($r.outcome -eq 'ok')
            'claude was started'                                             = ($r.started -eq $true)
            'claude token elevated=0'                                        = ("$($r.tokenState)" -match '^elevated=0 ')
            'claude token Administrators deny-only'                          = ("$($r.tokenState)" -match '(^| )adminState=deny-only( |$)')
            'claude token reduced (Medium, standard privileges)'             = (Test-TokenReduced "$($r.tokenState)")
            'work dir removed'                                               = (-not (Test-Path -LiteralPath (Join-Path $Root "work\$runId")))
            'v2 result on the background lane'                               = ($r.version -eq 2 -and "$($r.lane)" -eq 'background' -and "$($r.type)" -eq 'runner.ping')
            'provider claude (through the provider layer)'                   = ("$($r.provider)" -eq 'claude')
            'ping answered'                                                  = ("$($r.output.reply)" -match '(?i)^\s*ping\s*$')
        }) 'background'
}

# codex exec under the reduced token on Ve's ChatGPT sign-in (skipped while codex is off in config.json).
function Invoke-SelfTestCodex {
    $cfg = [IO.File]::ReadAllText((Join-Path $Bin 'config.json')) | ConvertFrom-Json
    if ((Get-ProviderSettings $cfg 'codex').enabled -ne $true) { Write-Host '[codex] skipped: providers.codex.enabled is false'; return }
    # Every feature the runner disables must exist in the installed codex and read back false.
    $exe = Get-CodexExe (Get-ProviderSettings $cfg 'codex')
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "[codex] codex.exe not found at $exe" }
    $fargs = @(); foreach ($f in $script:CodexDisabledFeatures) { $fargs += @('--disable', $f) }
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'   # PS 5.1 wraps native stderr lines as errors
    try { $flist = @(& $exe @fargs features list 2>&1 | ForEach-Object { "$_" }) } finally { $ErrorActionPreference = $eap }
    if ($LASTEXITCODE -ne 0) { throw "[codex] codex refused the --disable list: $(($flist | Select-Object -First 2) -join ' ')" }
    foreach ($f in $script:CodexDisabledFeatures) {
        $row = @($flist | Where-Object { $_ -match "^$([regex]::Escape($f))\s" })
        if ($row.Count -ne 1 -or $row[0] -notmatch '\sfalse\s*$') { throw "[codex] feature $f is not off with --disable (codex features list)" }
    }
    Write-Host "[codex] features off: $($script:CodexDisabledFeatures -join ', ')"
    $r = Invoke-SelfTestRun 'runner.pingcodex' 'codex'
    $runId = $r.selfTestRunId
    if ($r.outcome -ne 'ok') { Write-Host "[codex] warnings: $(@($r.warnings) -join ', '); see $Root\logs\runner.log" }
    Show-Checks $r ([ordered]@{
            'outcome ok'                                         = ($r.outcome -eq 'ok')
            'provider codex, model gpt-6.2-sol'                  = ("$($r.provider)" -eq 'codex' -and "$($r.model)" -eq 'gpt-6.2-sol')
            'codex was started'                                  = ($r.started -eq $true)
            'codex token elevated=0'                             = ("$($r.tokenState)" -match '^elevated=0 ')
            'codex token Administrators deny-only'               = ("$($r.tokenState)" -match '(^| )adminState=deny-only( |$)')
            'codex token reduced (Medium, standard privileges)'  = (Test-TokenReduced "$($r.tokenState)")
            'no tool, MCP or app items (no codex_tool:*)'        = (@($r.warnings | Where-Object { "$_" -like 'codex_tool:*' }).Count -eq 0)
            'no API key, no fallback (no warnings)'              = (@($r.warnings).Count -eq 0)
            'work dir removed'                                   = (-not (Test-Path -LiteralPath (Join-Path $Root "work\$runId")))
            'ping answered'                                      = ("$($r.output.reply)" -match '(?i)^\s*ping\s*$')
        }) 'codex'
}

# The private-data switch: the policy is installed and trusted, and while codex may not receive private
# data a private type that names only codex never reaches it (provider_not_allowed, nothing started).
function Invoke-SelfTestPrivate {
    $pol = Read-PrivateDataPolicy -Dir (Join-Path $Root 'policy') -CheckAcl $true
    if ($pol.Problem) { throw "private-data policy: $($pol.Problem) $($pol.Detail)" }
    if ($pol.Allowed.codex -eq $true) { Write-Host '[private] codex may receive private data (Ve switched it on): the never-reaches-codex run is skipped'; return }
    $r = Invoke-SelfTestRun 'runner.privatecheck' 'private'
    $w = @($r.warnings | ForEach-Object { "$_" })
    Show-Checks $r ([ordered]@{
            'outcome provider_not_allowed'                     = ($r.outcome -eq 'provider_not_allowed')
            'nothing started, no provider'                     = ($r.started -eq $false -and $null -eq $r.provider)
            'warning codex_private_not_allowed'                = ($w -contains 'codex_private_not_allowed')
            'the runner trusts the policy (no private_policy_*)' = (@($w | Where-Object { $_ -like 'private_policy_*' }).Count -eq 0)
        }) 'private'
}

# The Gemini API on Ve's free-tier key, from the real S4U task (so the DPAPI key file is proven readable
# there): a text ping and a generated red PNG (skipped while gemini is off in config.json; gemini-key.ps1
# -Check proves the key before Ve turns it on).
function Invoke-SelfTestGemini {
    $cfg = [IO.File]::ReadAllText((Join-Path $Bin 'config.json')) | ConvertFrom-Json
    $set = Get-ProviderSettings $cfg 'gemini'
    if ($set.enabled -ne $true) { Write-Host '[gemini] skipped: providers.gemini.enabled is false'; return }
    $r = Invoke-SelfTestRun 'runner.pinggemini' 'gemini'
    $runId = $r.selfTestRunId
    if ($r.outcome -ne 'ok') { Write-Host "[gemini] warnings: $(@($r.warnings) -join ', '); see $Root\logs\runner.log" }
    Show-Checks $r ([ordered]@{
            'outcome ok'                                   = ($r.outcome -eq 'ok')
            'provider gemini'                              = ("$($r.provider)" -eq 'gemini')
            'gemini was called'                            = ($r.started -eq $true)
            'no tool call, key readable (no warnings)'     = (@($r.warnings).Count -eq 0)
            'work dir removed'                             = (-not (Test-Path -LiteralPath (Join-Path $Root "work\$runId")))
            'ping answered'                                = ("$($r.output.reply)" -match '(?i)^\s*ping\s*$')
        }) 'gemini'
    $r = Invoke-SelfTestRun 'runner.geminiimage' 'gemini-image' @{ question = 'What colour is this image?' } @(@{ mimeType = 'image/png'; data = (New-SolidColourPng 'Red') })
    $runId = $r.selfTestRunId
    if ($r.outcome -ne 'ok') { Write-Host "[gemini-image] warnings: $(@($r.warnings) -join ', '); see $Root\logs\runner.log" }
    Show-Checks $r ([ordered]@{
            'outcome ok'                                   = ($r.outcome -eq 'ok')
            'provider gemini'                              = ("$($r.provider)" -eq 'gemini')
            'no warnings'                                  = (@($r.warnings).Count -eq 0)
            'work dir removed'                             = (-not (Test-Path -LiteralPath (Join-Path $Root "work\$runId")))
            'colour named red'                             = ("$($r.output.colour)" -match '(?i)^\s*red\s*$')
        }) 'gemini-image'
}

# Gemini never gets private data: a private type naming only gemini ends provider_not_allowed with nothing
# started, whatever the policy file says. Runs every time (it never reaches a model).
function Invoke-SelfTestPrivateGemini {
    $r = Invoke-SelfTestRun 'runner.privategemini' 'private-gemini'
    $w = @($r.warnings | ForEach-Object { "$_" })
    Show-Checks $r ([ordered]@{
            'outcome provider_not_allowed'      = ($r.outcome -eq 'provider_not_allowed')
            'nothing started, no provider'      = ($r.started -eq $false -and $null -eq $r.provider)
            'warning gemini_private_not_allowed' = ($w -contains 'gemini_private_not_allowed')
        }) 'private-gemini'
}

function Invoke-SelfTests {
    if ($Lane -ne 'background') { Invoke-SelfTestInteractive }
    if ($Lane -ne 'interactive') { Invoke-SelfTestBackground; Invoke-SelfTestCodex; Invoke-SelfTestPrivate; Invoke-SelfTestGemini; Invoke-SelfTestPrivateGemini }
}

# The runner's folders: queue\<caller> and out\<caller> for every caller in lib.ps1's $script:Callers, plus
# the fixed ones. They inherit <Root>'s protected ACL. Every install and -BinOnly creates the missing ones, so a
# new caller (studio, 2026-12-12) needs no full reinstall.
function Get-RunnerFolders {
    $d = @('queue', 'out', 'work', 'state', 'logs', 'state\ratelimit')
    foreach ($c in $script:Callers.Values) { if ($c.Dir) { $d += "queue\$($c.Dir)"; $d += "out\$($c.Dir)" } }
    return $d
}
function New-RunnerFolders {
    foreach ($d in Get-RunnerFolders) {
        $p = Join-Path $Root $d
        if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null; Write-Host "created $p" }
    }
}

# -DryRun: validate everything Copy-Bin would and list what -BinOnly would add, change or remove. Changes
# nothing and needs no elevation.
function Invoke-DryRun {
    $types = Get-TypeFolders
    $cfg = [IO.File]::ReadAllText((Join-Path $Here 'config.json')) | ConvertFrom-Json
    $provProblems = @(Test-ProviderConfig $cfg)
    if ($provProblems.Count) { throw ("config.json providers refused:`n  " + ($provProblems -join "`n  ")) }
    $pin = Test-KitPin $Here
    if ($pin) { throw "launcher pin: $pin" }
    Write-Host "dry run: $($types.Count) job type(s) validate; config.json providers and the launcher pin are fine"
    $tDir = Join-Path $Bin 'types'
    $changes = 0
    foreach ($n in (@($types.Keys) | Sort-Object)) {
        $dst = Join-Path $tDir $n
        if (-not (Test-Path -LiteralPath $dst)) { Write-Host "  + type $n"; $changes++; continue }
        foreach ($f in 'type.json', 'prompt.md', 'schema.json') {
            $b = Join-Path $dst $f
            if (-not (Test-Path -LiteralPath $b) -or (Get-FileHash -LiteralPath (Join-Path $types[$n] $f)).Hash -ne (Get-FileHash -LiteralPath $b).Hash) {
                Write-Host "  ~ type $n ($f)"; $changes++
            }
        }
    }
    if (Test-Path -LiteralPath $tDir) {
        foreach ($d in (Get-ChildItem -LiteralPath $tDir -Directory)) { if (-not $types.ContainsKey($d.Name)) { Write-Host "  - type $($d.Name)"; $changes++ } }
    }
    foreach ($f in 'run-job.ps1', 'lib.ps1', 'providers.ps1', 'LowRights.cs', 'kit.lock.json', 'verify-kit.ps1', 'config.json') {
        $b = Join-Path $Bin $f
        if (-not (Test-Path -LiteralPath $b)) { Write-Host "  + $f"; $changes++ }
        elseif ((Get-FileHash -LiteralPath (Join-Path $Here $f)).Hash -ne (Get-FileHash -LiteralPath $b).Hash) { Write-Host "  ~ $f"; $changes++ }
    }
    foreach ($d in Get-RunnerFolders) { if (-not (Test-Path -LiteralPath (Join-Path $Root $d))) { Write-Host "  + folder $Root\$d"; $changes++ } }
    Write-Host "dry run: $changes change(s); nothing was changed. Apply them with -BinOnly (elevated)."
}

if ($DryRun) { Invoke-DryRun; return }

if ($BinOnly) {
    Install-PrivacyPolicy
    New-RunnerFolders
    Copy-Bin
    if (-not $SelfTest) { return }
    try {
        Invoke-SelfTests
    } catch {
        Write-Host "self-test failed: $($_.Exception.Message)"
        Restore-BinPrev
        throw 'the new bin\ was rolled back to bin.prev\'
    }
    Write-Host 'new bin\ in place and self-tested'
    return
}
if ($SelfTest) {
    Invoke-SelfTests
    return
}

# ---- folders and ACLs ------------------------------------------------------------------------------
New-Item -ItemType Directory -Path $Root -Force | Out-Null
New-Item -ItemType Directory -Path $Bin -Force | Out-Null
& icacls.exe $Root /setowner '*S-1-5-32-544' /C /Q | Out-Null
& icacls.exe $Root /inheritance:r /grant:r @rootGrants /C /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed on $Root" }
Set-BinAcl $Bin
foreach ($p in @($Root, $Bin)) {
    $broad = (Get-Acl -LiteralPath $p).Access | Where-Object { @('BUILTIN\Users', 'NT AUTHORITY\Authenticated Users', 'Everyone') -contains "$($_.IdentityReference)" }
    if ($broad) { throw "$p is still readable by $($broad[0].IdentityReference)" }
}
New-RunnerFolders
Install-PrivacyPolicy
Copy-Bin
Write-Host "ACL on ${Root}:"; & icacls.exe $Root
Write-Host "ACL on ${Bin}:"; & icacls.exe $Bin

# ---- the tasks ---------------------------------------------------------------------------------------
$claude = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
if (-not (Test-Path -LiteralPath $claude)) { Write-Warning "claude.exe not found at $claude (the runner looks there under $User's profile)" }
Register-LaneTask 'interactive'
Register-LaneTask 'background'
Write-Host "Next: powershell -NoProfile -ExecutionPolicy Bypass -File `"$Here\install-runner.ps1`" -SelfTest"
