# Run the installer's real NSIS branches with inert programs. This needs only
# Python and NSIS, so run it before the long engine build.
param(
    [Parameter(Mandatory = $true)][string]$Python,
    [Parameter(Mandatory = $true)][string]$Makensis
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$Python = & (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1') $Python
$compiler = (Resolve-Path -LiteralPath $Makensis).Path
[void](New-Item -ItemType Directory -Path (Join-Path $root '.tmp') -Force)

$checks = @(
    'test_installer_diagnostic_log.py',   # Compiles the real installer script.
    'test_installer_stage_engine.py',     # Staging, swap, rollback and recovery.
    'test_installer_process_observer.py InstallerProcessObserverTest', # Child processes and removal.
    'test_installer_process_observer.py SlowHelperEngineStartTest',    # Slow helper and engine readiness.
    'test_installer_release_gate.py'      # The release check's own rules.
)
$logs = Join-Path ([IO.Path]::GetTempPath()) ('installer-checks-' + [guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $logs)
$previous = $env:LMO_MAKENSIS
$running = @()
try {
    $env:LMO_MAKENSIS = $compiler
    # The checks use separate temporary folders, so they can run side by side.
    foreach ($name in $checks) {
        $file, $class = $name -split ' '
        $process = Start-Process -FilePath $Python -PassThru -NoNewWindow -WorkingDirectory $root `
            -ArgumentList @('-X', 'utf8', '-B', ('"{0}"' -f (Join-Path $root "tests\$file")), $class, '-v').Where({ $_ }) `
            -RedirectStandardOutput (Join-Path $logs "$name.out") -RedirectStandardError (Join-Path $logs "$name.err")
        $null = $process.Handle # Windows PowerShell loses the exit code without it.
        $running += [pscustomobject]@{ Name = $name; Process = $process }
    }
    $failed = @()
    $deadline = [DateTime]::UtcNow.AddMinutes(8)
    foreach ($check in $running) {
        $left = [Math]::Max(0, [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds)
        $reason = ''
        if (!$check.Process.WaitForExit($left)) { $reason = 'did not finish in time' }
        $output = @(Get-Content -LiteralPath (Join-Path $logs "$($check.Name).out"), (Join-Path $logs "$($check.Name).err") -Encoding UTF8)
        Write-Host "== $($check.Name)"
        $output | Write-Host
        $summary = @($output | Where-Object { $_ -match '^(OK|FAILED)( \(.*\))?$' }) | Select-Object -Last 1
        if (!$reason -and ($check.Process.ExitCode -ne 0 -or $summary -cne 'OK')) {
            # A skipped check proves nothing here, so only a plain OK is accepted.
            $reason = "exit $($check.Process.ExitCode), $summary"
        }
        if ($reason) { $failed += "$($check.Name) ($reason)" }
    }
    if ($failed.Count) { throw "Installer checks failed: $($failed -join ', ')." }
    Write-Host 'Every simulated installer check passed.'
} finally {
    $env:LMO_MAKENSIS = $previous
    foreach ($check in $running) {
        if (!$check.Process.HasExited) { $check.Process.Kill() }
        $check.Process.Dispose()
    }
}
