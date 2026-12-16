param(
    [string]$Python = "backend\.venv-desktop\Scripts\python.exe",
    [string]$TargetTriple = "x86_64-pc-windows-msvc",
    [string]$EntryPoint = "desktop_server.py",
    [string]$ExecutableBaseName = "meeting-backend",
    [string]$DestinationDir = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$BackendDir = Join-Path $RepoRoot "backend"
$DefaultDestinationDir = Join-Path $RepoRoot "desktop-app\src-tauri\binaries"
$WebPocDestinationDir = Join-Path $RepoRoot "releases\web-local-engine-poc\engine"
$PackageDestinationDir = if ([string]::IsNullOrWhiteSpace($DestinationDir)) {
    $DefaultDestinationDir
}
elseif ([System.IO.Path]::IsPathRooted($DestinationDir)) {
    [System.IO.Path]::GetFullPath($DestinationDir)
}
else {
    [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $DestinationDir))
}
$AllowedDestinationPaths = @(
    [System.IO.Path]::GetFullPath($DefaultDestinationDir),
    [System.IO.Path]::GetFullPath($WebPocDestinationDir)
)
if (-not ($AllowedDestinationPaths | Where-Object { $_.Equals($PackageDestinationDir, [System.StringComparison]::OrdinalIgnoreCase) })) {
    throw "DestinationDir must be a dedicated sidecar output directory: $($AllowedDestinationPaths -join ', ')"
}
$BackendFullPath = [System.IO.Path]::GetFullPath([string]$BackendDir)
$EntryPointPath = [System.IO.Path]::GetFullPath((Join-Path $BackendFullPath $EntryPoint))
if (-not $EntryPointPath.StartsWith($BackendFullPath + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "EntryPoint must stay inside the backend directory: $EntryPointPath"
}
if (-not (Test-Path -LiteralPath $EntryPointPath) -or [System.IO.Path]::GetExtension($EntryPointPath) -ne ".py") {
    throw "Python entry point not found: $EntryPointPath"
}
if ($ExecutableBaseName -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') {
    throw "ExecutableBaseName contains unsupported characters: $ExecutableBaseName"
}
if ($TargetTriple -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') {
    throw "TargetTriple contains unsupported characters: $TargetTriple"
}
$OutputName = "$ExecutableBaseName-$TargetTriple.exe"
$OutputPath = Join-Path $PackageDestinationDir $OutputName
$BuildDistDir = Join-Path $BackendDir "dist-sidecar"
$BuildOutputDir = Join-Path $BuildDistDir "$ExecutableBaseName-$TargetTriple"
# backend\brand.py reads the product display name from this file inside the bundle.
$BrandConfigPath = Join-Path $RepoRoot "configs\brand.json"
if (-not (Test-Path -LiteralPath $BrandConfigPath -PathType Leaf)) {
    throw "Brand config not found: $BrandConfigPath"
}

function Resolve-PythonCommand([string]$PythonCommand) {
    if ($PythonCommand -match '[\\/]') {
        $resolvedPython = if ([System.IO.Path]::IsPathRooted($PythonCommand)) {
            [System.IO.Path]::GetFullPath($PythonCommand)
        }
        else {
            [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $PythonCommand))
        }
        if (-not (Test-Path -LiteralPath $resolvedPython)) {
            throw "Python runtime not found: $resolvedPython"
        }
        return $resolvedPython
    }

    return $PythonCommand
}

