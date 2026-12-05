<#
.SYNOPSIS
  The runner's provider layer: which model families a job type may name, the providers block in
  config.json, per-provider daily caps, and the pure halves of the codex and ollama adapters.
  Dot-sourced by lib.ps1 (so by run-job.ps1, install-runner.ps1 and the tests). Windows PowerShell 5.1
  and pwsh 7 compatible. Keep this file ASCII.

  A type.json `models` entry is `provider:model` (claude:sonnet, codex:<model>, ollama:qwen3.5:4b) or a
  bare name, which means claude (so every type written before this layer is unchanged). An entry may be
  one spec, null, or an ordered list of specs: the runner uses the first whose provider is enabled and
  under its daily cap, and moves down the list when a provider is unavailable (not installed, not
  signed in, unreachable, out of allowance). The plan-budget verdict gates claude only.

  Every provider is tool-less except claude with the WebSearch/WebFetch menu: a type with tools may
  name claude models only. Plan: D:\projects\plans\2026-12-04-multi-provider-ai\README.md
#>

$script:Providers = @('claude', 'codex', 'gemini', 'ollama')
# Bare names keep the pre-provider rule (a claude-* id or @normal/@fallback); claude:<x> also takes the aliases.
$script:BareClaudePattern = '^(@normal|@fallback|claude-[a-z0-9][a-z0-9.-]{1,60})$'
$script:ProviderModelPatterns = @{
    claude = '^(claude-[a-z0-9][a-z0-9.-]{1,60}|opus|sonnet|haiku)$'
    codex  = '^[a-z0-9][a-z0-9._-]{0,60}$'   # and on $script:CodexModels, or @default
    gemini = '^[a-z0-9][a-z0-9._-]{0,60}$'   # and on $script:GeminiModels, or @default
    ollama = '^[a-z0-9][a-z0-9._/-]{0,80}(:[a-z0-9][a-z0-9._-]{0,40})?$'
}
# Providers started as a process under the reduced token (the loop kit's launcher); ollama is an HTTP call.
# The codex models a type may name: the models Ve's ChatGPT plan lists (~\.codex\models_cache.json,
# visibility "list", 2026-12-04). gpt-6.2-sol is the default (fast, go-to; config providers.codex.defaultModel,
# named in a type as codex:@default), gpt-6-luna for cheap or bulk types, gpt-6.2-astra for hard ones. A new
# model needs a line here and a -BinOnly reinstall.
$script:CodexModels = @('gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol',
    'gpt-6-luna', 'gpt-5.6-luna')
# The gemini models a type may name: the Gemini CLI's own model list (VALID_GEMINI_MODELS in Gemini CLI
# 0.70.0, 2026-12-04, without the -customtools and Gemma entries) plus the 2.5 flash models it still routes
# to. gemini-2.5-flash is the default (providers.gemini.defaultModel; gemini:@default in a type). A new
# model needs a line here and a -BinOnly reinstall.
$script:GeminiModels = @('gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro', 'gemini-3-flash', 'gemini-3.5-flash',
    'gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3-flash-preview', 'gemini-3-pro-preview',
    'gemini-3.1-pro-preview')
$script:ProviderNeedsLauncher = @{ claude = $true; codex = $true; gemini = $true; ollama = $false }
# Defaults for anything config.json's providers block leaves out. dailyRuns 0 = no provider cap.
$script:ProviderDefaults = @{
    claude = [ordered]@{ enabled = $true; dailyRuns = 0 }
    codex  = [ordered]@{ enabled = $false; dailyRuns = 20; exe = ''; home = ''; defaultModel = 'gpt-6.2-sol'; effort = 'low' }
    gemini = [ordered]@{ enabled = $false; dailyRuns = 20; exe = ''; script = ''; home = ''; defaultModel = 'gemini-2.5-flash' }
    ollama = [ordered]@{ enabled = $false; dailyRuns = 50; baseUrl = ''; numCtx = 8192; keepAlive = '5m' }
}
$script:MaxModelChoices = 4
# Where `npm i -g @openai/codex` puts the native codex.exe under the user's profile (used when
# providers.codex.exe is empty, so no user name sits in config.json). The npm .cmd/.ps1 shims and
# bin\codex.js only start this binary; the runner starts it directly under the reduced token.
$script:CodexDefaultExe = 'AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'

