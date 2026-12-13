<#
.SYNOPSIS
  Pure helpers for run-job.ps1 (the generic AI runner; resume-tailor is its first caller).
  Dot-sourced by run-job.ps1, install-runner.ps1, test/resume-runner.test.ts and test/ai-runner.test.ts.
  Windows PowerShell 5.1 compatible. Keep this file ASCII.

  Job types live in bin\types\<type>\ (type.json, prompt.md, schema.json), installed only by the
  elevated install-runner.ps1. A caller picks a type; the type sets the lane, priority, models,
  limits, cap and tools. The v1 run file (queue\<runId>.json from commons-api) maps to
  resume.analyse / resume.rewrite; its shapes move together with src/apps/resume-tailor/runnerFiles.ts.
  Design: D:\projects\plans\2026-12-02-server-architecture\phase4\ai-runner.md
#>

$script:RunIdPattern = '^r_[a-z0-9]{12}$'
$script:JobIdPattern = '^j_[a-z0-9]{12}$'
$script:TypeNamePattern = '^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$'
$script:FieldNamePattern = '^[A-Za-z][A-Za-z0-9]{0,39}$'
$script:IdempotencyKeyPattern = '^[\x21-\x7E]{1,200}$'
$script:StandardUserPrivileges = @('SeChangeNotifyPrivilege', 'SeShutdownPrivilege', 'SeUndockPrivilege',
    'SeIncreaseWorkingSetPrivilege', 'SeTimeZonePrivilege')
$script:AllowedTools = @('StructuredOutput')
$script:DisallowedTools = @('Bash', 'PowerShell', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch',
    'Agent', 'Task', 'NotebookEdit', 'Skill', 'TodoWrite')
# The only tools a type may ask for. Everything else (Bash, PowerShell, file tools, Agent/Task, Skill,
# MCP) is refused at install and at run, whatever type.json says.
$script:ToolMenu = @('WebSearch', 'WebFetch')
$script:NeverTools = @('Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'Read', 'Glob', 'Grep', 'LS', 'NotebookEdit',
    'NotebookRead', 'Agent', 'Task', 'Skill', 'TodoWrite', 'SlashCommand', 'KillShell', 'BashOutput')
# Queue folders: the caller is the folder a run file came from (commons keeps the flat v1 layout).
$script:Callers = [ordered]@{
    commons  = @{ Dir = ''; Lane = 'interactive' }
    hub      = @{ Dir = 'hub'; Lane = 'background' }
    selftest = @{ Dir = 'selftest'; Lane = 'background' }
    # The animation studio's CLI (vekbui96/animation-studio, studio-script), running as Ve: studio.script.* types.
    studio   = @{ Dir = 'studio'; Lane = 'background' }
}
$script:Lanes = @('interactive', 'background')
$script:PriorityRank = @{ high = 0; normal = 1; low = 2 }
$script:Verdicts = @('normal', 'no-opus', 'unknown', 'hold')
# Order of the resume data blocks in input.txt; anything else in the run file's input is ignored.
$script:InputFields = @('company', 'title', 'posting', 'resume', 'keywords', 'coverage', 'draft', 'gapQuestions',
    'answers', 'skipped', 'facts', 'previous', 'feedback')

# The provider layer (model specs, the providers block, per-provider caps, the codex and ollama adapters).
. (Join-Path $PSScriptRoot 'providers.ps1')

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

function Test-HasProp { param($Object, [string]$Name) return ($null -ne $Object -and $Object.PSObject.Properties.Name -contains $Name) }

# ---------------------------------------------------------------------------------------------------
# Job types

