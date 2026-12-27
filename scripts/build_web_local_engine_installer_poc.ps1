param(
    [string]$Python = "backend\.venv-desktop\Scripts\python.exe",
    [string]$Makensis = "makensis.exe",
    [string]$ArtifactDir = "releases\web-local-engine-poc",
    [string]$OutputDir = "releases\web-local-engine-installer-poc",
    [switch]$DiagnosticLogs,
    # Only for a GitHub job whose earlier step ran check_engine_installer.ps1 on
    # the same checkout with the same compiler. Every other build runs the checks.
    [switch]$InstallerChecksPassed
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ExpectedArtifactDir = [System.IO.Path]::GetFullPath((Join-Path $RepoRoot "releases\web-local-engine-poc"))
$OutputFolder = if ($DiagnosticLogs) { "releases\web-local-engine-installer-diagnostic" } else { "releases\web-local-engine-installer-poc" }
if ($DiagnosticLogs -and -not $PSBoundParameters.ContainsKey("OutputDir")) { $OutputDir = $OutputFolder }
$ExpectedOutputDir = [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $OutputFolder))
$ResolvedArtifactDir = if ([System.IO.Path]::IsPathRooted($ArtifactDir)) {
    [System.IO.Path]::GetFullPath($ArtifactDir)
}
else {
    [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $ArtifactDir))
}
$ResolvedOutputDir = if ([System.IO.Path]::IsPathRooted($OutputDir)) {
    [System.IO.Path]::GetFullPath($OutputDir)
}
else {
    [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $OutputDir))
}
if (-not $ResolvedArtifactDir.Equals($ExpectedArtifactDir, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "ArtifactDir must be the dedicated verified web local-engine PoC folder."
}
if (-not $ResolvedOutputDir.Equals($ExpectedOutputDir, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "OutputDir must be the dedicated installer PoC folder."
}

$MakensisCommand = Get-Command $Makensis -CommandType Application -ErrorAction SilentlyContinue
if ($null -eq $MakensisCommand) {
    throw "makensis.exe is required. Install or provide a trusted Windows NSIS compiler before the home-PC build gate."
}
$ResolvedMakensis = $MakensisCommand.Source

$PythonCommand = if ([System.IO.Path]::IsPathRooted($Python)) {
    [System.IO.Path]::GetFullPath($Python)
}
elseif ($Python -match '[\\/]') {
    [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $Python))
}
else {
    $Python
}
$PythonCommand = & (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1') $PythonCommand
& $PythonCommand -c "import PyInstaller"
if ($LASTEXITCODE -ne 0) {
    throw "Python with PyInstaller is required before replacing installer output."
}

$ManifestPath = Join-Path $ResolvedArtifactDir "poc-manifest.json"
if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    throw "The verified frozen artifact manifest is missing."
}
$Manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (
    $Manifest.packageFormat -ne "barorok-web-local-engine-poc-v1" -or
    $Manifest.installScope -ne "current-user" -or
    $Manifest.bind -ne "127.0.0.1:17863" -or
    $Manifest.userDataRoot -ne "%LOCALAPPDATA%\Barorok\LocalEngine" -or
    $Manifest.signed -ne $false -or
    $Manifest.distributionReady -ne $false
) {
    throw "The frozen artifact is not the expected unsigned current-user PoC input."
}
if (-not $DiagnosticLogs -and $Manifest.bundledDiarization -ne $true) {
    throw "The frozen artifact must include the verified speaker separation model."
}
$EngineVersion = [string]$Manifest.engineVersion
if ($EngineVersion -notmatch '^[A-Za-z0-9._-]+$') {
    throw "The engine version cannot be passed safely to the installer compiler."
}
$EngineCandidates = @($Manifest.payloadFiles | Where-Object {
    [string]$_.path -match '^engine\\barorok-local-engine-[A-Za-z0-9_-]+\.exe$'
})
if ($EngineCandidates.Count -ne 1) {
    throw "The frozen artifact must contain exactly one local-engine executable."
}
$EngineRelativePath = [string]$EngineCandidates[0].path
$EnginePath = Join-Path $ResolvedArtifactDir $EngineRelativePath
if (-not (Test-Path -LiteralPath $EnginePath -PathType Leaf)) {
    throw "The local-engine executable declared by the manifest is missing."
}
$EngineExeName = [System.IO.Path]::GetFileName($EngineRelativePath)
$IconPath = Join-Path $RepoRoot "desktop-app\src-tauri\icons\icon.ico"
$NsiPath = Join-Path $RepoRoot "installer\web-local-engine.nsi"
$BrandConfigPath = Join-Path $RepoRoot "configs\brand.json"
if (-not (Test-Path -LiteralPath $IconPath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $NsiPath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $BrandConfigPath -PathType Leaf)) {
    throw "Installer source input is missing."
}
# The product display name is written only in configs\brand.json; NSIS receives it as ${BRAND_NAME}.
$BrandName = [string](Get-Content -LiteralPath $BrandConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json).brandName
# The brand becomes part of a Start menu file name and NSIS strings, so only
# plain letters, digits, inner spaces, hyphens and underscores are allowed.
if ($BrandName -notmatch '\A(?:[\p{L}\p{N}][\p{L}\p{N} _-]{0,38}[\p{L}\p{N}]|[\p{L}\p{N}])\z') {
    throw "configs\brand.json brandName must be 1-40 letters, digits, spaces, hyphens or underscores."
}

& $PythonCommand (Join-Path $RepoRoot "scripts\verify_web_local_engine_poc.py") `
    $ResolvedArtifactDir `
    --manifest-only
if ($LASTEXITCODE -ne 0) {
    throw "The frozen artifact failed closed-manifest verification."
}

if ($InstallerChecksPassed -and $env:GITHUB_ACTIONS -cne "true") {
    throw "InstallerChecksPassed is only for a GitHub job that already ran check_engine_installer.ps1."
}
# Run isolated Windows fixtures with the exact compiler used below. Fail before
# replacing any previous output, even if the compiler or test is missing.
if (-not $InstallerChecksPassed) {
$PreviousMakensis = $env:LMO_MAKENSIS
try {
    $env:LMO_MAKENSIS = $ResolvedMakensis
    & $PythonCommand -B (Join-Path $RepoRoot "tests\test_installer_stage_engine.py") -v
    if ($LASTEXITCODE -ne 0) {
        throw "Installer concurrency and recovery checks failed. Existing output was retained."
    }
    # Slow helper start, engine readiness and rollback through the real branches.
    & $PythonCommand -B (Join-Path $RepoRoot "tests\test_installer_process_observer.py") -v
    if ($LASTEXITCODE -ne 0) {
        throw "Installer engine readiness checks failed. Existing output was retained."
    }
} finally {
    $env:LMO_MAKENSIS = $PreviousMakensis
}
}

if (Test-Path -LiteralPath $ResolvedOutputDir) {
    $resolvedExisting = (Resolve-Path -LiteralPath $ResolvedOutputDir).Path
    if (-not $resolvedExisting.Equals($ExpectedOutputDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to replace an unexpected installer output directory."
    }
    Remove-Item -LiteralPath $resolvedExisting -Recurse -Force
}
New-Item -ItemType Directory -Path $ResolvedOutputDir -Force | Out-Null

$HelperPath = Join-Path $ResolvedOutputDir "build-input\barorok-installer-preflight.exe"
$HelperDir = Join-Path $ResolvedOutputDir "build-input\setup-helper\barorok-installer-preflight"
if ($DiagnosticLogs) {
    $ReferenceDir = Join-Path $RepoRoot "releases\web-local-engine-installer-poc"
    & $PythonCommand (Join-Path $PSScriptRoot "extract_installer_diagnostic_helper.py") `
        --installer (Join-Path $ReferenceDir "Barorok-Local-Engine-Setup-$EngineVersion.exe") `
        --descriptor (Join-Path $ReferenceDir "installer-poc-manifest.json") `
        --engine-version $EngineVersion `
        --output $HelperPath `
        --setup-output $HelperDir
}
else {
    & (Join-Path $PSScriptRoot "build_web_local_engine_installer_helper.ps1") `
        -Python $Python `
        -OutputPath $HelperPath
}
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $HelperPath -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $HelperDir "barorok-installer-preflight.exe") -PathType Leaf)) {
    throw "Installer preflight helper build failed."
}

$Suffix = if ($DiagnosticLogs) { "-diagnostic" } else { "" }
$InstallerPath = Join-Path $ResolvedOutputDir "Barorok-Local-Engine-Setup-$EngineVersion$Suffix.exe"
$DiagnosticArguments = @()
if ($DiagnosticLogs) {
    # The diagnostic-only report program explains an engine that does not start or stop.
    $ReportPath = Join-Path $ResolvedOutputDir "build-input\barorok-installer-diagnostic-report.exe"
    & (Join-Path $PSScriptRoot "build_installer_diagnostic_report.ps1") `
        -Python $Python `
        -OutputPath $ReportPath
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $ReportPath -PathType Leaf)) {
        throw "Diagnostic report program build failed."
    }
    $DiagnosticArguments += "/DINSTALLER_DIAGNOSTICS"
    $DiagnosticArguments += "/DDIAGNOSTIC_REPORT_PATH=$ReportPath"
}
& $ResolvedMakensis `
    "/V3" `
    "/INPUTCHARSET" "UTF8" `
    "/OUTPUTCHARSET" "UTF8" `
    "/DARTIFACT_DIR=$ResolvedArtifactDir" `
    "/DHELPER_PATH=$HelperPath" `
    "/DHELPER_DIR=$HelperDir" `
    "/DOUTPUT_FILE=$InstallerPath" `
    "/DENGINE_EXE_NAME=$EngineExeName" `
    "/DENGINE_VERSION=$EngineVersion" `
    "/DICON_PATH=$IconPath" `
    "/DBRAND_NAME=$BrandName" `
    @DiagnosticArguments `
    $NsiPath
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) {
    throw "NSIS installer build failed."
}

function Get-FileHashValue([string]$Path) {
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace "-", "").ToLowerInvariant()
        }
        finally {
            $sha.Dispose()
        }
    }
    finally {
        $stream.Dispose()
    }
}