# The codex.exe to start: providers.codex.exe, or the npm global install under USERPROFILE.
function Get-CodexExe {
    param($Settings, [string]$UserProfile = $env:USERPROFILE)
    if ("$($Settings.exe)") { return "$($Settings.exe)" }
    if (-not $UserProfile) { return '' }
    # A Windows path, built as a string (Join-Path would look for the drive, which fails off Windows).
    return ($UserProfile.TrimEnd('\') + '\' + $script:CodexDefaultExe)
}
# codex exec --json items a tool-less run may show. Anything else (command_execution, file_change,
# mcp_tool_call, web_search, or a kind this list does not know yet) refuses the run.
# Codex features turned off on every run (`--disable <name>`; Codex CLI 0.174.0 has them all on by default
# except memories). Connectors (apps), plugins, skills' MCP installs, memories, browser and computer use,
# image generation, sub-agents and hooks: none has a place in a tool-less job. 0.174.0 refuses an unknown
# name ("Unknown feature flag", exit 1), so a renamed feature fails the run (runner_failed) and the
# self-test, which also checks `codex features list` with these flags, rather than passing silently.
$script:CodexDisabledFeatures = @('apps', 'plugins', 'remote_plugin', 'plugin_sharing', 'skill_mcp_dependency_install',
    'memories', 'browser_use', 'computer_use', 'image_generation', 'multi_agent', 'hooks')
$script:CodexQuietItems = @('agent_message', 'reasoning', 'todo_list', 'error')

# ---------------------------------------------------------------------------------------------------
# Model specs

# 'codex:gpt-x' -> @{ Provider = 'codex'; Model = 'gpt-x'; Spec; Bare = $false }. A bare name is claude.
# Splits on the first ':' only, so ollama tags (qwen3.5:4b) stay in the model.
function ConvertTo-ModelSpec {
    param([AllowNull()][AllowEmptyString()][string]$Spec)
    if ([string]::IsNullOrWhiteSpace($Spec)) { return $null }
    $s = $Spec.Trim()
    $i = $s.IndexOf(':')
    if ($i -lt 0 -or $s.StartsWith('@')) { return @{ Provider = 'claude'; Model = $s; Spec = $s; Bare = $true } }
    return @{ Provider = $s.Substring(0, $i); Model = $s.Substring($i + 1); Spec = $s; Bare = $false }
}

# '' when the spec names a known provider and a well-formed model, else the reason.
function Test-ModelSpec {
    param([AllowNull()][AllowEmptyString()][string]$Spec)
    $x = ConvertTo-ModelSpec $Spec
    if ($null -eq $x) { return 'is empty' }
    if ($x.Bare) { if ($x.Model -cnotmatch $script:BareClaudePattern) { return "'$Spec' is not a claude model (use provider:model for others)" }; return '' }
    if ($script:Providers -notcontains $x.Provider) { return "'$Spec' names an unknown provider '$($x.Provider)' ($($script:Providers -join ', '))" }
    if ($x.Provider -eq 'codex') {
        if ($x.Model -ceq '@default' -or $script:CodexModels -ccontains $x.Model) { return '' }
        return "'$Spec' is not a codex model on Ve's plan ($($script:CodexModels -join ', '), or codex:@default)"
    }
    if ($x.Provider -eq 'gemini') {
        if ($x.Model -ceq '@default' -or $script:GeminiModels -ccontains $x.Model) { return '' }
        return "'$Spec' is not a gemini model the Gemini CLI offers ($($script:GeminiModels -join ', '), or gemini:@default)"
    }
    if ($x.Model -cnotmatch $script:ProviderModelPatterns[$x.Provider]) { return "'$Spec' is not a valid $($x.Provider) model" }
    return ''
}

# The specs for one verdict as a string array: null -> @(), 'x' -> @('x'), ['x','y'] -> @('x','y').
# Returns $null when the value is of a wrong kind (a number, an object, a list holding a non-string).
function Get-ModelChoices {
    param($Value)
    if ($null -eq $Value) { return , @() }
    if ($Value -is [string]) { return , @($Value) }
    if ($Value -is [array]) {
        $out = @()
        foreach ($v in $Value) { if ($v -isnot [string]) { return $null }; $out += $v }
        return , $out
    }
    return $null
}

# Problems with a type's models block (all verdicts), for Test-TypeDefinition.
function Get-ModelsProblems {
    param($Models, [string[]]$Verdicts, [bool]$HasTools)
    $p = @()
    foreach ($v in $Verdicts) {
        if (-not ($Models.PSObject.Properties.Name -contains $v)) { $p += "models.$v is missing (use null to skip)"; continue }
        $choices = Get-ModelChoices $Models.$v
        if ($null -eq $choices) { $p += "models.$v must be a model, a list of models or null"; continue }
        if (($Models.$v -is [array]) -and ($choices.Count -lt 1 -or $choices.Count -gt $script:MaxModelChoices)) { $p += "models.$v must list 1-$($script:MaxModelChoices) models"; continue }
        foreach ($c in $choices) {
            $why = Test-ModelSpec $c
            if ($why) { $p += "models.$v $why"; continue }
            $x = ConvertTo-ModelSpec $c
            if ($v -eq 'hold' -and $x.Provider -eq 'claude') { $p += 'models.hold must be null or name only non-claude models (the plan budget holds claude)' }
            if ($HasTools -and $x.Provider -ne 'claude') { $p += "models.$v '$c': only claude can run a type with tools (no safe tool mapping for $($x.Provider) yet)" }
        }
    }
    return $p
}

# The candidates for a verdict, in order: @(@{ Provider; Model; Spec }). '@normal' / '@fallback' read
# config.json's models (claude). On hold, claude entries are dropped (validation already refuses them).
function Resolve-TypeCandidates {
    param($Type, [string]$Verdict, $Config)
    if (@('normal', 'no-opus', 'unknown', 'hold') -notcontains $Verdict) { $Verdict = 'unknown' }
    if ($null -eq $Type.models -or -not ($Type.models.PSObject.Properties.Name -contains $Verdict)) { return }
    $choices = Get-ModelChoices $Type.models.$Verdict
    $out = @()
    foreach ($c in @($choices)) {
        $x = ConvertTo-ModelSpec $c
        if ($null -eq $x) { continue }
        $m = $x.Model
        if ($x.Provider -eq 'codex' -and $m -eq '@default') { $m = "$((Get-ProviderSettings $Config 'codex').defaultModel)" }
        elseif ($x.Provider -eq 'gemini' -and $m -eq '@default') { $m = "$((Get-ProviderSettings $Config 'gemini').defaultModel)" }
        elseif ($m -eq '@normal') { $m = "$($Config.models.normal)" }
        elseif ($m -eq '@fallback') { $m = "$($Config.models.fallback)" }
        if ($Verdict -eq 'hold' -and $x.Provider -eq 'claude') { continue }
        $out += @{ Provider = $x.Provider; Model = $m; Spec = $x.Spec }
    }
    return $out
}

# ---------------------------------------------------------------------------------------------------
# config.json providers block

# One provider's settings: the defaults overlaid with config.json's providers.<name>.
function Get-ProviderSettings {
    param($Config, [string]$Name)
    $s = [ordered]@{}
    foreach ($k in $script:ProviderDefaults[$Name].Keys) { $s[$k] = $script:ProviderDefaults[$Name][$k] }
    $block = $null
    if ($null -ne $Config -and $Config.PSObject.Properties.Name -contains 'providers' -and $null -ne $Config.providers -and
        $Config.providers.PSObject.Properties.Name -contains $Name) { $block = $Config.providers.$Name }
    if ($null -ne $block) { foreach ($pp in $block.PSObject.Properties) { if ($pp.Name -notlike '_*') { $s[$pp.Name] = $pp.Value } } }
    return [pscustomobject]$s
}

# '' when an ollama baseUrl is http(s)://<host>[:port][/] with a loopback, LAN or tailnet host, else why.
# No default host: Ve sets it. Hosts: 127.0.0.0/8, ::1, 10/8, 172.16/12, 192.168/16, 100.64/10 (tailnet),
# fd7a:115c:a1e0::/48 (tailnet IPv6), or a MagicDNS name ending in .ts.net.
function Test-OllamaBaseUrl {
    param([AllowNull()][AllowEmptyString()][string]$Url)
    if ([string]::IsNullOrWhiteSpace($Url)) { return 'baseUrl is not set' }
    $u = $null
    if (-not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$u)) { return 'baseUrl is not an absolute URL' }
    if (@('http', 'https') -notcontains $u.Scheme) { return 'baseUrl must be http or https' }
    if ($u.UserInfo) { return 'baseUrl must not carry credentials' }
    if ($u.AbsolutePath -ne '/' -or $u.Query -or $u.Fragment) { return 'baseUrl must have no path, query or fragment' }
    $h = $u.Host.Trim('[', ']').ToLowerInvariant()
    $ip = $null
    if ([Net.IPAddress]::TryParse($h, [ref]$ip)) {
        if ([Net.IPAddress]::IsLoopback($ip)) { return '' }
        $b = $ip.GetAddressBytes()
        if ($ip.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork) {
            if ($b[0] -eq 10) { return '' }
            if ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) { return '' }
            if ($b[0] -eq 192 -and $b[1] -eq 168) { return '' }
            if ($b[0] -eq 100 -and $b[1] -ge 64 -and $b[1] -le 127) { return '' }
        } elseif ($b.Length -eq 16 -and $b[0] -eq 0xfd -and $b[1] -eq 0x7a -and $b[2] -eq 0x11 -and $b[3] -eq 0x5c -and $b[4] -eq 0xa1 -and $b[5] -eq 0xe0) { return '' }
        return "baseUrl host $h is not loopback, LAN or tailnet"
    }
    if ($h -match '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$') { return '' }
    return "baseUrl host $h is not an IP on loopback, LAN or tailnet, nor a *.ts.net name"
}

