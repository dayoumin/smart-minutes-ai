# The Windows setup-python cache can lag behind the required security patch.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64') {
    throw 'This interpreter is for Windows x64 GitHub Actions jobs only.'
}
$url = 'https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-x86_64-pc-windows-msvc-install_only.tar.gz'
$expected = 'b5bd28026facbca690b9bd546d98e638a1fa9351298de0896f0d31073c4e7a81'
$directory = Join-Path $env:RUNNER_TEMP ("lmo-python-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $directory | Out-Null
$archive = Join-Path $directory 'python.tar.gz'
Invoke-WebRequest -Uri $url -OutFile $archive
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
    throw 'Windows Python archive SHA-256 mismatch.'
}
& tar.exe -xzf $archive -C $directory
if ($LASTEXITCODE -ne 0) { throw 'Cannot unpack Windows Python.' }
$python = & (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1') (Join-Path $directory 'python\python.exe')
& $python -I -B -S -c "import sys; print(sys.executable, sys.version)"
if ($LASTEXITCODE -ne 0) { throw 'Windows Python startup failed.' }
"LMO_BUILD_PYTHON=$python" | Add-Content -LiteralPath $env:GITHUB_ENV -Encoding utf8NoBOM
