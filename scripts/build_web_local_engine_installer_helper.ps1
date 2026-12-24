param(
    [string]$Python = "backend\.venv-desktop\Scripts\python.exe",
    [string]$OutputPath = "releases\web-local-engine-installer-poc\build-input\barorok-installer-preflight.exe"
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BackendDir = Join-Path $RepoRoot "backend"
$ExpectedOutput = [System.IO.Path]::GetFullPath(
    (Join-Path $RepoRoot "releases\web-local-engine-installer-poc\build-input\barorok-installer-preflight.exe")
)
$ResolvedOutput = if ([System.IO.Path]::IsPathRooted($OutputPath)) {
    [System.IO.Path]::GetFullPath($OutputPath)
}
else {
    [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $OutputPath))
}
if (-not $ResolvedOutput.Equals($ExpectedOutput, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "OutputPath must be the dedicated installer helper path."
}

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
    throw "Python with PyInstaller is required before replacing installer helper output."
}

$WorkRoot = Join-Path $RepoRoot "build\web-local-engine-installer-preflight-helper"
$DistRoot = [System.IO.Path]::GetDirectoryName($ResolvedOutput)
if (Test-Path -LiteralPath $WorkRoot) {
    $resolvedWork = (Resolve-Path -LiteralPath $WorkRoot).Path
    $expectedWork = [System.IO.Path]::GetFullPath($WorkRoot)
    if (-not $resolvedWork.Equals($expectedWork, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to replace an unexpected helper work directory."
    }
    Remove-Item -LiteralPath $resolvedWork -Recurse -Force
}
if (Test-Path -LiteralPath $ResolvedOutput) {
    Remove-Item -LiteralPath $ResolvedOutput -Force
}
# Setup uses the folder build, which does not unpack itself on every start.
# The program folder keeps the one-file build for the uninstaller.
$SetupRoot = Join-Path $DistRoot "setup-helper"
$SetupOutput = Join-Path $SetupRoot "barorok-installer-preflight\barorok-installer-preflight.exe"
if (Test-Path -LiteralPath $SetupRoot) {
    Remove-Item -LiteralPath $SetupRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null
New-Item -ItemType Directory -Path $DistRoot -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $WorkRoot "spec") -Force | Out-Null

foreach ($Build in @(
    @{ Mode = "--onefile"; Dist = $DistRoot; Output = $ResolvedOutput },
    @{ Mode = "--onedir"; Dist = $SetupRoot; Output = $SetupOutput }
)) {
    & $PythonCommand -m PyInstaller `
        --noconfirm `
        --clean `
        $Build.Mode `
        --noconsole `
        --name "barorok-installer-preflight" `
        --paths $BackendDir `
        --distpath $Build.Dist `
        --workpath (Join-Path $WorkRoot "work") `
        --specpath (Join-Path $WorkRoot "spec") `
        (Join-Path $BackendDir "web_local_engine_installer_preflight.py")
    if ($LASTEXITCODE -ne 0) {
        throw "Installer preflight helper build failed ($($Build.Mode))."
    }
    if (-not (Test-Path -LiteralPath $Build.Output -PathType Leaf)) {
        throw "Installer preflight helper output is missing ($($Build.Mode))."
    }
    # Fail here, not in the installer, if the packaged Python cannot start.
    $Started = Start-Process -FilePath $Build.Output -ArgumentList "--help" -WindowStyle Hidden -PassThru
    try {
        # Read the handle now. Windows PowerShell loses the exit code without it.
        $null = $Started.Handle
        if (-not $Started.WaitForExit(120000)) {
            $Started.Kill()
            throw "The built installer helper did not start in time ($($Build.Mode))."
        }
        if ($Started.ExitCode -ne 0) {
            throw "The built installer helper did not start ($($Build.Mode), exit $($Started.ExitCode))."
        }
    }
    finally {
        $Started.Dispose()
    }
    Write-Host "Installer preflight helper created: $($Build.Output)"
}
