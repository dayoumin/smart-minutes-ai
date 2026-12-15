param(
    [Parameter(Mandatory = $true)][string]$UpdateZip,
    [Parameter(Mandatory = $true)][string]$ScratchRoot,
    [Parameter(Mandatory = $true)][string]$NanoModel,
    [Parameter(Mandatory = $true)][string]$SampleAudio
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$baseline = (Get-Content -LiteralPath (Join-Path $repo 'deploy/cloudflare/desktop-install-release.json') -Raw | ConvertFrom-Json).release
$origin = 'https://barorok.ecomarin.workers.dev'
if ($baseline.commit -cnotmatch '^[a-f0-9]{40}$' -or $baseline.origin -cne $origin -or
    $baseline.downloadPath -cne "/downloads/lmo_audio_install_$($baseline.commit).zip" -or
    $baseline.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $baseline.bytes -le 0) {
    throw 'Invalid published desktop install baseline.'
}
git -C $repo merge-base --is-ancestor $baseline.commit $env:GITHUB_SHA
if ($LASTEXITCODE -ne 0) { throw 'The update must descend from the published desktop source.' }

New-Item -ItemType Directory -Path $ScratchRoot | Out-Null
$baselineZip = Join-Path $ScratchRoot 'baseline.zip'
Invoke-WebRequest -Uri ($origin + $baseline.downloadPath) -MaximumRedirection 0 -OutFile $baselineZip
if ((Get-Item -LiteralPath $baselineZip).Length -ne $baseline.bytes -or
    (Get-FileHash -LiteralPath $baselineZip -Algorithm SHA256).Hash -ne $baseline.sha256) {
    throw 'Published desktop install baseline failed archive verification.'
}
$baselineFolder = Join-Path $ScratchRoot 'baseline'
Expand-Archive -LiteralPath $baselineZip -DestinationPath $baselineFolder
$installation = Join-Path $baselineFolder 'lmo_audio'
$manifestPath = Join-Path $installation 'release-manifest.json'
$installed = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($installed.commit -cne $baseline.commit -or $installed.dirty -ne $false) {
    throw 'Extracted desktop baseline does not match the published build.'
}

# Simulate an existing user's downloaded model with pinned inputs already verified by CI.
$modelTarget = Join-Path $installation 'models/cohere-transcribe-2.0-nano'
Copy-Item -LiteralPath $NanoModel -Destination $modelTarget -Recurse
$configPath = Join-Path $installation 'backend/config.json'
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json -AsHashtable
if (-not $config.privacy) { $config.privacy = @{} }
$config.privacy.auto_save_hwpx_copy = $true
$config | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
$outputDir = Join-Path $installation 'backend/outputs'
New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
$recordPath = Join-Path $outputDir 'update-ci-fixture_result.json'
@{
    segments = @(@{ start = 0; end = 1; speaker = 'SPEAKER_00'; text = 'Synthetic update preservation fixture.' })
    summary = @{ title = 'Update preservation fixture'; overview = 'Preserve the generated record.' }
} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $recordPath -Encoding utf8NoBOM
$audioPath = Join-Path $outputDir 'update-ci-fixture.wav'
Copy-Item -LiteralPath $SampleAudio -Destination $audioPath
$protected = @($configPath, $recordPath, $audioPath) + @(
    Get-ChildItem -LiteralPath $modelTarget -Recurse -File | ForEach-Object FullName
)
$before = @{}
foreach ($file in $protected) { $before[$file] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }

$expandedUpdate = Join-Path $ScratchRoot 'update'
Expand-Archive -LiteralPath $UpdateZip -DestinationPath $expandedUpdate
$update = Get-Content -LiteralPath (Join-Path $expandedUpdate 'payload/release-manifest.json') -Raw | ConvertFrom-Json
if ($update.commit -cne $env:GITHUB_SHA -or $update.dirty -ne $false -or $update.commit -ceq $baseline.commit) {
    throw 'Update archive is not a new clean build of the requested commit.'
}
& (Join-Path $expandedUpdate 'update_lmo_audio.ps1') -TargetDir $installation -PackageDir $expandedUpdate
if ($LASTEXITCODE -ne 0) { throw "Desktop update failed verification (exit $LASTEXITCODE)." }
foreach ($file in $protected) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or
        (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $before[$file]) {
        throw "Update changed a protected CI fixture file: $([IO.Path]::GetRelativePath($installation, $file))"
    }
}
$applied = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($applied.commit -cne $update.commit) { throw 'The update did not replace the installed build.' }
Write-Host "Applied $($update.commit) to published baseline $($baseline.commit); $($protected.Count) settings, record, audio and model fixture files retained their SHA-256."