function Get-SslRuntimeDataArgs([string]$PythonCommand) {
    # Some build runtimes patch ssl.py to load a certificate policy beside it.
    # Preserve that policy in the frozen library; do not bypass verification.
    $assetJson = & $PythonCommand -c "import json, pathlib, ssl; ssl.create_default_context(); p = pathlib.Path(ssl.__file__).with_name('codex-rejected-cas.pem'); print(json.dumps([str(p)] if p.is_file() else []))"
    if ($LASTEXITCODE -ne 0) {
        throw "Build Python TLS initialization failed; repair its runtime before packaging."
    }
    foreach ($asset in @($assetJson | ConvertFrom-Json)) {
        if (-not (Test-Path -LiteralPath $asset -PathType Leaf)) {
            throw "SSL runtime data file not found: $asset"
        }
        Write-Output "--add-data"
        Write-Output "${asset}:."
    }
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

required = ["PyInstaller", "fastapi", "faster_whisper", "huggingface_hub", "torch", "transformers", "torchaudio"]
missing = [name for name in required if importlib.util.find_spec(name) is None]
if "transformers" not in missing and importlib.util.find_spec("transformers.models.cohere_asr_v2") is None:
    missing.append("transformers.models.cohere_asr_v2")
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

function Get-PeSubsystem {
    param([string]$Path)

    $bytes = [System.IO.File]::ReadAllBytes($Path)
    $peOffset = [BitConverter]::ToInt32($bytes, 0x3c)
    $optionalHeaderOffset = $peOffset + 24
    return [BitConverter]::ToUInt16($bytes, $optionalHeaderOffset + 68)
}

$PythonCommand = Resolve-PythonCommand $Python
$PythonCommand = & (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1') $PythonCommand
Assert-PythonRuntime $PythonCommand
$SslRuntimeDataArgs = @(Get-SslRuntimeDataArgs $PythonCommand)
Assert-PythonBuildRequirements $PythonCommand

New-Item -ItemType Directory -Force -Path $PackageDestinationDir | Out-Null
if (Test-Path -LiteralPath $BuildOutputDir) {
    $buildOutputFullPath = [System.IO.Path]::GetFullPath($BuildOutputDir)
    $buildDistFullPath = [System.IO.Path]::GetFullPath($BuildDistDir)
    if (-not [System.IO.Path]::GetDirectoryName($buildOutputFullPath).Equals($buildDistFullPath, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove a build output outside its dedicated directory: $buildOutputFullPath"
    }
    if ((Get-Item -LiteralPath $buildOutputFullPath -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        throw "Refusing to remove a reparse-point build output: $buildOutputFullPath"
    }
    Remove-Item -LiteralPath $buildOutputFullPath -Recurse -Force
}
if (Test-Path (Join-Path $PackageDestinationDir "_internal")) {
    $internalDir = Resolve-Path -LiteralPath (Join-Path $PackageDestinationDir "_internal")
    $destinationFullPath = (Resolve-Path -LiteralPath $PackageDestinationDir).Path
    if (-not $internalDir.Path.StartsWith($destinationFullPath, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove unsafe sidecar dependency path: $($internalDir.Path)"
    }
    Remove-Item -LiteralPath $internalDir.Path -Recurse -Force
    if (Test-Path -LiteralPath $internalDir.Path) {
        throw "Failed to remove stale sidecar dependency directory: $($internalDir.Path)"
    }
}
if (Test-Path $OutputPath) {
    Remove-Item -LiteralPath $OutputPath -Force
}

Push-Location $BackendDir
try {
    & $PythonCommand -m PyInstaller `
        --clean `
        --onedir `
        --noconsole `
        --name "$ExecutableBaseName-$TargetTriple" `
        --contents-directory "_internal" `
        --collect-submodules "pyannote.audio" `
        --collect-data "pyannote.audio" `
        --collect-submodules "faster_whisper" `
        --collect-data "faster_whisper" `
        --collect-submodules "transformers.models.cohere_asr_v2" `
        --hidden-import "transformers.models.cohere_asr.feature_extraction_cohere_asr" `
        --collect-submodules "transformers.models.auto" `
        --recursive-copy-metadata "transformers" `
        --collect-data "kernels" `
        --collect-submodules "huggingface_hub" `
        --collect-data "huggingface_hub" `
        --collect-submodules "av" `
        --collect-binaries "av" `
        --collect-data "av" `
        --collect-submodules "ctranslate2" `
        --collect-binaries "ctranslate2" `
        --collect-data "ctranslate2" `
        --collect-submodules "tokenizers" `
        --collect-binaries "tokenizers" `
        --collect-data "tokenizers" `
        --collect-submodules "lxml" `
        --collect-binaries "lxml" `
        --collect-data "lxml" `
        --hidden-import "unicodedata" `
        @SslRuntimeDataArgs `
        --add-data "${BrandConfigPath}:configs" `
        --distpath $BuildDistDir `
        --workpath (Join-Path $BackendDir "build") `
        --specpath (Join-Path $BackendDir "build") `
        $EntryPointPath
}
finally {
    Pop-Location
}

if (-not (Test-Path $BuildOutputDir)) {
    throw "Sidecar build failed: $BuildOutputDir was not created."
}

Copy-Item -Force (Join-Path $BuildOutputDir $OutputName) $OutputPath
Copy-Item -Recurse -Force (Join-Path $BuildOutputDir "_internal") (Join-Path $PackageDestinationDir "_internal")

if (-not (Test-Path $OutputPath)) {
    throw "Sidecar build failed: $OutputPath was not created."
}
if (-not (Test-Path (Join-Path $PackageDestinationDir "_internal"))) {
    throw "Sidecar build failed: _internal dependencies were not copied."
}
$lxmlEtree = Get-ChildItem -LiteralPath (Join-Path $PackageDestinationDir "_internal\lxml") -Filter "etree*.pyd" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $lxmlEtree) {
    throw "Sidecar build failed: lxml.etree was not bundled into _internal\lxml."
}
$unicodeData = Get-ChildItem -LiteralPath (Join-Path $PackageDestinationDir "_internal") -Filter "unicodedata*.pyd" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $unicodeData) {
    throw "Sidecar build failed: unicodedata was not bundled into _internal."
}
if (-not (Test-Path -LiteralPath (Join-Path $PackageDestinationDir "_internal\configs\brand.json") -PathType Leaf)) {
    throw "Sidecar build failed: configs\brand.json was not bundled into _internal."
}
# Transformers imports kernels when present, even for CPU-only Nano inference.
$kernelsDir = Join-Path $PackageDestinationDir "_internal\kernels"
if ((Test-Path -LiteralPath $kernelsDir) -and
    -not (Test-Path -LiteralPath (Join-Path $kernelsDir "_internals\python_depends.json") -PathType Leaf)) {
    throw "Sidecar build failed: kernels dependency data for Nano is missing."
}
if ((Get-PeSubsystem $OutputPath) -ne 2) {
    throw "Sidecar must be Windows GUI subsystem. Rebuild with PyInstaller --noconsole: $OutputPath"
}

Write-Host "Created sidecar: $OutputPath"
