<#
.SYNOPSIS
  Pure helpers for run-job.ps1 (the resume-tailor AI runner). Dot-sourced by run-job.ps1,
  install-runner.ps1 and test/resume-runner.test.ts. Windows PowerShell 5.1 compatible.

  The run file (queue\<runId>.json) and result (out\<runId>.json) shapes move together
  with src/apps/resume-tailor/runnerFiles.ts.
#>

$script:RunIdPattern = '^r_[a-z0-9]{12}$'
$script:JobIdPattern = '^j_[a-z0-9]{12}$'
$script:StandardUserPrivileges = @('SeChangeNotifyPrivilege', 'SeShutdownPrivilege', 'SeUndockPrivilege',
    'SeIncreaseWorkingSetPrivilege', 'SeTimeZonePrivilege')
$script:AllowedTools = @('StructuredOutput')
$script:DisallowedTools = @('Bash', 'PowerShell', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch',
    'Agent', 'Task', 'NotebookEdit', 'Skill', 'TodoWrite')
# Order of the data blocks in input.txt; anything else in the run file's input is ignored.
$script:InputFields = @('company', 'title', 'posting', 'resume', 'keywords', 'coverage', 'draft', 'gapQuestions',
    'answers', 'skipped', 'facts', 'previous', 'feedback')