# Problems with config.json's providers block (install refuses on any; run time treats a bad provider as off).
function Test-ProviderConfig {
    param($Config)
    $p = @()
    if ($null -eq $Config -or -not ($Config.PSObject.Properties.Name -contains 'providers') -or $null -eq $Config.providers) { return }
    foreach ($pp in $Config.providers.PSObject.Properties) {
        if ($pp.Name -like '_*') { continue }
        if ($script:Providers -notcontains $pp.Name) { $p += "providers.$($pp.Name) is not a known provider"; continue }
        $s = Get-ProviderSettings $Config $pp.Name
        $n = $pp.Name
        if ($s.enabled -isnot [bool]) { $p += "providers.$n.enabled must be true or false" }
        $d = $s.dailyRuns
        if (($d -isnot [int] -and $d -isnot [long]) -or $d -lt 0 -or $d -gt 1000) { $p += "providers.$n.dailyRuns must be a whole number 0-1000 (0 = no cap)" }
        if ($n -eq 'ollama') {
            if ($s.enabled -eq $true -or -not [string]::IsNullOrWhiteSpace("$($s.baseUrl)")) {
                $why = Test-OllamaBaseUrl "$($s.baseUrl)"
                if ($why) { $p += "providers.ollama.$why" }
            }
            if (($s.numCtx -isnot [int] -and $s.numCtx -isnot [long]) -or $s.numCtx -lt 512 -or $s.numCtx -gt 262144) { $p += 'providers.ollama.numCtx must be 512-262144' }
            if ("$($s.keepAlive)" -notmatch '^(0|-1|\d{1,4}[smh])$') { $p += 'providers.ollama.keepAlive must be like 5m' }
        }
        if ($n -eq 'codex') {
            $exe = "$($s.exe)"
            if ($exe -and ($exe -notmatch '^[A-Za-z]:\\' -or $exe -notmatch '(?i)\.exe$')) { $p += 'providers.codex.exe must be an absolute path to a .exe (not the npm .cmd shim)' }
            $hm = "$($s.home)"
            if ($hm -and $hm -notmatch '^[A-Za-z]:\\') { $p += 'providers.codex.home must be an absolute path' }
            if ($script:CodexModels -cnotcontains "$($s.defaultModel)") { $p += "providers.codex.defaultModel must be one of $($script:CodexModels -join ', ')" }
            if (@('low', 'medium', 'high') -notcontains "$($s.effort)") { $p += 'providers.codex.effort must be low, medium or high' }
        }
        if ($n -eq 'gemini') {
            $exe = "$($s.exe)"
            if ($exe -and ($exe -notmatch '^[A-Za-z]:\\' -or $exe -notmatch '(?i)\\node\.exe$')) { $p += 'providers.gemini.exe must be an absolute path to node.exe' }
            $sc = "$($s.script)"
            if ($sc -and ($sc -notmatch '^[A-Za-z]:\\' -or $sc -notmatch '(?i)\.js$')) { $p += 'providers.gemini.script must be an absolute path to the Gemini CLI''s gemini.js (not the npm .cmd shim)' }
            $hm = "$($s.home)"
            if ($hm -and $hm -notmatch '^[A-Za-z]:\\') { $p += 'providers.gemini.home must be an absolute path' }
            if ($script:GeminiModels -cnotcontains "$($s.defaultModel)") { $p += "providers.gemini.defaultModel must be one of $($script:GeminiModels -join ', ')" }
        }
    }
    return $p
}

# The enabled candidates, in order, plus a warning per skipped one ('codex_disabled').
function Select-ProviderCandidates {
    param([AllowEmptyCollection()][object[]]$Candidates, $Config)
    $bad = @{}
    foreach ($x in @(Test-ProviderConfig $Config)) { $bad[($x -split '\.')[1]] = $true }
    $on = @(); $warn = @()
    foreach ($c in @($Candidates | Where-Object { $null -ne $_ })) {
        $s = Get-ProviderSettings $Config $c.Provider
        if ($s.enabled -eq $true -and -not $bad.ContainsKey($c.Provider)) { $on += $c }
        else { $w = "$($c.Provider)_disabled"; if ($warn -notcontains $w) { $warn += $w } }
    }
    return @{ Enabled = $on; Warnings = $warn }
}

# The provider's daily run cap (0 = none).
function Get-ProviderCap {
    param($Config, [string]$Provider)
    $d = (Get-ProviderSettings $Config $Provider).dailyRuns
    if ($d -is [int] -or $d -is [long]) { return [int]$d }
    return 0
}

# 'provider_cap' when today's runs on the provider reached its cap, else ''.
function Test-ProviderCap {
    param([hashtable]$State, [string]$Provider, [int]$Cap)
    if ($Cap -le 0) { return '' }
    $n = 0
    if ($null -ne $State.providers -and $State.providers.ContainsKey($Provider)) { $n = [int]$State.providers[$Provider] }
    if ($n -ge $Cap) { return 'provider_cap' }
    return ''
}

# ---------------------------------------------------------------------------------------------------
# Adapter results (one shape for every provider; run-job.ps1 then runs Complete-AdapterResult)

function New-AdapterResult {
    param([string]$Provider, [string]$Model)
    return @{ Provider = $Provider; Status = 'runner_failed'; Object = $null; Text = $null; Model = $Model; Turns = 0
        Usage = @{ inputTokens = 0; outputTokens = 0; costUsdNotional = 0 }; TokenState = $null; Warnings = @(); Log = ''
        CacheRead = 0; CacheWrite = 0; ToolCounts = [ordered]@{}; FiveHour = $null; SevenDay = $null; Sources = $null; RateLimitLines = @() }
}