$InstallerFile = Get-Item -LiteralPath $InstallerPath
$HelperPrefix = (Get-Item -LiteralPath $HelperDir).FullName.TrimEnd('\') + '\'
$SetupHelperFiles = @(Get-ChildItem -LiteralPath $HelperDir -Recurse -File | Sort-Object FullName | ForEach-Object {
    [ordered]@{
        path = $_.FullName.Substring($HelperPrefix.Length).Replace('\', '/')
        bytes = $_.Length
        sha256 = Get-FileHashValue $_.FullName
    }
})
$InstallerManifest = [ordered]@{
    packageFormat = "barorok-web-local-engine-installer-poc-v1"
    engineVersion = $EngineVersion
    generatedAt = [DateTime]::UtcNow.ToString("o")
    installScope = "current-user"
    installRoot = "%LOCALAPPDATA%\Programs\Barorok\LocalEngine"
    userDataRoot = "%LOCALAPPDATA%\Barorok\LocalEngine"
    stagingMode = "same-volume-stage-atomic-rename"
    preservedUserData = @("config", "models", "database", "results", "logs", "temp")
    installer = [ordered]@{
        file = $InstallerFile.Name
        bytes = $InstallerFile.Length
        sha256 = Get-FileHashValue $InstallerFile.FullName
    }
    # The diagnostic build finds these exact files inside this installer.
    helper = [ordered]@{
        installed = [ordered]@{
            bytes = (Get-Item -LiteralPath $HelperPath).Length
            sha256 = Get-FileHashValue $HelperPath
        }
        setup = $SetupHelperFiles
    }
    signed = $false
    distributionReady = $false
}
if ($DiagnosticLogs) {
    $InstallerManifest["diagnosticLogs"] = [ordered]@{
        temporary = $true
        path = "Downloads\LMO-install-diagnostic.log"
        append = $true
        # Identify the packaged engine instead of claiming whether it was rebuilt:
        # the engine start-up log exists only in engines built after 2026-11-08.
        engineVersion = $EngineVersion
        engineExeSha256 = Get-FileHashValue $EnginePath
        helperRebuilt = $false
        helperSha256 = Get-FileHashValue $HelperPath
        reportProgramSha256 = Get-FileHashValue $ReportPath
    }
}
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText(
    (Join-Path $ResolvedOutputDir "installer-poc-manifest.json"),
    (($InstallerManifest | ConvertTo-Json -Depth 6) + "`n"),
    $Utf8NoBom
)

$BuildInputDir = Join-Path $ResolvedOutputDir "build-input"
if (Test-Path -LiteralPath $BuildInputDir) {
    Remove-Item -LiteralPath $BuildInputDir -Recurse -Force
}

Write-Host "Unsigned current-user installer PoC created: $InstallerPath"
Write-Host "Development artifact only. Do not publish a download CTA."