# One argument quoted for a Windows command line (CommandLineToArgvW / MSVCRT rules).
function ConvertTo-CmdArg {
    param([AllowEmptyString()][string]$Value)
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    $bs = 0
    foreach ($ch in $Value.ToCharArray()) {
        if ($ch -eq '\') { $bs++; continue }
        if ($ch -eq '"') { [void]$sb.Append('\' * ($bs * 2 + 1)); [void]$sb.Append('"'); $bs = 0; continue }
        if ($bs -gt 0) { [void]$sb.Append('\' * $bs); $bs = 0 }
        [void]$sb.Append($ch)
    }
    if ($bs -gt 0) { [void]$sb.Append('\' * ($bs * 2)) }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Join-CmdArgs {
    param([AllowEmptyCollection()][string[]]$Arguments)
    return (@($Arguments | ForEach-Object { ConvertTo-CmdArg $_ }) -join ' ')
}

# The ops hub's plan-budget verdict with the loops' rules: normal | no-opus | hold, or unknown when the
# file is missing, invalid, of another schema, or stale (older than staleAfterMinutes, default 30).
function Get-BudgetVerdict {
    param([AllowNull()][AllowEmptyString()][string]$Text, [datetime]$NowUtc = [datetime]::UtcNow)
    if ([string]::IsNullOrWhiteSpace($Text)) { return 'unknown' }
    try { $j = $Text.TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return 'unknown' }
    if ($null -eq $j -or "$($j.schema)" -ne '1') { return 'unknown' }
    $v = "$($j.verdict)".Trim().ToLowerInvariant()
    if (@('normal', 'no-opus', 'hold') -notcontains $v) { return 'unknown' }
    $gen = [datetime]::MinValue
    if ($j.generatedAt -is [datetime]) { $gen = $j.generatedAt.ToUniversalTime() }
    else {
        $st = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
        if (-not [datetime]::TryParse("$($j.generatedAt)", [Globalization.CultureInfo]::InvariantCulture, $st, [ref]$gen)) { return 'unknown' }
    }
    $stale = 30; $sv = 0
    if ([int]::TryParse("$($j.staleAfterMinutes)", [ref]$sv) -and $sv -gt 0) { $stale = $sv }
    if (($NowUtc.ToUniversalTime() - $gen).TotalMinutes -gt $stale) { return 'unknown' }
    return $v
}

function Get-ModelFor {
    param([string]$Verdict, $Config)
    if ($Verdict -eq 'normal') { return "$($Config.models.normal)" }
    return "$($Config.models.fallback)"
}

# Validates a run file's text. Returns @{ Ok; Reason; Run }. Never trusts commons-api blindly.
function Test-RunFile {
    param([string]$Text, [int]$MaxBytes = 400000)
    if ($null -eq $Text -or $Text.Length -eq 0) { return @{ Ok = $false; Reason = 'empty' } }
    if ($Text.Length -gt $MaxBytes) { return @{ Ok = $false; Reason = 'too large' } }
    try { $r = $Text.TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return @{ Ok = $false; Reason = 'not JSON' } }
    if ($null -eq $r) { return @{ Ok = $false; Reason = 'not JSON' } }
    if ("$($r.version)" -ne '1') { return @{ Ok = $false; Reason = 'version' } }
    if ("$($r.runId)" -notmatch $script:RunIdPattern) { return @{ Ok = $false; Reason = 'runId' } }
    if ("$($r.jobId)" -notmatch $script:JobIdPattern) { return @{ Ok = $false; Reason = 'jobId' } }
    if (@('analyse', 'rewrite') -notcontains "$($r.phase)") { return @{ Ok = $false; Reason = 'phase' } }
    $in = $r.input
    if ($null -eq $in -or $in -isnot [pscustomobject]) { return @{ Ok = $false; Reason = 'input' } }
    if ("$($in.posting)".Length -lt 1 -or $in.posting -isnot [string]) { return @{ Ok = $false; Reason = 'posting' } }
    if ($null -eq $in.resume -or "$($in.resume.text)".Length -lt 1) { return @{ Ok = $false; Reason = 'resume' } }
    if ($null -eq $in.draft -or $null -eq $in.draft.sections) { return @{ Ok = $false; Reason = 'draft' } }
    if ("$($r.phase)" -eq 'rewrite' -and @('first', 'revise', 'redo') -notcontains "$($in.mode)") { return @{ Ok = $false; Reason = 'mode' } }
    return @{ Ok = $true; Reason = ''; Run = $r }
}

# Removes control characters except tab and newline.
function Get-CleanText {
    param([AllowEmptyString()][string]$Text)
    return ([regex]::Replace($Text, '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]', ''))
}

# The model's input: a short header plus one JSON-encoded block per field between nonce markers.
# Everything inside the markers is data (the system prompt says so); the nonce is random per run.
function New-InputText {
    param($Run, [string]$Nonce)
    $in = $Run.input
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("Phase: $($Run.phase)")
    if ("$($Run.phase)" -eq 'rewrite') {
        $lines.Add("Mode: $($in.mode)")
        $lines.Add("Questions allowed: $(if ($in.allowQuestions -eq $true) { 'yes' } else { 'no' })")
    }
    $lines.Add("Data markers for this run end with: $Nonce")
    $lines.Add('')
    foreach ($f in $script:InputFields) {
        if (-not ($in.PSObject.Properties.Name -contains $f)) { continue }
        $v = $in.$f
        if ($null -eq $v) { continue }
        $json = Get-CleanText (ConvertTo-Json -InputObject $v -Depth 30 -Compress)
        if ($json.Contains($Nonce)) { throw "input field $f contains the run nonce" }
        $lines.Add("<<<DATA $f $Nonce>>>")
        $lines.Add($json)
        $lines.Add("<<<END $f $Nonce>>>")
        $lines.Add('')
    }
    return ($lines -join "`n")
}

function New-Nonce {
    $b = New-Object byte[] 12
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
    return (($b | ForEach-Object { $_.ToString('x2') }) -join '')
}

# The exact claude arguments (checked on Claude Code 2.1.325). The json-schema must be inline JSON.
function Get-ClaudeArgs {
    param($Config, [string]$Model, [string]$PromptFile, [string]$SchemaJson)
    $budget = ([double]$Config.maxBudgetUsd).ToString('0.00', [Globalization.CultureInfo]::InvariantCulture)
    $a = @('-p', '--model', $Model, '--effort', "$($Config.effort)", '--max-turns', "$($Config.maxTurns)",
        '--max-budget-usd', $budget, '--output-format', 'stream-json', '--verbose',
        '--tools', '', '--disallowedTools') + $script:DisallowedTools + @(
        '--safe-mode', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
        '--disable-slash-commands', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
        '--system-prompt-file', $PromptFile, '--json-schema', $SchemaJson)
    return , $a
}

# The schema file as one line (the files are ours; no string in them holds a newline).
function Get-CompactSchema {
    param([string]$Path)
    $raw = [IO.File]::ReadAllText($Path)
    $null = $raw | ConvertFrom-Json   # throws if invalid
    return ([regex]::Replace($raw, '\r?\n\s*', ''))
}

# Reads claude's stream-json output. Returns @{ Init; Result; Text }.
function Read-ClaudeStream {
    param([AllowEmptyCollection()][string[]]$Lines)
    $init = $null; $result = $null
    foreach ($line in $Lines) {
        if ([string]::IsNullOrWhiteSpace($line) -or $line[0] -ne '{') { continue }
        try { $o = $line | ConvertFrom-Json } catch { continue }
        if ($o.type -eq 'system' -and $o.subtype -eq 'init' -and $null -eq $init) { $init = $o }
        elseif ($o.type -eq 'result') { $result = $o }
    }
    return @{ Init = $init; Result = $result }
}

# Problems with the session's setup (tools, MCP servers, API key), empty when it is the sandbox we asked for.
function Get-InitProblems {
    param($Init)
    if ($null -eq $Init) { return @('no init event') }
    $p = @()
    foreach ($t in @($Init.tools)) { if ($null -ne $t -and $script:AllowedTools -notcontains "$t") { $p += "tool $t" } }
    if (@($Init.mcp_servers | Where-Object { $null -ne $_ }).Count -gt 0) { $p += 'mcp servers' }
    if ("$($Init.apiKeySource)" -ne 'none') { $p += "apiKeySource $($Init.apiKeySource)" }
    return $p
}

# Maps a finished claude session to the runner outcome and the structured output.
function Get-RunOutcome {
    param($Stream, [string]$Phase, [bool]$TimedOut = $false, [bool]$Cancelled = $false, [string]$ErrText = '')
    if ($Cancelled) { return @{ Outcome = 'cancelled'; Output = $null } }
    if ($TimedOut) { return @{ Outcome = 'timeout'; Output = $null } }
    $r = $Stream.Result
    $loginHint = '(?i)(/login|not logged in|log in|authenticat|invalid api key|oauth)'
    if ($null -eq $Stream.Init -and $null -eq $r) {
        if ($ErrText -match $loginHint) { return @{ Outcome = 'claude_not_logged_in'; Output = $null } }
        return @{ Outcome = 'runner_failed'; Output = $null }
    }
    if ($null -ne $Stream.Init -and @(Get-InitProblems $Stream.Init).Count -gt 0) { return @{ Outcome = 'runner_misconfigured'; Output = $null } }
    if ($null -eq $r) { return @{ Outcome = 'runner_failed'; Output = $null } }
    if ($r.subtype -eq 'error_max_turns') { return @{ Outcome = 'max_turns'; Output = $null } }
    if ($r.is_error -eq $true -or $r.subtype -ne 'success') {
        if ("$($r.result) $ErrText" -match $loginHint) { return @{ Outcome = 'claude_not_logged_in'; Output = $null } }
        if ("$($r.subtype)" -match 'structured_output') { return @{ Outcome = 'invalid_output'; Output = $null } }
        return @{ Outcome = 'runner_failed'; Output = $null }
    }
    $out = $r.structured_output
    if ($null -eq $out -and $r.result) { try { $out = "$($r.result)" | ConvertFrom-Json } catch { $out = $null } }
    if ($null -eq $out -or $out -isnot [pscustomobject]) { return @{ Outcome = 'invalid_output'; Output = $null } }
    if ($Phase -eq 'analyse' -and -not ($out.PSObject.Properties.Name -contains 'questions')) { return @{ Outcome = 'invalid_output'; Output = $null } }
    if ($Phase -eq 'rewrite' -and ($null -eq $out.sections -or @($out.sections).Count -lt 1)) { return @{ Outcome = 'invalid_output'; Output = $null } }
    return @{ Outcome = 'ok'; Output = $out }
}

function Get-Usage {
    param($Result)
    $u = @{ inputTokens = 0; outputTokens = 0; costUsdNotional = 0 }
    if ($null -eq $Result) { return $u }
    $x = $Result.usage
    if ($x) {
        $u.inputTokens = [int]$x.input_tokens + [int]$x.cache_creation_input_tokens + [int]$x.cache_read_input_tokens
        $u.outputTokens = [int]$x.output_tokens
    }
    if ($null -ne $Result.total_cost_usd) { $u.costUsdNotional = [double]$Result.total_cost_usd }
    return $u
}

function Get-LocalDay { param([datetime]$Now = (Get-Date)) return $Now.ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture) }

# Runs started today (local day), from state\daily.json.
function Get-DailyCount {
    param([string]$Path, [string]$Day = (Get-LocalDay))
    try { $d = [IO.File]::ReadAllText($Path) | ConvertFrom-Json } catch { return 0 }
    if ("$($d.day)" -ne $Day) { return 0 }
    return [int]$d.runs
}
function Add-DailyCount {
    param([string]$Path, [string]$Day = (Get-LocalDay))
    $n = (Get-DailyCount -Path $Path -Day $Day) + 1
    [IO.File]::WriteAllText($Path, (@{ day = $Day; runs = $n } | ConvertTo-Json -Compress))
    return $n
}

# Reduced = Administrators not enabled, integrity Medium or lower, only standard-user privileges.
function Test-TokenReduced {
    param([string]$State)
    if ($State -notmatch 'adminEnabled=False' -or $State -notmatch 'integrity=0x(2000|1000)\b') { return $false }
    $m = [regex]::Match($State, 'privileges=(\S*)')
    if (-not $m.Success) { return $false }
    foreach ($p in ($m.Groups[1].Value -split ',' | Where-Object { $_ })) { if ($script:StandardUserPrivileges -notcontains $p) { return $false } }
    return $true
}

# Environment variables removed before claude starts: no API key, no other provider, no parent session markers.
function Get-ScrubbedEnvNames {
    param([string[]]$Names)
    return @($Names | Where-Object { ($_ -match '^(ANTHROPIC_|CLAUDE)') -and $_ -ne 'CLAUDE_CONFIG_DIR' })
}
