param(
    [string]$Configuration = "release",
    [switch]$AllowMissingEmbeddedOllama,
    [datetimeoffset]$BuildTime = [datetimeoffset]::UtcNow
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot 'portable_data_safety.ps1')

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$TauriDir = Join-Path $RepoRoot "desktop-app\src-tauri"
$ReleaseDir = Join-Path $TauriDir "target\$Configuration"
$PortableFolderName = "lmo_audio"
$PortableAppExeName = "lmo_audio.exe"
$PortableDir = Join-Path $ReleaseDir "portable\$PortableFolderName"
$AppExe = Join-Path $ReleaseDir "smart-minutes-ai.exe"
$SidecarExe = Join-Path $TauriDir "binaries\meeting-backend-x86_64-pc-windows-msvc.exe"
$SidecarDepsDir = Join-Path $TauriDir "binaries\_internal"
$ResourceBackendDir = Join-Path $TauriDir "resources\backend"
$ModelSourceRoot = Join-Path $RepoRoot "models"
$OllamaRuntimeSource = Join-Path $RepoRoot "runtime\ollama"
$ModelLayoutFile = Join-Path $PSScriptRoot "portable_model_layout.json"
$ModelLayout = Get-Content -LiteralPath $ModelLayoutFile -Raw | ConvertFrom-Json

function ConvertFrom-Utf8Base64([string]$Value) {
    return [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Value))
}

function Get-PeSubsystem {
    param([string]$Path)

    $bytes = [System.IO.File]::ReadAllBytes($Path)
    $peOffset = [BitConverter]::ToInt32($bytes, 0x3c)
    $optionalHeaderOffset = $peOffset + 24
    return [BitConverter]::ToUInt16($bytes, $optionalHeaderOffset + 68)
}

function Copy-PortableBackendResources([string]$Source, [string]$Destination) {
    # Prepared resources can outlive a build. Ship code, never cached bytecode or runtime data.
    robocopy $Source $Destination /E /XD __pycache__ outputs temp logs database /XF *.pyc *.db* *.sqlite* /R:2 /W:1 /NFL /NDL /NP | Out-Host
    if ($LASTEXITCODE -gt 7) {
        throw "robocopy failed while copying backend resources with exit code $LASTEXITCODE"
    }
}

if (-not (Test-Path $AppExe)) {
    throw "App executable does not exist. Run `corepack pnpm run desktop:build` or `cargo build --release` first: $AppExe"
}
if (-not (Test-Path $SidecarExe)) {
    throw "Backend sidecar does not exist. Run scripts/package_backend_sidecar.ps1 first: $SidecarExe"
}
if (-not (Test-Path $SidecarDepsDir)) {
    throw "Backend sidecar dependencies do not exist. Run scripts/package_backend_sidecar.ps1 first: $SidecarDepsDir"
}
if (-not (Test-Path $ResourceBackendDir)) {
    throw "Prepared backend resources do not exist. Run scripts/prepare_tauri_resources.ps1 first: $ResourceBackendDir"
}
if ((Get-PeSubsystem $AppExe) -ne 2) {
    throw "App executable must be Windows GUI subsystem: $AppExe"
}
if ((Get-PeSubsystem $SidecarExe) -ne 2) {
    throw "Backend sidecar must be Windows GUI subsystem: $SidecarExe"
}

if (Test-Path $PortableDir) {
    Remove-Item -Recurse -Force $PortableDir
}

New-Item -ItemType Directory -Force -Path $PortableDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $PortableDir "binaries") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $PortableDir "runtime") | Out-Null

Copy-Item -Force $AppExe (Join-Path $PortableDir $PortableAppExeName)
Copy-Item -Force $SidecarExe (Join-Path $PortableDir "binaries\meeting-backend-x86_64-pc-windows-msvc.exe")
Copy-Item -Recurse -Force $SidecarDepsDir (Join-Path $PortableDir "binaries\_internal")
Copy-PortableBackendResources $ResourceBackendDir (Join-Path $PortableDir "backend")

$PortableOllamaRuntime = Join-Path $PortableDir "runtime\ollama"
if (Test-Path -LiteralPath (Join-Path $OllamaRuntimeSource "ollama.exe")) {
    robocopy $OllamaRuntimeSource $PortableOllamaRuntime /MIR /XD .git .cache /XF *.lock /NFL /NDL /NP | Out-Host
    if ($LASTEXITCODE -gt 7) {
        throw "robocopy failed while copying app-managed Ollama runtime with exit code $LASTEXITCODE`: $OllamaRuntimeSource"
    }
}
else {
    New-Item -ItemType Directory -Force -Path $PortableOllamaRuntime | Out-Null
    [System.IO.File]::WriteAllText(
        (Join-Path $PortableOllamaRuntime "README.txt"),
        (Get-PortableOllamaReadmeText),
        [System.Text.UTF8Encoding]::new($false)
    )
}

$PortableModelsDir = Join-Path $PortableDir "models"
New-Item -ItemType Directory -Force -Path $PortableModelsDir | Out-Null

