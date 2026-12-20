param(
    [Parameter(Mandatory = $true)][string]$InstallerPath,
    [Parameter(Mandatory = $true)][string]$EngineVersion,
    [string]$VerifyUpgradeFrom
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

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
$marker = Join-Path $install '.barorok-transaction-pending'
$staging = Join-Path $programs '.LocalEngine-stage'
$rollback = Join-Path $programs '.LocalEngine-rollback'
$temp = [IO.Path]::GetTempPath()
$InstallerPath = (Resolve-Path -LiteralPath $InstallerPath).Path

function Test-EngineListener {
    return [bool](Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 17863)
}

function Invoke-InstallerCheckProcess {
    param([string]$Executable, [string[]]$Arguments, [int]$TimeoutMs, [string]$Operation, [switch]$AllowDeferredStop)
    $process = Start-Process -FilePath $Executable -ArgumentList $Arguments -PassThru -WindowStyle Hidden
    try {
        if (!$process.WaitForExit($TimeoutMs)) {
            try { $process.Kill($true) } catch [InvalidOperationException] {
                if (!$process.HasExited) { throw }
            }
            [void]$process.WaitForExit(5000)
            throw "$Operation did not exit within $TimeoutMs ms."
        }
        if ($process.ExitCode -eq 31 -and $AllowDeferredStop) { return 31 }
        if ($process.ExitCode -ne 0) { throw "$Operation failed with exit code $($process.ExitCode)." }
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

    $helper = Join-Path $install 'installer/barorok-installer-preflight.exe'
    Invoke-InstallerCheckProcess $helper @('--probe-running-engine', '--manifest', ('"{0}"' -f $manifestPath)) 30000 'Engine startup probe'
    if ($PassThru) { return $engine }
}

function Get-InstallerTraces {
    Get-ChildItem -LiteralPath $temp -Filter 'LMO-engine-install-*.txt' -File | Select-Object -ExpandProperty FullName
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
        if (!$first.WaitForExit(300000) -or $first.ExitCode -ne 0) { throw 'First installation failed.' }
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
    param([string]$Path, [string]$Version, [string]$Operation, [switch]$AllowMissingTrace, [string]$RunningPreviousVersion, [switch]$Concurrent)
    $before = @(Get-InstallerTraces)
    try {
        if ($Concurrent) {
            $exitCode = 0
            $newTraces = @(Test-ConcurrentInstallation $Path $Version $before)
        } else {
            $exitCode = Invoke-InstallerCheckProcess $Path @('/S') 300000 $Operation -AllowDeferredStop:([bool]$RunningPreviousVersion)
            $newTraces = @(Get-InstallerTraces | Where-Object { $_ -notin $before })
        }
        if ($AllowMissingTrace -and $newTraces.Count -eq 0) {
            Assert-InstalledEngine $Version
            return
        }
        if ($newTraces.Count -ne 1) { throw 'Expected one native installer startup trace.' }
        $trace = Get-Content -LiteralPath $newTraces[0]
        if ($exitCode -eq 31) {
            if (@($trace -clike 'engine.stop.deferred exit=*').Count -eq 0 -or
                $trace -ccontains 'stage.activated') {
                throw 'The installer did not defer the upgrade before changing the previous installation.'
            }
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
    $release = Get-Content -LiteralPath $DescriptorPath -Raw | ConvertFrom-Json
    if ($release.origin -cne 'https://barorok.ecomarin.workers.dev' -or
        $release.engineVersion -cnotmatch '^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$' -or
        $release.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $release.bytes -le 0) {
        throw 'The previous public engine descriptor is invalid.'
    }
    $name = "Barorok-Local-Engine-Setup-$($release.engineVersion).exe"
    if ($release.downloadPath -cne "/downloads/$name") { throw 'Unexpected previous installer path.' }
    $path = Join-Path $Destination $name
    Invoke-WebRequest -Uri ($release.origin + $release.downloadPath) -MaximumRedirection 0 -TimeoutSec 300 -OutFile $path
    if ((Get-Item -LiteralPath $path).Length -ne $release.bytes -or
        (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $release.sha256) {
        throw 'The previous installer download does not match the committed SHA-256 and size.'
    }
    return @{ Path = $path; Version = $release.engineVersion }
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

$existing = @($install, $staging, $rollback, $dataRoot, $uninstallKey) | Where-Object { Test-Path -LiteralPath $_ }
if ($existing -or (Test-EngineListener)) {
    throw 'The installer test requires a fresh profile with no existing engine or listener.'
}
Invoke-TestInstall $InstallerPath $EngineVersion 'Fresh installation' -Concurrent
Write-Host "Fresh Windows installation and installed engine startup passed ($EngineVersion)."

if ($VerifyUpgradeFrom) {
    # This profile started empty. The product uninstaller clears only the first
    # test install; move its newly created data aside before installing the baseline.
    $freshSentinels = New-UpgradeSentinels $dataRoot
    Invoke-InstallerCheckProcess (Join-Path $install 'Uninstall.exe') @('/S') 180000 'Uninstall of fresh fixture'
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ((Test-Path -LiteralPath $install) -or (Test-Path -LiteralPath $uninstallKey) -or (Test-EngineListener) -or (Test-InstallerLock)) {
        if ([DateTime]::UtcNow -ge $deadline) { throw 'The fresh fixture was not fully uninstalled.' }
        Start-Sleep -Milliseconds 500
    }
    Assert-UpgradeSentinels $freshSentinels
    $dataItem = Get-Item -LiteralPath $dataRoot
    if ($dataItem.FullName -ine (Join-Path $local 'Barorok\LocalEngine') -or
        ($dataItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The fixture data directory is not an ordinary directory in the runner profile.'
    }
    Rename-Item -LiteralPath $dataRoot -NewName ('LocalEngine-ci-initial-' + [Guid]::NewGuid().ToString('N'))

    $download = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP ('engine-upgrade-' + [Guid]::NewGuid()))
    $baseline = Get-VerifiedBaselineInstaller $VerifyUpgradeFrom $download.FullName
    if ($baseline.Version -ceq $EngineVersion) { throw 'The upgrade check requires a different, public baseline version.' }
    Invoke-TestInstall $baseline.Path $baseline.Version 'Previous public installer' -AllowMissingTrace
    $upgradeSentinels = New-UpgradeSentinels $dataRoot
    $configPath = Join-Path $dataRoot 'config/config.json'
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json -AsHashtable
    $config['user_marker'] = [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 100))
    $upgradeSentinels[$configPath] = (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash
    $upgradeExit = Invoke-TestInstall $InstallerPath $EngineVersion 'Upgrade installation with previous engine running' -RunningPreviousVersion $baseline.Version
    if ($upgradeExit -eq 31) {
        Assert-UpgradeSentinels $upgradeSentinels
        $previousEngine = Assert-InstalledEngine $baseline.Version -PassThru
        Invoke-InstallerCheckProcess $previousEngine @('--stop') 30000 'Explicit shutdown of previous engine'
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        while (Test-EngineListener) {
            if ([DateTime]::UtcNow -ge $deadline) { throw 'The previous engine listener did not stop after explicit shutdown.' }
            Start-Sleep -Milliseconds 500
        }
        $previousHelper = Join-Path $install 'installer/barorok-installer-preflight.exe'
        Invoke-InstallerCheckProcess $previousHelper @('--probe-stopped-engine') 30000 'Previous engine stopped probe'
        Invoke-TestInstall $InstallerPath $EngineVersion 'Upgrade installation after explicit shutdown'
    }
    Assert-UpgradeSentinels $upgradeSentinels
    Write-Host "Windows upgrade $($baseline.Version) -> $EngineVersion preserved synthetic data and the connection shortcut."
}
