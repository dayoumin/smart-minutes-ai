param(
    [string]$DeployDir = "releases\lmo_audio",
    [string]$Configuration = "release",
    [string]$Python = "backend\.venv-desktop\Scripts\python.exe",
    [switch]$SkipSidecarBuild,
    [switch]$SkipTauriBuild,
    [switch]$ClearWebViewCache,
    [switch]$AllowDirty,
    [switch]$AllowMissingEmbeddedOllama,
    [string]$AnalysisSmokeInput = "",
    [string]$AnalysisSmokeLanguage = ""
)

$ErrorActionPreference = "Stop"
$script:FileHashCommandResolved = $false
$script:FileHashCommand = $null
. (Join-Path $PSScriptRoot 'portable_data_safety.ps1')

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$TauriDir = Join-Path $RepoRoot "desktop-app\src-tauri"
$ReleaseDir = Join-Path $TauriDir "target\$Configuration"
$PortableFolderName = "lmo_audio"
$PortableAppExeName = "lmo_audio.exe"
$TargetPortableDir = Join-Path $ReleaseDir "portable\$PortableFolderName"
$ModelLayoutFile = Join-Path $PSScriptRoot "portable_model_layout.json"
$ModelLayout = Get-Content -LiteralPath $ModelLayoutFile -Raw | ConvertFrom-Json
$PortableVersion = (Get-Content -LiteralPath (Join-Path $RepoRoot "desktop-app\portable-release.json") -Raw | ConvertFrom-Json).version
$TauriVersion = (Get-Content -LiteralPath (Join-Path $TauriDir "tauri.conf.json") -Raw | ConvertFrom-Json).version
if ($PortableVersion -isnot [string] -or $PortableVersion -cnotmatch '\A(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\z' -or
    $PortableVersion -cne $TauriVersion) {
    throw "The portable product version must be X.Y.Z and match the Tauri version."
}

function Resolve-InRepoPath([string]$Path) {
    if ([System.IO.Path]::IsPathRooted($Path)) {
        if (Test-Path -LiteralPath $Path) {
            return (Resolve-Path -LiteralPath $Path).Path
        }
        return [System.IO.Path]::GetFullPath($Path)
    }
    return (Join-Path $RepoRoot $Path)
}

function Normalize-FullPath([string]$Path) {
    return [System.IO.Path]::GetFullPath($Path).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
}

function Test-IsPathWithin([string]$Path, [string]$Root) {
    $fullPath = Normalize-FullPath $Path
    $rootPath = Normalize-FullPath $Root
    return $fullPath.Equals($rootPath, [System.StringComparison]::OrdinalIgnoreCase) -or
        $fullPath.StartsWith($rootPath + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)
}

function Resolve-PythonCommand([string]$PythonCommand) {
    if ($PythonCommand -match '[\\/]') {
        $resolvedPython = Resolve-InRepoPath $PythonCommand
        if (-not (Test-Path -LiteralPath $resolvedPython)) {
            throw "Python runtime not found: $resolvedPython"
        }
        return $resolvedPython
    }

    return $PythonCommand
}

function Get-VenvBasePython([string]$PythonCommand) {
    if (-not ($PythonCommand -like "*\Scripts\python.exe")) {
        return $null
    }

    $venvDir = Split-Path -Parent (Split-Path -Parent $PythonCommand)
    $cfgPath = Join-Path $venvDir "pyvenv.cfg"
    if (-not (Test-Path -LiteralPath $cfgPath)) {
        return $null
    }

    foreach ($line in Get-Content -LiteralPath $cfgPath) {
        if ($line -match '^\s*executable\s*=\s*(.+?)\s*$') {
            return $matches[1].Trim()
        }
        if ($line -match '^\s*home\s*=\s*(.+?)\s*$') {
            return (Join-Path $matches[1].Trim() "python.exe")
        }
    }

    return $null
}

function Assert-PythonRuntime([string]$PythonCommand) {
    $basePython = Get-VenvBasePython $PythonCommand
    if ($basePython -and -not (Test-Path -LiteralPath $basePython)) {
        throw "Python venv is broken because its base runtime is missing: $basePython`nRecreate the build env first: scripts\ensure_backend_build_env.ps1 -Python <python.exe> -RecreateBroken"
    }

    $probeOutput = $null
    try {
        $probeOutput = & $PythonCommand -c "import sys; print(sys.executable)"
    }
    catch {
        throw "Python runtime is not usable: $PythonCommand. $($_.Exception.Message)`nIf this is a repo venv, recreate it first: scripts\ensure_backend_build_env.ps1 -Python <python.exe> -RecreateBroken"
    }

    if ($LASTEXITCODE -ne 0) {
        throw "Python runtime probe failed: $PythonCommand"
    }

    Write-Host "Using Python runtime: $probeOutput"
}