# The required / non-empty output key checks every provider shares. 'ok' or 'invalid_output'.
function Test-OutputShape {
    param($Output, [string[]]$RequiredKeys = @(), [string[]]$NonEmptyKeys = @())
    # A JSON object only. (-is [pscustomobject] is true for any wrapped value, a parsed JSON array included.)
    if ($null -eq $Output -or $Output.GetType().FullName -ne 'System.Management.Automation.PSCustomObject') { return 'invalid_output' }
    foreach ($k in @($RequiredKeys | Where-Object { $_ })) { if (-not ($Output.PSObject.Properties.Name -contains $k)) { return 'invalid_output' } }
    foreach ($k in @($NonEmptyKeys | Where-Object { $_ })) {
        $v = $Output.$k
        if ($null -eq $v -or @($v).Count -lt 1 -or ($v -is [string] -and $v.Trim().Length -eq 0)) { return 'invalid_output' }
    }
    return 'ok'
}

# An adapter's status plus its raw text (or the object claude already parsed) -> @{ Outcome; Output }.
function Complete-AdapterResult {
    param([string]$Status, [AllowNull()][AllowEmptyString()][string]$Text, $Object, [string[]]$RequiredKeys = @(), [string[]]$NonEmptyKeys = @())
    if ($Status -ne 'ok') { return @{ Outcome = $Status; Output = $null } }
    $out = $Object
    if ($null -eq $out -and -not [string]::IsNullOrWhiteSpace($Text)) {
        try { $out = $Text.Trim().TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { $out = $null }
    }
    $shape = Test-OutputShape -Output $out -RequiredKeys $RequiredKeys -NonEmptyKeys $NonEmptyKeys
    if ($shape -ne 'ok') { return @{ Outcome = $shape; Output = $null } }
    return @{ Outcome = 'ok'; Output = $out }
}

# ---------------------------------------------------------------------------------------------------
# codex (OpenAI Codex CLI on Ve's ChatGPT plan; `codex exec`, no API key). Disabled by default.

# The exact codex arguments. The prompt (type prompt + framed input) comes on stdin ('-').
# Checked against Codex CLI 0.174.0 (2026-12-04): --ephemeral keeps no session files under CODEX_HOME,
# --ignore-user-config skips CODEX_HOME\config.toml (auth.json is still used). Re-check on upgrades.
function Get-CodexArgs {
    param([string]$Model, [string]$Effort, [string]$WorkDir, [string]$SchemaPath, [string[]]$Tools = @())
    if (@($Tools | Where-Object { $_ }).Count -gt 0) { throw 'codex runs tool-less types only' }
    if (@('low', 'medium', 'high') -notcontains $Effort) { $Effort = 'medium' }
    $a = @('exec', '--json', '--color', 'never', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config',
        '--sandbox', 'read-only', '--cd', $WorkDir,
        '--model', $Model, '--output-schema', $SchemaPath,
        '-c', 'approval_policy=never', '-c', 'forced_login_method=chatgpt', '-c', 'tools.web_search=false',
        '-c', 'mcp_servers={}', '-c', 'project_doc_max_bytes=0', '-c', "model_reasoning_effort=$Effort")
    foreach ($f in $script:CodexDisabledFeatures) { $a += @('--disable', $f) }
    $a += '-'
    return , $a
}

# codex's stdin: the type's prompt, a separator, then the framed input (same nonce markers as claude).
function New-CodexPrompt {
    param([string]$SystemPrompt, [string]$InputText)
    return ($SystemPrompt.TrimEnd() + "`n`n---`n`n" + $InputText)
}

# 'ok' (ChatGPT sign-in), 'api_key' (an API key is configured: refused, as claude's apiKeySource) or
# 'not_logged_in', from the text of <CODEX_HOME>\auth.json. Never returns or logs a value.
function Test-CodexAuth {
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return 'not_logged_in' }
    try { $j = $Text.TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return 'not_logged_in' }
    if ($null -eq $j -or $j -isnot [pscustomobject]) { return 'not_logged_in' }
    $names = @($j.PSObject.Properties.Name)
    if ($names -contains 'OPENAI_API_KEY' -and -not [string]::IsNullOrWhiteSpace("$($j.OPENAI_API_KEY)")) { return 'api_key' }
    if ($names -contains 'auth_mode' -and "$($j.auth_mode)" -notmatch '^(?i)chatgpt$') { return 'api_key' }
    if (-not ($names -contains 'tokens') -or $null -eq $j.tokens) { return 'not_logged_in' }
    return 'ok'
}

# Reads `codex exec --json` lines. Returns @{ Started; Completed; Failed; Messages; ToolItems; Usage }.
function Read-CodexStream {
    param([AllowEmptyCollection()][string[]]$Lines)
    $started = $false; $completed = 0; $failed = $null
    $msgs = New-Object System.Collections.Generic.List[string]
    $toolItems = New-Object System.Collections.Generic.List[string]
    $u = @{ inputTokens = 0; outputTokens = 0; cachedInputTokens = 0 }
    foreach ($line in $Lines) {
        if ([string]::IsNullOrWhiteSpace($line) -or $line.TrimStart()[0] -ne '{') { continue }
        try { $o = $line | ConvertFrom-Json } catch { continue }
        switch ("$($o.type)") {
            'thread.started' { $started = $true }
            'turn.completed' {
                $completed++
                if ($o.usage) {
                    $u.inputTokens += [int]$o.usage.input_tokens; $u.outputTokens += [int]$o.usage.output_tokens
                    $u.cachedInputTokens += [int]$o.usage.cached_input_tokens
                }
            }
            'turn.failed' { $failed = "$($o.error.message)"; if (-not $failed) { $failed = 'turn failed' } }
            'error' { $failed = "$($o.message)"; if (-not $failed) { $failed = 'error' } }
            { $_ -eq 'item.started' -or $_ -eq 'item.updated' -or $_ -eq 'item.completed' } {
                $it = $o.item
                if ($null -eq $it) { break }
                $kind = "$($it.type)"
                if ($script:CodexQuietItems -notcontains $kind) { if (-not $toolItems.Contains($kind)) { $toolItems.Add($kind) } }
                elseif ($kind -eq 'agent_message' -and "$($o.type)" -eq 'item.completed' -and $null -ne $it.text) { $msgs.Add("$($it.text)") }
            }
        }
    }
    return @{ Started = $started; Completed = $completed; Failed = $failed; Messages = $msgs.ToArray(); ToolItems = $toolItems.ToArray(); Usage = $u }
}

