# Judge the step times in an installer trace (LMO-engine-install-*.txt).
# Dot-source for the functions, or check one file in Windows PowerShell 5.1 or 7:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\installer_trace_timing.ps1 -TracePath <file>
# Add -UpgradeVersion <version> to accept only an upgrade to that version.
param([string]$TracePath, [string]$UpgradeVersion)

# A step that uses more than half of its own limit leaves too little room for a
# slower PC. The trace itself carries every limit, so none is repeated here.
$InstallerRequiredStages = @('preflight', 'stage.validate', 'engine.start.probe')
# These run only when a previous version is being replaced.
$InstallerUpgradeStages = @('program.validate', 'engine.stop.check', 'program.cleanup')
# Every other observed step runs barorok-installer-preflight.exe.
$InstallerEngineStages = @('engine.stop')
# These answer a question with a non-zero result. Every other step must return 0;
# setup itself continues with a warning when only the final cleanup fails.
$InstallerAnswerStages = @('preflight', 'engine.stop.check', 'engine.stop', 'engine.stop.recheck')

function Get-InstallerStageTimings {
    param([string[]]$Lines)
    $elapsed = $null
    $open = @{}
    foreach ($line in $Lines) {
        if ($line -cmatch '^time local=\S+ elapsed_ms=(-?\d+) delta_ms=-?\d+$') {
            $elapsed = [long]$Matches[1]
            continue
        }
        if ($line -cmatch '^process\.begin stage=(\S+) pid=(\d+)(?: limit_ms=(\d+))?$') {
            $key = $Matches[1] + '/' + $Matches[2]
            $limit = $null
            if ($Matches[3]) { $limit = [long]$Matches[3] }
            if ($open.ContainsKey($key)) { $open[$key] }
            $open[$key] = [pscustomobject]@{
                Stage = $Matches[1]; ProcessId = $Matches[2]; Begin = $elapsed
                DurationMs = $null; LimitMs = $limit; Result = 'unfinished'
            }
        } elseif ($line -cmatch '^process\.end stage=(\S+) pid=(\d+) result=(\S*)') {
            $key = $Matches[1] + '/' + $Matches[2]
            if ($open.ContainsKey($key)) {
                $timing = $open[$key]
                $open.Remove($key)
                if ($null -ne $timing.Begin -and $null -ne $elapsed) { $timing.DurationMs = $elapsed - $timing.Begin }
            } else {
                # A child that could not be started has an end line only.
                $timing = [pscustomobject]@{
                    Stage = $Matches[1]; ProcessId = $Matches[2]; Begin = $null
                    DurationMs = $null; LimitMs = $null; Result = ''
                }
            }
            $timing.Result = $Matches[3]
            $timing
        }
        # One time line belongs only to the entry that follows it.
        $elapsed = $null
    }
    $open.Values
}

function Get-InstallerTimingProblems {
    param(
        [string[]]$Lines,
        [string[]]$RequiredStages = $InstallerRequiredStages,
        # A postponed upgrade never reaches the success entry.
        [switch]$Deferred,
        # Set when the check delays every helper start, to prove that it did.
        [long]$MinimumHelperMs = 0
    )
    $timings = @(Get-InstallerStageTimings $Lines)
    if (!$Deferred -and $Lines -cnotcontains 'installer.success') { 'the installation did not finish with installer.success' }
    if ($timings.Count -eq 0) { 'the trace has no observed steps' }
    foreach ($stage in $RequiredStages) {
        if (@($timings | Where-Object { $_.Stage -ceq $stage }).Count -eq 0) { "the required step $stage is missing" }
    }
    if (@($timings | Where-Object { $_.Stage -ceq 'engine.start.probe' }).Count -gt 1) {
        'engine.start.probe had to be started more than once'
    }
    foreach ($timing in $timings) {
        $name = "$($timing.Stage) (pid $($timing.ProcessId))"
        if ($timing.Result -cnotmatch '^-?\d+$') {
            # timeout, engine_exited, launch_failed, ...: its time is not a completed run.
            "$name did not finish by itself: result=$($timing.Result)"
        } elseif ($timing.Result -cne '0' -and $InstallerAnswerStages -cnotcontains $timing.Stage) {
            "$name failed: result=$($timing.Result)"
        } elseif ($null -eq $timing.DurationMs -or $timing.DurationMs -lt 0) {
            "$name has no usable start and end time"
        } elseif (!$timing.LimitMs) {
            "$name has no recorded limit"
        } elseif ($timing.DurationMs * 2 -gt $timing.LimitMs) {
            "$name took $($timing.DurationMs) ms, more than half of its $($timing.LimitMs) ms limit"
        } elseif ($MinimumHelperMs -gt 0 -and $InstallerEngineStages -cnotcontains $timing.Stage -and
            $timing.DurationMs -lt $MinimumHelperMs) {
            "$name took $($timing.DurationMs) ms, so the $MinimumHelperMs ms start delay was not applied"
        }
    }
}

function Assert-InstallerTimings {
    param(
        [string[]]$Lines,
        [string]$Operation,
        [string[]]$RequiredStages = $InstallerRequiredStages,
        [switch]$Deferred,
        [long]$MinimumHelperMs = 0
    )
    Write-Host "Installer step times: $Operation"
    foreach ($timing in @(Get-InstallerStageTimings $Lines)) {
        $share = 'n/a'
        if ($timing.LimitMs -and $null -ne $timing.DurationMs) {
            $share = '{0}%' -f [math]::Floor(100 * $timing.DurationMs / $timing.LimitMs)
        }
        Write-Host ('  {0,-24} {1,8} ms of {2,8} ms ({3}) result={4}' -f $timing.Stage, $timing.DurationMs, $timing.LimitMs, $share, $timing.Result)
    }
    $problems = @(Get-InstallerTimingProblems -Lines $Lines -RequiredStages $RequiredStages -Deferred:$Deferred -MinimumHelperMs $MinimumHelperMs)
    if ($problems.Count) { throw "$Operation does not have enough time to spare: $($problems -join '; ')." }
    Write-Host '  Every step finished within half of its limit.'
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    if (!$TracePath) { throw 'Enter the installer trace to check with -TracePath.' }
    $traceLines = @(Get-Content -LiteralPath $TracePath)
    $stages = $InstallerRequiredStages
    if ($UpgradeVersion) {
        $begins = @($traceLines | Where-Object { $_ -clike 'installer.begin *' })
        if ($begins.Count -ne 1 -or $begins[0] -cne "installer.begin version=$UpgradeVersion") {
            throw "The trace is not from one run of the $UpgradeVersion installer."
        }
        $stages += $InstallerUpgradeStages
    }
    Assert-InstallerTimings -Lines $traceLines -Operation (Split-Path -Leaf $TracePath) -RequiredStages $stages
}
