param(
    [ValidateRange(1, 65535)]
    [int]$Port = 17863
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$backendDir = Join-Path $repoRoot "backend"
$devEnv = Join-Path $backendDir ".venv"
$resolve = Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1'
# Never silently bypass an existing but unusable development environment.
$python = if (Test-Path -LiteralPath $devEnv) {
    & $resolve (Join-Path $devEnv "Scripts\python.exe")
} else {
    & $resolve
}
$runtimeId = & $python -I -B -S (Join-Path $PSScriptRoot 'python_security.py') --runtime-id
if ($LASTEXITCODE -ne 0 -or !$runtimeId) { throw "Python runtime verification failed" }

if (-not $env:ANALYSIS_MODE) { $env:ANALYSIS_MODE = "real" }

function Test-ProjectBackend {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2 -MaximumRedirection 0
        if ($health.ok -ne $true -or $health.service -ne "NIFS AI Meeting API" -or
            $health.runtime_id -cne $runtimeId -or $health.backend_dir -ne $backendDir -or
            $health.python_executable -ne $python) { return $false }
        $settings = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/settings" -TimeoutSec 2 -MaximumRedirection 0
        return ($settings.analysis_mode -ceq $env:ANALYSIS_MODE)
    } catch {
        return $false
    }
}

if (Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -eq $Port }) {
    if (Test-ProjectBackend) {
        Write-Host "Verified backend already running on port $Port"
        return
    }
    throw "Port $Port is occupied by an unverified server or another analysis mode. Choose a free -Port."
}

& $python -B -c "import fastapi, uvicorn, faster_whisper; print('backend runtime ok')"
if ($LASTEXITCODE -ne 0) { throw "Backend dependency check failed" }

$process = Start-Process -FilePath $python -ArgumentList @(
    "-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", "$Port"
) -WorkingDirectory $backendDir -WindowStyle Hidden -PassThru

for ($i = 0; $i -lt 30; $i += 1) {
    Start-Sleep -Milliseconds 500
    if ($process.HasExited) { break }
    if (Test-ProjectBackend) {
        Write-Host "Backend started on http://127.0.0.1:$Port"
        return
    }
}

if (-not $process.HasExited) { $process.Kill() }
throw "Backend did not become healthy on port $Port with expected runtime: $python"
