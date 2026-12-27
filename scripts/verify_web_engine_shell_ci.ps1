param([Parameter(Mandatory = $true)][string]$Python)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ARCH -cne 'X64' -or !$IsWindows) {
    throw 'Run the web launch Shell check on a disposable GitHub-hosted Windows x64 runner.'
}

$Python = & (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1') $Python
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$backend = Join-Path $root 'backend'
$installer = Get-Content -LiteralPath (Join-Path $root 'installer/web-local-engine.nsi') -Raw -Encoding UTF8
$browser = Get-Content -LiteralPath (Join-Path $root 'desktop-app/src/useLocalEngineLaunch.ts') -Raw -Encoding UTF8
$shellCommand = [regex]::Match($installer, '(?m)^\s*WriteRegStr HKCU "\$\{WEB_PROTOCOL_KEY\}\\shell\\open\\command" "" ''"\$EngineExe" (--web-start "%1")''\s*$')
$installedScheme = [regex]::Match($installer, '(?m)^!define WEB_PROTOCOL_SCHEME "([a-z][a-z0-9-]*)"\s*$').Groups[1].Value
$expectedUri = [regex]::Escape("${installedScheme}://start")
$registryKey = [regex]::Escape('!define WEB_PROTOCOL_KEY "Software\Classes\${WEB_PROTOCOL_SCHEME}"')
$protocolValue = [regex]::Escape('WriteRegStr HKCU "${WEB_PROTOCOL_KEY}" "URL Protocol" ""')
if (!$shellCommand.Success -or !$installedScheme -or
    $installer -cnotmatch "(?m)^$registryKey\s*$" -or
    $installer -cnotmatch "(?m)^\s*$protocolValue\s*$" -or
    $browser -cnotmatch "(?m)^export const LOCAL_ENGINE_LAUNCH_URI = '$expectedUri';\s*$") {
    throw 'The installer and browser launch command no longer match the Shell check.'
}

# The temporary scheme exercises Windows dispatch without registering the real product.
$scheme = 'lmo-shell-check-' + [guid]::NewGuid().ToString('N')
$registryPath = "Software\Classes\$scheme"
$tempRoot = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).Path
$scratch = Join-Path $tempRoot $scheme
$probe = Join-Path $scratch 'probe.py'
$result = Join-Path $scratch 'result.json'
$resultTemporary = "$result.tmp"
$uri = "${scheme}://start"
$keyCreated = $false
$probeSource = @'
import json
from pathlib import Path
import sys

sys.path.insert(0, sys.argv[1])
from web_local_engine_launch import is_web_start_request

received = sys.argv[3:]
arguments = received.copy()
prefix = Path(__file__).parent.name + ':'
if len(arguments) >= 2 and arguments[1].startswith(prefix):
    arguments[1] = sys.argv[2] + ':' + arguments[1][len(prefix):]
result = Path(__file__).with_name('result.json')
pending = result.with_suffix('.json.tmp')
pending.write_text(json.dumps({'arguments': received, 'accepted': is_web_start_request(arguments)}), encoding='utf-8')
pending.replace(result)
'@

function Read-ProbeResult {
    if (!(Test-Path -LiteralPath $result -PathType Leaf)) { throw 'The Shell handler did not report its arguments.' }
    $data = Get-Content -LiteralPath $result -Raw -Encoding UTF8 | ConvertFrom-Json
    Remove-Item -LiteralPath $result
    return $data
}

function Invoke-ShellProbe([string]$Url) {
    $process = Start-Process -FilePath $Url -WindowStyle Hidden -PassThru
    try {
        if ($null -ne $process) {
            if (!$process.WaitForExit(30000)) {
                $process.Kill()
                [void]$process.WaitForExit(5000)
                throw 'The temporary Shell handler did not exit.'
            }
            if ($process.ExitCode -ne 0) { throw "The temporary Shell handler exited with code $($process.ExitCode)." }
        } else {
            $deadline = [DateTime]::UtcNow.AddSeconds(30)
            while (!(Test-Path -LiteralPath $result) -and [DateTime]::UtcNow -lt $deadline) {
                Start-Sleep -Milliseconds 100
            }
        }
        return Read-ProbeResult
    } finally {
        if ($null -ne $process) { $process.Dispose() }
    }
}

$existing = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey($scheme)
if ($null -ne $existing) {
    $existing.Dispose()
    throw 'The temporary URI scheme is already registered.'
}
$null = New-Item -ItemType Directory -Path $scratch
try {
    Set-Content -LiteralPath $probe -Value $probeSource -Encoding utf8NoBOM
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($registryPath)
    $keyCreated = $true
    try {
        $key.SetValue('', 'URL:LMO temporary Windows Shell check')
        $commandKey = $key.CreateSubKey('shell\open\command')
        try {
            $command = '"{0}" -I -B "{1}" "{2}" "{3}" {4}' -f $Python, $probe, $backend, $installedScheme, $shellCommand.Groups[1].Value
            $commandKey.SetValue('', $command)
        } finally { $commandKey.Dispose() }
        $key.SetValue('URL Protocol', '')
    } finally { $key.Dispose() }

    foreach ($url in @($uri, "$uri/")) {
        $data = Invoke-ShellProbe $url
        if ($data.arguments.Count -ne 2 -or $data.arguments[0] -cne '--web-start' -or
            $data.arguments[1] -cnotin @($uri, "$uri/") -or $data.accepted -ne $true) {
            throw 'The web engine rejected the Windows Shell launch arguments.'
        }
        Write-Host "Windows Shell passed the expected launch: $($data.arguments[1])."
    }
    $query = '?probe=blocked'
    $data = Invoke-ShellProbe ($uri + $query)
    if ($data.arguments.Count -ne 2 -or $data.arguments[0] -cne '--web-start' -or
        $data.arguments[1] -cnotin @(($uri + $query), "$uri/$query") -or $data.accepted -ne $false) {
        throw 'The web engine did not reject a Shell launch containing a query.'
    }
    & $Python -I -B $probe $backend $installedScheme --web-start $uri --stop
    if ($LASTEXITCODE -ne 0) { throw 'The extra-argument fixture failed to run.' }
    $data = Read-ProbeResult
    if ($data.arguments.Count -ne 3 -or $data.accepted -ne $false) {
        throw 'The web engine did not reject extra process arguments.'
    }
    Write-Host 'Windows Shell launch and exact engine argument validation passed.'
} finally {
    if ($keyCreated) { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($registryPath, $false) }
    foreach ($path in @($probe, $result, $resultTemporary)) {
        if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path }
    }
    if (@(Get-ChildItem -LiteralPath $scratch -Force).Count -eq 0) { [IO.Directory]::Delete($scratch) }
}