# A finished codex process -> @{ Status; Text; Warnings }. Any tool item refuses the run, whatever else
# happened. Sign-in and allowance problems are provider_unavailable, so the next candidate can run.
function Get-CodexStatus {
    param($Stream, [bool]$TimedOut = $false, [bool]$Cancelled = $false, [string]$ErrText = '')
    if ($Cancelled) { return @{ Status = 'cancelled'; Text = $null; Warnings = @() } }
    if ($TimedOut) { return @{ Status = 'timeout'; Text = $null; Warnings = @() } }
    if (@($Stream.ToolItems).Count -gt 0) { return @{ Status = 'runner_misconfigured'; Text = $null; Warnings = @($Stream.ToolItems | ForEach-Object { "codex_tool:$_" }) } }
    $login = '(?i)(not logged in|log ?in|sign ?in|401|unauthori[sz]ed|authenticat|expired token|refresh token)'
    $limit = '(?i)(usage limit|rate limit|429|quota|too many requests)'
    $why = "$($Stream.Failed) $ErrText"
    if ($Stream.Failed -or ($Stream.Completed -eq 0)) {
        if ($why -match $login) { return @{ Status = 'provider_unavailable'; Text = $null; Warnings = @('codex_not_logged_in') } }
        if ($why -match $limit) { return @{ Status = 'provider_unavailable'; Text = $null; Warnings = @('codex_limit') } }
        return @{ Status = 'runner_failed'; Text = $null; Warnings = @() }
    }
    if (@($Stream.Messages).Count -eq 0) { return @{ Status = 'invalid_output'; Text = $null; Warnings = @() } }
    return @{ Status = 'ok'; Text = @($Stream.Messages)[-1]; Warnings = @() }
}

# ---------------------------------------------------------------------------------------------------
# gemini (Google's Gemini CLI on Ve's Google account, "Login with Google"; no API key). Disabled by
# default; never gets private data (see $script:NeverPrivateProviders). Checked against Gemini CLI 0.70.0
# (2026-12-04). The CLI is a Node script, so the runner starts node.exe <gemini.js> under the reduced token.
#
# Per run: a fresh GEMINI_CLI_HOME inside the run's work dir holding only the runner's settings.json
# (below) and a copy of Ve's oauth_creds.json from providers.gemini.home, an empty working dir, the type
# prompt as the whole system prompt (GEMINI_SYSTEM_MD), the framed input on stdin, `-o json`. Tools: the
# admin-tier policy gemini-policy.toml (bin\, elevated-only) denies every tool, built-in or MCP, so the
# model is not even offered one; any tool call in the stats still refuses the run. The work dir (session
# files and the creds copy included) is deleted after the run, so nothing of the job stays in a home.

# Where `npm i -g @google/gemini-cli` puts the CLI's entry script under the user's profile, and the
# default runner home (the sign-in lives in <home>\.gemini\oauth_creds.json; Ve's own ~\.gemini is never used).
$script:GeminiDefaultScript = 'AppData\Roaming\npm\node_modules\@google\gemini-cli\bundle\gemini.js'
$script:GeminiDefaultHome = '.gemini-runner'
$script:GeminiPolicyFile = 'gemini-policy.toml'
# Appended by the CLI after stdin (-p): a fixed line, never job data.
$script:GeminiPromptLine = 'Answer the data above exactly as the system instructions say: reply with the JSON object only, no prose, no code fence.'
# Removed from the CLI's environment (API keys, Vertex/ADC/gateway switches, sandbox and telemetry
# overrides, Node code injection); the runner then sets only its own GEMINI_* values.
$script:GeminiEnvScrub = '^(GEMINI_|GOOGLE_|GCLOUD_|CLOUDSDK_|OTEL_|CLOUD_SHELL$|NODE_OPTIONS$|NODE_PATH$|SANDBOX$|SEATBELT_PROFILE$|DEBUG$|DEBUG_MODE$|NO_BROWSER$)'
# The runner's settings.json (user tier of the per-run home). ASCII, fixed. Login with Google only; no
# telemetry or usage statistics; no extensions, MCP servers, skills, hooks, agents, memory, context files,
# checkpoints or auto-update; YOLO and "always allow" off; .env files outside the home ignored.
$script:GeminiSettingsJson = @'
{
  "general": {
    "enableAutoUpdate": false,
    "enableAutoUpdateNotification": false,
    "enableNotifications": false,
    "defaultApprovalMode": "default",
    "checkpointing": { "enabled": false },
    "plan": { "modelRouting": false }
  },
  "privacy": { "usageStatisticsEnabled": false },
  "telemetry": { "enabled": false, "logPrompts": false },
  "security": {
    "auth": { "selectedType": "oauth-personal", "enforcedType": "oauth-personal" },
    "folderTrust": { "enabled": true },
    "disableYoloMode": true,
    "disableAlwaysAllow": true,
    "enablePermanentToolApproval": false,
    "autoAddToPolicyByDefault": false,
    "blockGitExtensions": true
  },
  "admin": {
    "secureModeEnabled": true,
    "extensions": { "enabled": false },
    "mcp": { "enabled": false },
    "skills": { "enabled": false }
  },
  "advanced": { "ignoreLocalEnv": true },
  "skills": { "enabled": false },
  "hooksConfig": { "enabled": false },
  "mcpServers": {},
  "mcp": { "allowed": ["__none__"] },
  "tools": { "sandbox": false },
  "context": { "fileName": ["RUNNER-NO-CONTEXT.md"], "includeDirectoryTree": false, "loadMemoryFromIncludeDirectories": false },
  "model": { "maxSessionTurns": 3, "skipNextSpeakerCheck": true },
  "experimental": { "enableAgents": false, "autoMemory": false, "extensionManagement": false }
}
'@

