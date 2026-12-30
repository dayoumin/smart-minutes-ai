param(
    [ValidateSet("quick", "release", "portable")]
    [string]$Tier = "quick",
    [switch]$SkipFrontend,
    [switch]$SkipBackend,
    [switch]$SkipSimulations,
    [switch]$SkipPortableVerify,
    [switch]$AllowDirtyPortable,
    [switch]$IncludeModelSmoke,
    [int]$PortableTimeoutSeconds = 240
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")

$BackendQuickModules = @(
    "backend.test_analysis_errors",
    "backend.test_brand",
    "backend.test_job_checkpoints",
    "backend.test_model_manager",
    "backend.test_storage_preflight",
    "backend.test_web_local_engine_runtime",
    "tests.test_align_speakers",
    "tests.test_export_hwpx",
    "tests.test_export_record",
    "backend.test_summary_display",
    "tests.test_qwen_segments",
    "tests.test_summarize_followups",
    "tests.test_transcript_display",
    "tests.test_portable_release_scripts",
    "tests.test_web_local_engine_packaging"
)

$BackendReleaseModules = @(
    "tests.test_summary_generation_limits",
    "tests.test_model_review",
    "tests.test_prompt_comparison",
    "backend.test_api",
    "backend.test_web_local_engine_installer_preflight",
    "backend.test_ollama_runtime_update",
    "backend.test_update_activity",
    "backend.test_web_local_engine_process_exit",
    "backend.test_web_local_engine_shutdown",
    "backend.test_windows_process_job",
    "tests.test_pre_push_hook",
    "tests.test_source_python_runtime",
    "tests.test_update_package_scripts"
)

$FrontendSimulationScripts = @(
    "test:generation-flow",
    "test:analysis-stop-flow",
    "test:resume-flow",
    "test:resume-draft-flow",
    "test:edit-guard-flow",
    "test:close-guard-flow",
    "test:app-dialog-flow",
    "test:audio-extract-ui",
    "test:meeting-detail-flow",
    "test:desktop-diarization-readiness",
    "test:settings-backend-restart",
    "test:settings-model-management",
    "test:settings-model-downloads",
    "test:topic-generation-ui",
    "test:organize-ui",
    "test:local-engine-first-install",
    "test:local-engine-connection-ui",
    "test:local-engine-launch",
    "test:new-record-home-flow",
    "test:meeting-archive-flow",
    "test:sidebar-collapse",
    "test:update-guide",
    "test:screen-buttons",
    "test:report-ui",
    "test:template-selection-flow",
    "test:download-scope-flow",
    "test:writer-model-readiness",
    "test:review-trial"
)

function Invoke-External([string]$FilePath, [string[]]$ArgumentList) {
    & $FilePath @ArgumentList
    if ($LASTEXITCODE -ne 0) {
        throw "Command failed with exit code ${LASTEXITCODE}: $FilePath $($ArgumentList -join ' ')"
    }
}

# A failed step is recorded and the run continues, so one failure cannot hide later ones.
$script:FailedSteps = New-Object System.Collections.Generic.List[string]

function Invoke-Step([string]$Name, [scriptblock]$Block) {
    Write-Host ""
    Write-Host "== $Name"
    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        & $Block
        $stopwatch.Stop()
        Write-Host ("PASS {0} ({1:n1}s)" -f $Name, $stopwatch.Elapsed.TotalSeconds)
    }
    catch {
        $stopwatch.Stop()
        Write-Host ("FAIL {0} ({1:n1}s): {2}" -f $Name, $stopwatch.Elapsed.TotalSeconds, $_.Exception.Message)
        $script:FailedSteps.Add($Name)
    }
}

function Get-CheckPython {
    $desktopPython = Join-Path $RepoRoot "backend\.venv-desktop\Scripts\python.exe"
    if (Test-Path -LiteralPath $desktopPython) {
        return $desktopPython
    }

    if ($Tier -in @("release", "portable")) {
        throw "Release and portable checks require backend\.venv-desktop\Scripts\python.exe. Run the portable build venv setup before release verification."
    }

    $candidates = @(
        (Join-Path $RepoRoot "backend\.venv\Scripts\python.exe"),
        (Join-Path $RepoRoot "backend\.venv-test312\Scripts\python.exe")
    )

    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            return $candidate
        }
    }

    $pythonCommand = Get-Command python -ErrorAction SilentlyContinue
    if ($pythonCommand) {
        return $pythonCommand.Source
    }

    throw "No Python runtime found. Expected backend\.venv-desktop\Scripts\python.exe for release checks."
}

function Invoke-PythonUnittest([string]$Python, [string[]]$Modules) {
    $previousPythonPath = $env:PYTHONPATH
    $backendPath = Join-Path $RepoRoot "backend"
    try {
        if ($previousPythonPath) {
            $env:PYTHONPATH = "$backendPath;$($RepoRoot.Path);$previousPythonPath"
        }
        else {
            $env:PYTHONPATH = "$backendPath;$($RepoRoot.Path)"
        }
        Invoke-External $Python (@("-m", "unittest") + $Modules)
    }
    finally {
        if ($null -eq $previousPythonPath) {
            Remove-Item Env:\PYTHONPATH -ErrorAction SilentlyContinue
        }
        else {
            $env:PYTHONPATH = $previousPythonPath
        }
    }
}

Set-Location $RepoRoot

Write-Host "Release check tier: $Tier"
Write-Host "Repository: $($RepoRoot.Path)"

