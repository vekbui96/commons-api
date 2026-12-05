<#
.SYNOPSIS
  The runner's provider layer: which model families a job type may name, the providers block in
  config.json, per-provider daily caps, the pure halves of the codex adapter and the gemini and ollama HTTP adapters.
  Dot-sourced by lib.ps1 (so by run-job.ps1, install-runner.ps1 and the tests). Windows PowerShell 5.1
  and pwsh 7 compatible. Keep this file ASCII.

  A type.json `models` entry is `provider:model` (claude:sonnet, codex:<model>, ollama:qwen3.5:4b) or a
  bare name, which means claude (so every type written before this layer is unchanged). An entry may be
  one spec, null, or an ordered list of specs: the runner uses the first whose provider is enabled and
  under its daily cap, and moves down the list when a provider is unavailable (not installed, not
  signed in, unreachable, out of allowance). The plan-budget verdict gates claude only.

  Every provider is tool-less except claude with the WebSearch/WebFetch menu: a type with tools may
  name claude models only. Only gemini takes images: a type with "images": true may name gemini models only. Plan: D:\projects\plans\2026-12-04-multi-provider-ai\README.md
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
# The gemini models a type may name: Gemini API models with a free tier that take text and images
# (Google AI Studio pricing and models pages, 2026-12-05; gemini-2.5-flash and -pro are deprecated there).
# gemini-3.5-flash-lite is the default (stable, free tier, image input; providers.gemini.defaultModel,
# gemini:@default in a type). A new model needs a line here and a -BinOnly reinstall.
$script:GeminiModels = @('gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash',
    'gemini-3-flash-preview', 'gemini-2.5-flash-lite')
