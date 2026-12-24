#Requires -Version 7.0
# Identify the public engine installer that a release candidate upgrades, and
# check that it can be downloaded before spending time on a build.
# The variable names differ from the parameter names because dot-sourcing would
# otherwise overwrite the caller's variables.
param(
    [Alias('Descriptor')][string]$BaselineDescriptor,
    [Alias('EngineVersion')][string]$BaselineCandidateVersion
)

function Get-BaselineInstallerIdentity {
    param([string]$DescriptorPath, [string]$CandidateVersion)
    $release = Get-Content -LiteralPath $DescriptorPath -Raw | ConvertFrom-Json
    if ($release.origin -cne 'https://barorok.ecomarin.workers.dev' -or
        $release.engineVersion -cnotmatch '^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$' -or
        $release.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $release.bytes -le 0) {
        throw 'The previous public engine descriptor is invalid.'
    }
    $name = "Barorok-Local-Engine-Setup-$($release.engineVersion).exe"
    if ($release.downloadPath -cne "/downloads/$name") { throw 'Unexpected previous installer path.' }
    if (!$CandidateVersion) { throw 'Enter the candidate engine version.' }
    if ($release.engineVersion -ceq $CandidateVersion) {
        throw 'The upgrade check requires a different, public baseline version.'
    }
    return @{
        Version = $release.engineVersion
        Name = $name
        Uri = $release.origin + $release.downloadPath
        Bytes = [long]$release.bytes
        Sha256 = $release.sha256
    }
}

function Assert-BaselineInstallerAvailable {
    param([string]$Uri, [long]$Bytes, [int]$RetryDelaySeconds = 5)
    # Only connection and server errors are worth another attempt.
    for ($attempt = 1; ; $attempt++) {
        $status = 0
        $failure = ''
        try {
            $response = Invoke-WebRequest -Uri $Uri -Method Head -MaximumRedirection 0 -SkipHttpErrorCheck -TimeoutSec 30 -ErrorAction Stop
            $status = [int]$response.StatusCode
        } catch { $failure = $_.Exception.Message }
        if (($status -ge 200 -and $status -lt 500) -or $attempt -ge 3) { break }
        Start-Sleep -Seconds $RetryDelaySeconds
    }
    if ($status -ne 200) { throw "The previous public installer is not available (HTTP $status$(if ($failure) { ": $failure" }))." }
    $length = $response.Headers['Content-Length'] -join ','
    if ($length -cne [string]$Bytes) {
        throw "The previous public installer has [$length] bytes instead of the committed $Bytes."
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    $identity = Get-BaselineInstallerIdentity $BaselineDescriptor $BaselineCandidateVersion
    Assert-BaselineInstallerAvailable -Uri $identity.Uri -Bytes $identity.Bytes
    Write-Host "The upgrade baseline $($identity.Version) is available ($($identity.Bytes) bytes)."
}
