param(
    [string]$PortableDir = "releases\lmo_audio",
    [int]$TimeoutSeconds = 240,
    [switch]$AllowDirty,
    [switch]$ExistingInstallation,
    [switch]$Handoff,
    [switch]$AllowMissingEmbeddedOllama,
    [string]$AnalysisSmokeInput = "",
    [string]$AnalysisSmokeLanguage = ""
)

$ErrorActionPreference = "Stop"
$script:FileHashCommandResolved = $false
$script:FileHashCommand = $null
. (Join-Path $PSScriptRoot 'portable_data_safety.ps1')
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$ModelLayoutFile = Join-Path $PSScriptRoot "portable_model_layout.json"
$ModelLayout = Get-Content -LiteralPath $ModelLayoutFile -Raw | ConvertFrom-Json

function Normalize-FullPath([string]$Path) {
    return [System.IO.Path]::GetFullPath($Path).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
}

function Resolve-InRepoPath([string]$Path) {
    if ([System.IO.Path]::IsPathRooted($Path)) {
        if (Test-Path -LiteralPath $Path) {
            return Normalize-FullPath (Resolve-Path -LiteralPath $Path).Path
        }
        return Normalize-FullPath $Path
    }
    return Normalize-FullPath (Join-Path $RepoRoot $Path)
}

function Assert-SafePortablePath([string]$Path) {
    $resolvedPath = Normalize-FullPath $Path
    $repoRootPath = Normalize-FullPath $RepoRoot.Path
    $parentRepoPath = Normalize-FullPath (Split-Path -Parent $repoRootPath)

    foreach ($unsafePath in @($repoRootPath, $parentRepoPath, (Join-Path $repoRootPath "desktop-app"), (Join-Path $repoRootPath "releases"))) {
        $unsafeFullPath = Normalize-FullPath $unsafePath
        if ($resolvedPath.Equals($unsafeFullPath, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Unsafe PortableDir points to a project, parent, or broad release directory: $resolvedPath"
        }
    }

    if (-not (Split-Path -Leaf $resolvedPath).Equals("lmo_audio", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Unsafe PortableDir must point to the lmo_audio folder itself: $resolvedPath"
    }

    foreach ($child in @("backend", "binaries", "models")) {
        $childPath = Normalize-FullPath (Join-Path $resolvedPath $child)
        if (-not $childPath.StartsWith($resolvedPath + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Unsafe PortableDir child path escaped portable root: $childPath"
        }
    }

    return $resolvedPath
}

function Add-Result([string]$Name, [bool]$Passed, [string]$Detail = "") {
    $script:Results += [pscustomobject]@{
        Check = $Name
        Result = if ($Passed) { "PASS" } else { "FAIL" }
        Detail = $Detail
    }
    if (-not $Passed) {
        $script:Failed = $true
    }
}

function Get-PeSubsystem([string]$Path) {
    $fs = [System.IO.File]::OpenRead($Path)
    try {
        $buffer = New-Object byte[] 4096
        [void]$fs.Read($buffer, 0, $buffer.Length)
        $peOffset = [BitConverter]::ToInt32($buffer, 0x3c)
        $subsystemOffset = $peOffset + 24 + 68
        $subsystem = [BitConverter]::ToUInt16($buffer, $subsystemOffset)
        if ($subsystem -eq 2) { return "Windows GUI" }
        if ($subsystem -eq 3) { return "Windows Console" }
        return "Other $subsystem"
    }
    finally {
        $fs.Dispose()
    }
}

function Get-FileHashValue([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        return $null
    }
    # Cache tool availability only. Every call still reads the file anew.
    if (-not $script:FileHashCommandResolved) {
        try { $script:FileHashCommand = Get-Command Get-FileHash -ErrorAction Stop }
        catch { $script:FileHashCommand = $null }
        $script:FileHashCommandResolved = $true
    }
    if ($null -ne $script:FileHashCommand) {
        try { return (& $script:FileHashCommand -LiteralPath $Path -Algorithm SHA256).Hash }
        catch { } # Preserve the per-file .NET fallback if invocation fails.
    }
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace "-", "").ToUpperInvariant()
        }
        finally {
            $sha.Dispose()
        }
    }
    finally {
        $stream.Dispose()
    }
}

