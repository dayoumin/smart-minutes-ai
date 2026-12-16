param([string]$Candidate)
$ErrorActionPreference = 'Stop'
if (!$Candidate) { $Candidate = Join-Path $PSScriptRoot '..\backend\.venv-desktop\Scripts\python.exe' }
if (!(Test-Path -LiteralPath $Candidate -PathType Leaf)) { throw "Missing project Python: $Candidate" }
$exe = (Get-Item -LiteralPath $Candidate).FullName
& $exe -I -B -S (Join-Path $PSScriptRoot 'python_security.py')
if ($LASTEXITCODE -ne 0) { throw "Python security check failed: $exe" }
return $exe
