# Pure helpers for render-job.ps1 (tested in src/apps/3d-studio/renderer.test.ts). The same rules as
# src/apps/3d-studio/scad.ts: commons-api checks a script and its -D pairs before it queues a render,
# and the renderer checks them again before OpenSCAD ever sees them.

$script:RenderIdPattern = '^str_[0-9a-f]{16}$'
$script:DefineNamePattern = '^[A-Za-z_][A-Za-z0-9_]{0,63}$'
# true | false | a number | a string without quotes, backslashes or control characters.
$script:DefineValuePattern = '^(true|false|-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?|"[^"\\\x00-\x1f\x7f]{0,200}")$'
$script:ScriptMaxChars = 100000
$script:MaxDefines = 60
$script:ForbiddenWords = @('include', 'use', 'import', 'surface')
$script:ForbiddenPrefixes = @('import_', 'dxf_')

function Test-IdentChar {
    param([char]$Ch, [bool]$Part)
    $x = [int]$Ch
    if (($x -ge 97 -and $x -le 122) -or ($x -ge 65 -and $x -le 90) -or $x -eq 95 -or $x -eq 36) { return $true }
    return ($Part -and $x -ge 48 -and $x -le 57)
}

# The first forbidden statement in an OpenSCAD script ('' when there is none). Identifiers only,
# outside // and /* */ comments and "strings"; also any `file =` argument. An unterminated comment
# or string counts as forbidden ('unterminated'), as does a character OpenSCAD would not accept.
function Get-ScadForbidden {
    param([AllowEmptyString()][string]$Script)
    $s = $Script; $n = $s.Length; $i = 0
    while ($i -lt $n) {
        $c = $s[$i]
        if ($c -eq '/' -and $i + 1 -lt $n -and $s[$i + 1] -eq '/') {
            $j = $s.IndexOf("`n", $i); if ($j -lt 0) { return '' }; $i = $j + 1; continue
        }
        if ($c -eq '/' -and $i + 1 -lt $n -and $s[$i + 1] -eq '*') {
            $j = $s.IndexOf('*/', $i + 2); if ($j -lt 0) { return 'unterminated' }; $i = $j + 2; continue
        }
        if ($c -eq '"') {
            $j = $i + 1
            while ($true) {
                if ($j -ge $n) { return 'unterminated' }
                if ($s[$j] -eq '\') { $j += 2; continue }
                if ($s[$j] -eq '"') { break }
                $j++
            }
            $i = $j + 1; continue
        }
        if (Test-IdentChar $c $false) {
            $j = $i + 1
            while ($j -lt $n -and (Test-IdentChar $s[$j] $true)) { $j++ }
            $id = $s.Substring($i, $j - $i)
            if ($script:ForbiddenWords -ccontains $id) { return $id }
            foreach ($p in $script:ForbiddenPrefixes) { if ($id.StartsWith($p, [StringComparison]::Ordinal)) { return $id } }
            if ($id -ceq 'file') {
                $k = $j; while ($k -lt $n -and " `t`r`n".IndexOf($s[$k]) -ge 0) { $k++ }
                if ($k -lt $n -and $s[$k] -eq '=' -and -not ($k + 1 -lt $n -and $s[$k + 1] -eq '=')) { return 'file=' }
            }
            $i = $j; continue
        }
        $code = [int][char]$c
        if (($code -lt 32 -and $c -ne "`t" -and $c -ne "`r" -and $c -ne "`n") -or $code -gt 126) { return 'bad_character' }
        $i++
    }
    return ''
}

# Validates a render job (the parsed queue file). Returns @{ Ok; Reason; Script; Defines }.
function Test-RenderJob {
    param($Job, [string]$ExpectedId)
    $bad = { param($r) @{ Ok = $false; Reason = $r; Script = $null; Defines = @() } }
    if ($null -eq $Job -or $Job -isnot [pscustomobject]) { return (& $bad 'not an object') }
    if ("$($Job.version)" -ne '1') { return (& $bad 'version') }
    if ("$($Job.renderId)" -notmatch $script:RenderIdPattern -or "$($Job.renderId)" -ne $ExpectedId) { return (& $bad 'renderId') }
    if ($Job.script -isnot [string] -or $Job.script.Length -eq 0 -or $Job.script.Length -gt $script:ScriptMaxChars) { return (& $bad 'script') }
    $forbidden = Get-ScadForbidden $Job.script
    if ($forbidden) { return @{ Ok = $false; Reason = "forbidden:$forbidden"; Script = $null; Defines = @() } }
    $defs = @($Job.defines | Where-Object { $null -ne $_ })
    if ($defs.Count -gt $script:MaxDefines) { return (& $bad 'too many defines') }
    $out = @()
    foreach ($d in $defs) {
        if ("$($d.name)" -cnotmatch $script:DefineNamePattern) { return (& $bad 'define name') }
        if ($d.value -isnot [string] -or $d.value -cnotmatch $script:DefineValuePattern) { return (& $bad 'define value') }
        $out += @{ Name = "$($d.name)"; Value = "$($d.value)" }
    }
    return @{ Ok = $true; Reason = ''; Script = [string]$Job.script; Defines = $out }
}

# OpenSCAD's arguments for one render, relative to the work dir.
function Get-OpenScadArgs {
    param([object[]]$Defines = @())
    $a = @('-o', 'model.stl', '-o', 'model.3mf', '--backend', 'Manifold')
    foreach ($d in $Defines) { $a += @('-D', "$($d.Name)=$($d.Value)") }
    $a += 'model.scad'
    return , $a
}

# The useful lines of OpenSCAD's stderr for the API: errors and warnings, at most 6 distinct lines and
# 500 printable characters, with the work dir's path removed.
function Get-RenderMessage {
    param([AllowEmptyString()][string]$StdErr, [string]$WorkDir = '')
    if (-not $StdErr) { return '' }
    $lines = @($StdErr -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object {
        $_ -match '^(ERROR|WARNING|TRACE)\b' -or $_ -match 'top level object is empty' -or $_ -match "Can't parse" })
    $seen = @{}; $keep = @()
    foreach ($l in $lines) {
        if ($WorkDir) { $l = $l.Replace($WorkDir + '\', '').Replace($WorkDir, '') }
        if ($seen.ContainsKey($l)) { continue }
        $seen[$l] = $true; $keep += $l
        if ($keep.Count -ge 6) { break }
    }
    $msg = (($keep -join "`n") -replace '[^\x20-\x7e\n]', ' ')
    if ($msg.Length -gt 500) { $msg = $msg.Substring(0, 500) }
    return $msg
}
