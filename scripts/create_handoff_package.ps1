param(
    [string]$PortableDir = "releases\lmo_audio",
    [string]$OutputRoot = "releases\handoff",
    [string]$PackageName = "",
    [switch]$AllowDirty,
    [switch]$AllowStale,
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$script:FileHashCommandResolved = $false
$script:FileHashCommand = $null
. (Join-Path $PSScriptRoot 'portable_data_safety.ps1')

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$ModelLayoutFile = Join-Path $PSScriptRoot "portable_model_layout.json"
$PortableAppExeName = "lmo_audio.exe"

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
    if (-not (Split-Path -Leaf $resolvedPath).Equals("lmo_audio", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "PortableDir must point to the lmo_audio folder itself: $resolvedPath"
    }
    foreach ($child in @("backend", "binaries", "models")) {
        $childPath = Normalize-FullPath (Join-Path $resolvedPath $child)
        if (-not $childPath.StartsWith($resolvedPath + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "PortableDir child path escaped portable root: $childPath"
        }
    }
    return $resolvedPath
}

function Assert-SafeOutputPath([string]$Path) {
    $resolvedPath = Normalize-FullPath $Path
    $repoRootPath = Normalize-FullPath $RepoRoot.Path
    $expectedRoot = Normalize-FullPath (Join-Path $repoRootPath "releases\handoff")
    if (-not ($resolvedPath.Equals($expectedRoot, [System.StringComparison]::OrdinalIgnoreCase) -or $resolvedPath.StartsWith($expectedRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase))) {
        throw "OutputRoot must stay under $expectedRoot, got $resolvedPath"
    }
    return $resolvedPath
}

function Assert-SafeChildPath([string]$Root, [string]$Child) {
    $rootPath = Normalize-FullPath $Root
    $childPath = Normalize-FullPath $Child
    if (-not $childPath.StartsWith($rootPath + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Child path escaped root: $childPath"
    }
    if ($childPath.Equals($rootPath, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Child path must not equal root: $childPath"
    }
    return $childPath
}

function Get-FileHashValue([string]$Path) {
    # Cache tool availability only. Every call still reads the file anew.
    if (-not $script:FileHashCommandResolved) {
        $script:FileHashCommand = Get-Command Get-FileHash -ErrorAction SilentlyContinue
        $script:FileHashCommandResolved = $true
    }
    if ($null -ne $script:FileHashCommand) {
        return (& $script:FileHashCommand -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
    }

    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace("-", "").ToLowerInvariant()
    }
    finally {
        $stream.Dispose()
        $sha.Dispose()
    }
}

function Get-GitValue([string[]]$Arguments) {
    $output = & git -c core.excludesFile= @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Unable to read git metadata for handoff package: git $($Arguments -join ' ')"
    }
    return ($output -join "`n").Trim()
}

function Test-RequiredMarkers {
    param(
        [string]$Root,
        [string[]]$Markers,
        [string]$Label
    )

    $missing = @()
    foreach ($marker in $Markers) {
        $path = Join-Path $Root $marker
        if (-not (Test-Path -LiteralPath $path)) {
            $missing += $marker
        }
    }
    if ($missing.Count -gt 0) {
        throw "$Label model is incomplete at $Root. Missing: $($missing -join ', ')"
    }
}

function Get-HandoffPayloadFiles([string]$PortableRoot) {
    $portableRootPath = Normalize-FullPath $PortableRoot
    $files = @()
    foreach ($name in @($PortableAppExeName, $PortableGuideName)) {
        $path = Join-Path $PortableRoot $name
        if (Test-Path -LiteralPath $path) {
            $files += [ordered]@{
                path = $name
                sha256 = Get-FileHashValue $path
                bytes = (Get-Item -LiteralPath $path).Length
            }
        }
    }

    foreach ($folder in @("binaries", "backend", "runtime")) {
        $root = Join-Path $PortableRoot $folder
        if (-not (Test-Path -LiteralPath $root)) {
            continue
        }
        Get-ChildItem -LiteralPath $root -File -Recurse -Force |
            Sort-Object FullName |
            ForEach-Object {
                $fullPath = Normalize-FullPath $_.FullName
                $relativePath = $fullPath.Substring($portableRootPath.Length).TrimStart("\", "/")
                $relativeParts = $relativePath -split '[\\/]'
                if ($relativeParts -contains "__pycache__") {
                    return
                }
                if ($_.Name -like "*.pyc") {
                    return
                }
                if ($relativeParts.Length -ge 2 -and $relativeParts[0].Equals("backend", [System.StringComparison]::OrdinalIgnoreCase) -and (($relativeParts[1] -in @("outputs", "temp", "logs", "database")) -or ($_.Name -like "*.db*" -or $_.Name -like "*.sqlite*"))) {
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

function Get-HandoffPackageEntries([string]$PortableRoot) {
    $entries = Get-PortablePackageEntries (Join-Path $PortableRoot "release-manifest.json")
    if ($null -eq $entries) {
        throw "Release manifest has no package file list. Rebuild the portable release before making a handoff."
    }
    return ,$entries
}

function Write-HandoffOllamaReadme([string]$Path) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
    [System.IO.File]::WriteAllText($Path, (Get-PortableOllamaReadmeText), [System.Text.UTF8Encoding]::new($false))
}

# Copies the files the build listed, each checked against its build hash, so the
# archive carries the verified build rather than whatever else the installation
# holds (records, user copies or alias model folders inside backend).
function Copy-HandoffPackageFiles([string]$PortableRoot, [string]$StagingRoot, $Entries) {
    # Only omit reviewed root copies when the retained library is also in
    # this manifest. Both sources still pass the normal hash checks below.
    $prefix = 'binaries\_internal\'
    $known = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'handoff_dll_copies.json') | ConvertFrom-Json
    $hashes = @{}
    foreach ($entry in $Entries) {
        $hashes[([string]$entry.path -replace '/', '\')] = [string]$entry.sha256
    }
    $omit = @{}
    foreach ($pair in $known.PSObject.Properties) {
        $nested = $prefix + $pair.Name.Replace('/', '\')
        $rootCopy = $prefix + [IO.Path]::GetFileName($nested)
        if ($hashes[$nested] -eq $pair.Value -and $hashes[$rootCopy] -eq $pair.Value) {
            $omit[$rootCopy] = $pair.Value
        }
    }
    Write-Host "Reviewed duplicate DLLs excluded from new installation: $($omit.Count)"
    $ollamaReadme = "runtime\ollama\README.txt"
    $copied = @()
    foreach ($entry in @($Entries)) {
        $relativePath = ([string]$entry.path -replace '/', '\').TrimStart('\')
        # The slim handoff never carries the Ollama runtime; the app downloads it.
        if ($relativePath.StartsWith("runtime\ollama\", [System.StringComparison]::OrdinalIgnoreCase) -and
            -not $relativePath.Equals($ollamaReadme, [System.StringComparison]::OrdinalIgnoreCase)) {
            continue
        }
        if (Test-PortableUserDataPath $relativePath) {
            throw "Release manifest lists user data as package payload: $relativePath"
        }
        $sourceFile = Join-Path $PortableRoot $relativePath
        $targetFile = Join-Path $StagingRoot $relativePath
        if (-not (Test-PortablePathWithin $sourceFile $PortableRoot) -or -not (Test-PortablePathWithin $targetFile $StagingRoot)) {
            throw "Release manifest payload entry escaped the package: $relativePath"
        }
        $sourceHash = if (Test-Path -LiteralPath $sourceFile -PathType Leaf) { Get-FileHashValue $sourceFile } else { $null }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $targetFile) | Out-Null
        if ($relativePath.Equals($ollamaReadme, [System.StringComparison]::OrdinalIgnoreCase)) {
            # Installing Ollama from the app replaces this guide; restore the packaged bytes.
            if ($sourceHash -ne [string]$entry.sha256) {
                Write-HandoffOllamaReadme $targetFile
                if ((Get-FileHashValue $targetFile) -ne [string]$entry.sha256) {
                    throw "Restored Ollama guide does not match the build manifest. Rebuild before making a handoff."
                }
            }
            else {
                Copy-Item -LiteralPath $sourceFile -Destination $targetFile -Force
            }
        }
        elseif (-not $sourceHash) {
            throw "Installation is missing a file its build manifest lists: $relativePath. Rebuild before making a handoff."
        }
        elseif ($sourceHash -ne [string]$entry.sha256) {
            throw "Installation file differs from its build manifest: $relativePath. Rebuild before making a handoff."
        }
        elseif ($omit[$relativePath] -eq $sourceHash) {
            continue
        }
        else {
            Copy-Item -LiteralPath $sourceFile -Destination $targetFile -Force
        }
        $copied += [ordered]@{ path = $relativePath; sha256 = [string]$entry.sha256; bytes = (Get-Item -LiteralPath $targetFile).Length }
    }
    if (-not ($copied | Where-Object { $_.path -eq $ollamaReadme })) {
        # A build with embedded Ollama has no guide, but the slim archive needs one.
        $targetFile = Join-Path $StagingRoot $ollamaReadme
        Write-HandoffOllamaReadme $targetFile
        $copied += [ordered]@{ path = $ollamaReadme; sha256 = Get-FileHashValue $targetFile; bytes = (Get-Item -LiteralPath $targetFile).Length }
    }
    return ,$copied
}

# Every staged file must be listed, except the manifest, the default settings
# and the chosen models, so nothing reaches the archive by another route.
function Assert-HandoffStagingMatches([string]$StagingRoot, $Entries) {
    $expected = @{}
    foreach ($entry in @($Entries)) { $expected[[string]$entry.path] = [string]$entry.sha256 }
    $stagingPath = Normalize-FullPath $StagingRoot
    $actual = @{}
    Get-ChildItem -LiteralPath $StagingRoot -File -Recurse -Force | ForEach-Object {
        $relativePath = (Normalize-FullPath $_.FullName).Substring($stagingPath.Length).TrimStart("\", "/")
        if ($relativePath -in @("release-manifest.json", "backend\config.json") -or
            $relativePath.StartsWith("models\", [System.StringComparison]::OrdinalIgnoreCase)) {
            return
        }
        $actual[$relativePath] = Get-FileHashValue $_.FullName
    }
    $differences = @()
    foreach ($path in $expected.Keys) {
        if (-not $actual.ContainsKey($path)) { $differences += "$path missing" }
        elseif ($actual[$path] -ne $expected[$path]) { $differences += "$path hash mismatch" }
    }
    foreach ($path in $actual.Keys) {
        if (-not $expected.ContainsKey($path)) { $differences += "$path not listed" }
    }
    if ($differences.Count -gt 0) {
        throw "Handoff staging does not match its package list: $($differences -join '; ')"
    }
}

function ConvertFrom-Utf8Base64([string]$Value) {
    return [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Value))
}

function Copy-HandoffTree([string]$Source, [string]$Destination, [string[]]$IncludedModelDirs, [string[]]$ExcludedModelDirs) {
    if (-not (Test-Path -LiteralPath $Source)) {
        throw "Portable source folder missing: $Source"
    }

    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    $sourceRoot = Normalize-FullPath $Source
    $included = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($name in $IncludedModelDirs) { [void]$included.Add($name) }
    $excluded = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($name in $ExcludedModelDirs) { [void]$excluded.Add($name) }

    # Package files come from the build list (Copy-HandoffPackageFiles). Walk
    # only the manifest and the chosen model folders, never records or other
    # downloads, which can be large or unreadable.
    $walkRoots = @(Get-Item -LiteralPath (Join-Path $Source "release-manifest.json") -Force -ErrorAction SilentlyContinue)
    foreach ($name in $IncludedModelDirs) {
        $modelRoot = Join-Path (Join-Path $Source "models") $name
        if (Test-Path -LiteralPath $modelRoot) {
            $walkRoots += Get-Item -LiteralPath $modelRoot -Force
            $walkRoots += @(Get-ChildItem -LiteralPath $modelRoot -Recurse -Force)
        }
    }

    $walkRoots | ForEach-Object {
        $fullPath = Normalize-FullPath $_.FullName
        $relativePath = $fullPath.Substring($sourceRoot.Length).TrimStart("\", "/")
        if (-not $relativePath) {
            return
        }
        $relativeParts = $relativePath -split '[\\/]'

        if ($relativeParts.Length -ge 2 -and $relativeParts[0].Equals("models", [System.StringComparison]::OrdinalIgnoreCase)) {
            $modelDirName = $relativeParts[1]
            if ($excluded.Contains($modelDirName)) {
                return
            }
            if ($relativeParts.Length -gt 1 -and -not $included.Contains($modelDirName)) {
                return
            }
            if ($relativeParts -contains ".git" -or $relativeParts -contains ".cache") {
                return
            }
            if (-not $_.PSIsContainer -and $_.Name -like "*.lock") {
                return
            }
        }
        if ($relativeParts.Length -eq 2 -and $relativeParts[0].Equals("models", [System.StringComparison]::OrdinalIgnoreCase) -and $_.Name.Equals("README.txt", [System.StringComparison]::OrdinalIgnoreCase)) {
            return
        }

        $targetPath = Join-Path $Destination $relativePath
        if ($_.PSIsContainer) {
            New-Item -ItemType Directory -Path $targetPath -Force | Out-Null
            return
        }

        New-Item -ItemType Directory -Path (Split-Path -Parent $targetPath) -Force | Out-Null
        Copy-Item -LiteralPath $_.FullName -Destination $targetPath -Force
    }
}

function Write-HandoffDefaultConfig([string]$PortableRoot) {
    # Read the committed default as UTF-8, never the installation's personal
    # configuration or a developer's working configuration.
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.FileName = "git"
    $info.Arguments = "-c core.excludesFile= show HEAD:backend/config.json"
    $info.WorkingDirectory = $RepoRoot.Path
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $process = [System.Diagnostics.Process]::Start($info)
    try {
        $defaultConfig = $process.StandardOutput.ReadToEnd()
        $gitError = $process.StandardError.ReadToEnd()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            throw "Unable to read committed handoff defaults: $gitError"
        }
        $null = $defaultConfig | ConvertFrom-Json
        [System.IO.File]::WriteAllText((Join-Path $PortableRoot "backend\config.json"), $defaultConfig, [System.Text.UTF8Encoding]::new($false))
    }
    finally {
        $process.Dispose()
    }
}

function Write-HandoffReadmes([string]$PortableRoot, [object[]]$IncludedModels, [object[]]$ExcludedModels) {
    $modelsDir = Join-Path $PortableRoot "models"
    New-Item -ItemType Directory -Force -Path $modelsDir | Out-Null

    $includedLines = @($IncludedModels | ForEach-Object { "- models\$($_.portableDir)" }) -join "`r`n"
    $excludedLines = @($ExcludedModels | ForEach-Object { "- models\$($_.portableDir)" }) -join "`r`n"
    $modelsReadme = (ConvertFrom-Utf8Base64 "TE1PIO2ajOydmCDsnbjsgqzsnbTtirgg66qo6424IOyViOuCtAoK7J20IOyghOuLrOyaqSDtjIzsnbzsl5Ag7Y+s7ZWo65CcIOuqqOuNuDoKe3tJTkNMVURFRF9MSU5FU319CgrsnbQg7KCE64us7JqpIO2MjOydvOyXkCDtj6ztlajrkJjsp4Ag7JWK7J2AIOuqqOuNuDoKe3tFWENMVURFRF9MSU5FU319Cgrsg4gg7ZqM7J2Y66Gd7JeQ7IScIOuqqOuNuCDrsJvquLDrpbwg64iE66W066m0IE5hbm/rpbwg67Cb7Iq164uI64ukLgrsnYzshLEg7J247Iud7J2AIE5hbm/smYAgV2hpc3BlciDspJEg7ZWY64KY66eMIOyeiOyWtOuPhCDrkKnri4jri6QuCgrsmpTslb0g6riw64ql7J2AIOuzhOuPhOyeheuLiOuLpC4K7KCE7LK0IOyalOyVvSwg7KO87KCc67OEIOygleumrCwg7LC47ISd7J6Q67OEIOygleumrOulvCDsgqzsmqntlZjroKTrqbQg7JWxIOyEpOyglSA+IOuqqOuNuOyXkOyEnCAi7JqU7JW9IO2UhOuhnOq3uOueqCLqs7wgIu2ajOydmCDsmpTslb0g66qo6424IuydhCDspIDruYTtlZjshLjsmpQuCgrtmozsgqwg67O07JWIIOuYkOuKlCDsnbjthLDrhLcg7LCo64uo7Jy866GcIOuqqOuNuCDspIDruYTqsIAg7Iuk7Yyo7ZWY66m0IOq0gOumrOyekOyXkOqyjCDrqqjrjbgg7KSA67mE66W8IOyalOyyre2VmOyEuOyalC4K7Jew65297LKYOiAyMDI3LTAzLTMx6rmM7KeAIGVjb21hcmluZUBrb3JlYS5rciwgMjAyNy0wNC0wMeu2gO2EsCBlY29tYXJpbkBuYXZlci5jb20K").Replace("{{INCLUDED_LINES}}", $includedLines).Replace("{{EXCLUDED_LINES}}", $excludedLines) -replace '(?m)^.*ecomarine@korea\.kr.*\r?\n?', ''
    [System.IO.File]::WriteAllText(
        (Join-Path $modelsDir "README.txt"),
        $modelsReadme,
        [System.Text.UTF8Encoding]::new($false)
    )

    $sourceManifest = Join-Path $PortableRoot 'release-manifest.json'
    $build = Get-Content -LiteralPath $sourceManifest -Raw -Encoding UTF8 | ConvertFrom-Json
    $buildTime = if ($build.generatedAt) { [datetimeoffset]$build.generatedAt } else { (Get-Item -LiteralPath $sourceManifest).LastWriteTimeUtc }
    Write-PortableUsageGuide (Join-Path $PortableRoot $PortableGuideName) $buildTime -Handoff
    $oldGuide = Join-Path $PortableRoot $LegacyPortableGuideName
    if (Test-Path -LiteralPath $oldGuide -PathType Leaf) { Remove-Item -LiteralPath $oldGuide }
}

function Update-HandoffManifest([string]$PortableRoot, [object[]]$IncludedModels, [object[]]$ExcludedModels, $PayloadEntries) {
    $manifestPath = Join-Path $PortableRoot "release-manifest.json"
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        throw "Release manifest missing: $manifestPath"
    }

    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (($manifest.PSObject.Properties.Name -contains "dirty") -and [bool]$manifest.dirty -and -not $AllowDirty) {
        throw "Refusing to package a dirty release manifest. Rebuild cleanly or pass -AllowDirty for local testing."
    }

    $excludedPrefixes = @($ExcludedModels | ForEach-Object { "models\$($_.portableDir)\" })
    foreach ($marker in @($manifest.modelMarkers)) {
        foreach ($prefix in $excludedPrefixes) {
            if ([string]$marker.path -like "$prefix*") {
                $marker.exists = $false
                $marker.bytes = $null
                $marker | Add-Member -NotePropertyName excludedFromHandoff -NotePropertyValue $true -Force
            }
        }
    }

    $manifest | Add-Member -NotePropertyName handoff -NotePropertyValue ([ordered]@{
        packageFormat = "lmo-audio-slim-handoff-v1"
        runtimeStrategy = "ollama-runtime-download-on-first-use"
        excludedSummaryModelStore = "models\ollama"
        excludedModels = @($ExcludedModels | ForEach-Object { $_.portableDir })
        includedModels = @($IncludedModels | ForEach-Object { $_.portableDir })
        # portablePayloadFiles below is the build's list, so updates may use it
        # to decide which backend files the package owns.
        payloadList = "build"
        note = "This handoff zip includes the speaker diarization model, but excludes the Ollama runtime, Whisper STT files, and Ollama summary model data. The app can download the standalone Ollama runtime on first use."
    }) -Force

    if ($manifest.files -and ($manifest.files.PSObject.Properties.Name -contains "startHere")) {
        $startHere = Join-Path $PortableRoot $PortableGuideName
        $manifest.files.startHere.path = $PortableGuideName
        $manifest.files.startHere.sha256 = Get-FileHashValue $startHere
    }
    if ($manifest.files -and ($manifest.files.PSObject.Properties.Name -contains "backendConfig")) {
        $manifest.files.backendConfig.sha256 = Get-FileHashValue (Join-Path $PortableRoot "backend\config.json")
    }
    # Keep the build's verified list. Only the usage guide is rewritten for the
    # handoff, so its entry follows the new file.
    $startHerePath = Join-Path $PortableRoot $PortableGuideName
    foreach ($entry in @($PayloadEntries)) {
        if ([string]$entry.path -in @($PortableGuideName, $LegacyPortableGuideName)) {
            $entry.path = $PortableGuideName
            $entry.sha256 = Get-FileHashValue $startHerePath
            $entry.bytes = (Get-Item -LiteralPath $startHerePath).Length
        }
    }
    $manifest.portablePayloadFiles = @($PayloadEntries)

    $manifest | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
}

function Test-HandoffPackage([string]$PortableRoot, [string]$ZipPath, [object[]]$IncludedModels, [object[]]$ExcludedModels) {
    $summaryModelStore = Join-Path (Join-Path $PortableRoot "models") "ollama"
    if (Test-Path -LiteralPath $summaryModelStore) {
        throw "Handoff package must not include Ollama summary model data: $summaryModelStore"
    }
    $ollamaRuntimeExe = Join-Path $PortableRoot "runtime\ollama\ollama.exe"
    if (Test-Path -LiteralPath $ollamaRuntimeExe) {
        throw "Handoff package must not include Ollama runtime executable: $ollamaRuntimeExe"
    }

    foreach ($model in @($IncludedModels)) {
        $modelDir = Join-Path (Join-Path $PortableRoot "models") ([string]$model.portableDir)
        Test-RequiredMarkers $modelDir @($model.requiredMarkers) ([string]$model.label)
    }
    foreach ($model in @($ExcludedModels)) {
        $modelDir = Join-Path (Join-Path $PortableRoot "models") ([string]$model.portableDir)
        if (Test-Path -LiteralPath $modelDir) {
            throw "Excluded model is still present in handoff staging folder: $modelDir"
        }
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        $entries = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($entry in $zip.Entries) {
            [void]$entries.Add($entry.FullName.Replace("/", "\"))
        }
        foreach ($entryPath in $entries) {
            if ($entryPath.StartsWith("lmo_audio\runtime\ollama\", [System.StringComparison]::OrdinalIgnoreCase) -and -not $entryPath.EndsWith("\README.txt", [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "Handoff zip must not include Ollama runtime files: $entryPath"
            }
            if ($entryPath.StartsWith("lmo_audio\models\ollama\", [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "Handoff zip must not include Ollama summary model data: $entryPath"
            }
        }
        foreach ($model in @($IncludedModels)) {
            foreach ($marker in @($model.requiredMarkers)) {
                $entryPath = "lmo_audio\models\$($model.portableDir)\$($marker.Replace('/', '\'))"
                if (-not $entries.Contains($entryPath)) {
                    throw "Handoff zip is missing included model marker: $entryPath"
                }
            }
        }
        foreach ($model in @($ExcludedModels)) {
            $excludedPrefix = "lmo_audio\models\$($model.portableDir)\"
            foreach ($entryPath in $entries) {
                if ($entryPath.StartsWith($excludedPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw "Handoff zip includes excluded model content: $entryPath"
                }
            }
            foreach ($marker in @($model.requiredMarkers)) {
                $entryPath = "lmo_audio\models\$($model.portableDir)\$($marker.Replace('/', '\'))"
                if ($entries.Contains($entryPath)) {
                    throw "Handoff zip includes excluded model marker: $entryPath"
                }
            }
        }
    }
    finally {
        $zip.Dispose()
    }
}

if (-not (Test-Path -LiteralPath $ModelLayoutFile)) {
    throw "Portable model layout missing: $ModelLayoutFile"
}

$portablePath = Assert-SafePortablePath (Resolve-InRepoPath $PortableDir)
Assert-PortableDataLayout $portablePath
$outputPath = Assert-SafeOutputPath (Resolve-InRepoPath $OutputRoot)
$modelLayout = Get-Content -LiteralPath $ModelLayoutFile -Raw | ConvertFrom-Json
$includedModels = @($modelLayout.models | Where-Object { [string]$_.role -eq "diarization" })
$excludedModels = @($modelLayout.models | Where-Object { [string]$_.role -eq "default_stt" }) + @($modelLayout.fullBuildModels)
if ($includedModels.Count -eq 0) {
    throw "No included models were found. Expected the speaker diarization model to remain in the handoff package."
}
if ($excludedModels.Count -eq 0) {
    throw "No excluded default STT model was found. Expected faster-whisper-large-v3 to be excluded from the handoff package."
}

$commitLabel = "unknown"
$manifestPath = Join-Path $portablePath "release-manifest.json"
if (Test-Path -LiteralPath $manifestPath) {
    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($manifest.commit) {
            $commitLabel = ([string]$manifest.commit).Substring(0, [Math]::Min(7, ([string]$manifest.commit).Length))
        }
    }
    catch {
        $commitLabel = "unknown"
    }
}

if (-not $PackageName) {
    $PackageName = "lmo_audio_no_ollama_no_whisper_$commitLabel"
}
$PackageName = $PackageName.Trim()
if ([string]::IsNullOrWhiteSpace($PackageName) -or $PackageName -in @(".", "..")) {
    throw "PackageName must be a concrete child file name."
}
if ($PackageName -match '[\\/:*?"<>|]') {
    throw "PackageName contains invalid path characters: $PackageName"
}

if (-not $AllowStale) {
    $commit = "unknown"
    if (Test-Path -LiteralPath $manifestPath) {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($manifest.commit) {
            $commit = [string]$manifest.commit
        }
    }
    if ([string]::IsNullOrWhiteSpace($commit) -or $commit -eq "unknown") {
        throw "Release manifest does not include a commit. Rebuild cleanly or pass -AllowStale for local testing."
    }
    $headCommit = Get-GitValue @("rev-parse", "HEAD")
    if (-not $commit.Equals($headCommit, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Portable release commit ($commit) does not match current HEAD ($headCommit). Rebuild first or pass -AllowStale for local testing."
    }
}

New-Item -ItemType Directory -Force -Path $outputPath | Out-Null
$stagingRoot = Assert-SafeChildPath $outputPath (Join-Path $outputPath ".staging\$PackageName")
$stagingPortable = Join-Path $stagingRoot "lmo_audio"
$zipPath = Assert-SafeChildPath $outputPath (Join-Path $outputPath "$PackageName.zip")

if ((Test-Path -LiteralPath $stagingRoot) -or (Test-Path -LiteralPath $zipPath)) {
    if (-not $Force) {
        throw "Handoff package already exists. Pass -Force to replace: $PackageName"
    }
    if (Test-Path -LiteralPath $stagingRoot) {
        Remove-Item -LiteralPath $stagingRoot -Recurse -Force
    }
    if (Test-Path -LiteralPath $zipPath) {
        Remove-Item -LiteralPath $zipPath -Force
    }
}

$packageEntries = Get-HandoffPackageEntries $portablePath
New-Item -ItemType Directory -Force -Path $stagingRoot | Out-Null
try {
    $handoffEntries = Copy-HandoffPackageFiles $portablePath $stagingPortable $packageEntries
    Copy-HandoffTree `
        -Source $portablePath `
        -Destination $stagingPortable `
        -IncludedModelDirs @($includedModels | ForEach-Object { [string]$_.portableDir }) `
        -ExcludedModelDirs @($excludedModels | ForEach-Object { [string]$_.portableDir })
    Write-HandoffDefaultConfig $stagingPortable
    Write-HandoffReadmes $stagingPortable $includedModels $excludedModels
    Update-HandoffManifest $stagingPortable $includedModels $excludedModels $handoffEntries
    Assert-HandoffStagingMatches $stagingPortable $handoffEntries

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory($stagingRoot, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
    Test-HandoffPackage $stagingPortable $zipPath $includedModels $excludedModels
}
catch {
    # A failed check must not leave an archive that looks finished.
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    throw
}
finally {
    Remove-Item -LiteralPath $stagingRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "Created slim handoff package:"
Write-Host $zipPath
