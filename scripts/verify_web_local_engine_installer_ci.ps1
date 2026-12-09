param(
    [Parameter(Mandatory = $true)][string]$InstallerPath,
    [Parameter(Mandatory = $true)][string]$EngineVersion
)

$ErrorActionPreference = 'Stop'

# NSIS uses the Windows profile's actual known folder. This test belongs only on
# a disposable hosted runner, even when LOCALAPPDATA points somewhere else.
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted') {
    throw 'Run this installer check on a disposable GitHub-hosted Windows runner.'
}

$local = [Environment]::GetFolderPath('LocalApplicationData')
if (!$local -or [IO.Path]::GetFullPath($env:LOCALAPPDATA) -ne [IO.Path]::GetFullPath($local)) {
    throw 'The installer test requires the real LocalAppData directory of the runner.'
}
$programs = Join-Path $local 'Programs/Barorok'
$install = Join-Path $programs 'LocalEngine'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\BarorokLocalEngine'
$existing = @($install, (Join-Path $programs '.LocalEngine-stage'),
    (Join-Path $programs '.LocalEngine-rollback'), (Join-Path $local 'Barorok/LocalEngine'),
    $uninstallKey) | Where-Object { Test-Path -LiteralPath $_ }
if ($existing -or (Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 17863)) {
    throw 'The installer test requires a fresh profile with no existing engine or listener.'
}

$temp = [IO.Path]::GetTempPath()
$before = @(Get-ChildItem -LiteralPath $temp -Filter 'LMO-engine-install-*.txt' -File |
    Select-Object -ExpandProperty FullName)
$process = Start-Process -FilePath (Resolve-Path -LiteralPath $InstallerPath).Path -ArgumentList '/S' -PassThru -WindowStyle Hidden
try {
    if (!$process.WaitForExit(180000)) {
        $process.Kill()
        $process.WaitForExit()
        throw 'The fresh-install process did not exit within 180 seconds.'
    }
    if ($process.ExitCode -ne 0) { throw "Fresh installation failed with exit code $($process.ExitCode)." }

    $manifestPath = Join-Path $install 'poc-manifest.json'
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $registered = Get-ItemPropertyValue -LiteralPath $uninstallKey -Name DisplayVersion
    if ($manifest.engineVersion -cne $EngineVersion -or $registered -cne $EngineVersion -or
        (Test-Path -LiteralPath (Join-Path $install '.barorok-transaction-pending'))) {
        throw 'Installed engine identity or transaction state did not match the candidate.'
    }

    $helper = Join-Path $install 'installer/barorok-installer-preflight.exe'
    & $helper --probe-running-engine --manifest $manifestPath
    if ($LASTEXITCODE -ne 0) { throw "The installed engine did not pass its startup probe ($LASTEXITCODE)." }

    $traceFiles = @(Get-ChildItem -LiteralPath $temp -Filter 'LMO-engine-install-*.txt' -File |
        Where-Object { $_.FullName -notin $before })
    if ($traceFiles.Count -ne 1) { throw 'Expected one native installer startup trace.' }
    $trace = Get-Content -LiteralPath $traceFiles[0].FullName
    foreach ($entry in @("installer.begin version=$EngineVersion", 'stage.copy.complete', 'stage.activated',
        'engine.start.ready', 'installer.success')) {
        if ($trace -cnotcontains $entry) { throw "Native installer trace is missing $entry." }
    }
    if ($trace -cnotcontains 'preflight.end exit=0' -and $trace -cnotcontains 'preflight.end exit=10') {
        throw 'Native installer trace does not show an accepted preflight result.'
    }
    Write-Host "Fresh Windows installation and installed engine startup passed ($EngineVersion)."
} finally {
    Get-ChildItem -LiteralPath $temp -Filter 'LMO-engine-install-*.txt' -File |
        Where-Object { $_.FullName -notin $before } |
        ForEach-Object { Get-Content -LiteralPath $_.FullName }
}