$extraModels = @($ModelLayout.fullBuildModels)
$modelLines = (@($ModelLayout.models) + $extraModels) | ForEach-Object { "- models\$($_.portableDir)" } | Out-String
$ModelReadme = (ConvertFrom-Utf8Base64 "TE1PIO2ajOydmCDsnbjsgqzsnbTtirgg66qo6424IO2PtOuNlAoK66qo64247J2AIG1vZGVscyDtj7TrjZQg7JWE656Y7JeQIOygle2VtOynhCDsnbTrpoTsnLzroZwg64Sj7Ja07JW8IO2VqeuLiOuLpC4K7Y+0642UIOydtOumhOydhCDrsJTqvrjrqbQg7JWx7J20IOuqqOuNuOydhCDssL7sp4Ag66q77ZWgIOyImCDsnojsirXri4jri6QuCgrtlYTsmpTtlZwg66qo6424IO2PtOuNlDoKe3tNT0RFTF9MSU5FU319CgrsnYzshLEg7J247Iud7J2AIE5hbm/rpbwg7Jqw7ISgIOyCrOyaqe2VqeuLiOuLpC4gV2hpc3BlcuunjCDshKTsuZjrj7wg7J6I7Jy866m0IFdoaXNwZXLroZwg7Iuc7J6R7ZWp64uI64ukLgrssLjshJ3snpAg6rWs67aE7JeQ64qUIHNwZWFrZXItZGlhcml6YXRpb24tY29tbXVuaXR5LTEg66qo64247J20IO2VhOyalO2VqeuLiOuLpC4KCu2ajOydmCDsmpTslb3snYAg7JyEIOuqqOuNuOqzvCDrs4TqsJzsnoXri4jri6QuCi0g64yA7ZmU66GdIOyekeyEseunjCDtlaAg65WM64qUIOyalOyVvSDtlITroZzqt7jrnqjsnbQg7ZWE7JqU7ZWY7KeAIOyViuyKteuLiOuLpC4KLSDsoITssrQg7JqU7JW9LCDso7zsoJzrs4Qg7KCV66asLCDssLjshJ3snpDrs4Qg7KCV66as66W8IOyCrOyaqe2VoCDrlYzripQg7JqU7JW9IO2UhOuhnOq3uOueqOqzvCDtmozsnZgg7JqU7JW9IOuqqOuNuOydtCDtlYTsmpTtlanri4jri6QuCi0g7JqU7JW9IOq4sOuKpeydtCDtlYTsmpTtlZjrqbQg7JWxIOyEpOyglSA+IOuqqOuNuOyXkOyEnCAi7JqU7JW9IO2UhOuhnOq3uOueqCLqs7wgIu2ajOydmCDsmpTslb0g66qo6424IuydhCDspIDruYTtlZjshLjsmpQuCg==").Replace("{{MODEL_LINES}}", $modelLines)
[System.IO.File]::WriteAllText(
    (Join-Path $PortableModelsDir "README.txt"),
    $ModelReadme,
    [System.Text.UTF8Encoding]::new($false)
)

function Test-RequiredMarkers {
    param(
        [string]$Root,
        [string[]]$Markers,
        [string]$Label,
        $MinimumBytes = $null
    )

    $missing = @()
    foreach ($marker in $Markers) {
        $path = Join-Path $Root $marker
        $minimum = [Math]::Max([long]1, [long]$MinimumBytes.$marker)
        if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-Item -LiteralPath $path).Length -lt $minimum) {
            $missing += $marker
        }
    }
    if ($missing.Count -gt 0) {
        throw "$Label model is incomplete at $Root. Missing: $($missing -join ', ')"
    }
}

function Copy-ModelDirectory {
    param(
        [string]$Source,
        [string]$Destination,
        [string]$Label,
        [string[]]$RequiredMarkers
    )

    if (-not (Test-Path -LiteralPath $Source)) {
        $modelName = Split-Path -Leaf $Source
        throw @"
$Label model was not found at $Source

Portable builds read model sources from the project-root models folder:
  models\$modelName

For a rebuild, put or link the model folder there before running release_portable.ps1.
The final app will copy it to:
  releases\lmo_audio\models\$modelName

Do not use the old root lmo_audio folder as the release target.
"@
    }

    Test-RequiredMarkers $Source $RequiredMarkers $Label

    robocopy $Source $Destination /E /XD .git .cache /XF *.lock /NFL /NDL /NP | Out-Host
    if ($LASTEXITCODE -gt 7) {
        throw "robocopy failed while copying model with exit code $LASTEXITCODE`: $Source"
    }

    Test-RequiredMarkers $Destination $RequiredMarkers $Label
}

foreach ($model in @($ModelLayout.models)) {
    $source = Join-Path $ModelSourceRoot ([string]$model.source)
    $destination = Join-Path $PortableModelsDir ([string]$model.portableDir)
    Copy-ModelDirectory $source $destination ([string]$model.label) @($model.requiredMarkers)
}

# The full local build can start offline with Nano. Do not include download
# caches or other contents of this directory in the portable installation.
foreach ($model in $extraModels) {
    $source = Join-Path $ModelSourceRoot $model.portableDir
    $destination = Join-Path $PortableModelsDir $model.portableDir
    Test-RequiredMarkers $source $model.requiredMarkers $model.key $model.minimumBytes
    foreach ($marker in $model.requiredMarkers) {
        $target = Join-Path $destination $marker
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
        Copy-Item -LiteralPath (Join-Path $source $marker) -Destination $target -ErrorAction Stop
    }
    Test-RequiredMarkers $destination $model.requiredMarkers $model.key $model.minimumBytes
}

Write-PortableUsageGuide (Join-Path $PortableDir $PortableGuideName) $BuildTime

Write-Host "Created portable desktop package:"
Write-Host $PortableDir
