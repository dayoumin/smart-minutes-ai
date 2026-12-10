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

$modelLines = @($ModelLayout.models) | ForEach-Object { "- models\$($_.portableDir)" } | Out-String
$ModelReadme = (ConvertFrom-Utf8Base64 "TE1PIO2ajOydmCDsnbjsgqzsnbTtirgg66qo6424IO2PtOuNlAoK66qo64247J2AIG1vZGVscyDtj7TrjZQg7JWE656Y7JeQIOygle2VtOynhCDsnbTrpoTsnLzroZwg64Sj7Ja07JW8IO2VqeuLiOuLpC4K7Y+0642UIOydtOumhOydhCDrsJTqvrjrqbQg7JWx7J20IOuqqOuNuOydhCDssL7sp4Ag66q77ZWgIOyImCDsnojsirXri4jri6QuCgrtlYTsmpTtlZwg66qo6424IO2PtOuNlDoKe3tNT0RFTF9MSU5FU319CgrrjIDtmZTroZ0g7J6R7ISx7JeQ64qUIOydjOyEsSDsnbjsi50g66qo64247J24IGZhc3Rlci13aGlzcGVyLWxhcmdlLXYz6rCAIO2VhOyalO2VqeuLiOuLpC4K7LC47ISd7J6QIOq1rOu2hOyXkOuKlCBzcGVha2VyLWRpYXJpemF0aW9uLWNvbW11bml0eS0xIOuqqOuNuOydtCDtlYTsmpTtlanri4jri6QuCgrtmozsnZgg7JqU7JW97J2AIOychCDrqqjrjbjqs7wg67OE6rCc7J6F64uI64ukLgotIOuMgO2ZlOuhnSDsnpHshLHrp4wg7ZWgIOuVjOuKlCDsmpTslb0g7ZSE66Gc6re4656o7J20IO2VhOyalO2VmOyngCDslYrsirXri4jri6QuCi0g7KCE7LK0IOyalOyVvSwg7KO87KCc67OEIOygleumrCwg7LC47ISd7J6Q67OEIOygleumrOulvCDsgqzsmqntlaAg65WM64qUIOyalOyVvSDtlITroZzqt7jrnqjqs7wg7ZqM7J2YIOyalOyVvSDrqqjrjbjsnbQg7ZWE7JqU7ZWp64uI64ukLgotIOyalOyVvSDquLDriqXsnbQg7ZWE7JqU7ZWY66m0IOyVsSDshKTsoJUgPiDrqqjrjbjsl5DshJwgIuyalOyVvSDtlITroZzqt7jrnqgi6rO8ICLtmozsnZgg7JqU7JW9IOuqqOuNuCLsnYQg7KSA67mE7ZWY7IS47JqULgo=").Replace("{{MODEL_LINES}}", $modelLines)
[System.IO.File]::WriteAllText(
    (Join-Path $PortableModelsDir "README.txt"),
    $ModelReadme,
    [System.Text.UTF8Encoding]::new($false)
)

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

Write-PortableUsageGuide (Join-Path $PortableDir $PortableGuideName) $BuildTime

Write-Host "Created portable desktop package:"
Write-Host $PortableDir
