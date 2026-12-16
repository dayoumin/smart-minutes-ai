param(
    [ValidateSet("faster-whisper", "qwen3-asr")]
    [string]$Engine = "qwen3-asr",
    [string]$Python = "",
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

if ($Engine -eq "faster-whisper") {
    $venv = Join-Path $root "backend\.venv-asr-faster-whisper"
    $packages = @("faster-whisper", "huggingface-hub")
} else {
    $venv = Join-Path $root "backend\.venv-asr-qwen3"
    $packages = @("qwen-asr", "huggingface-hub", "soundfile")
}

$resolve = Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1'
$pythonExe = Join-Path $venv "Scripts\python.exe"
$exists = Test-Path -LiteralPath $venv
if ($exists -and !$Force) {
    $pythonExe = & $resolve $pythonExe
}
if (!$exists -or $Force) {
    $basePython = & $resolve $Python
    if ($exists) {
        if ($basePython.StartsWith($venv + '\', [StringComparison]::OrdinalIgnoreCase) -or
            ((Get-Item -LiteralPath $venv).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Cannot recreate a linked environment or remove the selected Python."
        }
        $backup = "$venv.backup-$([guid]::NewGuid().ToString('N'))"
        Move-Item -LiteralPath $venv -Destination $backup
        Write-Host "Previous environment preserved at $backup"
    }
    & $basePython -B -m venv $venv
    if ($LASTEXITCODE -ne 0) { throw "Failed to create ASR environment" }
    $pythonExe = & $resolve $pythonExe
}
& $pythonExe -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "Could not upgrade pip" }
& $pythonExe -m pip install @packages
if ($LASTEXITCODE -ne 0) { throw "Could not install ASR dependencies" }

Write-Host "ASR benchmark environment ready: $venv"
Write-Host "Python: $pythonExe"