Invoke-Step "git status" {
    Invoke-External "git" @("-c", "core.excludesFile=", "status", "--short", "--branch", "--untracked-files=all")
}

if (-not $SkipFrontend) {
    Invoke-Step "frontend typecheck" {
        Invoke-External "corepack" @("pnpm", "--dir", "desktop-app", "run", "typecheck")
    }

    Invoke-Step "frontend lint" {
        Invoke-External "corepack" @("pnpm", "--dir", "desktop-app", "run", "lint")
    }

    if ($Tier -in @("release", "portable")) {
        Invoke-Step "Storybook full UI checks" {
            Invoke-External "corepack" @("pnpm", "--dir", "desktop-app", "run", "storybook:verify", "all")
        }
        Invoke-Step "frontend engine and update contracts" {
            Invoke-External "corepack" @(
                "pnpm", "--dir", "desktop-app", "exec", "node", "--experimental-strip-types",
                "--test", "--test-concurrency=1", "scripts/test-api-auth-boundary.mjs",
                "scripts/test-desktop-release.mjs", "scripts/test-update-activity.mjs",
                "scripts/test-meeting-deletion-policy.mjs", "scripts/test-desktop-startup-read.mjs",
                "scripts/test-local-engine-browser-access.mjs", "scripts/test-finite-engine-json.mjs", "scripts/test-button-coverage.mjs"
            )
        }
    }
}
else {
    Write-Host "SKIP frontend checks"
}

if (-not $SkipBackend) {
    $python = $null
    Invoke-Step "backend python runtime" {
        $script:python = $null
        $script:python = & (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1') (Get-CheckPython)
        Write-Host "Python: $script:python"
    }
    $python = $script:python

    if (-not $python) {
        Write-Host "SKIP backend unittests; no Python runtime was found."
    }
    else {
        Invoke-Step "backend quick unittest" {
            Invoke-PythonUnittest $python $BackendQuickModules
        }

        if ($Tier -in @("release", "portable")) {
            Invoke-Step "backend API unittest" {
                Invoke-PythonUnittest $python $BackendReleaseModules
            }
            # The same runner as the pre-push hook and the GitHub engine build.
            Invoke-Step "engine installer checks" {
                . (Join-Path $PSScriptRoot "check_pre_push.ps1")
                Invoke-External "powershell" @(
                    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $PSScriptRoot "check_engine_installer.ps1"),
                    "-Python", $python, "-Makensis", (Get-PrePushMakensis)
                )
            }
        }

        if ($IncludeModelSmoke) {
            Invoke-Step "backend model smoke unittest" {
                Invoke-PythonUnittest $python @("backend.test_transcribe")
            }
        }
        else {
            Write-Host "SKIP backend model smoke unittest; pass -IncludeModelSmoke to run backend.test_transcribe."
        }
    }
}
else {
    Write-Host "SKIP backend checks"
}

if (($Tier -in @("release", "portable")) -and (-not $SkipSimulations)) {
    # A value left from a focused run would test another server or only part of a flow.
    foreach ($name in @(
            "APP_URL", "ARCHIVE_FLOW_SCENARIO", "LOCAL_ENGINE_UI_SCENARIO", "MEETING_DETAIL_CAPTURE_ONLY",
            "NEW_RECORD_HOME_SCENARIO", "SETTINGS_MODEL_SCENARIO", "WRITER_READINESS_SCENARIO")) {
        Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    }
    # The simulations write here which controls they showed and pressed; the step after them compares the two.
    # Storybook stays out: a press on an example does not prove the button in the app.
    $ButtonCoverage = Join-Path $RepoRoot (".tmp\button-coverage\release-{0:yyyyMMdd-HHmmss}-{1}" -f (Get-Date), $PID)
    $env:BUTTON_COVERAGE_DIR = $ButtonCoverage
    foreach ($scriptName in $FrontendSimulationScripts) {
        Invoke-Step "frontend simulation $scriptName" {
            Invoke-External "corepack" @("pnpm", "--dir", "desktop-app", "run", $scriptName)
        }
    }
    Remove-Item -LiteralPath "Env:BUTTON_COVERAGE_DIR"
    Invoke-Step "every shown button is pressed" {
        Invoke-External "node" @("desktop-app\scripts\report-button-coverage.mjs", $ButtonCoverage)
    }
}
elseif ($Tier -in @("release", "portable")) {
    Write-Host "SKIP frontend simulations"
}

if (($Tier -eq "portable") -and (-not $SkipPortableVerify)) {
    # The release build already ran the runtime smoke on its clean build folder.
    # The deploy folder may hold user records, so only check it read-only.
    Invoke-Step "portable installation integrity" {
        $args = @(
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            "scripts\verify_portable.ps1",
            "-PortableDir",
            "releases\lmo_audio",
            "-ExistingInstallation",
            "-TimeoutSeconds",
            [string]$PortableTimeoutSeconds
        )
        if ($AllowDirtyPortable) {
            $args += "-AllowDirty"
        }
        Invoke-External "powershell" $args
    }
}
elseif ($Tier -eq "portable") {
    Write-Host "SKIP portable verify"
}

Write-Host ""
if ($script:FailedSteps.Count -gt 0) {
    Write-Host "Release checks failed: $Tier ($($script:FailedSteps.Count) step(s))"
    foreach ($failed in $script:FailedSteps) {
        Write-Host "  FAIL $failed"
    }
    exit 1
}
Write-Host "Release checks completed: $Tier"