# Validates one type folder. Returns @{ Ok; Problems[]; Type } where Type is type.json plus name,
# promptPath, schemaPath. Used at install (refuses the install) and at run (drops the type).
function Test-TypeDefinition {
    param([string]$Dir)
    $name = Split-Path -Leaf $Dir
    $p = New-Object System.Collections.Generic.List[string]
    $fail = { param($m) $p.Add($m) }
    if ($name -notmatch $script:TypeNamePattern) { & $fail "type name '$name' is not like 'caller.job'"; return @{ Ok = $false; Problems = @($p); Type = $null } }
    $tj = Join-Path $Dir 'type.json'; $pm = Join-Path $Dir 'prompt.md'; $sc = Join-Path $Dir 'schema.json'
    foreach ($f in @($tj, $pm, $sc)) { if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { & $fail "missing $(Split-Path -Leaf $f)" } }
    if ($p.Count) { return @{ Ok = $false; Problems = @($p); Type = $null } }
    try { $t = [IO.File]::ReadAllText($tj).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { $t = $null }
    if ($null -eq $t -or $t -isnot [pscustomobject]) { return @{ Ok = $false; Problems = @('type.json is not a JSON object'); Type = $null } }
    if ([string]::IsNullOrWhiteSpace([IO.File]::ReadAllText($pm))) { & $fail 'prompt.md is empty' }
    try { $s = [IO.File]::ReadAllText($sc).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { $s = $null }
    if ($null -eq $s -or "$($s.type)" -ne 'object') { & $fail 'schema.json is not an object schema' }

    $callers = @($t.callers | Where-Object { $null -ne $_ })
    if ($callers.Count -lt 1) { & $fail 'callers is empty' }
    foreach ($c in $callers) { if (-not $script:Callers.Contains("$c")) { & $fail "unknown caller '$c'" } }
    if (-not $script:PriorityRank.ContainsKey("$($t.priority)")) { & $fail "priority must be high, normal or low" }
    if ($script:Lanes -notcontains "$($t.lane)") { & $fail 'lane must be interactive or background' }

    $tools = @($t.tools | Where-Object { $null -ne $_ })
    # "images": true lets run files carry images (gemini models only, public types only).
    $images = $false
    if (Test-HasProp $t 'images') {
        if ($t.images -isnot [bool]) { & $fail 'images must be true or false' }
        else { $images = $t.images }
    }
    if ($images -and "$($t.sensitivity)" -ne 'public') { & $fail 'a type with images must be public' }
    # A verdict's entry: a model, an ordered list of them, or null. 'provider:model' or a bare claude name.
    if ($null -eq $t.models -or $t.models -isnot [pscustomobject]) { & $fail 'models is missing' }
    else { foreach ($x in @(Get-ModelsProblems -Models $t.models -Verdicts $script:Verdicts -HasTools ($tools.Count -gt 0) -HasImages $images)) { & $fail $x } }

    if ((Test-HasProp $t 'effort') -and @('low', 'medium', 'high') -notcontains "$($t.effort)") { & $fail 'effort must be low, medium or high' }
    $num = { param($n, [double]$min, [double]$max, [bool]$int)
        if (-not (Test-HasProp $t $n)) { return }
        $x = $t.$n
        if ($x -isnot [int] -and $x -isnot [long] -and $x -isnot [double] -and $x -isnot [decimal]) { & $fail "$n must be a number"; return }
        if ($int -and [double]$x -ne [Math]::Floor([double]$x)) { & $fail "$n must be a whole number"; return }
        if ([double]$x -lt $min -or [double]$x -gt $max) { & $fail "$n must be between $min and $max" } }
    & $num 'maxTurns' 1 30 $true
    & $num 'timeoutMinutes' 0.5 45 $false
    & $num 'maxBudgetUsd' 0.01 2 $false
    & $num 'dailyCap' 0 200 $true
    if ((Test-HasProp $t 'capGroup') -and "$($t.capGroup)" -notmatch '^[a-z][a-z0-9.]{0,40}$') { & $fail 'capGroup is not a simple name' }

    foreach ($x in $tools) {
        $tn = "$x"
        if ($script:NeverTools -contains $tn -or $tn -like 'mcp__*' -or $tn -match '[\(\*]') { & $fail "tool '$tn' can never be allowed" }
        elseif ($script:ToolMenu -notcontains $tn) { & $fail "tool '$tn' is not on the menu ($($script:ToolMenu -join ', '))" }
    }
    if (@('public', 'private') -notcontains "$($t.sensitivity)") { & $fail 'sensitivity must be public or private' }
    if ("$($t.sensitivity)" -eq 'private' -and $tools.Count -gt 0) { & $fail 'a private type cannot have tools' }

    $fields = @($t.input | Where-Object { $null -ne $_ })
    if ($fields.Count -lt 1) { & $fail 'input lists no fields' }
    $seen = @{}
    foreach ($f in $fields) {
        $fn = "$($f.name)"
        if ($fn -notmatch $script:FieldNamePattern) { & $fail "input field name '$fn' is invalid"; continue }
        if ($seen.ContainsKey($fn)) { & $fail "input field '$fn' is listed twice" }
        $seen[$fn] = $true
        if ((Test-HasProp $f 'maxChars') -and (($f.maxChars -isnot [int] -and $f.maxChars -isnot [long]) -or $f.maxChars -lt 1 -or $f.maxChars -gt 400000)) { & $fail "input field '$fn' maxChars must be 1-400000" }
    }
    foreach ($k in @($t.requiredKeys) + @($t.nonEmptyKeys)) { if ($null -ne $k -and "$k" -notmatch $script:FieldNamePattern) { & $fail "output key '$k' is invalid" } }
    if ((Test-HasProp $t 'inputCheck') -and "$($t.inputCheck)" -ne 'resume') { & $fail "inputCheck must be 'resume' or absent" }
    if ((Test-HasProp $t 'header') -and "$($t.header)" -ne 'resume') { & $fail "header must be 'resume' or absent" }

    if ($p.Count) { return @{ Ok = $false; Problems = @($p); Type = $null } }
    $t | Add-Member -NotePropertyName name -NotePropertyValue $name -Force
    $t | Add-Member -NotePropertyName promptPath -NotePropertyValue $pm -Force
    $t | Add-Member -NotePropertyName schemaPath -NotePropertyValue $sc -Force
    $t | Add-Member -NotePropertyName toolList -NotePropertyValue ([string[]]$tools) -Force
    $t | Add-Member -NotePropertyName acceptsImages -NotePropertyValue ([bool]$images) -Force
    return @{ Ok = $true; Problems = @(); Type = $t }
}

# All valid types under a types folder. Returns @{ Types = @{ name = type }; Problems = @('name: problem') }.
function Get-AiTypes {
    param([string]$Path)
    $types = @{}; $problems = New-Object System.Collections.Generic.List[string]
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return @{ Types = $types; Problems = @("no types folder at $Path") } }
    foreach ($d in (Get-ChildItem -LiteralPath $Path -Directory | Sort-Object Name)) {
        $r = Test-TypeDefinition $d.FullName
        if ($r.Ok) { $types[$d.Name] = $r.Type } else { foreach ($x in $r.Problems) { $problems.Add("$($d.Name): $x") } }
    }
    return @{ Types = $types; Problems = @($problems) }
}

# The type's limits, falling back to config.json for anything the type does not set (the resume types
# set none, so Ve's config.json, which commons-api also reads, stays their single source).
function Get-TypeLimits {
    param($Type, $Config)
    $o = [ordered]@{}
    foreach ($k in 'effort', 'maxTurns', 'maxBudgetUsd', 'timeoutMinutes', 'dailyCap') {
        if (Test-HasProp $Type $k) { $o[$k] = $Type.$k } else { $o[$k] = $Config.$k }
    }
    $o.capGroup = $(if (Test-HasProp $Type 'capGroup') { "$($Type.capGroup)" } else { "$($Type.name)" })
    return [pscustomobject]$o
}

# The first model for a verdict, or $null to skip. '@normal' / '@fallback' read config.json's models.
# The runner itself uses Resolve-TypeCandidates (providers.ps1): the whole ordered list.
function Resolve-TypeModel {
    param($Type, [string]$Verdict, $Config)
    $c = @(Resolve-TypeCandidates $Type $Verdict $Config)
    if ($c.Count -eq 0) { return $null }
    return "$($c[0].Model)"
}

# ---------------------------------------------------------------------------------------------------
# Run files

# The resume fields commons-api must send (unchanged from v1). Empty string when fine, else the reason.
function Test-ResumeInput {
    param($In, [string]$Phase)
    if ("$($In.posting)".Length -lt 1 -or $In.posting -isnot [string]) { return 'posting' }
    if ($null -eq $In.resume -or "$($In.resume.text)".Length -lt 1) { return 'resume' }
    if ($null -eq $In.draft -or $null -eq $In.draft.sections) { return 'draft' }
    if ($Phase -eq 'rewrite' -and @('first', 'revise', 'redo') -notcontains "$($In.mode)") { return 'mode' }
    return ''
}

# Validates a v1 run file's text. Returns @{ Ok; Reason; Run }. Never trusts commons-api blindly.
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
    $why = Test-ResumeInput $in "$($r.phase)"
    if ($why) { return @{ Ok = $false; Reason = $why } }
    return @{ Ok = $true; Reason = ''; Run = $r }
}

