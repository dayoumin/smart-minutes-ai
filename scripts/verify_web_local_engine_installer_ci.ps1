param(
    [Parameter(Mandatory = $true)][string]$InstallerPath,
    [Parameter(Mandatory = $true)][string]$EngineVersion,
    [string]$VerifyUpgradeFrom
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'installer_trace_timing.ps1')
. (Join-Path $PSScriptRoot 'engine_baseline_installer.ps1')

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
$dataRoot = Join-Path $local 'Barorok/LocalEngine'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\BarorokLocalEngine'
$protocolSubkey = 'Software\Classes\lmo-meeting'
$protocolKey = 'HKCU:\' + $protocolSubkey
$marker = Join-Path $install '.barorok-transaction-pending'
$staging = Join-Path $programs '.LocalEngine-stage'
$rollback = Join-Path $programs '.LocalEngine-rollback'
$temp = [IO.Path]::GetTempPath()
$InstallerPath = (Resolve-Path -LiteralPath $InstallerPath).Path
# A reported PC needed about 41 s to start the helper. Half of the shortest
# helper limit is 60 s, so this delay must still pass the step time check.
$slowHelperStartMs = 45000
$helperOptionsKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\barorok-installer-preflight.exe'
$script:helperDelayProgram = $null
$script:helperDelayEnabled = $false

function Test-EngineListener {
    return [bool](Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 17863)
}

function Invoke-InstallerCheckProcess {
    param([string]$Executable, [string[]]$Arguments, [int]$TimeoutMs, [string]$Operation, [int[]]$ExpectedExitCodes = @(0))
    $process = Start-Process -FilePath $Executable -ArgumentList $Arguments -PassThru -WindowStyle Hidden
    try {
        if (!$process.WaitForExit($TimeoutMs)) {
            try { $process.Kill($true) } catch [InvalidOperationException] {
                if (!$process.HasExited) { throw }
            }
            [void]$process.WaitForExit(5000)
            throw "$Operation did not exit within $TimeoutMs ms."
        }
        if ($process.ExitCode -notin $ExpectedExitCodes) {
            throw "$Operation exited with $($process.ExitCode), expected $($ExpectedExitCodes -join ' or ')."
        }
        if ($process.ExitCode -ne 0) { return $process.ExitCode }
    } finally {
        $process.Dispose()
    }
}

function Assert-ConnectionShortcut {
    param([string]$Shortcut, [string]$Engine, [string]$WorkingDirectory)
    # Open the existing item through the Unicode Shell namespace. CreateShortcut
    # can return an empty new link if WSH cannot open the supplied path.
    $shell = New-Object -ComObject Shell.Application
    $folder = $shell.NameSpace([IO.Path]::GetDirectoryName($Shortcut))
    if (!$folder) { throw 'Cannot open the connection shortcut folder.' }
    $item = $folder.ParseName([IO.Path]::GetFileName($Shortcut))
    if (!$item -or !$item.IsLink -or $item.Path -ine $Shortcut) {
        throw 'Could not read the registered connection shortcut.'
    }
    $link = $item.GetLink
    if (!$link.Path) { throw 'The connection shortcut has an empty target.' }
    $target = [IO.Path]::GetFullPath($link.Path)
    if ($target -ine $Engine) {
        throw "Unexpected connection shortcut target. Expected [$Engine], got [$target]."
    }
    if ($link.Arguments -cne '--pair') {
        throw "Unexpected connection shortcut arguments (length $($link.Arguments.Length)). Expected --pair."
    }
    if ($WorkingDirectory -and (!$link.WorkingDirectory -or [IO.Path]::GetFullPath($link.WorkingDirectory) -ine $WorkingDirectory)) {
        throw "Unexpected connection shortcut working directory [$($link.WorkingDirectory)]."
    }
}