# Providers started as a process under the reduced token; ollama and gemini are HTTP calls.
$script:ProviderNeedsLauncher = @{ claude = $true; codex = $true; gemini = $false; ollama = $false }
# Defaults for anything config.json's providers block leaves out. dailyRuns 0 = no provider cap.
$script:ProviderDefaults = @{
    claude = [ordered]@{ enabled = $true; dailyRuns = 0 }
    codex  = [ordered]@{ enabled = $false; dailyRuns = 20; exe = ''; home = ''; defaultModel = 'gpt-6.2-sol'; effort = 'low' }
    gemini = [ordered]@{ enabled = $false; dailyRuns = 20; keyFile = ''; defaultModel = 'gemini-3.5-flash-lite' }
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
        return "'$Spec' is not a gemini model on the runner's list ($($script:GeminiModels -join ', '), or gemini:@default)"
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
    param($Models, [string[]]$Verdicts, [bool]$HasTools, [bool]$HasImages = $false)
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
            if ($HasImages -and $x.Provider -ne 'gemini') { $p += "models.$v '$c': only gemini can run a type with images" }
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
            $kf = "$($s.keyFile)"
            if ($kf -and $kf -notmatch '^[A-Za-z]:\\') { $p += 'providers.gemini.keyFile must be an absolute path (empty = <Root>\secrets\gemini-key.dat)' }
            foreach ($old in 'exe', 'script', 'home') { if ($s.PSObject.Properties.Name -contains $old) { $p += "providers.gemini.$old belongs to the retired Gemini CLI adapter: remove it" } }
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
# gemini (the Gemini API, generativelanguage.googleapis.com, on Ve's free-tier Google AI Studio key).
# Disabled by default; never gets private data (see $script:NeverPrivateProviders). One HTTPS call per
# run (models/<m>:generateContent) from the runner's own process, like ollama: no CLI, no agent, so no
# tool surface. The request declares no tools and no tool config; a reply holding a functionCall (or any
# other part that is not text) refuses the run. The key is DPAPI-encrypted in a file only Ve, SYSTEM and
# Administrators can read (gemini-key.ps1). It goes only in the x-goog-api-key header: never in a URL, an
# environment variable, a command line, a log line, a result or an error.

$script:GeminiApiBase = 'https://generativelanguage.googleapis.com'
# Relative to the runner root when providers.gemini.keyFile is empty.
$script:GeminiKeyFileDefault = 'secrets\gemini-key.dat'
# DPAPI optional entropy: domain separation only (public; the machine key and the file ACL protect the key).
$script:GeminiKeyEntropy = 'commons-ai-runner/gemini-key/v1'
# Any printable ASCII with no spaces: legacy keys are AIza..., newer AI Studio keys start AQ. (with a dot).
# The shape check only stops pasting mistakes; the real call to Google decides whether a key is valid.
$script:GeminiKeyPattern = '^[\x21-\x7E]{20,256}$'

# Pasted text -> the key: strips zero-width characters, BOMs and NBSPs, surrounding whitespace and
# newlines, and surrounding quotes (straight or curly). Does not validate (Get-GeminiKeyInputProblem does).
function ConvertTo-GeminiKeyInput {
    param([AllowEmptyString()][AllowNull()][string]$Raw)
    if ($null -eq $Raw) { return '' }
    $s = $Raw -replace '[\u200B-\u200D\u2060\uFEFF\u00A0]', ''
    $s = $s.Trim()
    $quotes = @([char]0x22, [char]0x27, [char]0x60, [char]0x201C, [char]0x201D, [char]0x2018, [char]0x2019)
    while ($s.Length -ge 2 -and $quotes -contains $s[0] -and $quotes -contains $s[$s.Length - 1]) {
        $s = $s.Substring(1, $s.Length - 2).Trim()
    }
    return $s
}

# '' when the (normalised) key has the right shape, else a diagnosis that never includes the key or any
# part of it: only its length and which kinds of character were wrong.
function Get-GeminiKeyInputProblem {
    param([AllowEmptyString()][AllowNull()][string]$Key)
    if (-not $Key) { return 'Nothing was pasted (the key is empty).' }
    if ($Key -cmatch $script:GeminiKeyPattern) { return '' }
    $why = @()
    if ($Key -match '[\x00-\x1F\x7F]') { $why += "it has control characters: Ctrl+V didn't paste; right-click to paste in this window" }
    if ($Key -match '[^\x00-\x7F]') { $why += 'it has non-ASCII characters (a curly quote, an accent or similar)' }
    if ($Key -match ' ') { $why += 'it has spaces' }
    if ($Key.Length -lt 20) { $why += 'it is shorter than 20 characters' }
    if ($Key.Length -gt 256) { $why += 'it is longer than 256 characters' }
    return ("The pasted value is $($Key.Length) characters long; " + ($why -join '; ') + '.')
}
$script:GeminiMaxResponseBytes = 2MB
# Images (v2 run files of a type with "images": true; gemini models only).
$script:ImageMaxCount = 4
$script:ImageMaxBytes = 4MB
$script:ImageMaxTotalBytes = 12MB
$script:ImageMimeTypes = @('image/png', 'image/jpeg', 'image/webp')
# The longest run file an image type may have: 12 MB of images as base64 (16 MB) plus the text fields.
$script:ImageRunFileMaxChars = 17000000

# The key file: providers.gemini.keyFile, or <Root>\secrets\gemini-key.dat.
function Get-GeminiKeyFile {
    param($Settings, [string]$Root)
    if ("$($Settings.keyFile)") { return "$($Settings.keyFile)" }
    if (-not $Root) { return '' }
    return ($Root.TrimEnd('\') + '\' + $script:GeminiKeyFileDefault)
}

function Get-GeminiEntropy { return [Text.Encoding]::UTF8.GetBytes($script:GeminiKeyEntropy) }

# The key -> the DPAPI blob stored in the key file. LocalMachine scope: the runner's tasks log on with S4U
# (no password), so a CurrentUser blob would depend on a cached master key from an interactive logon of
# Ve's. The blob is useless off this machine; on it, the file's ACL (Ve, SYSTEM, Administrators) guards it.
function Protect-GeminiKey {
    param([string]$Key)
    if ($Key -notmatch $script:GeminiKeyPattern) { throw 'that does not look like a Gemini API key' }
    Add-Type -AssemblyName System.Security
    return [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($Key), (Get-GeminiEntropy), [Security.Cryptography.DataProtectionScope]::LocalMachine)
}

# The blob -> the key, or throws (never with the key in the message).
function Unprotect-GeminiKey {
    param([byte[]]$Blob)
    Add-Type -AssemblyName System.Security
    $b = [Security.Cryptography.ProtectedData]::Unprotect($Blob, (Get-GeminiEntropy), [Security.Cryptography.DataProtectionScope]::LocalMachine)
    $k = [Text.Encoding]::UTF8.GetString($b)
    [Array]::Clear($b, 0, $b.Length)
    if ($k -notmatch $script:GeminiKeyPattern) { throw 'decrypted value is not a key' }
    return $k
}

# '' when the key file's owner and every Allow entry are SYSTEM, Administrators or the runner's own user,
# else the first reason. Entries in Get-PolicyAclProblem's shape.
function Get-KeyFileAclProblem {
    param([string]$Owner, [AllowEmptyCollection()][object[]]$Entries, [string]$UserSid)
    $ok = @('S-1-5-18', 'S-1-5-32-544', $UserSid) | Where-Object { $_ }
    if ($ok -notcontains $Owner) { return "owner $Owner is not the runner user, SYSTEM or Administrators" }
    foreach ($e in @($Entries | Where-Object { $null -ne $_ })) {
        if (-not $e.Allow -or $e.InheritOnly) { continue }
        if ($ok -notcontains "$($e.Sid)") { return "$($e.Sid) has access" }
    }
    return ''
}

# @{ Key; Problem; Detail }. Problem: '' | gemini_no_key | gemini_key_acl | gemini_key_unreadable.
# -CheckAcl $false is for tests only (run-job.ps1 -Direct).
function Read-GeminiKey {
    param([string]$Path, [bool]$CheckAcl = $true, [string]$UserSid = '')
    $r = @{ Key = $null; Problem = ''; Detail = '' }
    try {
        if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { $r.Problem = 'gemini_no_key'; return $r }
        if ($CheckAcl) {
            $item = Get-Item -LiteralPath $Path -Force
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $r.Problem = 'gemini_key_acl'; $r.Detail = 'the key file is a reparse point'; return $r }
            if (-not $UserSid) { $UserSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
            $a = Get-PathAclEntries $Path
            $why = Get-KeyFileAclProblem $a.Owner $a.Entries $UserSid
            if ($why) { $r.Problem = 'gemini_key_acl'; $r.Detail = $why; return $r }
        }
        $r.Key = Unprotect-GeminiKey ([IO.File]::ReadAllBytes($Path))
        return $r
    } catch {
        $r.Key = $null; $r.Problem = 'gemini_key_unreadable'; $r.Detail = "$($_.Exception.GetType().Name)"
        return $r
    }
}

# '' when the bytes start with the signature of the declared type, else 'mismatch'.
function Test-ImageMagic {
    param([byte[]]$Bytes, [string]$MimeType)
    $b = $Bytes
    switch ($MimeType) {
        'image/png' { if ($b.Length -ge 8 -and $b[0] -eq 0x89 -and $b[1] -eq 0x50 -and $b[2] -eq 0x4E -and $b[3] -eq 0x47 -and $b[4] -eq 0x0D -and $b[5] -eq 0x0A -and $b[6] -eq 0x1A -and $b[7] -eq 0x0A) { return '' } }
        'image/jpeg' { if ($b.Length -ge 3 -and $b[0] -eq 0xFF -and $b[1] -eq 0xD8 -and $b[2] -eq 0xFF) { return '' } }
        'image/webp' { if ($b.Length -ge 12 -and $b[0] -eq 0x52 -and $b[1] -eq 0x49 -and $b[2] -eq 0x46 -and $b[3] -eq 0x46 -and $b[8] -eq 0x57 -and $b[9] -eq 0x45 -and $b[10] -eq 0x42 -and $b[11] -eq 0x50) { return '' } }
    }
    return 'mismatch'
}

# A run file's `images` -> @{ Ok; Reason; Images = @(@{ mimeType; data; bytes }) }. Each image is
# { "mimeType": "image/png" | "image/jpeg" | "image/webp", "data": "<base64>" }: at most 4, each at most
# 4 MB decoded, 12 MB in all, and the bytes must start with the declared type's signature.
function ConvertTo-RunImages {
    param($Value)
    $bad = { param($why) return @{ Ok = $false; Reason = $why; Images = @() } }
    if ($null -eq $Value) { return @{ Ok = $true; Reason = ''; Images = @() } }
    if ($Value -isnot [array]) { return (& $bad 'images must be a list') }
    $list = @($Value)
    if ($list.Count -gt $script:ImageMaxCount) { return (& $bad "images: at most $($script:ImageMaxCount)") }
    $out = @(); $total = 0; $i = 0
    $maxB64 = [int]([Math]::Ceiling($script:ImageMaxBytes / 3.0) * 4)
    foreach ($im in $list) {
        $i++
        if ($null -eq $im -or $im.GetType().FullName -ne 'System.Management.Automation.PSCustomObject') { return (& $bad "image $i is not an object") }
        $mt = "$($im.mimeType)".ToLowerInvariant()
        if ($script:ImageMimeTypes -cnotcontains $mt) { return (& $bad "image $i type must be png, jpeg or webp") }
        if ($im.data -isnot [string] -or $im.data.Length -lt 4) { return (& $bad "image $i has no data") }
        if ($im.data.Length -gt $maxB64) { return (& $bad "image $i is over 4 MB") }
        if ($im.data -notmatch '^[A-Za-z0-9+/]+={0,2}$') { return (& $bad "image $i data is not base64") }
        try { $bytes = [Convert]::FromBase64String($im.data) } catch { return (& $bad "image $i data is not base64") }
        if ($bytes.Length -gt $script:ImageMaxBytes) { return (& $bad "image $i is over 4 MB") }
        $total += $bytes.Length
        if ($total -gt $script:ImageMaxTotalBytes) { return (& $bad 'images are over 12 MB in all') }
        if (Test-ImageMagic $bytes $mt) { return (& $bad "image $i is not a $mt") }
        $out += @{ mimeType = $mt; data = "$($im.data)"; bytes = $bytes.Length }
    }
    return @{ Ok = $true; Reason = ''; Images = $out }
}

# The whole system instruction for a gemini run: the type's prompt, then the output contract (the type's
# schema in words; responseMimeType makes the reply JSON, and the runner still checks the reply's keys).
# Any type written for claude's structured output works unchanged.
function New-GeminiSystemPrompt {
    param([string]$SystemPrompt, [string]$SchemaJson)
    return ($SystemPrompt.TrimEnd() + "`n`n---`n`nOutput: reply with exactly one JSON object that matches this JSON Schema, and nothing else (no prose, no code fence). Where these instructions say structured output, they mean this JSON object.`n`n" + $SchemaJson.Trim() + "`n")
}

# The generateContent body: system instruction, one user turn (the framed input, then each image as
# inlineData), JSON output. No tools, no toolConfig, no cached content: nothing the model could call.
# Built by hand around the base64 (already validated, so it needs no escaping) to keep large bodies cheap.
function New-GeminiBody {
    param([string]$SystemPrompt, [string]$InputText, [AllowEmptyCollection()][object[]]$Images = @())
    $sys = ConvertTo-Json -InputObject $SystemPrompt -Compress
    $txt = ConvertTo-Json -InputObject $InputText -Compress
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('{"systemInstruction":{"parts":[{"text":').Append($sys).Append('}]},"contents":[{"role":"user","parts":[{"text":').Append($txt).Append('}')
    foreach ($im in @($Images | Where-Object { $null -ne $_ })) {
        if ($script:ImageMimeTypes -cnotcontains "$($im.mimeType)" -or "$($im.data)" -notmatch '^[A-Za-z0-9+/]+={0,2}$') { throw 'image not validated' }
        [void]$sb.Append(',{"inlineData":{"mimeType":"').Append($im.mimeType).Append('","data":"').Append($im.data).Append('"}}')
    }
    [void]$sb.Append(']}],"generationConfig":{"responseMimeType":"application/json","candidateCount":1}}')
    return $sb.ToString()
}

# The model's text without one surrounding ``` fence.
function Remove-GeminiFence {
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if ($null -eq $Text) { return $null }
    $t = $Text.Trim()
    if ($t -match '^```[a-zA-Z]*\s*\r?\n([\s\S]*?)\r?\n?```$') { return $Matches[1].Trim() }
    return $t
}

# A solid-colour square PNG as base64 (the image self-tests: install-runner.ps1 -SelfTest, gemini-key.ps1 -Check).
function New-SolidColourPng {
    param([string]$Colour = 'Red', [int]$Size = 32)
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $ms = New-Object IO.MemoryStream
    try {
        $g.Clear([System.Drawing.Color]::FromName($Colour))
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        return [Convert]::ToBase64String($ms.ToArray())
    } finally { $g.Dispose(); $bmp.Dispose(); $ms.Dispose() }
}

# '' when a gemini base URL may receive the key: the Gemini API itself, or (tests only, -AllowLoopback)
# http(s) on loopback.
function Test-GeminiBaseUrl {
    param([AllowNull()][AllowEmptyString()][string]$Url, [bool]$AllowLoopback = $false)
    if ($Url -ceq $script:GeminiApiBase) { return '' }
    $u = $null
    if ($AllowLoopback -and [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$u) -and @('http', 'https') -contains $u.Scheme -and
        $u.AbsolutePath -eq '/' -and -not $u.UserInfo) {
        $ip = $null
        if ([Net.IPAddress]::TryParse($u.Host.Trim('[', ']'), [ref]$ip) -and [Net.IPAddress]::IsLoopback($ip)) { return '' }
    }
    return 'the gemini base URL must be the Gemini API'
}

# A generateContent reply -> @{ Status; Text; Usage; Model; Warnings; Turns }. Never reads or returns the
# key; error bodies are reduced to a fixed warning code.
function Read-GeminiReply {
    param([int]$StatusCode, [AllowNull()][AllowEmptyString()][string]$Body)
    $u = @{ inputTokens = 0; outputTokens = 0; cachedInputTokens = 0 }
    $r = @{ Status = 'runner_failed'; Text = $null; Usage = $u; Model = $null; Warnings = @(); Turns = 0 }
    $j = $null
    try { $j = "$Body" | ConvertFrom-Json } catch { $j = $null }
    if ($null -ne $j -and $j.GetType().FullName -ne 'System.Management.Automation.PSCustomObject') { $j = $null }
    if ($StatusCode -lt 200 -or $StatusCode -ge 300) {
        $status = ''; $reasons = @()
        if ($null -ne $j -and $null -ne $j.error) {
            $status = "$($j.error.status)"
            foreach ($d in @($j.error.details)) { if ($null -ne $d -and $d.reason) { $reasons += "$($d.reason)" } }
        }
        $unavail = { param($w) $r.Status = 'provider_unavailable'; $r.Warnings = @($w); return $r }
        if ($StatusCode -eq 429 -or $status -eq 'RESOURCE_EXHAUSTED') { return (& $unavail 'gemini_limit') }
        if ($StatusCode -eq 400 -and ($reasons -contains 'API_KEY_INVALID' -or $reasons -contains 'API_KEY_EXPIRED')) { return (& $unavail 'gemini_key_invalid') }
        if ($StatusCode -eq 401 -or $StatusCode -eq 403) { return (& $unavail 'gemini_key_rejected') }
        if ($StatusCode -eq 404) { return (& $unavail 'gemini_model_missing') }
        if ($StatusCode -eq 400 -and $status -eq 'FAILED_PRECONDITION') { return (& $unavail 'gemini_not_available') }
        if ($StatusCode -eq 503) { return (& $unavail 'gemini_overloaded') }
        $r.Warnings = @("gemini_http_$StatusCode")
        return $r
    }
    if ($null -eq $j) { return $r }
    $r.Turns = 1
    if ($j.modelVersion) { $r.Model = "$($j.modelVersion)" }
    $um = $j.usageMetadata
    if ($null -ne $um) {
        $u.inputTokens = [int]$um.promptTokenCount
        $u.outputTokens = [int]$um.candidatesTokenCount + [int]$um.thoughtsTokenCount
        $u.cachedInputTokens = [int]$um.cachedContentTokenCount
    }
    if ($null -ne $j.promptFeedback -and $j.promptFeedback.blockReason) { $r.Warnings = @("gemini_blocked:$("$($j.promptFeedback.blockReason)" -replace '[^A-Z_]', '')"); return $r }
    $cand = @($j.candidates | Where-Object { $null -ne $_ }) | Select-Object -First 1
    if ($null -eq $cand) { $r.Status = 'invalid_output'; return $r }
    $texts = @(); $odd = @()
    foreach ($part in @($cand.content.parts | Where-Object { $null -ne $_ })) {
        $names = @($part.PSObject.Properties.Name | Where-Object { @('text', 'thought', 'thoughtSignature') -notcontains $_ })
        foreach ($n in $names) { $k = ($n -replace '[^A-Za-z]', ''); if ($odd -notcontains $k) { $odd += $k } }
        if ($names.Count -eq 0 -and $part.thought -ne $true -and $null -ne $part.text) { $texts += "$($part.text)" }
    }
    if ($odd.Count -gt 0) {
        # functionCall, executableCode, codeExecutionResult, ...: the model tried to use something.
        $r.Status = 'runner_misconfigured'
        $r.Warnings = @($odd | ForEach-Object { if (@('functionCall', 'functionResponse', 'executableCode', 'codeExecutionResult', 'toolCall') -contains $_) { "gemini_tool:$_" } else { "gemini_part:$_" } })
        return $r
    }
    $finish = "$($cand.finishReason)" -replace '[^A-Z_]', ''
    $w = @(); if ($finish -eq 'MAX_TOKENS') { $w += 'gemini_truncated' }
    $text = Remove-GeminiFence ($texts -join '')
    if ([string]::IsNullOrWhiteSpace($text)) {
        if ($finish -and @('STOP', 'MAX_TOKENS') -notcontains $finish) { $r.Warnings = @("gemini_blocked:$finish"); return $r }
        $r.Status = 'invalid_output'; $r.Warnings = $w; return $r
    }
    $r.Status = 'ok'; $r.Text = $text; $r.Warnings = $w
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

# POSTs a JSON body to a URL with no proxy and no redirects, with extra request headers (values never
# logged). Polls every 250 ms for the cancel marker and the deadline; a reply over MaxResponseBytes is
# not read. Returns @{ StatusCode; Body; TimedOut; Cancelled; Unreachable; TooLarge }.
function Invoke-RunnerHttpPost {
    param([string]$Url, [string]$Body, [hashtable]$Headers = @{}, [int]$TimeoutSec = 120, [string]$CancelPath = '', [long]$MaxResponseBytes = 4MB)
    $r = @{ StatusCode = 0; Body = ''; TimedOut = $false; Cancelled = $false; Unreachable = $false; TooLarge = $false }
    Add-Type -AssemblyName System.Net.Http
    # Windows PowerShell 5.1 (.NET Framework) may not offer TLS 1.2 by default.
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.UseProxy = $false; $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [Threading.Timeout]::InfiniteTimeSpan
    $client.MaxResponseContentBufferSize = $MaxResponseBytes
    $cts = New-Object Threading.CancellationTokenSource
    try {
        $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $Url)
        foreach ($k in $Headers.Keys) { [void]$req.Headers.TryAddWithoutValidation($k, "$($Headers[$k])") }
        $req.Content = New-Object System.Net.Http.StringContent($Body, [Text.Encoding]::UTF8, 'application/json')
        $task = $client.SendAsync($req, $cts.Token)
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        while (-not $task.IsCompleted) {
            Start-Sleep -Milliseconds 250
            if ($CancelPath -and (Test-Path -LiteralPath $CancelPath)) { $r.Cancelled = $true }
            elseif ((Get-Date) -gt $deadline) { $r.TimedOut = $true }
            if ($r.Cancelled -or $r.TimedOut) { $cts.Cancel(); break }
        }
        if ($r.Cancelled -or $r.TimedOut) { return $r }
        if ($task.IsFaulted -or $task.IsCanceled) {
            $msg = ''; if ($task.Exception) { $msg = "$($task.Exception.GetBaseException().Message)" }
            if ($msg -match '(?i)buffer size') { $r.TooLarge = $true } else { $r.Unreachable = $true }
            return $r
        }
        $resp = $task.Result
        $r.StatusCode = [int]$resp.StatusCode
        $r.Body = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        return $r
    } finally { $cts.Dispose(); $client.Dispose() }
}

# POSTs the body to <BaseUrl>/api/chat (see Invoke-RunnerHttpPost).
function Invoke-OllamaChat {
    param([string]$BaseUrl, [string]$Body, [int]$TimeoutSec = 120, [string]$CancelPath = '')
    $why = Test-OllamaBaseUrl $BaseUrl
    if ($why) { throw "ollama $why" }
    return (Invoke-RunnerHttpPost -Url ($BaseUrl.TrimEnd('/') + '/api/chat') -Body $Body -TimeoutSec $TimeoutSec -CancelPath $CancelPath -MaxResponseBytes 4MB)
}

# POSTs a generateContent body for one model with the key in the x-goog-api-key header (never the URL).
function Invoke-GeminiGenerate {
    param([string]$Model, [string]$Key, [string]$Body, [int]$TimeoutSec = 120, [string]$CancelPath = '', [string]$BaseUrl = $script:GeminiApiBase, [bool]$AllowLoopback = $false)
    $why = Test-GeminiBaseUrl $BaseUrl $AllowLoopback
    if ($why) { throw $why }
    if ($Model -notmatch $script:ProviderModelPatterns.gemini) { throw 'bad gemini model name' }
    $url = $BaseUrl.TrimEnd('/') + '/v1beta/models/' + $Model + ':generateContent'
    return (Invoke-RunnerHttpPost -Url $url -Body $Body -Headers @{ 'x-goog-api-key' = $Key } -TimeoutSec $TimeoutSec -CancelPath $CancelPath -MaxResponseBytes $script:GeminiMaxResponseBytes)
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