# node.exe: providers.gemini.exe, or %ProgramFiles%\nodejs\node.exe.
function Get-GeminiExe {
    param($Settings, [string]$ProgramFiles = $env:ProgramFiles)
    if ("$($Settings.exe)") { return "$($Settings.exe)" }
    if (-not $ProgramFiles) { return '' }
    return ($ProgramFiles.TrimEnd('\') + '\nodejs\node.exe')
}
# gemini.js: providers.gemini.script, or the npm global install under USERPROFILE.
function Get-GeminiScript {
    param($Settings, [string]$UserProfile = $env:USERPROFILE)
    if ("$($Settings.script)") { return "$($Settings.script)" }
    if (-not $UserProfile) { return '' }
    return ($UserProfile.TrimEnd('\') + '\' + $script:GeminiDefaultScript)
}
# The runner's Gemini home (GEMINI_CLI_HOME for the sign-in): providers.gemini.home, or %USERPROFILE%\.gemini-runner.
function Get-GeminiHome {
    param($Settings, [string]$UserProfile = $env:USERPROFILE)
    if ("$($Settings.home)") { return "$($Settings.home)" }
    if (-not $UserProfile) { return '' }
    return ($UserProfile.TrimEnd('\') + '\' + $script:GeminiDefaultHome)
}

# The exact gemini arguments (after gemini.js). Prompt and input come on stdin; -p only adds the fixed line.
# --skip-trust trusts the run's own empty working dir (headless refuses an untrusted one); the deny-all
# admin policy, `-e none` and an MCP allowlist naming no server are flags, so no settings file can undo them.
function Get-GeminiArgs {
    param([string]$Model, [string]$PolicyPath, [string[]]$Tools = @())
    if (@($Tools | Where-Object { $_ }).Count -gt 0) { throw 'gemini runs tool-less types only' }
    return , @('-p', $script:GeminiPromptLine, '--output-format', 'json', '--model', $Model, '--skip-trust',
        '--approval-mode', 'default', '--extensions', 'none', '--allowed-mcp-server-names', '__none__', '--admin-policy', $PolicyPath)
}

# 'ok' (a Login with Google token with a refresh token), 'not_oauth' (service-account / ADC credentials:
# refused, as codex's API key) or 'not_logged_in', from <home>\.gemini\oauth_creds.json. Never returns a value.
function Test-GeminiAuth {
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return 'not_logged_in' }
    try { $j = $Text.TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return 'not_logged_in' }
    if ($null -eq $j -or $j.GetType().FullName -ne 'System.Management.Automation.PSCustomObject') { return 'not_logged_in' }
    $names = @($j.PSObject.Properties.Name)
    if ($names -contains 'type' -and "$($j.type)" -ne 'authorized_user') { return 'not_oauth' }
    if ($names -contains 'private_key' -or $names -contains 'client_email') { return 'not_oauth' }
    if (-not ($names -contains 'refresh_token') -or [string]::IsNullOrWhiteSpace("$($j.refresh_token)")) { return 'not_logged_in' }
    return 'ok'
}

# Every .env file the CLI could load for a working dir: <dir>\.env and <dir>\.gemini\.env for the dir and
# each parent up to the drive root. Any that exists refuses the run (it could carry GEMINI_API_KEY).
function Get-GeminiEnvFileCandidates {
    param([string]$WorkDir)
    $out = @()
    $d = $WorkDir.TrimEnd('\')
    while ($d) {
        $out += "$d\.env"; $out += "$d\.gemini\.env"
        $i = $d.LastIndexOf('\')
        if ($i -lt 0) { break }
        $d = $d.Substring(0, $i)
    }
    return $out
}

# The whole system prompt for a gemini run: the type's prompt, then the output contract (Gemini CLI has
# no output-schema flag, so the schema goes in words; the runner still checks the reply's keys). Any
# type written for claude's structured output works unchanged.
function New-GeminiSystemPrompt {
    param([string]$SystemPrompt, [string]$SchemaJson)
    return ($SystemPrompt.TrimEnd() + "`n`n---`n`nOutput: reply with exactly one JSON object that matches this JSON Schema, and nothing else (no prose, no code fence). Where these instructions say structured output, they mean this JSON object.`n`n" + $SchemaJson.Trim() + "`n")
}

# The model's text without one surrounding ``` fence (Gemini has no output-schema flag).
function Remove-GeminiFence {
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if ($null -eq $Text) { return $null }
    $t = $Text.Trim()
    if ($t -match '^```[a-zA-Z]*\s*\r?\n([\s\S]*?)\r?\n?```$') { return $Matches[1].Trim() }
    return $t
}

# A finished gemini process -> @{ Status; Text; Warnings; Usage; Model; Turns }. Any tool call, or any
# policy-file problem (the deny-all policy might not have loaded), refuses the run. Sign-in and quota
# problems are provider_unavailable, so the next candidate can run.
function Read-GeminiOutput {
    param([AllowNull()][AllowEmptyString()][string]$StdOut, [AllowNull()][AllowEmptyString()][string]$StdErr = '',
        $ExitCode = $null, [bool]$TimedOut = $false, [bool]$Cancelled = $false)
    $u = @{ inputTokens = 0; outputTokens = 0; cachedInputTokens = 0 }
    $r = @{ Status = 'runner_failed'; Text = $null; Warnings = @(); Usage = $u; Model = $null; Turns = 0 }
    $out = "$StdOut"; $err = "$StdErr"
    $login = '(?i)(auth method|authenticat|log ?in|sign ?in|oauth|credential|401|unauthori[sz]ed|invalid_grant|expired|re-?auth)'
    $limit = '(?i)(quota|rate ?limit|429|resource_exhausted|resource has been exhausted|too many requests|usage limit)'
    if ($Cancelled) { $r.Status = 'cancelled'; return $r }
    if ($TimedOut) {
        # Stuck at the browser sign-in prompt (expired sign-in): unavailable, not a slow model.
        if ($out -match '(?i)authentication page') { $r.Status = 'provider_unavailable'; $r.Warnings = @('gemini_not_logged_in'); return $r }
        $r.Status = 'timeout'; return $r
    }
    if ($err -match '(?i)policy file (error|warning)|skipping (system |admin )?polic') { $r.Status = 'runner_misconfigured'; $r.Warnings = @('gemini_policy'); return $r }
    $j = $null
    $m = [regex]::Match($out, '(?m)^\{')
    if ($m.Success) { try { $j = $out.Substring($m.Index) | ConvertFrom-Json } catch { $j = $null } }
    if ($null -ne $j -and $j.GetType().FullName -ne 'System.Management.Automation.PSCustomObject') { $j = $null }
    if ($null -ne $j -and $null -ne $j.stats) {
        $calls = 0
        if ($null -ne $j.stats.tools -and $null -ne $j.stats.tools.totalCalls) { $calls = [int]$j.stats.tools.totalCalls }
        if ($calls -gt 0) {
            $names = @()
            if ($null -ne $j.stats.tools.byName) { $names = @($j.stats.tools.byName.PSObject.Properties.Name | ForEach-Object { $_ -replace '[^A-Za-z0-9_.-]', '' } | Where-Object { $_ }) }
            if ($names.Count -eq 0) { $names = @('unknown') }
            $r.Status = 'runner_misconfigured'; $r.Warnings = @($names | ForEach-Object { "gemini_tool:$_" }); return $r
        }
        $best = -1
        if ($null -ne $j.stats.models) {
            foreach ($p in $j.stats.models.PSObject.Properties) {
                $mv = $p.Value; $req = 0
                if ($null -ne $mv.api -and $null -ne $mv.api.totalRequests) { $req = [int]$mv.api.totalRequests }
                if ($null -ne $mv.tokens) {
                    $u.inputTokens += [int]$mv.tokens.prompt; $u.outputTokens += [int]$mv.tokens.candidates; $u.cachedInputTokens += [int]$mv.tokens.cached
                }
                $r.Turns += $req
                if ($req -gt $best) { $best = $req; $r.Model = "$($p.Name)" }
            }
        }
    }
    $hasError = ($null -eq $j) -or ($null -ne $j.error)
    if ($hasError) {
        $why = ''
        if ($null -ne $j -and $null -ne $j.error) { $why = "$($j.error.type) $($j.error.message) code $($j.error.code)" }
        $why = "$why $err $(if ($m.Success) { $out.Substring(0, $m.Index) } else { $out })"
        if ($why -match $limit) { $r.Status = 'provider_unavailable'; $r.Warnings = @('gemini_limit'); return $r }
        if ($why -match $login -or "$ExitCode" -eq '41' -or ($null -ne $j -and "$($j.error.code)" -eq '41')) { $r.Status = 'provider_unavailable'; $r.Warnings = @('gemini_not_logged_in'); return $r }
        if ("$ExitCode" -eq '53') { $r.Warnings = @('gemini_turn_limit') }
        return $r
    }
    $text = Remove-GeminiFence "$($j.response)"
    if ([string]::IsNullOrWhiteSpace($text)) { $r.Status = 'invalid_output'; return $r }
    $r.Status = 'ok'; $r.Text = $text
    return $r
}

# ---------------------------------------------------------------------------------------------------
# ollama (HTTP /api/chat on a loopback, LAN or tailnet host; the GPU node later). Disabled by default.

# The /api/chat body: the type prompt as the system message, the framed input as the user message,
# `format` = the type's schema, no tools, no streaming.
function New-OllamaBody {
    param([string]$Model, [string]$SystemPrompt, [string]$InputText, [string]$SchemaJson, [int]$NumCtx = 8192, [string]$KeepAlive = '5m')
    $schema = $SchemaJson | ConvertFrom-Json
    $o = [ordered]@{ model = $Model
        messages = @([ordered]@{ role = 'system'; content = $SystemPrompt }, [ordered]@{ role = 'user'; content = $InputText })
        stream = $false; format = $schema; options = [ordered]@{ num_ctx = $NumCtx }; keep_alive = $KeepAlive }
    return (ConvertTo-Json -InputObject $o -Depth 40 -Compress)
}

# POSTs the body to <BaseUrl>/api/chat with no proxy and no redirects. Polls every 250 ms for the
# cancel marker and the deadline. Returns @{ StatusCode; Body; TimedOut; Cancelled; Unreachable }.
function Invoke-OllamaChat {
    param([string]$BaseUrl, [string]$Body, [int]$TimeoutSec = 120, [string]$CancelPath = '')
    $r = @{ StatusCode = 0; Body = ''; TimedOut = $false; Cancelled = $false; Unreachable = $false }
    $why = Test-OllamaBaseUrl $BaseUrl
    if ($why) { throw "ollama $why" }
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.UseProxy = $false; $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [Threading.Timeout]::InfiniteTimeSpan
    $client.MaxResponseContentBufferSize = 4MB
    $cts = New-Object Threading.CancellationTokenSource
    try {
        $content = New-Object System.Net.Http.StringContent($Body, [Text.Encoding]::UTF8, 'application/json')
        $task = $client.PostAsync($BaseUrl.TrimEnd('/') + '/api/chat', $content, $cts.Token)
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        while (-not $task.IsCompleted) {
            Start-Sleep -Milliseconds 250
            if ($CancelPath -and (Test-Path -LiteralPath $CancelPath)) { $r.Cancelled = $true }
            elseif ((Get-Date) -gt $deadline) { $r.TimedOut = $true }
            if ($r.Cancelled -or $r.TimedOut) { $cts.Cancel(); break }
        }
        if ($r.Cancelled -or $r.TimedOut) { return $r }
        if ($task.IsFaulted -or $task.IsCanceled) { $r.Unreachable = $true; return $r }
        $resp = $task.Result
        $r.StatusCode = [int]$resp.StatusCode
        $r.Body = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        return $r
    } finally { $cts.Dispose(); $client.Dispose() }
}

# An /api/chat reply -> @{ Status; Text; Usage; Model; Warnings }. A missing model is provider_unavailable.
function Read-OllamaReply {
    param([int]$StatusCode, [AllowNull()][AllowEmptyString()][string]$Body)
    $u = @{ inputTokens = 0; outputTokens = 0; costUsdNotional = 0 }
    if ($StatusCode -eq 404) { return @{ Status = 'provider_unavailable'; Text = $null; Usage = $u; Model = $null; Warnings = @('ollama_model_missing') } }
    if ($StatusCode -lt 200 -or $StatusCode -ge 300) { return @{ Status = 'runner_failed'; Text = $null; Usage = $u; Model = $null; Warnings = @("ollama_http_$StatusCode") } }
    try { $j = $Body | ConvertFrom-Json } catch { $j = $null }
    if ($null -eq $j -or $j -isnot [pscustomobject]) { return @{ Status = 'runner_failed'; Text = $null; Usage = $u; Model = $null; Warnings = @() } }
    if ($null -ne $j.prompt_eval_count) { $u.inputTokens = [int]$j.prompt_eval_count }
    if ($null -ne $j.eval_count) { $u.outputTokens = [int]$j.eval_count }
    $model = $(if ($j.model) { "$($j.model)" } else { $null })
    if ($j.error) { return @{ Status = 'runner_failed'; Text = $null; Usage = $u; Model = $model; Warnings = @() } }
    if ($null -eq $j.message -or $null -eq $j.message.content) { return @{ Status = 'invalid_output'; Text = $null; Usage = $u; Model = $model; Warnings = @() } }
    $w = @(); if ("$($j.done_reason)" -eq 'length') { $w += 'ollama_truncated' }
    return @{ Status = 'ok'; Text = "$($j.message.content)"; Usage = $u; Model = $model; Warnings = $w }
}

# ---------------------------------------------------------------------------------------------------
# Private data: which non-claude providers may receive a `private` type's input. Ve's switch, changed at
# run time (private Commons, resume-tailor "AI privacy") without a reinstall. It lives in
# <Root>\policy\private-data.json:
#   { "version": 1, "providers": { "codex": false, "ollama": false }, "updatedAt": "..." }
# install-runner.ps1 creates policy\ with a protected ACL: SYSTEM and Administrators full (commons-api,
# LocalSystem, is the only writer; or its NT SERVICE\ account later), Ve read only. So nothing running
# as Ve, the runner's job sessions included, can switch a provider on.
# Fail closed: a missing, unreadable, invalid or untrusted file (owner or a writer other than SYSTEM,
# Administrators or an NT SERVICE\ account; a reparse point) means every provider below is off. Claude
# is the baseline and always may (it already gets private data today); a provider not listed here is off
# until it is added here and in commons-api.

$script:PrivateDataProviders = @('codex', 'ollama')
# Providers that may never receive a private type's input, whatever the policy file says (Ve, 2026-12-04:
# gemini is runner-only with no switch in private Commons). A private job naming gemini, or falling back
# to it, drops it (gemini_private_not_allowed) and ends provider_not_allowed if nothing else is left.
$script:NeverPrivateProviders = @('gemini')
# Rights that let a principal change a file or folder, its ACL or owner, or swap its children: WriteData/
# AddFile 0x2, AppendData/AddSubdirectory 0x4, WriteEA 0x10, DeleteChild 0x40, WriteAttributes 0x100,
# DELETE 0x10000, WRITE_DAC 0x40000, WRITE_OWNER 0x80000, GENERIC_ALL 0x10000000, GENERIC_WRITE 0x40000000.
$script:PolicyWriteMask = [int64]0x500D0156

# '' when a SID may own or write the policy: SYSTEM, Administrators or a per-service SID (NT SERVICE\*).
function Test-PolicyWriterSid {
    param([string]$Sid)
    return ($Sid -eq 'S-1-5-18' -or $Sid -eq 'S-1-5-32-544' -or $Sid -match '^S-1-5-80-[0-9-]+$')
}

# '' when the owner and every Allow entry that applies to the object are trusted writers or grant no
# write right, else the first reason. Entries: @{ Sid; Rights (int64); Allow (bool); InheritOnly (bool) }.
function Get-PolicyAclProblem {
    param([string]$Owner, [AllowEmptyCollection()][object[]]$Entries)
    if (-not (Test-PolicyWriterSid $Owner)) { return "owner $Owner is not SYSTEM, Administrators or a service" }
    foreach ($e in @($Entries | Where-Object { $null -ne $_ })) {
        if (-not $e.Allow -or $e.InheritOnly) { continue }
        if (([int64]$e.Rights -band $script:PolicyWriteMask) -eq 0) { continue }
        if (-not (Test-PolicyWriterSid "$($e.Sid)")) { return "$($e.Sid) may write it" }
    }
    return ''
}

# The owner SID and entries of a file or folder's ACL (Windows), in Get-PolicyAclProblem's shape.
function Get-PathAclEntries {
    param([string]$Path)
    $acl = Get-Acl -LiteralPath $Path
    $sidType = [Security.Principal.SecurityIdentifier]
    $entries = @(foreach ($r in $acl.GetAccessRules($true, $true, $sidType)) {
            $v = [int64][int]$r.FileSystemRights
            if ($v -lt 0) { $v += 4294967296 }
            @{ Sid = $r.IdentityReference.Value; Rights = $v; Allow = ("$($r.AccessControlType)" -eq 'Allow')
                InheritOnly = (([int]$r.PropagationFlags -band [int][Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) }
        })
    return @{ Owner = $acl.GetOwner($sidType).Value; Entries = $entries }
}

# @{ Allowed = @{ codex = $bool; ollama = $bool }; Problem = '' | private_policy_missing |
# private_policy_untrusted | private_policy_invalid | private_policy_unreadable; Detail }. Any problem
# leaves every provider off. -CheckAcl $false is for tests only (run-job.ps1 -Direct).
function Read-PrivateDataPolicy {
    param([string]$Dir, [bool]$CheckAcl = $true)
    $off = { $a = @{}; foreach ($p in $script:PrivateDataProviders) { $a[$p] = $false }; $a }
    $r = @{ Allowed = (& $off); Problem = ''; Detail = '' }
    $file = Join-Path $Dir 'private-data.json'
    try {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { $r.Problem = 'private_policy_missing'; return $r }
        if ($CheckAcl) {
            foreach ($p in @($Dir, $file)) {
                $item = Get-Item -LiteralPath $p -Force
                if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $r.Problem = 'private_policy_untrusted'; $r.Detail = "$p is a reparse point"; return $r }
                $a = Get-PathAclEntries $p
                $why = Get-PolicyAclProblem $a.Owner $a.Entries
                if ($why) { $r.Problem = 'private_policy_untrusted'; $r.Detail = "${p}: $why"; return $r }
            }
        }
        $j = $null
        try { $j = [IO.File]::ReadAllText($file).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { $j = $null }
        if ($null -eq $j -or $j.GetType().FullName -ne 'System.Management.Automation.PSCustomObject' -or
            ($j.version -isnot [int] -and $j.version -isnot [long]) -or $j.version -ne 1 -or
            $null -eq $j.providers -or $j.providers.GetType().FullName -ne 'System.Management.Automation.PSCustomObject') {
            $r.Problem = 'private_policy_invalid'; return $r
        }
        foreach ($p in $script:PrivateDataProviders) {
            if ($j.providers.PSObject.Properties.Name -contains $p -and $j.providers.$p -is [bool] -and $j.providers.$p -eq $true) { $r.Allowed[$p] = $true }
        }
        return $r
    } catch {
        return @{ Allowed = (& $off); Problem = 'private_policy_unreadable'; Detail = "$($_.Exception.GetType().Name)" }
    }
}

# True unless the type is exactly 'public' (fail closed: anything else is treated as private).
function Test-PrivateType { param($Type) return ("$($Type.sensitivity)" -ne 'public') }

# A private type's candidates without the providers that may not receive private data. Claude always
# stays. Reads the policy only when a non-claude candidate is there, so a claude-only type never reads
# it. Returns @{ Allowed; Warnings ('codex_private_not_allowed', then the policy problem if any);
# Problem; Detail }.
function Select-PrivateCandidates {
    param([AllowEmptyCollection()][object[]]$Candidates, $Type, [string]$PolicyDir, [bool]$CheckAcl = $true)
    $all = @($Candidates | Where-Object { $null -ne $_ })
    $r = @{ Allowed = $all; Warnings = @(); Problem = ''; Detail = '' }
    if (-not (Test-PrivateType $Type)) { return $r }
    if (@($all | Where-Object { $_.Provider -ne 'claude' }).Count -eq 0) { return $r }
    $policy = Read-PrivateDataPolicy -Dir $PolicyDir -CheckAcl $CheckAcl
    $keep = @(); $warn = @()
    foreach ($c in $all) {
        $never = $script:NeverPrivateProviders -contains $c.Provider
        if ($c.Provider -eq 'claude' -or (-not $never -and $policy.Allowed.ContainsKey($c.Provider) -and $policy.Allowed[$c.Provider] -eq $true)) { $keep += $c; continue }
        $w = "$($c.Provider)_private_not_allowed"
        if ($warn -notcontains $w) { $warn += $w }
    }
    if ($warn.Count -gt 0 -and $policy.Problem) { $warn += $policy.Problem }
    $r.Allowed = $keep; $r.Warnings = $warn; $r.Problem = $policy.Problem; $r.Detail = $policy.Detail
    return $r
}