# Any run file (v1 or v2) from one caller's queue folder. Returns @{ Ok; Reason; Run; Type }.
# Run is normalized: version, runId, jobId, phase, type, idempotencyKey, input (declared fields only),
# images (validated, v2 image types only; else empty). A run file may be up to MaxBytes long, or up to
# $script:ImageRunFileMaxChars for a type with images.
function ConvertTo-RunJob {
    param([string]$Text, [string]$Caller, [hashtable]$Types, [int]$MaxBytes = 400000)
    $bad = { param($why) return @{ Ok = $false; Reason = $why; Run = $null; Type = $null } }
    if ($null -eq $Text -or $Text.Length -eq 0) { return (& $bad 'empty') }
    if ($Text.Length -gt [Math]::Max($MaxBytes, $script:ImageRunFileMaxChars)) { return (& $bad 'too large') }
    try { $r = $Text.TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return (& $bad 'not JSON') }
    if ($null -eq $r -or $r -isnot [pscustomobject]) { return (& $bad 'not JSON') }
    if ("$($r.version)" -eq '1') {
        if ($Caller -ne 'commons') { return (& $bad 'version') }
        if ($Text.Length -gt $MaxBytes) { return (& $bad 'too large') }
        $v1 = Test-RunFile -Text $Text -MaxBytes $MaxBytes
        if (-not $v1.Ok) { return (& $bad $v1.Reason) }
        $typeName = "resume.$($r.phase)"
        if (-not $Types.ContainsKey($typeName)) { return (& $bad 'type') }
        $run = [pscustomobject][ordered]@{ version = 1; runId = "$($r.runId)"; jobId = "$($r.jobId)"; phase = "$($r.phase)"
            type = $typeName; idempotencyKey = $null; input = $r.input; images = @() }
        return @{ Ok = $true; Reason = ''; Run = $run; Type = $Types[$typeName] }
    }
    if ("$($r.version)" -ne '2') { return (& $bad 'version') }
    if ("$($r.runId)" -notmatch $script:RunIdPattern) { return (& $bad 'runId') }
    $typeName = "$($r.type)"
    if ($typeName -notmatch $script:TypeNamePattern -or -not $Types.ContainsKey($typeName)) { return (& $bad 'type') }
    $type = $Types[$typeName]
    if (@($type.callers) -notcontains $Caller) { return (& $bad 'caller') }
    if ($Text.Length -gt $MaxBytes -and $type.acceptsImages -ne $true) { return (& $bad 'too large') }
    $imgs = @()
    if ((Test-HasProp $r 'images') -and $null -ne $r.images -and @($r.images).Count -gt 0) {
        if ($type.acceptsImages -ne $true) { return (& $bad 'images (this type takes none)') }
        $iv = ConvertTo-RunImages $r.images
        if (-not $iv.Ok) { return (& $bad $iv.Reason) }
        $imgs = @($iv.Images)
    }
    $key = $null
    if ((Test-HasProp $r 'idempotencyKey') -and $null -ne $r.idempotencyKey) {
        $key = "$($r.idempotencyKey)"
        if ($key -notmatch $script:IdempotencyKeyPattern) { return (& $bad 'idempotencyKey') }
    }
    $in = $r.input
    if ($null -eq $in -or $in -isnot [pscustomobject]) { return (& $bad 'input') }
    $phase = ''; $jobId = ''
    if ("$($type.inputCheck)" -eq 'resume') {
        $phase = $typeName.Substring($typeName.LastIndexOf('.') + 1)
        $why = Test-ResumeInput $in $phase
        if ($why) { return (& $bad $why) }
        if ("$($r.jobId)" -match $script:JobIdPattern) { $jobId = "$($r.jobId)" }
    }
    $clean = [ordered]@{}
    foreach ($f in @($type.input)) {
        $fn = "$($f.name)"
        $has = (Test-HasProp $in $fn) -and $null -ne $in.$fn
        if (-not $has) { if ($f.required -eq $true) { return (& $bad "missing $fn") }; continue }
        $v = $in.$fn
        if ($v -is [string] -and $f.required -eq $true -and $v.Trim().Length -eq 0) { return (& $bad "missing $fn") }
        if (Test-HasProp $f 'maxChars') {
            $len = $(if ($v -is [string]) { $v.Length } else { (ConvertTo-Json -InputObject $v -Depth 30 -Compress).Length })
            if ($len -gt [int]$f.maxChars) { return (& $bad "$fn too long") }
        }
        $clean[$fn] = $v
    }
    if ("$($type.inputCheck)" -eq 'resume') { foreach ($x in 'mode', 'allowQuestions') { if (Test-HasProp $in $x) { $clean[$x] = $in.$x } } }
    $run = [pscustomobject][ordered]@{ version = 2; runId = "$($r.runId)"; jobId = $jobId; phase = $phase
        type = $typeName; idempotencyKey = $key; input = [pscustomobject]$clean; images = $imgs }
    return @{ Ok = $true; Reason = ''; Run = $run; Type = $type }
}

