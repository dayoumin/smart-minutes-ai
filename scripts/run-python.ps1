$ErrorActionPreference = 'Stop'
$python = & (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1')
& $python @args
exit $LASTEXITCODE