function Get-ZipMissingEntries([string]$Path, [string[]]$RequiredEntries) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue

    $zip = $null
    try {
        $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
        $entrySet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($entry in $zip.Entries) {
            [void]$entrySet.Add($entry.FullName.Replace("/", "\"))
        }

        $missing = @()
        foreach ($requiredEntry in $RequiredEntries) {
            $normalized = $requiredEntry.Replace("/", "\")
            if (-not $entrySet.Contains($normalized)) {
                $missing += $requiredEntry
            }
        }
        return $missing
    }
    catch {
        return @("invalid zip: $($_.Exception.Message)")
    }
    finally {
        if ($zip) {
            $zip.Dispose()
        }
    }
}

function Test-ReleaseManifest([string]$PortableRoot, [string]$ManifestPath, [bool]$AllowDirtyManifest) {
    if (-not (Test-Path -LiteralPath $ManifestPath)) {
        Add-Result "manifest hash check" $false "manifest missing"
        return
    }

    try {
        $manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $script:InstalledHandoff = $ExistingInstallation -and $manifest.handoff.packageFormat -eq "lmo-audio-slim-handoff-v1"
    }
    catch {
        Add-Result "manifest hash check" $false "manifest parse failed: $($_.Exception.Message)"
        return
    }

    if ($manifest.PSObject.Properties.Name -contains "dirty") {
        Add-Result "manifest clean" ((-not [bool]$manifest.dirty) -or $AllowDirtyManifest) "dirty=$($manifest.dirty)"
    }

    $mismatches = @()
    if ($ExistingInstallation) {
        try {
            $userConfig = Get-Content -LiteralPath (Join-Path $PortableRoot 'backend\config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($userConfig -isnot [pscustomobject]) { throw 'configuration must be a JSON object' }
        }
        catch { $mismatches += 'backend\config.json missing or invalid JSON object' }
    }
    foreach ($entry in $manifest.files.PSObject.Properties) {
        $relativePath = [string]$entry.Value.path
        $expectedHash = [string]$entry.Value.sha256
        $fullPath = Join-Path $PortableRoot $relativePath
        $actualHash = Get-FileHashValue $fullPath
        if (-not $actualHash) {
            $mismatches += "$relativePath missing"
        }
        elseif ($expectedHash -and $actualHash -ne $expectedHash -and
            -not ($ExistingInstallation -and $relativePath.Replace('/', '\').Equals('backend\config.json', [System.StringComparison]::OrdinalIgnoreCase))) {
            $mismatches += "$relativePath hash mismatch"
        }
    }

    if ($manifest.portablePayloadFiles) {
        foreach ($entry in @($manifest.portablePayloadFiles)) {
            $relativePath = [string]$entry.path
            $expectedHash = [string]$entry.sha256
            if (-not $relativePath) {
                continue
            }
            $fullPath = Join-Path $PortableRoot $relativePath
            $actualHash = Get-FileHashValue $fullPath
            if (-not $actualHash) {
                # First-use runtime installation replaces the download guide.
                # Only a used installation with its runtime present may omit
                # this exact placeholder; packaged code remains mandatory.
                if ($ExistingInstallation -and
                    $relativePath.Replace('/', '\').Equals('runtime\ollama\README.txt', [System.StringComparison]::OrdinalIgnoreCase) -and
                    (Test-Path -LiteralPath (Join-Path $PortableRoot 'runtime\ollama\ollama.exe') -PathType Leaf)) {
                    continue
                }
                $mismatches += "$relativePath missing"
            }
            elseif ($expectedHash -and $actualHash -ne $expectedHash -and
                -not ($ExistingInstallation -and $relativePath.Replace('/', '\').Equals('backend\config.json', [System.StringComparison]::OrdinalIgnoreCase))) {
                $mismatches += "$relativePath hash mismatch"
            }
        }
    }

    if ($manifest.modelMarkers) {
        foreach ($marker in $manifest.modelMarkers) {
            $fullPath = Join-Path $PortableRoot ([string]$marker.path)
            $exists = Test-Path -LiteralPath $fullPath
            # A handoff leaves speech models out and users add them later. The model
            # layout check below still requires every marker once it is there.
            if ($ExistingInstallation -and $exists -and -not [bool]$marker.exists -and
                ($marker.PSObject.Properties.Name -contains 'excludedFromHandoff') -and [bool]$marker.excludedFromHandoff) {
                continue
            }
            if ([bool]$marker.exists -ne $exists) {
                $mismatches += "$($marker.path) existence mismatch"
                continue
            }
            if ($exists -and $null -ne $marker.bytes) {
                $actualBytes = (Get-Item -LiteralPath $fullPath).Length
                # Installed models may have been updated independently. Require
                # all their markers and runtime minima instead of the old build size.
                if ($ExistingInstallation -and ($ModelLayout.fullBuildModels | Where-Object {
                    ([string]$marker.path).StartsWith("models\$($_.portableDir)\", [StringComparison]::OrdinalIgnoreCase)
                })) { continue }
                if ([int64]$marker.bytes -ne [int64]$actualBytes) {
                    $mismatches += "$($marker.path) size mismatch"
                }
            }
        }
    }

    Add-Result "manifest hash check" ($mismatches.Count -eq 0) ($mismatches -join "; ")
}

function Test-CleanPortableSurface([string]$PortableRoot) {
    $allowedRootNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($name in @($PortableAppExeName, "release-manifest.json", $PortableGuideName, $LegacyPortableGuideName, "backend", "binaries", "models", "runtime")) {
        $null = $allowedRootNames.Add($name)
    }

    $unexpectedRootEntries = @()
    foreach ($entry in Get-ChildItem -LiteralPath $PortableRoot -Force) {
        if (-not $allowedRootNames.Contains($entry.Name)) {
            $unexpectedRootEntries += $entry.Name
        }
    }
    Add-Result "portable root clean" ($unexpectedRootEntries.Count -eq 0) ($unexpectedRootEntries -join ", ")

    $runtimePaths = @(
        "backend\outputs",
        "backend\temp",
        "backend\logs",
        "backend\database",
        "backend\__pycache__"
    )
    $presentRuntimePaths = @(
        foreach ($relativePath in $runtimePaths) {
            if (Test-Path -LiteralPath (Join-Path $PortableRoot $relativePath)) {
                $relativePath
            }
        }
    )
    Add-Result "runtime folders excluded" ($presentRuntimePaths.Count -eq 0) ($presentRuntimePaths -join ", ")
    $databaseFiles = @(Get-ChildItem -LiteralPath (Join-Path $PortableRoot 'backend') -File -Recurse -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like '*.db*' -or $_.Name -like '*.sqlite*' })
    Add-Result "user databases excluded" ($databaseFiles.Count -eq 0) "count=$($databaseFiles.Count)"
}

function Test-ManagedReleasePortablePath([string]$PortableRoot) {
    $portableFullPath = Normalize-FullPath $PortableRoot
    $releaseRoot = Normalize-FullPath (Join-Path $RepoRoot "releases")
    return $portableFullPath.StartsWith($releaseRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)
}

function Remove-PortableRuntimeArtifacts([string]$PortableRoot) {
    # Only empty directories may be removed. Never recursively clear a used
    # installation, even after a failed smoke test.
    $runtimePaths = @(
        "logs",
        "backend\outputs",
        "backend\temp",
        "backend\logs",
        "backend\__pycache__"
    )
    $removedPaths = @()

    foreach ($relativePath in $runtimePaths) {
        $targetPath = Join-Path $PortableRoot $relativePath
        $portableFullPath = Normalize-FullPath $PortableRoot
        $targetFullPath = Normalize-FullPath $targetPath
        if (-not $targetFullPath.StartsWith($portableFullPath + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Runtime cleanup target escaped portable root: $targetFullPath"
        }

        if ((Test-Path -LiteralPath $targetFullPath -PathType Container) -and @(Get-ChildItem -LiteralPath $targetFullPath -Force).Count -eq 0) {
            Remove-Item -LiteralPath $targetFullPath -Force -ErrorAction Stop
            $removedPaths += $relativePath
        }
    }

    return $removedPaths
}

function Assert-NoPortableProcesses([string]$PortableRoot) {
    $live = @(Get-Process -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Path -and (Test-PortablePathWithin $_.Path $PortableRoot)
        })
    if ($live.Count -gt 0) { throw 'Portable runtime smoke refused: this installation is running. Use -ExistingInstallation for read-only integrity checks.' }
}

function Test-PortAvailable([int]$Port) {
    $listener = $null
    try {
        $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
        $listener.Start()
        return $true
    }
    catch {
        return $false
    }
    finally {
        if ($listener) {
            $listener.Stop()
        }
    }
}

function Get-AvailableBackendPort([int]$StartPort = 17864, [int]$Attempts = 100) {
    for ($offset = 0; $offset -lt $Attempts; $offset += 1) {
        $candidate = $StartPort + $offset
        if (Test-PortAvailable $candidate) {
            return $candidate
        }
    }
    throw "No available backend port found from $StartPort to $($StartPort + $Attempts - 1)."
}

function Start-BackendSidecar([string]$ExePath, [string]$BackendRoot, [int]$Port, [string]$Arguments = "") {
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $ExePath
    $startInfo.Arguments = $Arguments
    $startInfo.WorkingDirectory = $BackendRoot
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true

    $envValues = @{
        MEETING_AI_BACKEND_DIR = $BackendRoot
        ANALYSIS_MODE = "real"
        PORT = [string]$Port
    }

    $previousEnv = @{}
    foreach ($key in $envValues.Keys) {
        $previousEnv[$key] = [System.Environment]::GetEnvironmentVariable($key, "Process")
        [System.Environment]::SetEnvironmentVariable($key, $envValues[$key], "Process")
    }

    try {
        return [System.Diagnostics.Process]::Start($startInfo)
    }
    finally {
        foreach ($key in $envValues.Keys) {
            [System.Environment]::SetEnvironmentVariable($key, $previousEnv[$key], "Process")
        }
    }
}

function Test-BackendHealth([string]$BaseUrl) {
    try {
        $health = Invoke-RestMethod -Uri "$BaseUrl/api/health" -TimeoutSec 5
        if ($health.ok -eq $true -and $health.service -eq "NIFS AI Meeting API") {
            return $health
        }
    }
    catch {
        return $null
    }

    return $null
}

if ($AnalysisSmokeInput) {
    if ($ExistingInstallation -or $Handoff) { throw "The optional analysis smoke requires a fresh full portable build." }
    $AnalysisSmokeInput = (Get-Item -LiteralPath $AnalysisSmokeInput -ErrorAction Stop).FullName
}

$script:Results = @()
$script:Failed = $false

$PortableAppExeName = "lmo_audio.exe"
$portablePath = Assert-SafePortablePath (Resolve-InRepoPath $PortableDir)
$runtimeRequestTimeoutSeconds = [Math]::Max(60, [Math]::Min($TimeoutSeconds, 180))
$appExe = Join-Path $portablePath $PortableAppExeName
$sidecarExe = Join-Path $portablePath "binaries\meeting-backend-x86_64-pc-windows-msvc.exe"
$backendDir = Join-Path $portablePath "backend"
$backendConfigFile = Join-Path $backendDir "config.json"
$ffmpegExe = Join-Path $backendDir "ffmpeg.exe"
$modelsDir = Join-Path $portablePath "models"
$ollamaRuntimeDir = Join-Path $portablePath "runtime\ollama"
$ollamaRuntimeExe = Join-Path $ollamaRuntimeDir "ollama.exe"
$manifestFile = Join-Path $portablePath "release-manifest.json"

Add-Result "portable folder exists" (Test-Path -LiteralPath $portablePath) $portablePath
Add-Result "app exe exists" (Test-Path -LiteralPath $appExe) $appExe
Add-Result "sidecar exe exists" (Test-Path -LiteralPath $sidecarExe) $sidecarExe
Add-Result "backend folder exists" (Test-Path -LiteralPath $backendDir) $backendDir
Add-Result "root models folder exists" (Test-Path -LiteralPath $modelsDir) $modelsDir
Add-Result "app-managed Ollama runtime folder exists" (Test-Path -LiteralPath $ollamaRuntimeDir) $ollamaRuntimeDir
if (Test-Path -LiteralPath $ollamaRuntimeDir) {
    Add-Result "app-managed Ollama executable optional" $true $(if (Test-Path -LiteralPath $ollamaRuntimeExe) { $ollamaRuntimeExe } else { "missing; app downloads the standalone CLI on first use" })
}
Add-Result "ffmpeg exists" (Test-Path -LiteralPath $ffmpegExe) $ffmpegExe
Add-Result "release manifest exists" (Test-Path -LiteralPath $manifestFile) $manifestFile
if (-not $ExistingInstallation) { Test-CleanPortableSurface $portablePath }
Test-ReleaseManifest $portablePath $manifestFile ([bool]$AllowDirty)
$installedExtras = @($ModelLayout.fullBuildModels | Where-Object {
    Test-Path -LiteralPath (Join-Path $modelsDir $_.portableDir)
})
$modelsToVerify = if ($Handoff) {
    @($ModelLayout.models | Where-Object { [string]$_.role -eq "diarization" })
}
elseif ($ExistingInstallation) {
    # A slim installation needs one complete speech model. Check every
    # additional model folder present so partial downloads are still flagged.
    @($ModelLayout.models | Where-Object {
        $_.role -ne "default_stt" -or -not $InstalledHandoff -or $installedExtras.Count -eq 0 -or
            (Test-Path -LiteralPath (Join-Path $modelsDir $_.portableDir))
    }) + $installedExtras
}
else {
    @($ModelLayout.models) + @($ModelLayout.fullBuildModels)
}
foreach ($model in @($modelsToVerify)) {
    $modelDir = Join-Path $modelsDir ([string]$model.portableDir)
    $missingMarkers = @(
        foreach ($marker in @($model.requiredMarkers)) {
            $markerPath = Join-Path $modelDir ([string]$marker)
            $minimum = [Math]::Max([long]1, [long]$model.minimumBytes.$marker)
            if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf) -or (Get-Item -LiteralPath $markerPath).Length -lt $minimum) {
                [string]$marker
            }
        }
    )
    Add-Result "$($model.label) model layout" ($missingMarkers.Count -eq 0) $(if ($missingMarkers.Count -eq 0) { $modelDir } else { "missing=$($missingMarkers -join ', ')" })
}
if ($Handoff) {
    foreach ($model in (@($ModelLayout.models | Where-Object { [string]$_.role -eq "default_stt" }) + @($ModelLayout.fullBuildModels))) {
        $modelDir = Join-Path $modelsDir ([string]$model.portableDir)
        Add-Result "$($model.label) excluded from handoff" (-not (Test-Path -LiteralPath $modelDir)) $modelDir
    }
}

if (Test-Path -LiteralPath $appExe) {
    $appSubsystem = Get-PeSubsystem $appExe
    Add-Result "app exe subsystem" ($appSubsystem -eq "Windows GUI") $appSubsystem
}

if (Test-Path -LiteralPath $sidecarExe) {
    $sidecarSubsystem = Get-PeSubsystem $sidecarExe
    Add-Result "sidecar exe subsystem" ($sidecarSubsystem -eq "Windows GUI") $sidecarSubsystem
}

if ($ExistingInstallation) {
    $Results | Format-Table -AutoSize
    if ($Failed) { throw "Portable installation integrity verification failed." }
    Write-Host "Portable installation integrity verified; runtime smoke deferred. No processes or user data changed." -ForegroundColor Green
    return
}
if ($Failed) {
    # Show which preflight check failed; the release build stops here.
    $Results | Format-Table -AutoSize
    throw 'Portable runtime smoke refused: structural or clean-folder preflight failed. No processes or user data changed.'
}
Assert-PortableDataLayout $portablePath -ForRuntimeSmoke
Assert-NoPortableProcesses $portablePath

$appProcess = $null
$backendProcess = $null
$backendPort = $null

try {
    $backendPort = Get-AvailableBackendPort
    $backendProcess = Start-BackendSidecar $sidecarExe $backendDir $backendPort
    $baseUrl = "http://127.0.0.1:$backendPort"
    $health = $null
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)

    while ((Get-Date) -lt $deadline) {
        $backendProcess.Refresh()
        if ($backendProcess.HasExited) {
            Add-Result "sidecar process running" $false "exited with code $($backendProcess.ExitCode)"
            break
        }

        $health = Test-BackendHealth $baseUrl
        if ($null -ne $health) {
            break
        }

        Start-Sleep -Seconds 3
    }

    $responding = $false
    if ($backendProcess -and -not $backendProcess.HasExited -and $null -eq $health) {
        $health = Test-BackendHealth $baseUrl
    }
    $responding = $null -ne $health
    Add-Result "sidecar health responds" $responding $(if ($responding) { "port $backendPort" } else { "no health response" })

    if ($responding) {
        Add-Result "health endpoint" ($health.ok -eq $true -and $health.service -eq "NIFS AI Meeting API") ($health | ConvertTo-Json -Compress)

        $settings = Invoke-RestMethod -Uri "$baseUrl/api/settings" -TimeoutSec 5
        Add-Result "settings endpoint" ($null -ne $settings) "analysis_mode=$($settings.analysis_mode)"

        $models = Invoke-RestMethod -Uri "$baseUrl/api/models/status" -TimeoutSec $runtimeRequestTimeoutSeconds
        $missingRequired = @($models.models | Where-Object { $_.required -and -not $_.installed } | Select-Object -ExpandProperty label)
        Add-Result "models endpoint" ($null -ne $models.models) "ready=$($models.ready); missing=$($missingRequired -join ', ')"
        $bundledDiarization = @($models.models | Where-Object { $_.key -eq 'diarization' })
        $diarizationLayout = $ModelLayout.models | Where-Object { $_.key -eq 'diarization' }
        $expectedDiarizationPath = Normalize-FullPath (Join-Path $modelsDir $diarizationLayout.portableDir)
        $recognizedBundledDiarization = $bundledDiarization.Count -eq 1 -and $bundledDiarization[0].installed -eq $true `
            -and [System.IO.Path]::IsPathRooted([string]$bundledDiarization[0].path) `
            -and (Normalize-FullPath $bundledDiarization[0].path) -eq $expectedDiarizationPath
        Add-Result "bundled diarization recognized" $recognizedBundledDiarization "path=$($bundledDiarization.path); expected=$expectedDiarizationPath"
        if ($Handoff) {
            $missingExceptStt = @(
                $models.models |
                    Where-Object { $_.required -and -not $_.installed -and [string]$_.key -ne "stt_faster_whisper" } |
                    Select-Object -ExpandProperty label
            )
            Add-Result "required handoff models ready" ($missingExceptStt.Count -eq 0) "selected=$($models.selected_stt_model); missing=$($missingExceptStt -join ', '); stt may be supplied after handoff"
        }
        else {
            Add-Result "required models ready" ($models.ready -eq $true) "selected=$($models.selected_stt_model); missing=$($missingRequired -join ', ')"
            Add-Result "Nano ready" ($models.nano_stt_ready -eq $true) "nano_stt_ready=$($models.nano_stt_ready)"
        }

        if ($AnalysisSmokeInput) {
            $analysisJob = "portable_voice_$([Guid]::NewGuid().ToString('N'))"
            $configBeforeAnalysis = [IO.File]::ReadAllBytes($backendConfigFile)
            try {
                if ($AnalysisSmokeLanguage) {
                    $testConfig = [Text.Encoding]::UTF8.GetString($configBeforeAnalysis).TrimStart([char]0xfeff) | ConvertFrom-Json
                    $testConfig.stt.language = $AnalysisSmokeLanguage
                    [IO.File]::WriteAllText($backendConfigFile, ($testConfig | ConvertTo-Json -Depth 32))
                }
                $events = & curl.exe --noproxy '*' --fail --silent --show-error --max-time 240 `
                    -F "file=@$AnalysisSmokeInput" -F "title=Portable analysis smoke" `
                    -F "date=2026-01-01 10:00" -F "job_id=$analysisJob" -F "mode=real" `
                    -F "diarization_during_analysis=true" "$baseUrl/api/analyze"
                if ($LASTEXITCODE -ne 0) { throw "Frozen analysis HTTP request failed." }
                $payloads = @($events | Where-Object { $_ -like "data: {*" } | ForEach-Object { $_.Substring(6) | ConvertFrom-Json })
                $failure = $payloads | Where-Object type -eq "error" | Select-Object -Last 1
                $result = $payloads | Where-Object type -eq "result" | Select-Object -Last 1
                if ($failure -or $result.status -ne "completed" -or @($result.segments | Where-Object { $_.text }).Count -eq 0) {
                    throw "Frozen analysis did not produce a transcript. $($failure.data) $($failure.message)"
                }
                if ($result.diarization_applied -ne $true) {
                    throw "Frozen analysis did not apply speaker diarization. $($result.diarization_skip_reason) $($result.diarization_skip_message)"
                }
                $saved = Invoke-RestMethod -Uri "$baseUrl/api/outputs/$analysisJob/json" -TimeoutSec 10
                $assignedSpeaker = @($saved.segments | Where-Object {
                    $_.text -and -not [string]::IsNullOrWhiteSpace([string]$_.speaker) -and $_.speaker -ne "UNKNOWN"
                }).Count -gt 0
                Add-Result "real audio analysis and saved output" ($assignedSpeaker -and $saved.settings.diarization -eq $true) "synthesized speech with a saved speaker assignment"
            }
            finally {
                try {
                    Invoke-RestMethod -Uri "$baseUrl/api/outputs/$analysisJob" -Method Delete -TimeoutSec 10 | Out-Null
                }
                finally {
                    if ($AnalysisSmokeLanguage) {
                        [IO.File]::WriteAllBytes($backendConfigFile, $configBeforeAnalysis)
                    }
                }
            }
        }

        $previousSttModel = $settings.stt.selected_model
        if (-not $previousSttModel) {
            $previousSttModel = "faster-whisper-large-v3"
        }
        $originalBackendConfigBytes = if (Test-Path -LiteralPath $backendConfigFile) {
            [System.IO.File]::ReadAllBytes($backendConfigFile)
        } else {
            $null
        }
        try {
            $qwenLayoutKeys = @($ModelLayout.models | Where-Object { $_.key -in @("stt_qwen", "stt_qwen_aligner") } | Select-Object -ExpandProperty key)
            $qwenIncluded = $qwenLayoutKeys -contains "stt_qwen" -and $qwenLayoutKeys -contains "stt_qwen_aligner"
            if ($qwenIncluded) {
                $qwenBody = @{ stt = @{ selected_model = "qwen3-asr" } } | ConvertTo-Json -Depth 4
                Invoke-RestMethod -Uri "$baseUrl/api/settings" -Method Patch -ContentType "application/json" -Body $qwenBody -TimeoutSec 5 | Out-Null
                $qwenModels = Invoke-RestMethod -Uri "$baseUrl/api/models/status" -TimeoutSec $runtimeRequestTimeoutSeconds
                $qwenMissingRequired = @($qwenModels.models | Where-Object { $_.required -and -not $_.installed } | Select-Object -ExpandProperty label)
                $qwenRequiredKeys = @($qwenModels.models | Where-Object { $_.required } | Select-Object -ExpandProperty key)
                $qwenReady = (
                    $qwenModels.ready -eq $true -and
                    $qwenModels.selected_stt_model -eq "qwen3-asr" -and
                    $qwenRequiredKeys -contains "stt_qwen" -and
                    $qwenRequiredKeys -contains "stt_qwen_aligner"
                )
                Add-Result "Qwen selection ready" $qwenReady "selected=$($qwenModels.selected_stt_model); required=$($qwenRequiredKeys -join ', '); missing=$($qwenMissingRequired -join ', ')"
            }
            else {
                Add-Result "Qwen optional model omitted" $true "portable layout excludes Qwen ASR models"
            }
        }
        finally {
            $restoreBody = @{ stt = @{ selected_model = $previousSttModel } } | ConvertTo-Json -Depth 4
            Invoke-RestMethod -Uri "$baseUrl/api/settings" -Method Patch -ContentType "application/json" -Body $restoreBody -TimeoutSec 5 | Out-Null
            if ($null -ne $originalBackendConfigBytes) {
                [System.IO.File]::WriteAllBytes($backendConfigFile, $originalBackendConfigBytes)
            }
        }

        $smokeJobId = "portable_verify_$([Guid]::NewGuid().ToString('N'))"
        $smokeRecord = [ordered]@{
            id = $smokeJobId
            jobId = $smokeJobId
            title = "Portable verify smoke"
            date = (Get-Date).ToString("yyyy-MM-dd HH:mm")
            participants = "tester"
            sourceFile = "smoke.wav"
            summary = "Portable export smoke test."
            topics = @("release")
            actions = @("verify export")
            segments = @(
                [ordered]@{
                    start = "00:00:00"
                    end = "00:00:01"
                    speaker = "speaker01"
                    text = "portable export smoke"
                }
            )
        } | ConvertTo-Json -Depth 6

        $exportFailures = @()
        foreach ($kind in @("txt", "md", "docx", "hwpx")) {
            $smokeFile = Join-Path ([System.IO.Path]::GetTempPath()) "$smokeJobId-$kind.tmp"
            try {
                Invoke-WebRequest -Uri "$baseUrl/api/export-record/$kind" -Method Post -ContentType "application/json; charset=utf-8" -Body $smokeRecord -OutFile $smokeFile -TimeoutSec 15
                if (-not (Test-Path -LiteralPath $smokeFile) -or (Get-Item -LiteralPath $smokeFile).Length -le 0) {
                    $exportFailures += "$kind empty response"
                }
                elseif ($kind -eq "docx") {
                    $missingEntries = @(Get-ZipMissingEntries $smokeFile @("[Content_Types].xml", "_rels/.rels", "word/document.xml"))
                    if ($missingEntries.Count -gt 0) {
                        $exportFailures += "$kind missing zip entries: $($missingEntries -join ', ')"
                    }
                }
                elseif ($kind -eq "hwpx") {
                    $missingEntries = @(Get-ZipMissingEntries $smokeFile @("mimetype", "META-INF/container.xml", "version.xml", "Contents/content.hpf", "Contents/section0.xml"))
                    if ($missingEntries.Count -gt 0) {
                        $exportFailures += "$kind missing zip entries: $($missingEntries -join ', ')"
                    }
                }
            }
            catch {
                $exportFailures += "$kind $($_.Exception.Message)"
            }
            finally {
                Remove-Item -LiteralPath $smokeFile -Force -ErrorAction SilentlyContinue
            }
        }
        Add-Result "export smoke" ($exportFailures.Count -eq 0) ($exportFailures -join "; ")

        try {
            Invoke-RestMethod -Uri "$baseUrl/api/outputs/$smokeJobId" -Method Delete -TimeoutSec 5 | Out-Null
        }
        catch {
            Add-Result "export smoke cleanup" $false $_.Exception.Message
        }
    }
}
catch {
    Add-Result "runtime smoke test" $false "$($_.Exception.Message) $($_.ScriptStackTrace)"
}
finally {
    if ($backendProcess -and -not $backendProcess.HasExited) {
        Stop-Process -Id $backendProcess.Id -Force -ErrorAction SilentlyContinue
    }
    try {
        $removedRuntimeArtifacts = @(Remove-PortableRuntimeArtifacts $portablePath)
        Add-Result "runtime artifact cleanup" $true $(if ($removedRuntimeArtifacts.Count -gt 0) { $removedRuntimeArtifacts -join ", " } else { "none" })
    }
    catch {
        Add-Result "runtime artifact cleanup" $false $_.Exception.Message
    }
}

$Results | Format-Table -AutoSize

if ($Failed) {
    throw "Portable verification failed."
}

Write-Host "Portable verification passed." -ForegroundColor Green