function Assert-PythonBuildRequirements([string]$PythonCommand) {
    $probeScript = @"
import importlib.util
import sys

required = ["PyInstaller", "fastapi", "faster_whisper", "huggingface_hub", "torch"]
missing = [name for name in required if importlib.util.find_spec(name) is None]
if missing:
    print("Missing backend build requirements: " + ", ".join(missing))
    sys.exit(42)
print("Backend build requirements OK")
"@

    $probeOutput = $probeScript | & $PythonCommand -
    if ($LASTEXITCODE -ne 0) {
        throw "$probeOutput`nBackend build Python is incomplete. Run scripts\ensure_backend_build_env.ps1 -Python <python.exe> -RecreateBroken and let requirements installation finish."
    }

    Write-Host $probeOutput
}

function Assert-SafeDeployPath([string]$Path) {
    $resolvedPath = if (Test-Path -LiteralPath $Path) {
        Normalize-FullPath (Resolve-Path -LiteralPath $Path).Path
    }
    else {
        Normalize-FullPath $Path
    }
    $repoRootPath = (Resolve-Path -LiteralPath $RepoRoot).Path
    $expectedDeployPath = Normalize-FullPath (Join-Path (Join-Path $repoRootPath "releases") $PortableFolderName)

    if (-not $resolvedPath.Equals($expectedDeployPath, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Unsafe DeployDir. Portable releases must deploy to $expectedDeployPath, got $resolvedPath"
    }

    foreach ($unsafePath in @($repoRootPath, (Split-Path -Parent $repoRootPath), (Join-Path $repoRootPath "desktop-app"))) {
        $unsafeFullPath = [System.IO.Path]::GetFullPath($unsafePath)
        if ($resolvedPath.Equals($unsafeFullPath, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Unsafe DeployDir points to a project or parent directory: $resolvedPath"
        }
    }

    foreach ($child in @("backend", "binaries", "models")) {
        $childPath = Join-Path $resolvedPath $child
        $childFullPath = [System.IO.Path]::GetFullPath($childPath)
        if (-not $childFullPath.StartsWith($resolvedPath, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Unsafe DeployDir child path escaped deployment root: $childFullPath"
        }
    }

    return $resolvedPath
}

function Stop-AppProcesses([string]$PortableRoot) {
    $portableFullPath = if (Test-Path -LiteralPath $PortableRoot) {
        (Resolve-Path -LiteralPath $PortableRoot).Path
    }
    else {
        $PortableRoot
    }

    try {
        Get-CimInstance Win32_Process -ErrorAction Stop |
            Where-Object {
                $_.ExecutablePath -and (Test-IsPathWithin $_.ExecutablePath $portableFullPath)
            } |
            ForEach-Object {
                Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
            }
        return
    }
    catch {
        Write-Warning "Could not inspect Win32_Process command lines. Falling back to executable-path process cleanup only. $($_.Exception.Message)"
    }

    Get-Process -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Path -and (Test-IsPathWithin $_.Path $portableFullPath)
        } |
        Stop-Process -Force -ErrorAction SilentlyContinue
}

function Clear-WebViewRenderCache {
    $defaultDir = Join-Path $env:LOCALAPPDATA "com.nifs.smart-minutes-ai\EBWebView\Default"
    if (-not (Test-Path -LiteralPath $defaultDir)) {
        return
    }

    $resolvedDefault = Resolve-Path -LiteralPath $defaultDir
    $cacheDirs = @("Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "Session Storage")
    foreach ($name in $cacheDirs) {
        $path = Join-Path $resolvedDefault $name
        if (-not (Test-Path -LiteralPath $path)) {
            continue
        }
        $resolved = Resolve-Path -LiteralPath $path
        if (-not $resolved.Path.StartsWith($resolvedDefault.Path, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing to clear unsafe WebView cache path: $($resolved.Path)"
        }
        Remove-Item -LiteralPath $resolved.Path -Recurse -Force -ErrorAction SilentlyContinue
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

function Get-GitValue([string]$Command) {
    try {
        $args = @("-c", "core.excludesFile=", "-C", $RepoRoot.Path) + ($Command -split " ")
        $output = & git @args 2>$null
        if ($LASTEXITCODE -ne 0) {
            throw "git $Command failed with exit code $LASTEXITCODE"
        }
        return $output
    }
    catch {
        throw "Unable to read git metadata for release manifest. $($_.Exception.Message)"
    }
}

function Get-FrontendAssets {
    $assetsDir = Join-Path $RepoRoot "desktop-app\dist\assets"
    if (-not (Test-Path -LiteralPath $assetsDir)) {
        return @()
    }

    return @(Get-ChildItem -LiteralPath $assetsDir -File |
        Sort-Object Name |
        ForEach-Object {
            [ordered]@{
                name = $_.Name
                sha256 = Get-FileHashValue $_.FullName
                bytes = $_.Length
            }
        })
}

function Get-PortablePayloadFiles([string]$PortableDir) {
    $portableRoot = Normalize-FullPath $PortableDir
    $files = @()
    $rootPayloadNames = @($PortableAppExeName, (Get-PortableGuideFileName $PortableDir))

    foreach ($name in $rootPayloadNames) {
        $path = Join-Path $PortableDir $name
        if (Test-Path -LiteralPath $path) {
            $files += [ordered]@{
                path = $name
                sha256 = Get-FileHashValue $path
                bytes = (Get-Item -LiteralPath $path).Length
            }
        }
    }

    foreach ($folder in @("binaries", "backend", "runtime")) {
        $root = Join-Path $PortableDir $folder
        if (-not (Test-Path -LiteralPath $root)) {
            continue
        }
        Get-ChildItem -LiteralPath $root -File -Recurse -Force |
            Sort-Object FullName |
            ForEach-Object {
                $fullPath = Normalize-FullPath $_.FullName
                $relativePath = $fullPath.Substring($portableRoot.Length).TrimStart("\", "/")
                $relativeParts = $relativePath -split '[\\/]'
                if ($relativeParts -contains "__pycache__") {
                    return
                }
                if ($_.Name -like "*.pyc") {
                    return
                }
                $isBackendRuntimeFile = $relativeParts.Length -ge 2 -and
                    $relativeParts[0].Equals("backend", [System.StringComparison]::OrdinalIgnoreCase) -and
                    (($relativeParts[1] -in @("outputs", "temp", "logs", "database")) -or
                        ($_.Name -like "*.db*" -or $_.Name -like "*.sqlite*"))
                if ($isBackendRuntimeFile) {
                    return
                }
                if ($relativePath.Equals("backend\config.json", [System.StringComparison]::OrdinalIgnoreCase)) {
                    return
                }
                $files += [ordered]@{
                    path = $relativePath
                    sha256 = Get-FileHashValue $_.FullName
                    bytes = $_.Length
                }
            }
    }

    return @($files)
}

function Write-ReleaseManifest([string]$PortableDir, [datetimeoffset]$BuildTime = [datetimeoffset]::UtcNow) {
    $appExe = Join-Path $PortableDir $PortableAppExeName
    $sidecarExe = Join-Path $PortableDir "binaries\meeting-backend-x86_64-pc-windows-msvc.exe"
    $backendMain = Join-Path $PortableDir "backend\main.py"
    $configJson = Join-Path $PortableDir "backend\config.json"
    $guideName = Get-PortableGuideFileName $PortableDir
    $startHere = Join-Path $PortableDir $guideName
    $modelMarkers = @(
        foreach ($model in (@($ModelLayout.models) + @($ModelLayout.fullBuildModels))) {
            foreach ($marker in @($model.requiredMarkers)) {
                (Join-Path (Join-Path ([string]$ModelLayout.canonical) ([string]$model.portableDir)) ([string]$marker)).Replace("/", "\")
            }
        }
    )
    $commit = Get-GitValue "rev-parse HEAD"
    $branch = Get-GitValue "branch --show-current"
    $status = Get-GitValue "status --short --untracked-files=all"

    $manifest = [ordered]@{
        app = "lmo_audio"
        generatedAt = $BuildTime.ToString("o")
        repoRoot = $RepoRoot.Path
        commit = $commit
        branch = $branch
        dirty = [bool]($status -join "")
        portableDir = (Resolve-Path -LiteralPath $PortableDir).Path
        files = [ordered]@{
            appExe = [ordered]@{
                path = $PortableAppExeName
                sha256 = Get-FileHashValue $appExe
            }
            sidecarExe = [ordered]@{
                path = "binaries\meeting-backend-x86_64-pc-windows-msvc.exe"
                sha256 = Get-FileHashValue $sidecarExe
            }
            backendMain = [ordered]@{
                path = "backend\main.py"
                sha256 = Get-FileHashValue $backendMain
            }
            backendConfig = [ordered]@{
                path = "backend\config.json"
                sha256 = Get-FileHashValue $configJson
            }
            startHere = [ordered]@{
                path = $guideName
                sha256 = Get-FileHashValue $startHere
            }
        }
        portablePayloadFiles = Get-PortablePayloadFiles $PortableDir
        frontendAssets = Get-FrontendAssets
        modelLayout = $ModelLayout
        modelMarkers = @($modelMarkers | ForEach-Object {
            $path = Join-Path $PortableDir $_
            $exists = Test-Path -LiteralPath $path
            [ordered]@{
                path = $_
                exists = $exists
                bytes = if ($exists) { (Get-Item -LiteralPath $path).Length } else { $null }
            }
        })
    }

    if (-not $SkipTauriBuild) {
        $manifest.version = $PortableVersion
    }
    $manifestPath = Join-Path $PortableDir "release-manifest.json"
    $manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
    return $manifestPath
}

function Sync-PortableToDeploy([string]$SourceDir, [string]$DestinationDir) {
    Assert-PortableDataLayout $SourceDir
    Assert-PortableDataLayout $DestinationDir
    New-Item -ItemType Directory -Force -Path $DestinationDir | Out-Null
    # Only packaged code is mirrored. The deploy folder can already be in use
    # as a desktop installation, so its records and downloaded resources stay.
    # Read the installed list before the new manifest replaces it.
    $previousManifest = Join-Path $DestinationDir "release-manifest.json"
    $hadPreviousManifest = Test-Path -LiteralPath $previousManifest
    $previousPackageEntries = Get-PortablePackageEntries $previousManifest
    Assert-PortableGuideDestination $DestinationDir $SourceDir $previousPackageEntries

    Copy-Item -Force (Join-Path $SourceDir $PortableAppExeName) (Join-Path $DestinationDir $PortableAppExeName)
    $guideName = Get-PortableGuideFileName $SourceDir
    Copy-Item -LiteralPath (Join-Path $SourceDir $guideName) -Destination (Join-Path $DestinationDir $guideName) -Force

    robocopy (Join-Path $SourceDir "binaries") (Join-Path $DestinationDir "binaries") /MIR /R:2 /W:2 /NFL /NDL /NP | Out-Host
    if ($LASTEXITCODE -gt 7) {
        throw "robocopy failed while syncing binaries with exit code $LASTEXITCODE"
    }

    $sourceOllama = Join-Path $SourceDir "runtime\ollama"
    robocopy (Join-Path $SourceDir "runtime") (Join-Path $DestinationDir "runtime") /E /R:2 /W:2 /XD .git .cache $sourceOllama /XF *.lock /NFL /NDL /NP | Out-Host
    if ($LASTEXITCODE -gt 7) {
        throw "robocopy failed while syncing runtime with exit code $LASTEXITCODE"
    }

    # A packaged Ollama replaces the runtime as a unit: libraries left from another
    # version can break it. Without one, keep the runtime the user downloaded.
    if (Test-Path -LiteralPath $sourceOllama) {
        $ollamaMode = if (Test-Path -LiteralPath (Join-Path $sourceOllama "ollama.exe")) { "/MIR" } else { "/E" }
        robocopy $sourceOllama (Join-Path $DestinationDir "runtime\ollama") $ollamaMode /R:2 /W:2 /XD .git .cache /XF *.lock /NFL /NDL /NP | Out-Host
        if ($LASTEXITCODE -gt 7) {
            throw "robocopy failed while syncing Ollama runtime with exit code $LASTEXITCODE"
        }
    }

    # backend also holds files users put there, such as copied result folders or
    # alias model folders. Remove only files the installed build listed and the
    # new one no longer ships, then copy without purging.
    if ($null -ne $previousPackageEntries) {
        Remove-StalePortablePackageFiles $DestinationDir $SourceDir $previousPackageEntries "backend"
        Remove-SupersededPortableGuide $DestinationDir $SourceDir $previousPackageEntries
    }
    elseif ($hadPreviousManifest) {
        Write-Warning "The deploy folder's previous manifest has no package file list from a build, so backend files the new build no longer ships were left in place."
    }
    robocopy (Join-Path $SourceDir "backend") (Join-Path $DestinationDir "backend") /E /XD outputs temp logs __pycache__ database /XF config.json *.pyc *.db* *.sqlite* /NFL /NDL /NP | Out-Host
    if ($LASTEXITCODE -gt 7) {
        throw "robocopy failed while syncing backend with exit code $LASTEXITCODE"
    }
    $destinationConfig = Join-Path $DestinationDir "backend\config.json"
    if (-not (Test-Path -LiteralPath $destinationConfig)) {
        Copy-Item -LiteralPath (Join-Path $SourceDir "backend\config.json") -Destination $destinationConfig
    }

    $destinationModels = Join-Path $DestinationDir "models"
    New-Item -ItemType Directory -Force -Path $destinationModels | Out-Null
    $excludedModelDirectories = @('.git', '.cache')
    foreach ($model in $ModelLayout.fullBuildModels) {
        if (Test-Path -LiteralPath (Join-Path $destinationModels $model.portableDir)) {
            $excludedModelDirectories += [string]$model.portableDir
        }
    }
    robocopy (Join-Path $SourceDir "models") $destinationModels /E /XD @excludedModelDirectories /XF *.lock /NFL /NDL /NP | Out-Host
    if ($LASTEXITCODE -gt 7) {
        throw "robocopy failed while syncing models with exit code $LASTEXITCODE"
    }
    # Last, so an interrupted sync still finds the installed list on the next run.
    Copy-Item -Force (Join-Path $SourceDir "release-manifest.json") (Join-Path $DestinationDir "release-manifest.json")
}

$DeployPath = Assert-SafeDeployPath (Resolve-InRepoPath $DeployDir)
Assert-PortableDataLayout $DeployPath
$PythonCommand = Resolve-PythonCommand $Python

if (-not $SkipSidecarBuild) {
    $PythonCommand = & (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1') $PythonCommand
    Assert-PythonRuntime $PythonCommand
    Assert-PythonBuildRequirements $PythonCommand
}

$legacyRootPortable = Join-Path $RepoRoot $PortableFolderName
if (Test-Path -LiteralPath $legacyRootPortable) {
    Write-Warning "Legacy root portable folder exists and is no longer the release target: $legacyRootPortable. Use $DeployPath instead."
}

Stop-AppProcesses $DeployPath
# An interrupted smoke can leave its sidecar running from the intermediate
# build folder, which would lock the files packaging is about to replace.
Stop-AppProcesses $TargetPortableDir
if ($ClearWebViewCache) {
    Clear-WebViewRenderCache
}

if (-not $SkipSidecarBuild) {
    & (Join-Path $PSScriptRoot "package_backend_sidecar.ps1") -Python $PythonCommand
}

& (Join-Path $PSScriptRoot "prepare_tauri_resources.ps1") -IncludeModels:$false

if (-not $SkipTauriBuild) {
    & corepack pnpm --dir (Join-Path $RepoRoot "desktop-app") run desktop:build:exe
    if ($LASTEXITCODE -ne 0) {
        throw "Portable desktop executable build failed (exit $LASTEXITCODE)."
    }
}

$buildTime = [datetimeoffset]::UtcNow
& (Join-Path $PSScriptRoot "package_desktop_portable.ps1") -Configuration $Configuration -AllowMissingEmbeddedOllama:$AllowMissingEmbeddedOllama -BuildTime $buildTime

$targetManifest = Write-ReleaseManifest $TargetPortableDir $buildTime
Write-Host "Wrote target manifest: $targetManifest"

# Run the owned smoke against the clean build before syncing files into an
# existing installation. The deployed installation receives read-only integrity checks.
& (Join-Path $PSScriptRoot "verify_portable.ps1") -PortableDir $TargetPortableDir -AllowDirty:$AllowDirty -AllowMissingEmbeddedOllama:$AllowMissingEmbeddedOllama `
    -AnalysisSmokeInput $AnalysisSmokeInput -AnalysisSmokeLanguage $AnalysisSmokeLanguage

Sync-PortableToDeploy $TargetPortableDir $DeployPath
# Sync copies the verified build manifest. Keep that trusted reference: hashing
# the destination again would bless files robocopy skipped (same size/time).
# ExistingInstallation permits user config changes without relaxing code hashes.
& (Join-Path $PSScriptRoot "verify_portable.ps1") -PortableDir $DeployPath -ExistingInstallation -AllowDirty:$AllowDirty -AllowMissingEmbeddedOllama:$AllowMissingEmbeddedOllama

Write-Host "Portable release is ready:" -ForegroundColor Green
Write-Host $DeployPath
