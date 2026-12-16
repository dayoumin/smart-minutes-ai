param(
    [Parameter(Mandatory = $true)]
    [string]$TargetDir,
    [string]$PackageDir = "",
    [switch]$SkipVerify
)

$ErrorActionPreference = "Stop"
$script:FileHashCommandResolved = $false
$script:FileHashCommand = $null

# -File evaluates parameter defaults before PSScriptRoot is available.
if ([string]::IsNullOrWhiteSpace($PackageDir)) {
    $PackageDir = $PSScriptRoot
}

$dataSafetyScript = Join-Path $PSScriptRoot "portable_data_safety.ps1"
if (-not (Test-Path -LiteralPath $dataSafetyScript)) {
    throw "Update package is incomplete: portable_data_safety.ps1 must sit next to update_lmo_audio.ps1."
}
. $dataSafetyScript

function Normalize-FullPath([string]$Path) {
    return [System.IO.Path]::GetFullPath($Path).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
}

function Resolve-ExistingPath([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Path not found: $Path"
    }
    return Normalize-FullPath (Resolve-Path -LiteralPath $Path).Path
}

function Test-IsPathWithin([string]$Path, [string]$Root) {
    $fullPath = Normalize-FullPath $Path
    $rootPath = Normalize-FullPath $Root
    return $fullPath.Equals($rootPath, [System.StringComparison]::OrdinalIgnoreCase) -or
        $fullPath.StartsWith($rootPath + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-RelativePath([string]$Root, [string]$Path) {
    $rootPath = Normalize-FullPath $Root
    $fullPath = Normalize-FullPath $Path
    if (-not (Test-IsPathWithin $fullPath $rootPath)) {
        throw "Path escaped root. Root=$rootPath Path=$fullPath"
    }
    return $fullPath.Substring($rootPath.Length).TrimStart("\", "/")
}

function Assert-SafeTargetPath([string]$Path) {
    $resolvedPath = Resolve-ExistingPath $Path
    if (-not (Split-Path -Leaf $resolvedPath).Equals("lmo_audio", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "TargetDir must point to the existing lmo_audio folder itself: $resolvedPath"
    }
    foreach ($child in @("backend", "binaries", "models")) {
        $childPath = Normalize-FullPath (Join-Path $resolvedPath $child)
        if (-not $childPath.StartsWith($resolvedPath + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "TargetDir child path escaped portable root: $childPath"
        }
    }
    return $resolvedPath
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

function Assert-RequiredModels([string]$TargetRoot, $Manifest) {
    $modelsDir = Join-Path $TargetRoot "models"
    if (-not (Test-Path -LiteralPath $modelsDir)) {
        throw "Existing models folder is missing: $modelsDir"
    }

    $missing = @(Get-UpdateModelProblems $TargetRoot $Manifest)
    if ($missing.Count) { throw "Required model marker missing: $($missing -join '; ')" }
}

function Assert-UpdatePackageIntegrity([string]$PackageRoot, [string]$PayloadRoot, $Manifest) {
    if ([string]$Manifest.packageFormat -ne "lmo-audio-manual-update-v1") {
        throw "Unsupported update package format: $($Manifest.packageFormat)"
    }
    if (Test-Path -LiteralPath (Join-Path $PayloadRoot "models")) {
        throw "Refusing to apply update package because it contains payload\models."
    }
    if (Test-Path -LiteralPath (Join-Path $PayloadRoot "backend\config.json")) {
        throw "Refusing to apply update package because it contains backend\config.json."
    }

    $releaseManifestPath = Join-Path $PackageRoot ([string]$Manifest.source.releaseManifest)
    if (-not (Test-IsPathWithin $releaseManifestPath $PackageRoot) -or -not (Test-Path -LiteralPath $releaseManifestPath)) {
        throw "Package release manifest missing or outside package root: $releaseManifestPath"
    }
    if ($Manifest.source.releaseManifestSha256) {
        $actualReleaseManifestHash = Get-FileHashValue $releaseManifestPath
        if ($actualReleaseManifestHash -ne [string]$Manifest.source.releaseManifestSha256) {
            throw "Package release manifest hash mismatch."
        }
    }
    if ($null -ne $Manifest.source.releaseManifestBytes) {
        $actualReleaseManifestBytes = (Get-Item -LiteralPath $releaseManifestPath).Length
        if ([int64]$actualReleaseManifestBytes -ne [int64]$Manifest.source.releaseManifestBytes) {
            throw "Package release manifest size mismatch."
        }
    }

    $listedPayloadFiles = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in @($Manifest.payloadFiles)) {
        $relativePath = [string]$entry.path
        if (-not $relativePath.StartsWith("payload\", [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Manifest payload entry is outside payload: $relativePath"
        }
        $payloadFile = Join-Path $PackageRoot $relativePath
        if (-not (Test-IsPathWithin $payloadFile $PayloadRoot)) {
            throw "Manifest payload entry escaped payload root: $relativePath"
        }
        if (Test-PortableUserDataPath $relativePath.Substring("payload\".Length)) {
            throw "Refusing to apply update package because it would overwrite user data: $relativePath"
        }
        if (-not (Test-Path -LiteralPath $payloadFile)) {
            throw "Manifest payload file missing: $relativePath"
        }
        if ($null -ne $entry.bytes) {
            $actualBytes = (Get-Item -LiteralPath $payloadFile).Length
            if ([int64]$actualBytes -ne [int64]$entry.bytes) {
                throw "Manifest payload file size mismatch: $relativePath"
            }
        }
        $actualHash = Get-FileHashValue $payloadFile
        if ($actualHash -ne [string]$entry.sha256) {
            throw "Manifest payload file hash mismatch: $relativePath"
        }
        [void]$listedPayloadFiles.Add($relativePath)
    }

    Get-ChildItem -LiteralPath $PayloadRoot -File -Recurse -Force | ForEach-Object {
        $relativePath = "payload\" + (Get-RelativePath $PayloadRoot $_.FullName)
        if ($relativePath.Equals("payload\release-manifest.json", [System.StringComparison]::OrdinalIgnoreCase)) {
            return
        }
        if (-not $listedPayloadFiles.Contains($relativePath)) {
            throw "Payload file is not listed in update-manifest.json: $relativePath"
        }
    }
}

function Stop-TargetProcesses([string]$TargetRoot) {
    try {
        Get-CimInstance Win32_Process -ErrorAction Stop |
            Where-Object {
                $_.ExecutablePath -and (Test-IsPathWithin $_.ExecutablePath $TargetRoot)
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
            $_.Path -and (Test-IsPathWithin $_.Path $TargetRoot)
        } |
        Stop-Process -Force -ErrorAction SilentlyContinue
}

# binaries holds only package files, so it mirrors the payload exactly.
function Sync-PackageOwnedTree([string]$Source, [string]$Destination) {
    if (-not (Test-Path -LiteralPath $Source)) {
        throw "Payload folder missing: $Source"
    }

    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    $sourceRoot = Normalize-FullPath $Source
    $destinationRoot = Normalize-FullPath $Destination

    $sourceFiles = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $sourceDirs = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    [void]$sourceDirs.Add("")

    Get-ChildItem -LiteralPath $Source -Directory -Recurse -Force | ForEach-Object {
        [void]$sourceDirs.Add((Get-RelativePath $sourceRoot $_.FullName))
    }
    Get-ChildItem -LiteralPath $Source -File -Recurse -Force | ForEach-Object {
        [void]$sourceFiles.Add((Get-RelativePath $sourceRoot $_.FullName))
    }

    Get-ChildItem -LiteralPath $Destination -File -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
        if (-not $sourceFiles.Contains((Get-RelativePath $destinationRoot $_.FullName))) {
            Remove-Item -LiteralPath $_.FullName -Force
        }
    }

    Get-ChildItem -LiteralPath $Destination -Directory -Recurse -Force -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending |
        ForEach-Object {
            if (-not $sourceDirs.Contains((Get-RelativePath $destinationRoot $_.FullName))) {
                Remove-Item -LiteralPath $_.FullName -Recurse -Force
            }
        }

    Copy-PayloadFiles $Source $Destination
}

function Copy-PayloadFiles([string]$Source, [string]$Destination) {
    if (-not (Test-Path -LiteralPath $Source)) {
        throw "Payload folder missing: $Source"
    }

    $sourceRoot = Normalize-FullPath $Source
    Get-ChildItem -LiteralPath $Source -File -Recurse -Force | ForEach-Object {
        $targetFile = Join-Path $Destination (Get-RelativePath $sourceRoot $_.FullName)
        New-Item -ItemType Directory -Path (Split-Path -Parent $targetFile) -Force | Out-Null
        Copy-Item -LiteralPath $_.FullName -Destination $targetFile -Force
    }
}

function Update-TargetReleaseManifest([string]$TargetRoot, $UpdateManifest, $PreviousEntries) {
    $manifestPath = Join-Path $TargetRoot "release-manifest.json"
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        return
    }

    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $PreviousEntries -and $manifest.PSObject.Properties.Name -contains "portablePayloadFiles") {
        # The update does not ship runtime, so the installed runtime entries stay
        # the true description of those files.
        $newCode = @($manifest.portablePayloadFiles | Where-Object {
            -not ([string]$_.path -replace '/', '\').StartsWith("runtime\", [System.StringComparison]::OrdinalIgnoreCase) })
        $installedRuntime = @($PreviousEntries | Where-Object {
            ([string]$_.path -replace '/', '\').StartsWith("runtime\", [System.StringComparison]::OrdinalIgnoreCase) })
        $manifest.portablePayloadFiles = @($newCode + $installedRuntime)
    }
    $configPath = Join-Path $TargetRoot "backend\config.json"
    if (Test-Path -LiteralPath $configPath) {
        $configHash = Get-FileHashValue $configPath
        if ($manifest.files -and ($manifest.files.PSObject.Properties.Name -contains "backendConfig")) {
            $manifest.files.backendConfig.sha256 = $configHash
            $manifest.files.backendConfig.path = "backend\config.json"
        }
    }

    $manifest | Add-Member -NotePropertyName update -NotePropertyValue ([ordered]@{
        appliedAt = (Get-Date).ToUniversalTime().ToString("o")
        packageFormat = [string]$UpdateManifest.packageFormat
        packageCommit = [string]$UpdateManifest.source.commit
        preservedTargetPaths = @($UpdateManifest.preservedTargetPaths)
    }) -Force

    $modelMarkers = @()
    $installed = @(Get-InstalledModelChecks (Join-Path $TargetRoot 'models') $UpdateManifest.requiredModels $UpdateManifest.speechAlternatives)
    foreach ($model in $installed + @($UpdateManifest.optionalModels | Where-Object { $_ })) {
        foreach ($marker in @($model.requiredMarkers)) {
            $relativePath = "models\$($model.portableDir)\$marker".Replace("/", "\")
            $markerPath = Join-Path $TargetRoot $relativePath
            $exists = Test-Path -LiteralPath $markerPath
            if (-not $exists -and $model.role -eq "diarization") { continue }
            $entry = [ordered]@{
                path = $relativePath
                exists = $exists
            }
            if ($entry.exists) {
                $entry.bytes = (Get-Item -LiteralPath $markerPath).Length
            }
            $modelMarkers += $entry
        }
    }
    if ($manifest.PSObject.Properties.Name -contains "modelMarkers") {
        $manifest.modelMarkers = @($modelMarkers)
    }
    else {
        $manifest | Add-Member -NotePropertyName modelMarkers -NotePropertyValue @($modelMarkers)
    }

    $manifest | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
}

$packagePath = Resolve-ExistingPath $PackageDir
$targetPath = Assert-SafeTargetPath $TargetDir
# The December trial used its own WebView profile. Replacing its executable
# would hide its meetings. The published binary also identifies a lost manifest.
$installedManifestPath = Join-Path $targetPath "release-manifest.json"
$installedRelease = $null
if (Test-Path -LiteralPath $installedManifestPath -PathType Leaf) {
    $installedJson = Get-Content -LiteralPath $installedManifestPath -Raw -Encoding UTF8
    if ($installedJson) {
        try { $installedRelease = $installedJson | ConvertFrom-Json -ErrorAction Stop }
        catch { $installedRelease = $null } # The EXE hash still identifies a trial without valid metadata.
    }
}
if ($installedRelease.commit -eq "3c1bac95cc7c21ea2eaaa6de9f3ff4eb199d4c43" -or
    $installedRelease.branch -eq "codex/trial1213" -or
    (Get-FileHashValue (Join-Path $targetPath "lmo_audio.exe")) -eq "6DFE327967D7E9C494E537567A0EC230360DC26FE6D573923C0F1351BDFB202C") {
    throw "[TRIAL_PROFILE] 체험판은 일반판과 회의록 저장 위치가 다릅니다. 체험판에서 회의록을 백업한 뒤 일반판 신규 설치 ZIP을 다른 폴더에 풀고 백업을 가져오세요. 백업에 음성은 포함되지 않으므로 체험판 폴더와 원본 음성을 보관하세요."
}
$payloadPath = Join-Path $packagePath "payload"
$updateManifestPath = Join-Path $packagePath "update-manifest.json"

if (-not (Test-Path -LiteralPath $payloadPath)) {
    throw "Update payload missing: $payloadPath"
}
if (-not (Test-Path -LiteralPath $updateManifestPath)) {
    throw "Update manifest missing: $updateManifestPath"
}

$updateManifest = Get-Content -LiteralPath $updateManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-UpdatePackageIntegrity $packagePath $payloadPath $updateManifest
if (-not (Test-Path -LiteralPath (Join-Path $targetPath "backend\config.json"))) {
    throw "Existing backend config is missing. This update package is for an existing portable install, not a fresh install."
}

Assert-RequiredModels $targetPath $updateManifest
Assert-PortableDataLayout $targetPath
# Backend cleanup needs the installed manifest to identify files from the previous package.
$previousPackageEntries = Get-PortablePackageEntries (Join-Path $targetPath "release-manifest.json")
Assert-PortableGuideDestination $targetPath $payloadPath $previousPackageEntries
Stop-TargetProcesses $targetPath
Start-Sleep -Seconds 1

Copy-Item -LiteralPath (Join-Path $payloadPath "lmo_audio.exe") -Destination (Join-Path $targetPath "lmo_audio.exe") -Force
$guideName = Get-PortableGuideFileName $payloadPath
if (Test-Path -LiteralPath (Join-Path $payloadPath $guideName)) {
    Copy-Item -LiteralPath (Join-Path $payloadPath $guideName) -Destination (Join-Path $targetPath $guideName) -Force
}
Sync-PackageOwnedTree (Join-Path $payloadPath "binaries") (Join-Path $targetPath "binaries")
# backend also holds settings, records and files users put there. Remove only
# files the installed version listed and left unchanged, then copy the new code.
if ($null -ne $previousPackageEntries) {
    Remove-StalePortablePackageFiles $targetPath $payloadPath $previousPackageEntries "backend"
    Remove-SupersededPortableGuide $targetPath $payloadPath $previousPackageEntries
}
else {
    Write-Warning "The installed release manifest has no package file list from a build, so backend files the new version no longer ships were left in place."
}
Copy-PayloadFiles (Join-Path $payloadPath "backend") (Join-Path $targetPath "backend")
# Last, so a failed run still finds the installed list on the next attempt.
Copy-Item -LiteralPath (Join-Path $payloadPath "release-manifest.json") -Destination (Join-Path $targetPath "release-manifest.json") -Force
Update-TargetReleaseManifest $targetPath $updateManifest $previousPackageEntries

if (-not $SkipVerify) {
    $verifyScript = Join-Path $packagePath "verify_update.ps1"
    if (-not (Test-Path -LiteralPath $verifyScript)) {
        throw "Verify script missing from package: $verifyScript"
    }
    & powershell -NoProfile -ExecutionPolicy Bypass -File $verifyScript -TargetDir $targetPath -PackageDir $packagePath
    if ($LASTEXITCODE -ne 0) {
        throw "Update verification failed."
    }
}

Write-Host "Update applied: $targetPath"