# Removes control characters except tab and newline.
function Get-CleanText {
    param([AllowEmptyString()][string]$Text)
    return ([regex]::Replace($Text, '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]', ''))
}

# The model's input: a short header plus one JSON-encoded block per field between nonce markers.
# Everything inside the markers is data (the system prompt says so); the nonce is random per run.
# Header 'resume' is the v1 header (Phase, Mode, Questions allowed); anything else is "Type: <type>".
function New-InputText {
    param($Run, [string]$Nonce, [string[]]$Fields = $script:InputFields, [string]$Header = 'resume')
    $in = $Run.input
    $lines = New-Object System.Collections.Generic.List[string]
    if ($Header -eq 'resume') {
        $lines.Add("Phase: $($Run.phase)")
        if ("$($Run.phase)" -eq 'rewrite') {
            $lines.Add("Mode: $($in.mode)")
            $lines.Add("Questions allowed: $(if ($in.allowQuestions -eq $true) { 'yes' } else { 'no' })")
        }
    } else {
        $lines.Add("Type: $($Run.type)")
    }
    $lines.Add("Data markers for this run end with: $Nonce")
    $lines.Add('')
    foreach ($f in $Fields) {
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

# The exact claude arguments (checked on Claude Code 2.1.334). The json-schema must be inline JSON.
# With no -Tools this is the tool-less session of v1, flag for flag. With -Tools (only names from the
# menu), --tools and --allowedTools name exactly those and every other built-in stays disallowed.
function Get-ClaudeArgs {
    param($Config, [string]$Model, [string]$PromptFile, [string]$SchemaJson, [string[]]$Tools = @())
    $Tools = @($Tools | Where-Object { $_ })
    foreach ($t in $Tools) { if ($script:ToolMenu -notcontains $t) { throw "tool $t is not allowed" } }
    $budget = ([double]$Config.maxBudgetUsd).ToString('0.00', [Globalization.CultureInfo]::InvariantCulture)
    $a = @('-p', '--model', $Model, '--effort', "$($Config.effort)", '--max-turns', "$($Config.maxTurns)",
        '--max-budget-usd', $budget, '--output-format', 'stream-json', '--verbose')
    if ($Tools.Count -eq 0) {
        $a += @('--tools', '', '--disallowedTools') + $script:DisallowedTools
    } else {
        $a += @('--tools', ($Tools -join ','), '--allowedTools', ($Tools -join ','), '--disallowedTools') +
            @($script:DisallowedTools | Where-Object { $Tools -notcontains $_ })
    }
    $a += @('--safe-mode', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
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

# Reads claude's stream-json output. Returns @{ Init; Result; ToolUses; RateLimitLines; SeenUrls;
# FiveHourUtil; SevenDayUtil }. ToolUses holds names and the query / URL only.
function Read-ClaudeStream {
    param([AllowEmptyCollection()][string[]]$Lines)
    $init = $null; $result = $null
    $uses = New-Object System.Collections.Generic.List[object]
    $rl = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.List[string]
    $searchIds = @{}
    $fh = $null; $sd = $null
    foreach ($line in $Lines) {
        if ([string]::IsNullOrWhiteSpace($line) -or $line[0] -ne '{') { continue }
        try { $o = $line | ConvertFrom-Json } catch { continue }
        if ($o.type -eq 'system' -and $o.subtype -eq 'init' -and $null -eq $init) { $init = $o }
        elseif ($o.type -eq 'result') { $result = $o }
        elseif ($o.type -eq 'rate_limit_event') {
            # Kept verbatim for the hub's budget.ps1 (it matches lines starting {"type":"rate_limit_event").
            $raw = $line.Trim()
            if (-not $raw.StartsWith('{"type":"rate_limit_event"')) {
                $ord = [ordered]@{ type = 'rate_limit_event' }
                foreach ($pp in $o.PSObject.Properties) { if ($pp.Name -ne 'type') { $ord[$pp.Name] = $pp.Value } }
                $raw = ConvertTo-Json -InputObject $ord -Depth 10 -Compress
            }
            $rl.Add($raw)
            $m = [regex]::Match($raw, '"five_hour":\{[^}]*"utilization":([\d.]+)')
            if ($m.Success) { $fh = [double]::Parse($m.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture) }
            $m = [regex]::Match($raw, '"seven_day":\{[^}]*"utilization":([\d.]+)')
            if ($m.Success) { $sd = [double]::Parse($m.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture) }
        }
        elseif ($o.type -eq 'assistant' -and $null -ne $o.message) {
            foreach ($c in @($o.message.content)) {
                if ($null -eq $c -or $c.type -ne 'tool_use') { continue }
                $u = @{ id = "$($c.id)"; name = "$($c.name)"; url = $null; query = $null }
                if ($null -ne $c.input) { if ($c.input.url) { $u.url = "$($c.input.url)" }; if ($c.input.query) { $u.query = "$($c.input.query)" } }
                if ($u.name -eq 'WebSearch') { $searchIds[$u.id] = $true }
                $uses.Add($u)
            }
        }
        elseif ($o.type -eq 'user' -and $null -ne $o.message) {
            foreach ($c in @($o.message.content)) {
                if ($null -eq $c -or $c.type -ne 'tool_result' -or -not $searchIds.ContainsKey("$($c.tool_use_id)")) { continue }
                $txt = ConvertTo-Json -InputObject $c.content -Depth 10 -Compress
                foreach ($m in [regex]::Matches($txt, 'https?://[^\s"\\<>)\]]+')) {
                    if ($seen.Count -lt 200 -and -not $seen.Contains($m.Value)) { $seen.Add($m.Value) }
                }
            }
        }
    }
    return @{ Init = $init; Result = $result; ToolUses = $uses.ToArray(); RateLimitLines = $rl.ToArray(); SeenUrls = $seen.ToArray()
        FiveHourUtil = $fh; SevenDayUtil = $sd }
}

# What the session searched and fetched, for the caller's source check. URLs and queries only.
function Get-RunSources {
    param($Stream)
    $searched = @(); $fetched = @()
    foreach ($u in @($Stream.ToolUses)) {
        if ($u.name -eq 'WebSearch' -and $u.query) { $searched += $u.query }
        if ($u.name -eq 'WebFetch' -and $u.url) { $fetched += $u.url }
    }
    return [ordered]@{ searched = @($searched); fetched = @($fetched); seen = @($Stream.SeenUrls) }
}

# Tool calls by name (counts only).
function Get-ToolCounts {
    param($Stream)
    $c = [ordered]@{}
    foreach ($u in @($Stream.ToolUses)) { if ($c.Contains($u.name)) { $c[$u.name]++ } else { $c[$u.name] = 1 } }
    return $c
}

# Problems with the session's setup (tools, MCP servers, API key), empty when it is the sandbox we asked for.
# No -Tools: init.tools must be a subset of [StructuredOutput]. With -Tools: exactly those plus StructuredOutput.
function Get-InitProblems {
    param($Init, [string[]]$Tools = @())
    if ($null -eq $Init) { return @('no init event') }
    $Tools = @($Tools | Where-Object { $_ })
    $p = @()
    $have = @($Init.tools | Where-Object { $null -ne $_ } | ForEach-Object { "$_" })
    if ($Tools.Count -eq 0) {
        foreach ($t in $have) { if ($script:AllowedTools -notcontains $t) { $p += "tool $t" } }
    } else {
        $want = @($Tools) + @('StructuredOutput')
        foreach ($t in $have) { if ($want -notcontains $t) { $p += "tool $t" } }
        foreach ($t in $want) { if ($have -notcontains $t) { $p += "missing tool $t" } }
    }
    if (@($Init.mcp_servers | Where-Object { $null -ne $_ }).Count -gt 0) { $p += 'mcp servers' }
    if ("$($Init.apiKeySource)" -ne 'none') { $p += "apiKeySource $($Init.apiKeySource)" }
    return $p
}

# Maps a finished claude session to the runner outcome and the structured output.
# -Phase analyse / rewrite is the v1 shorthand for the resume types' output keys.
# = Get-ClaudeStatus (the claude adapter's half) + Complete-AdapterResult (the shared key checks).
function Get-RunOutcome {
    param($Stream, [string]$Phase = '', [bool]$TimedOut = $false, [bool]$Cancelled = $false, [string]$ErrText = '',
        [string[]]$RequiredKeys = $null, [string[]]$NonEmptyKeys = $null, [string[]]$Tools = @())
    if ($null -eq $RequiredKeys -and $null -eq $NonEmptyKeys) {
        $RequiredKeys = @(); $NonEmptyKeys = @()
        if ($Phase -eq 'analyse') { $RequiredKeys = @('questions') }
        if ($Phase -eq 'rewrite') { $NonEmptyKeys = @('sections') }
    }
    $RequiredKeys = @($RequiredKeys | Where-Object { $_ }); $NonEmptyKeys = @($NonEmptyKeys | Where-Object { $_ })
    $s = Get-ClaudeStatus -Stream $Stream -TimedOut $TimedOut -Cancelled $Cancelled -ErrText $ErrText -Tools $Tools
    return (Complete-AdapterResult -Status $s.Outcome -Text $null -Object $s.Output -RequiredKeys $RequiredKeys -NonEmptyKeys $NonEmptyKeys)
}

# The claude adapter's status: every session check, and the structured output (or the result text
# parsed) as an object, before the shared required / non-empty key checks.
function Get-ClaudeStatus {
    param($Stream, [bool]$TimedOut = $false, [bool]$Cancelled = $false, [string]$ErrText = '', [string[]]$Tools = @())
    if ($Cancelled) { return @{ Outcome = 'cancelled'; Output = $null } }
    if ($TimedOut) { return @{ Outcome = 'timeout'; Output = $null } }
    $r = $Stream.Result
    $loginHint = '(?i)(/login|not logged in|log in|authenticat|invalid api key|oauth)'
    if ($null -eq $Stream.Init -and $null -eq $r) {
        if ($ErrText -match $loginHint) { return @{ Outcome = 'claude_not_logged_in'; Output = $null } }
        return @{ Outcome = 'runner_failed'; Output = $null }
    }
    if ($null -ne $Stream.Init -and @(Get-InitProblems -Init $Stream.Init -Tools $Tools).Count -gt 0) { return @{ Outcome = 'runner_misconfigured'; Output = $null } }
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

# ---------------------------------------------------------------------------------------------------
# Daily caps: state\daily.json = { day, runs, groups: { <capGroup>: n }, providers: { <provider>: n },
# costUsd }. Both lanes write it, always under state\daily.lock. providers counts attempts per provider
# (a fallback to the next provider counts on that provider too); runs and groups count runs.

function Get-LocalDay { param([datetime]$Now = (Get-Date)) return $Now.ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture) }

function Read-DailyState {
    param([string]$Path, [string]$Day = (Get-LocalDay))
    $s = @{ day = $Day; runs = 0; groups = @{}; providers = @{}; costUsd = 0.0 }
    try { $d = [IO.File]::ReadAllText($Path) | ConvertFrom-Json } catch { return $s }
    if ($null -eq $d -or "$($d.day)" -ne $Day) { return $s }
    $s.runs = [int]$d.runs
    if ($null -ne $d.costUsd) { $s.costUsd = [double]$d.costUsd }
    if ($null -ne $d.providers) { foreach ($p in $d.providers.PSObject.Properties) { $s.providers[$p.Name] = [int]$p.Value } }
    elseif ($s.runs -gt 0) { $s.providers['claude'] = $s.runs }   # older file: every run so far was claude
    if ($null -ne $d.groups) { foreach ($p in $d.groups.PSObject.Properties) { $s.groups[$p.Name] = [int]$p.Value } }
    elseif ($s.runs -gt 0) { $s.groups['resume'] = $s.runs }   # v1 file: every run so far was a resume run
    return $s
}

function Write-DailyState {
    param([string]$Path, [hashtable]$State)
    $prov = $State.providers; if ($null -eq $prov) { $prov = @{} }
    $o = [ordered]@{ day = $State.day; runs = [int]$State.runs; groups = $State.groups; providers = $prov; costUsd = [Math]::Round([double]$State.costUsd, 6) }
    [IO.File]::WriteAllText("$Path.tmp", (ConvertTo-Json -InputObject $o -Compress))
    Move-Item -LiteralPath "$Path.tmp" -Destination $Path -Force
}

# Runs $Body while holding an exclusive lock file (both lanes share daily.json).
function Invoke-WithFileLock {
    param([string]$LockPath, [scriptblock]$Body, [int]$TimeoutSec = 15)
    $until = (Get-Date).AddSeconds($TimeoutSec)
    $h = $null
    while ($null -eq $h) {
        try { $h = [IO.File]::Open($LockPath, 'OpenOrCreate', 'ReadWrite', 'None') }
        catch { if ((Get-Date) -gt $until) { throw "lock busy: $LockPath" }; Start-Sleep -Milliseconds 100 }
    }
    try { return (& $Body) } finally { $h.Dispose() }
}

# '' when a run may start, else why not: type_cap (the type's or group's daily cap) or global_ceiling
# (today's notional spend; background types stop at BackgroundShare of it).
function Test-DailyCaps {
    param([hashtable]$State, [string]$Group, [int]$Cap, [string]$Lane, [double]$Ceiling = 15, [double]$BackgroundShare = 0.7)
    $n = 0; if ($State.groups.ContainsKey($Group)) { $n = [int]$State.groups[$Group] }
    if ($n -ge $Cap) { return 'type_cap' }
    $limit = $Ceiling; if ($Lane -eq 'background') { $limit = $Ceiling * $BackgroundShare }
    if ($Ceiling -gt 0 -and [double]$State.costUsd -ge $limit) { return 'global_ceiling' }
    return ''
}

# v1 helpers, kept for callers that only want the total.
function Get-DailyCount {
    param([string]$Path, [string]$Day = (Get-LocalDay))
    return [int](Read-DailyState -Path $Path -Day $Day).runs
}
function Add-DailyCount {
    param([string]$Path, [string]$Day = (Get-LocalDay), [string]$Group = 'resume')
    $s = Read-DailyState -Path $Path -Day $Day
    $s.runs++
    if ($s.groups.ContainsKey($Group)) { $s.groups[$Group]++ } else { $s.groups[$Group] = 1 }
    Write-DailyState -Path $Path -State $s
    return $s.runs
}

# ---------------------------------------------------------------------------------------------------
# Queue

# The next job for a lane: highest priority first, then the oldest enqueue time, then the name.
# Entries: @{ Lane; Priority; Time ([datetime]); Name; ... }.
function Select-NextJob {
    param([AllowEmptyCollection()][object[]]$Entries, [string]$Lane)
    $mine = @($Entries | Where-Object { $null -ne $_ -and $_.Lane -eq $Lane })
    if ($mine.Count -eq 0) { return $null }
    $rank = { $r = $script:PriorityRank["$($_.Priority)"]; if ($null -eq $r) { 1 } else { $r } }
    return ($mine | Sort-Object -Property @{ Expression = $rank }, @{ Expression = { $_.Time } }, @{ Expression = { $_.Name } } | Select-Object -First 1)
}

# Every run file waiting under <Root>\queue, with its caller, lane and priority (from its type; an
# unreadable file goes to its caller's default lane, where it becomes invalid_job).
function Get-QueueEntries {
    param([string]$QueueRoot, [hashtable]$Types)
    $entries = @()
    foreach ($caller in $script:Callers.Keys) {
        $c = $script:Callers[$caller]
        $dir = $(if ($c.Dir) { Join-Path $QueueRoot $c.Dir } else { $QueueRoot })
        foreach ($f in @(Get-ChildItem -LiteralPath $dir -Filter 'r_*.json' -File -ErrorAction SilentlyContinue)) {
            $lane = $c.Lane; $prio = 'normal'
            try {
                $j = [IO.File]::ReadAllText($f.FullName).TrimStart([char]0xFEFF) | ConvertFrom-Json
                $tn = $(if ("$($j.version)" -eq '1') { "resume.$($j.phase)" } else { "$($j.type)" })
                if ($Types.ContainsKey($tn) -and @($Types[$tn].callers) -contains $caller) { $lane = "$($Types[$tn].lane)"; $prio = "$($Types[$tn].priority)" }
            } catch { }
            $entries += @{ Lane = $lane; Priority = $prio; Time = $f.LastWriteTime; Name = $f.Name; File = $f; Caller = $caller }
        }
    }
    return $entries
}

# ---------------------------------------------------------------------------------------------------
# Token and environment

# Reduced, as the loop kit's LUA launcher (LowRights.cs, kit 1.0.0) proves it: TokenElevation 0, the
# Administrators group present as deny-only, integrity Medium or lower, and only standard-user privileges.
# Stricter than the kit's own check, which also accepts Administrators absent: this runner always runs as
# the owner (an admin account), so anything but deny-only means the filter did not apply.
# The older SAFER token (elevated=1, adminEnabled=False) is refused.
function Test-TokenReduced {
    param([AllowNull()][AllowEmptyString()][string]$State)
    if ([string]::IsNullOrEmpty($State)) { return $false }
    if ($State -notmatch '^elevated=0 ') { return $false }
    if ($State -notmatch '(^| )adminState=deny-only( |$)') { return $false }
    if ($State -notmatch '(^| )integrity=0x(2000|1000)( |$)') { return $false }
    $m = [regex]::Match($State, '(^| )privileges=(\S*)')
    if (-not $m.Success) { return $false }
    foreach ($p in @($m.Groups[2].Value -split ',' | Where-Object { $_ })) { if ($script:StandardUserPrivileges -notcontains $p) { return $false } }
    return $true
}

# SHA-256 of a file's text with CRLF normalized to LF (the loop kit's hash).
function Get-KitHash {
    param([string]$Path)
    $text = [IO.File]::ReadAllText($Path) -replace "`r`n", "`n"
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))) -replace '-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

# '' when every file kit.lock.json in $Dir pins is present and matches, else the first problem.
function Test-KitPin {
    param([string]$Dir)
    $lockPath = Join-Path $Dir 'kit.lock.json'
    if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) { return 'no kit.lock.json' }
    try { $lock = [IO.File]::ReadAllText($lockPath) | ConvertFrom-Json } catch { return 'kit.lock.json is not JSON' }
    if ($null -eq $lock -or "$($lock.kit)" -ne 'innovation-loop-kit' -or $null -eq $lock.files) { return 'kit.lock.json is not an innovation-loop-kit lock' }
    $names = @($lock.files.PSObject.Properties | Where-Object { $null -ne $_ } | ForEach-Object { $_.Name })
    if ($names -notcontains 'LowRights.cs') { return 'kit.lock.json does not pin LowRights.cs' }
    foreach ($n in $names) {
        $f = Join-Path $Dir $n
        if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return "$n missing" }
        if ((Get-KitHash $f) -ne "$($lock.files.$n)".ToLowerInvariant()) { return "$n differs from kit $($lock.version)" }
    }
    return ''
}

# Environment variables removed before any provider starts: no API key (Anthropic, OpenAI, Codex), no
# parent session markers. Kept: CLAUDE_CONFIG_DIR and CODEX_HOME (where each CLI's login lives).
function Get-ScrubbedEnvNames {
    param([string[]]$Names)
    return @($Names | Where-Object { (($_ -match '^(ANTHROPIC_|CLAUDE)') -and $_ -ne 'CLAUDE_CONFIG_DIR') -or
            ($_ -match '^(OPENAI_|AZURE_OPENAI_|CODEX_API_KEY$|CODEX_)' -and $_ -ne 'CODEX_HOME') })
}