function Assert-InstalledBrowserOrigins {
    # Use a new, unissued browser credential in the disposable runner. Forgetting
    # it exercises the approval coordinator without opening a native prompt.
    $token = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $body = @{ browser_token = $token } | ConvertTo-Json -Compress
    $pairingUrl = 'http://127.0.0.1:17863/api/pair/forget'
    foreach ($origin in @('https://barorok.ecomarin.workers.dev', 'https://nifs-lmo.pages.dev', 'https://unrelated.example')) {
        $allowed = $origin -cne 'https://unrelated.example'
        $preflight = Invoke-WebRequest -Uri $pairingUrl -Method Options -Headers @{
            Origin = $origin
            'Access-Control-Request-Method' = 'POST'
            'Access-Control-Request-Headers' = 'content-type'
        } -SkipHttpErrorCheck -NoProxy -MaximumRedirection 0 -TimeoutSec 10
        $response = Invoke-WebRequest -Uri $pairingUrl -Method Post -Headers @{ Origin = $origin } `
            -ContentType 'application/json' -Body $body -SkipHttpErrorCheck -NoProxy -MaximumRedirection 0 -TimeoutSec 10
        $preflightOrigin = $preflight.Headers['Access-Control-Allow-Origin'] -join ', '
        $responseOrigin = $response.Headers['Access-Control-Allow-Origin'] -join ', '
        if ($allowed) {
            if ($preflight.StatusCode -ne 200 -or $preflightOrigin -cne $origin -or
                $response.StatusCode -ne 200 -or $responseOrigin -cne $origin -or
                ($response.Content | ConvertFrom-Json).revoked -ne $true) {
                throw "The installed engine did not accept the browser pairing origin [$origin]."
            }
        } elseif ($preflight.StatusCode -ne 400 -or $preflightOrigin -or
            $response.StatusCode -ne 403 -or $responseOrigin -or
            ($response.Content | ConvertFrom-Json).detail -cne 'pairing origin is not allowed') {
            throw "The installed engine did not reject the unrelated browser origin [$origin]."
        }
    }
    Write-Host 'Installed engine accepted both public browser origins and rejected an unrelated origin.'
}

function Assert-InstalledEngine {
    param([string]$ExpectedVersion, [switch]$PassThru)
    $manifestPath = Join-Path $install 'poc-manifest.json'
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $registered = Get-ItemProperty -LiteralPath $uninstallKey
    if ($manifest.engineVersion -cne $ExpectedVersion -or $registered.DisplayVersion -cne $ExpectedVersion -or
        (Test-Path -LiteralPath $marker) -or (Test-Path -LiteralPath $staging) -or
        (Test-Path -LiteralPath $rollback)) {
        throw 'Installed engine identity or transaction state did not match the candidate.'
    }

    $payload = @($manifest.payloadFiles | Where-Object path -match '^engine\\barorok-local-engine-[A-Za-z0-9_-]+\.exe$')
    if ($payload.Count -ne 1) { throw 'The installed manifest does not identify one engine executable.' }
    $engine = [IO.Path]::GetFullPath((Join-Path $install $payload[0].path))
    if ((Get-FileHash -LiteralPath $engine -Algorithm SHA256).Hash -ine $payload[0].sha256) {
        throw 'The installed engine executable differs from the manifest.'
    }

    $shortcutName = [string]$registered.ConnectShortcut
    if (!$shortcutName.EndsWith(' 연결.lnk') -or [IO.Path]::GetFileName($shortcutName) -cne $shortcutName) {
        throw 'The engine connection shortcut is not registered.'
    }
    $shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) ('음성 분석/' + $shortcutName)
    if (!(Test-Path -LiteralPath $shortcut -PathType Leaf)) { throw 'The engine connection shortcut is missing.' }
    # Earlier public installers used a temporary working directory.
    $workingDirectory = if ($ExpectedVersion -ceq $EngineVersion) { $install } else { $null }
    Assert-ConnectionShortcut -Shortcut $shortcut -Engine $engine -WorkingDirectory $workingDirectory

    if ($ExpectedVersion -ceq $EngineVersion) {
        $protocol = Get-Item -LiteralPath $protocolKey
        $command = (Get-Item -LiteralPath (Join-Path $protocolKey 'shell/open/command')).GetValue('')
        if ($protocol.GetValue('LMOInstallerOwner') -cne 'BarorokLocalEngine' -or
            $protocol.GetValueNames() -cnotcontains 'URL Protocol' -or
            $command -cne ('"{0}" --web-start "%1"' -f $engine)) {
            throw 'The installed web launch protocol does not match the candidate engine.'
        }
    }

    $helper = Join-Path $install 'installer/barorok-installer-preflight.exe'
    Invoke-InstallerCheckProcess $helper @('--probe-running-engine', '--manifest', ('"{0}"' -f $manifestPath)) 120000 'Engine startup probe'
    if ($ExpectedVersion -ceq $EngineVersion) { Assert-InstalledBrowserOrigins }
    if ($PassThru) { return $engine }
}

function Write-ProtocolStartupEvidence {
    param([string]$Stage, [Diagnostics.Process]$Process)
    Write-Host "Web protocol startup evidence: $Stage"
    if ($null -ne $Process) {
        try {
            $exit = if ($Process.HasExited) { "exit=$($Process.ExitCode)" } else { 'still running' }
            Write-Host "Launched process PID=$($Process.Id), $exit"
        } catch { Write-Warning 'The launched process status could not be read.' }
    } else { Write-Host 'No process handle was returned by the launch.' }
    foreach ($log in @((Join-Path $dataRoot 'logs/engine-startup.log'),
        (Join-Path $dataRoot 'logs/engine.log'), (Join-Path $temp 'Barorok-engine-startup.log'))) {
        if (Test-Path -LiteralPath $log -PathType Leaf) {
            # This script runs only on a fresh GitHub-hosted profile with synthetic data.
            Write-Host "Last 40 lines of $(Split-Path -Leaf $log):"
            Get-Content -LiteralPath $log -Encoding UTF8 -Tail 40 | Write-Host
        }
    }
}

function Assert-WebProtocolLaunch {
    param([string]$ExpectedVersion)
    $engine = Assert-InstalledEngine $ExpectedVersion -PassThru
    Stop-InstalledTestEngine $engine
    $helper = Join-Path $install 'installer/barorok-installer-preflight.exe'
    $shellLaunch = $null
    try {
        $shellLaunch = Start-Process -FilePath 'lmo-meeting://start' -WindowStyle Hidden -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        while (!(Test-EngineListener)) {
            if ([DateTime]::UtcNow -ge $deadline) { throw 'The registered web launch protocol did not start the engine.' }
            Start-Sleep -Milliseconds 500
        }
    } catch {
        $shellFailure = $_
        try {
            $registered = Get-Item -LiteralPath (Join-Path $protocolKey 'shell/open/command')
            Write-Host "HKCU protocol command: $($registered.GetValue(''))"
            $effective = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey('lmo-meeting\shell\open\command')
            if ($effective) {
                try { Write-Host "HKCR protocol command: $($effective.GetValue(''))" }
                finally { $effective.Dispose() }
            } else { Write-Host 'HKCR protocol command is not registered.' }
            Write-ProtocolStartupEvidence 'Windows shell protocol' $shellLaunch

            # A direct invocation isolates argument handling and engine startup from
            # Windows shell dispatch. Even if it succeeds, the shell check still fails.
            $engineName = [IO.Path]::GetFileNameWithoutExtension($engine)
            if (!(Test-EngineListener) -and !(Get-Process -Name $engineName -ErrorAction SilentlyContinue)) {
                Invoke-InstallerCheckProcess $helper @('--probe-stopped-engine') 120000 'Stopped engine before direct launch diagnostic'
                $directLaunch = $null
                try {
                    $directLaunch = Start-Process -FilePath $engine -ArgumentList @('--web-start', 'lmo-meeting://start') -WindowStyle Hidden -PassThru
                    $deadline = [DateTime]::UtcNow.AddSeconds(60)
                    while (!(Test-EngineListener) -and !$directLaunch.HasExited -and [DateTime]::UtcNow -lt $deadline) {
                        Start-Sleep -Milliseconds 500
                    }
                    $directReady = Test-EngineListener
                    Write-Host "Direct protocol argument diagnostic listener ready: $directReady"
                    Write-ProtocolStartupEvidence 'Direct engine invocation' $directLaunch
                    if ($directReady) {
                        Assert-InstalledEngine $ExpectedVersion
                        Invoke-InstallerCheckProcess $engine @('--stop') 30000 'Stop direct launch diagnostic'
                    }
                } finally {
                    if ($directLaunch) {
                        if (!$directLaunch.WaitForExit(10000)) { $directLaunch.Kill($true); [void]$directLaunch.WaitForExit(5000) }
                        $directLaunch.Dispose()
                    }
                }
            } else { Write-Host 'Direct launch diagnostic skipped because an engine process or listener is still present.' }
        } catch { Write-Warning "Protocol launch diagnostic failed: $($_.Exception.Message)" }
        throw $shellFailure
    } finally {
        if ($shellLaunch) { $shellLaunch.Dispose() }
    }
    Assert-InstalledEngine $ExpectedVersion
    Write-Host 'Windows registered web launch protocol started the installed engine.'
}

function Get-InstallerTraces {
    Get-ChildItem -LiteralPath $temp -Filter 'LMO-engine-install-*.txt' -File | Select-Object -ExpandProperty FullName
}

function New-HelperDelayProgram {
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    $folder = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP ('helper-delay-' + [Guid]::NewGuid().ToString('N')))
    $program = Join-Path $folder.FullName 'installer_helper_delay.exe'
    & $compiler /nologo /target:winexe /platform:x64 "/out:$program" (Join-Path $PSScriptRoot 'installer_helper_delay.cs') | Out-Host
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $program -PathType Leaf)) { throw 'Could not compile the helper delay program.' }
    return $program
}

# Windows starts the registered "Debugger" in place of every program with the
# helper's file name. Only this disposable runner's registry is changed.
function Enable-HelperStartDelay {
    param([int]$DelayMs, [switch]$FailCandidateReadiness)
    if (!$script:helperDelayProgram) { $script:helperDelayProgram = New-HelperDelayProgram }
    if (Test-Path -LiteralPath $helperOptionsKey) { throw 'The helper already has Windows execution options.' }
    [void](New-Item -Path $helperOptionsKey)
    $script:helperDelayEnabled = $true
    $command = '"{0}" {1}' -f $script:helperDelayProgram, $DelayMs
    if ($FailCandidateReadiness) { $command += ' fail-candidate-readiness' }
    [void](New-ItemProperty -LiteralPath $helperOptionsKey -Name Debugger -PropertyType String -Value $command)
}

function Disable-HelperStartDelay {
    # Never remove a key that this script did not create.
    if (!$script:helperDelayEnabled) { return }
    Remove-Item -LiteralPath $helperOptionsKey -Recurse
    $script:helperDelayEnabled = $false
}

function Test-ConcurrentInstallation {
    param([string]$Path, [string]$Version, [string[]]$Before)
    $first = Start-Process -FilePath $Path -ArgumentList '/S' -WindowStyle Hidden -PassThru
    $second = $null
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($first.HasExited -or $timer.Elapsed.TotalSeconds -gt 120) {
                throw 'Missed the first installer extraction window.'
            }
            Start-Sleep -Milliseconds 100
            $logs = @(Get-InstallerTraces | Where-Object { $_ -notin $Before })
            if ($logs.Count -ne 1) { continue }
            try { $entries = [IO.File]::ReadAllLines($logs[0]) } catch [IO.IOException] { continue }
            if ($entries -ccontains 'stage.copy.complete') { throw 'Extraction already finished.' }
            if ($entries -ccontains 'extract.begin') { break }
        } while ($true)
        $second = Start-Process -FilePath $Path -ArgumentList '/S' -WindowStyle Hidden -PassThru
        if (!$second.WaitForExit(60000) -or $second.ExitCode -ne 20 -or $first.HasExited) {
            throw "Expected concurrent installer exit 20 while the first is active. Actual: $($second.ExitCode)"
        }
        $other = @(Get-InstallerTraces | Where-Object { $_ -notin $Before -and $_ -ne $logs[0] })
        if ($other.Count -ne 1) { throw 'Missing unique concurrent installer trace.' }
        $blocked = Get-Content -LiteralPath $other[0]
        if ($blocked -cnotcontains "installer.begin version=$Version" -or
            $blocked -cnotcontains 'failure code=INSTALL_ALREADY_RUNNING' -or
            $blocked -ccontains 'extract.begin' -or $blocked -ccontains 'installer.success') {
            throw 'Second installer did not stop before extraction.'
        }
        if (!$first.WaitForExit(900000) -or $first.ExitCode -ne 0) { throw 'First installation failed.' }
        Write-Host "Concurrent installation passed ($Version): first exit 0, second exit 20."
        return $logs[0]
    } finally {
        foreach ($child in @($second, $first)) {
            if ($null -eq $child) { continue }
            if (!$child.HasExited) {
                try { $child.Kill($true) } catch [InvalidOperationException] {
                    if (!$child.HasExited) { throw }
                }
                [void]$child.WaitForExit(5000)
            }
            $child.Dispose()
        }
    }
}

function Invoke-TestInstall {
    param([string]$Path, [string]$Version, [string]$Operation, [switch]$AllowMissingTrace, [string]$RunningPreviousVersion,
        [switch]$Concurrent, [int]$HelperDelayMs, [string[]]$RequiredStages = $InstallerRequiredStages, [string]$RestoreVersion)
    $before = @(Get-InstallerTraces)
    try {
        if ($Concurrent) {
            $exitCode = 0
            $newTraces = @(Test-ConcurrentInstallation $Path $Version $before)
        } else {
            # Remove the helper override before inspecting the installed engine.
            try {
                if ($HelperDelayMs -or $RestoreVersion) { Enable-HelperStartDelay $HelperDelayMs -FailCandidateReadiness:([bool]$RestoreVersion) }
                $expectedExits = if ($RestoreVersion) { 30 } elseif ($RunningPreviousVersion) { 0, 31 } else { 0 }
                $exitCode = Invoke-InstallerCheckProcess $Path @('/S') 900000 $Operation -ExpectedExitCodes $expectedExits
            } finally { Disable-HelperStartDelay }
            $newTraces = @(Get-InstallerTraces | Where-Object { $_ -notin $before })
        }
        if ($AllowMissingTrace -and $newTraces.Count -eq 0) {
            Assert-InstalledEngine $Version
            return
        }
        if ($newTraces.Count -ne 1) { throw 'Expected one native installer startup trace.' }
        $trace = Get-Content -LiteralPath $newTraces[0]
        if ($RestoreVersion) {
            $lastIndex = -1
            foreach ($entry in @("installer.begin version=$Version", 'stage.activated',
                'engine.start.not_ready program=barorok-installer-preflight.exe result=3',
                'rollback.files_restored', 'rollback.previous_engine_ready', 'rollback.files_complete',
                'installer.aborted exit=30 first_failure=ENGINE_START_NOT_READY')) {
                $index = [Array]::IndexOf($trace, $entry)
                if ($index -le $lastIndex) { throw "Failed upgrade trace is missing or out of order at $entry." }
                $lastIndex = $index
            }
            if ($trace -ccontains 'installer.success' -or $trace -ccontains 'engine.start.ready' -or (Test-InstallerLock)) {
                throw 'The failed upgrade reported success or left the installer lock held.'
            }
            Assert-InstalledEngine $RestoreVersion
            return
        }
        if ($exitCode -eq 31) {
            if (@($trace -clike 'engine.stop.deferred exit=*').Count -eq 0 -or
                $trace -ccontains 'stage.activated') {
                throw 'The installer did not defer the upgrade before changing the previous installation.'
            }
            # The previous engine may refuse to stop, but not because time ran out.
            Assert-InstallerTimings $trace $Operation -RequiredStages @('preflight', 'stage.validate', 'engine.stop.check') -Deferred -MinimumHelperMs $HelperDelayMs
            Assert-InstalledEngine $RunningPreviousVersion
            return 31
        }
        Assert-InstalledEngine $Version
        foreach ($entry in @("installer.begin version=$Version", 'stage.copy.complete', 'stage.activated',
            'engine.start.ready', 'installer.success')) {
            if ($trace -cnotcontains $entry) { throw "Native installer trace is missing $entry." }
        }
        if ($trace -cnotcontains 'preflight.end exit=0' -and $trace -cnotcontains 'preflight.end exit=10') {
            throw 'Native installer trace does not show an accepted preflight result.'
        }
        # Installers that are already public do not record their limits.
        if ($Version -ceq $EngineVersion) {
            Assert-InstallerTimings $trace $Operation -RequiredStages $RequiredStages -MinimumHelperMs $HelperDelayMs
        }
        if ($RunningPreviousVersion) {
            $validatedEntry = $trace | Where-Object { $_ -cmatch '^process\.end stage=stage\.validate pid=\d+ result=0 win32=0 tree=empty$' } | Select-Object -First 1
            $staged = [Array]::IndexOf($trace, $validatedEntry)
            $stopEntry = $trace | Where-Object { $_ -clike 'engine.stop.begin program=*' } | Select-Object -First 1
            $stopped = [Array]::IndexOf($trace, $stopEntry)
            $activated = [Array]::IndexOf($trace, 'stage.activated')
            if ($staged -lt 0 -or $stopped -le $staged -or $activated -le $stopped -or $trace -cnotcontains 'engine.stop.end exit=0') {
                throw 'The running previous engine must stop after staging and before the candidate is activated.'
            }
        }
    } finally {
        Get-InstallerTraces | Where-Object { $_ -notin $before } | ForEach-Object { Get-Content -LiteralPath $_ | Write-Host }
    }
}

function Get-VerifiedBaselineInstaller {
    param([string]$DescriptorPath, [string]$Destination)
    $baseline = Get-BaselineInstallerIdentity $DescriptorPath $EngineVersion
    $path = Join-Path $Destination $baseline.Name
    Invoke-WebRequest -Uri $baseline.Uri -MaximumRedirection 0 -TimeoutSec 300 -OutFile $path
    if ((Get-Item -LiteralPath $path).Length -ne $baseline.Bytes -or
        (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $baseline.Sha256) {
        throw 'The previous installer download does not match the committed SHA-256 and size.'
    }
    return @{ Path = $path; Version = $baseline.Version }
}

function New-UpgradeSentinels {
    param([string]$Root)
    $sentinels = [ordered]@{}
    foreach ($directory in @('config', 'models', 'database', 'results')) {
        $target = Join-Path $Root $directory
        [void](New-Item -ItemType Directory -Path $target -Force)
        $file = Join-Path $target ('release-ci-' + [Guid]::NewGuid().ToString('N') + '.sentinel')
        [IO.File]::WriteAllText($file, "Synthetic data for $directory")
        $sentinels[$file] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
    }
    return $sentinels
}

function Test-InstallerLock {
    # NSIS can return from the launcher while its temporary uninstaller still runs.
    # Observe the existing object without creating a new lock or keeping it alive.
    $mutex = $null
    try {
        return [System.Threading.Mutex]::TryOpenExisting('Local\BarorokLocalEngineInstaller', [ref]$mutex)
    } finally {
        if ($null -ne $mutex) { $mutex.Dispose() }
    }
}

function Assert-UpgradeSentinels {
    param([System.Collections.IDictionary]$Sentinels)
    foreach ($file in $Sentinels.Keys) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf) -or
            (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -cne $Sentinels[$file]) {
            throw "Update did not preserve the synthetic data in $(Split-Path -Leaf (Split-Path -Parent $file))."
        }
    }
}

function Stop-InstalledTestEngine {
    param([string]$Engine)
    Invoke-InstallerCheckProcess $Engine @('--stop') 30000 'Request installed engine shutdown'
    $helper = Join-Path $install 'installer/barorok-installer-preflight.exe'
    # The listener can close while the engine mutex is still held. Poll both
    # through the installed helper, including versions without --wait-for-stop.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $remaining = 120000 - [int]$timer.ElapsedMilliseconds
        if ($remaining -le 0) { throw 'The installed engine did not finish shutting down.' }
        $probeExit = Invoke-InstallerCheckProcess $helper @('--probe-stopped-engine') $remaining 'Confirm installed engine shutdown' -ExpectedExitCodes @(0, 3)
        if ($probeExit -eq 3) { Start-Sleep -Milliseconds 500 }
    } while ($probeExit -eq 3)
}

function Invoke-TestUninstall {
    param([string]$Operation, [switch]$PreserveProtocol)
    Invoke-InstallerCheckProcess (Join-Path $install 'Uninstall.exe') @('/S') 180000 $Operation
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ((Test-Path -LiteralPath $install) -or (Test-Path -LiteralPath $uninstallKey) -or
        (!$PreserveProtocol -and (Test-Path -LiteralPath $protocolKey)) -or (Test-EngineListener) -or (Test-InstallerLock)) {
        if ([DateTime]::UtcNow -ge $deadline) { throw "$Operation did not fully remove the fixture." }
        Start-Sleep -Milliseconds 500
    }
}

$existing = @($install, $staging, $rollback, $dataRoot, $uninstallKey, $protocolKey) | Where-Object { Test-Path -LiteralPath $_ }
if ($existing -or (Test-EngineListener)) {
    throw 'The installer test requires a fresh profile with no existing engine or listener.'
}
Invoke-TestInstall $InstallerPath $EngineVersion 'Fresh installation' -Concurrent
Assert-WebProtocolLaunch $EngineVersion
Write-Host "Fresh Windows installation and installed engine startup passed ($EngineVersion)."

# Simulate an interrupted registration in the disposable installed fixture:
# the owner marker has been written, but the executable command and URL flag
# are missing. Removing the product must clean up this owned partial registry.
$freshSentinels = New-UpgradeSentinels $dataRoot
$protocolCommandKey = Join-Path $protocolKey 'shell/open/command'
$fixtureProtocol = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($protocolSubkey, $true)
try {
    $fixtureCommand = $fixtureProtocol.OpenSubKey('shell\open\command', $true)
    try { $fixtureCommand.DeleteValue('', $true) } finally { $fixtureCommand.Dispose() }
    $fixtureProtocol.DeleteValue('URL Protocol', $true)
} finally { $fixtureProtocol.Dispose() }
Invoke-TestUninstall 'Uninstall with partial owned web protocol'
Assert-UpgradeSentinels $freshSentinels
Write-Host 'Uninstall cleaned up a partial owned web protocol while preserving data.'

if ($VerifyUpgradeFrom) {
    # This profile started empty. The product uninstaller clears only the first
    # test install; move its newly created data aside before installing the baseline.
    $dataItem = Get-Item -LiteralPath $dataRoot
    if ($dataItem.FullName -ine (Join-Path $local 'Barorok\LocalEngine') -or
        ($dataItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The fixture data directory is not an ordinary directory in the runner profile.'
    }
    Rename-Item -LiteralPath $dataRoot -NewName ('LocalEngine-ci-initial-' + [Guid]::NewGuid().ToString('N'))

    $download = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP ('engine-upgrade-' + [Guid]::NewGuid()))
    $baseline = Get-VerifiedBaselineInstaller $VerifyUpgradeFrom $download.FullName
    Invoke-TestInstall $baseline.Path $baseline.Version 'Previous public installer' -AllowMissingTrace
    $upgradeSentinels = New-UpgradeSentinels $dataRoot
    $configPath = Join-Path $dataRoot 'config/config.json'
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json -AsHashtable
    $config['user_marker'] = [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 100))
    $upgradeSentinels[$configPath] = (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash

    Stop-InstalledTestEngine (Assert-InstalledEngine $baseline.Version -PassThru)
    Invoke-TestInstall $InstallerPath $EngineVersion 'Failed upgrade and rollback' -RestoreVersion $baseline.Version
    Assert-UpgradeSentinels $upgradeSentinels
    Write-Host 'The failed upgrade restored the previous engine, shortcut and synthetic user data.'

    # Upgrade as on a reported slow PC. The public baseline was installed at full
    # speed first, because older installers can fail under this delay.
    $slowUpgrade = @{
        HelperDelayMs = $slowHelperStartMs
        RequiredStages = $InstallerRequiredStages + $InstallerUpgradeStages
    }
    $upgradeExit = Invoke-TestInstall $InstallerPath $EngineVersion 'Retry upgrade with previous engine running and a slow helper' -RunningPreviousVersion $baseline.Version @slowUpgrade
    if ($upgradeExit -eq 31) {
        Assert-UpgradeSentinels $upgradeSentinels
        Stop-InstalledTestEngine (Assert-InstalledEngine $baseline.Version -PassThru)
        Invoke-TestInstall $InstallerPath $EngineVersion 'Upgrade installation after explicit shutdown with a slow helper' @slowUpgrade
    }
    Assert-UpgradeSentinels $upgradeSentinels
    Write-Host "Windows upgrade $($baseline.Version) -> $EngineVersion with a $slowHelperStartMs ms helper start preserved synthetic data and the connection shortcut."

    # A newer registration could be made by another application before our
    # cleanup runs. This is only a synthetic command in the disposable runner;
    # do not invoke it. The old owner marker alone must not permit deletion.
    $foreignCommand = '"C:\fixture\foreign-handler.exe" "%1"'
    $fixtureCommand = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(($protocolSubkey + '\shell\open\command'), $true)
    try { $fixtureCommand.SetValue('', $foreignCommand) } finally { $fixtureCommand.Dispose() }
    Invoke-TestUninstall 'Uninstall with changed foreign web protocol command' -PreserveProtocol
    $preservedProtocol = Get-Item -LiteralPath $protocolKey
    if ((Get-Item -LiteralPath $protocolCommandKey).GetValue('') -cne $foreignCommand -or
        $preservedProtocol.GetValue('LMOInstallerOwner') -cne 'BarorokLocalEngine' -or
        $preservedProtocol.GetValueNames() -cnotcontains 'URL Protocol') {
        throw 'Uninstall changed the foreign web protocol registration.'
    }
    Assert-UpgradeSentinels $upgradeSentinels
    Write-Host 'Uninstall preserved the changed foreign protocol registration and synthetic data.'
}
