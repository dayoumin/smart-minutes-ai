$ErrorActionPreference = "Stop"
$PrePushRepoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$PrePushSourcePaths = @("desktop-app", "backend", "scripts", "tests", "configs", "deploy", "installer", "package.json", "pnpm-lock.yaml", ".githooks", ".gitattributes", ".github", ".agents", ".claude", "AGENTS.md")

function Invoke-PrePushCommand([string]$FilePath, [string[]]$ArgumentList) {
    & $FilePath @ArgumentList
    if ($LASTEXITCODE -ne 0) {
        throw "Pre-push check failed: $FilePath (exit $LASTEXITCODE)."
    }
}

function Assert-PrePushSourcesCommitted {
    & git diff --quiet HEAD -- @PrePushSourcePaths
    if ($LASTEXITCODE -ne 0) {
        throw "Commit source changes before pushing so checks match the pushed commit."
    }
    $untrackedSource = @(& git ls-files --others --exclude-standard -- @PrePushSourcePaths)
    if ($LASTEXITCODE -ne 0) { throw "Could not inspect untracked source files." }
    if ($untrackedSource.Count -gt 0) {
        throw "Commit or move aside untracked source files before pushing."
    }
}

function Assert-PrePushRefUpdates([string]$RefUpdates) {
    $currentCommit = & git rev-parse --verify HEAD
    if ($LASTEXITCODE -ne 0) { throw "Could not identify the checked-out commit." }
    foreach ($line in ($RefUpdates -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $parts = $line.Trim() -split '\s+'
        if ($parts.Count -ne 4 -or $parts[1] -notmatch '^[a-fA-F0-9]{40}$' -or $parts[3] -notmatch '^[a-fA-F0-9]{40}$') {
            throw "Invalid pre-push ref input."
        }
        if ($parts[1] -eq ('0' * 40)) { continue }
        $targetCommit = & git rev-parse --verify ($parts[1] + '^{commit}')
        if ($LASTEXITCODE -ne 0 -or $targetCommit -ne $currentCommit) {
            throw "Push target must match the checked-out HEAD. Check out the target commit and run its checks first."
        }
    }
}

function Test-PrePushDocumentationPath([string]$Path) {
    if ($Path -match '(^|/)(\.agents|\.claude)/' -or $Path -match '(^|/)AGENTS\.md$') {
        return $false
    }
    return $Path -match '^(README|todo|roadmap|PROJECT_SPEC)\.md$' `
        -or $Path -match '^docs/.+\.(md|txt)$' `
        -or $Path -match '(^|/)README\.md$'
}

function Get-PrePushScope([string]$RefUpdates) {
    Assert-PrePushRefUpdates $RefUpdates
    $updates = @($RefUpdates -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($updates.Count -eq 0) {
        return [pscustomobject]@{ DocumentationOnly = $false; Paths = @(); ForceCore = $true; Reason = "No push range supplied." }
    }
    $paths = @{}
    $documentationOnly = $true
    $forceCore = $false
    $reason = "Only approved documentation paths or ref deletions."
    foreach ($line in $updates) {
        $parts = $line.Trim() -split '\s+'
        if ($parts[1] -eq ('0' * 40)) { continue }
        if ($parts[3] -eq ('0' * 40)) {
            $documentationOnly = $false; $forceCore = $true; $reason = "New remote ref."
            continue
        }
        $remoteCommit = & git rev-parse --verify --quiet ($parts[3] + '^{commit}')
        if ($LASTEXITCODE -ne 0) {
            $documentationOnly = $false; $forceCore = $true; $reason = "Remote base is not available locally."
            continue
        }
        # Inspect every outgoing commit, even changes later reverted. Combined merge entries
        # include resolutions without counting code already present on the remote parent again.
        # No rename detection: both deleted/added paths and executable/symlink modes stay visible.
        $changes = @(& git -c core.quotepath=false log --format= --raw --no-renames --diff-merges=dense-combined "$remoteCommit..$($parts[1])" --)
        if ($LASTEXITCODE -ne 0) {
            $documentationOnly = $false; $forceCore = $true; $reason = "Could not inspect the push range."
            continue
        }
        # A merge can retain an older parent's code without changing it relative to
        # every parent. Compare the final tree too, so that remote code regressions stay visible.
        $tipChanges = @(& git -c core.quotepath=false diff --raw --no-renames $remoteCommit $parts[1] --)
        if ($LASTEXITCODE -ne 0) {
            $documentationOnly = $false; $forceCore = $true; $reason = "Could not inspect the final pushed tree."
            continue
        }
        $changes += $tipChanges
        foreach ($change in $changes) {
            if ([string]::IsNullOrWhiteSpace($change)) { continue }
            if ($change -notmatch '^(?<parents>:+)(?<metadata>[^\t]+)\t(?<path>.+)$') {
                $documentationOnly = $false; $forceCore = $true; $reason = "Unrecognized change metadata."
                continue
            }
            $parentCount = $Matches.parents.Length
            $path = $Matches.path
            $fields = $Matches.metadata -split ' '
            $modeCount = $parentCount + 1
            if ($fields.Count -ne (2 * $modeCount + 1) -or $fields[-1] -notmatch '^[A-Z]+\d*$') {
                $documentationOnly = $false; $forceCore = $true; $reason = "Unrecognized change metadata."
                continue
            }
            $modes = $fields[0..$parentCount]
            $objectIds = $fields[$modeCount..(2 * $modeCount - 1)]
            if (@($objectIds | Where-Object { $_ -notmatch '^[a-f0-9]+$' }).Count -gt 0) {
                $documentationOnly = $false; $forceCore = $true; $reason = "Unrecognized change metadata."
                continue
            }
            $paths[$path] = $true
            if (@($modes | Where-Object { $_ -notin @('000000', '100644') }).Count -gt 0) {
                $documentationOnly = $false; $forceCore = $true; $reason = "Executable or link modes require core checks."
            }
            if (-not (Test-PrePushDocumentationPath $path)) {
                $documentationOnly = $false
                if (-not $forceCore) { $reason = "Code, configuration or automation changed." }
            }
        }
    }
    return [pscustomobject]@{
        DocumentationOnly = $documentationOnly; Paths = @($paths.Keys | Sort-Object)
        ForceCore = $forceCore; Reason = $reason
    }
}

function Get-StorybookScope($Scope) {
    if ($Scope.DocumentationOnly) { return "" }
    if ($Scope.ForceCore -or @($Scope.Paths).Count -eq 0) { return "all" }
    $groups = @{}
    foreach ($path in $Scope.Paths) {
        if (Test-PrePushDocumentationPath $path) { continue }
        if ($path -match '^desktop-app/(src|stories)/(Settings|SettingsHint|OllamaModelSearch|MeetingCleanupPanel|settingsScenario)(\.stories)?\.tsx?$') {
            $groups.settings = $true
        } elseif ($path -match '^desktop-app/(src|stories)/(MeetingArchive|meetingArchiveModel)(\.stories)?\.tsx?$') {
            $groups.archive = $true
        } elseif ($path -match '^desktop-app/(src|stories)/(MeetingDetail|MeetingDetailFeedback|MeetingDetailMenu|MeetingOrganizePanel|MeetingReportPanel|MeetingParticipants|meetingDetailText)(\.stories)?\.tsx?$') {
            $groups.detail = $true
        } elseif ($path -match '^desktop-app/(src|stories)/(WriterActionRow|WriterSpeechModelPicker|writerStatusRow|ReplaceMeetingFileButton|DesktopInstallDownload)(\.stories)?\.tsx?$') {
            $groups.writer = $true
        } elseif ($path -match '^desktop-app/(src/|stories/|public/|\.storybook/|scripts/[^/]*(storybook|modelSearchUi)|[^/]+$)' `
            -or $path -match '^(package.json|pnpm-lock.yaml|pnpm-workspace.yaml|configs/brand.json|scripts/(check_pre_push|run_release_checks).ps1)$') {
            return "all"
        }
    }
    return (@($groups.Keys | Sort-Object) -join ",")
}

function Get-PrePushCheckPlan($Scope) {
    $frontend = $false; $backend = $false; $hook = $false
    $extraNode = @(); $extraPython = @(); $installer = $false
    if (-not $Scope.DocumentationOnly) {
        if ($Scope.ForceCore -or @($Scope.Paths).Count -eq 0) {
            $frontend = $true; $backend = $true; $hook = $true
        }
        foreach ($path in $Scope.Paths) {
            if (Test-PrePushDocumentationPath $path) { continue }
            # Agent guidance does not change the hook, so it falls through to the core checks below.
            if ($path -match '^\.githooks/' `
                -or $path -in @("scripts/check_pre_push.ps1", "tests/test_pre_push_hook.py", "scripts/run_release_checks.ps1")) {
                $frontend = $true; $backend = $true; $hook = $true
            }
            elseif ($path -match '^desktop-app/src/.+\.(tsx?|jsx?|css)$') {
                $frontend = $true
                # Transport, persistence and engine-facing workflows keep both sides' contracts.
                if ($path -match '^desktop-app/src/(api[^/]*|[Ll]ocalEngine[^/]*|useLocalEngine[^/]*|runtimeEnvironment|[Uu]pdate[^/]*|desktopRelease|meetingRepository|meetingGeneration|meetingDeletion|meetingKnowledge|brand|types|Settings|MeetingWriter|writerStatusRow)\.') {
                    $backend = $true
                }
            }
            elseif ($path -match '^desktop-app/(eslint\.config\.js|tsconfig[^/]*\.json)$' `
                -or $path -match '^desktop-app/scripts/test-(api-auth-boundary|desktop-release|update-activity)\.mjs$') {
                $frontend = $true
            }
            elseif ($path -match '^backend/(test_)?(analysis_errors|job_checkpoints|storage_preflight)\.py$') {
                # These owned modules/tests have no frontend imports or response-schema consumers.
                $backend = $true
            }
            else {
                # Shared configuration, native/build code and unowned paths retain the old core.
                $frontend = $true; $backend = $true
            }
        }
        # Match each contract once across the entire push. Only fixed test names reach the runners.
        $paths = @($Scope.Paths)
        if ($hook -or $paths -contains 'backend/main.py' -or
            $paths -match '^desktop-app/src/(meetingDeletion(Policy|Intents)?|meetingRecovery|meetingRepository|meetingBackup|meetingOutputMutation|useDeletionPendingRecordIds|useMeetingSelection|AnalysisRecoveryCoordinator|analysisJobRuntime|MeetingCleanupPanel|Sidebar)\.tsx?$' -or
            $paths -contains 'desktop-app/scripts/test-meeting-deletion-policy.mjs') {
            $extraNode += "scripts/test-meeting-deletion-policy.mjs"
        }
        if ($hook -or $paths -contains 'backend/main.py' -or
            $paths -match '^desktop-app/src/(desktopStartupRead|useMeetingModelStatus|useMeetingAudioPlayback|localEngineModelStatus|localEngineClient(Core)?|MeetingHistory)\.tsx?$' -or
            $paths -contains 'desktop-app/scripts/test-desktop-startup-read.mjs') {
            $extraNode += "scripts/test-desktop-startup-read.mjs"
        }
        if ($hook -or $paths -match '^backend/((test_)?model_manager|config_normalization|ollama_utils|pipeline/transcribe_nano)\.py$' -or
            $paths -match '^scripts/(portable_model_layout\.json|(prepare_portable_ci_models|portable_data_safety|package_desktop_portable|create_update_package|update_lmo_audio|verify_update|verify_portable)\.ps1)$') {
            $extraPython += "backend.test_model_manager"
        }
        if ($hook -or $paths -contains 'backend/config.json' -or
            $paths -contains 'tests/fixtures/prompt-requests-5520aa00.json' -or
            $paths -match '^backend/(config_normalization|generation_gateway|pipeline/(meeting_facts|summarize|summary_[^/]+))\.py$' -or
            $paths -match '^tests/(test_(summarize_followups|summary_generation_limits|model_review|prompt_comparison)|run_model_review|run_prompt_pairs|compare_prompt_inputs|summary_samples)\.py$') {
            $extraPython += "tests.test_summarize_followups", "tests.test_summary_generation_limits", "tests.test_model_review", "tests.test_prompt_comparison"
        }
        if ($hook -or $paths -contains 'backend/main.py' -or
            $paths -match '^backend/(test_summary_display|pipeline/(summary_display|transcript_display|export_[^/]+))\.py$' -or
            $paths -match '^tests/(fixtures/display-topics\.json|test_export_(record|hwpx)\.py)$') {
            $extraPython += "backend.test_summary_display", "tests.test_export_hwpx", "tests.test_export_record"
        }
        if ($hook -or $paths -contains 'backend/main.py' -or $paths -contains '.github/workflows/cloud-build-jobs.yml' -or
            $paths -contains 'tests/test_source_python_runtime.py' -or
            $paths -match '^scripts/(python_security|run_asr_benchmark)\.py$' -or
            $paths -match '^scripts/(Resolve-SecurePython|run-python|start_dev_backend|prepare_ci_python|ensure_backend_build_env|setup_asr_benchmark_env|setup_llama_cpp_env|package_backend_sidecar|release_portable|build_installer_diagnostic_report|build_web_local_engine_(installer_helper|installer_poc|poc))\.ps1$') {
            $extraPython += "tests.test_source_python_runtime"
        }
        # GitHub runs these before an engine build. Run them here first, so a broken
        # installer check does not surface only when a release candidate is made.
        $installer = [bool]($hook -or $paths -match '^installer/' -or
            $paths -contains 'backend/web_local_engine_installer_preflight.py' -or
            $paths -contains 'scripts/installer_helper_delay.cs' -or
            $paths -contains 'scripts/python_security.py' -or $paths -contains 'scripts/Resolve-SecurePython.ps1' -or
            $paths -contains 'deploy/cloudflare/release.json' -or $paths -contains 'desktop-app/src-tauri/icons/icon.ico' -or
            $paths -match '^scripts/(check_engine_installer|engine_baseline_installer|installer_trace_timing|verify_web_local_engine_installer_ci|build_web_local_engine_installer_(helper|poc))\.ps1$' -or
            $paths -match '^tests/test_installer_(diagnostic_log|stage_engine|process_observer|release_gate)\.py$' -or
            $paths -match '^\.github/workflows/(cloud-build-jobs|manual-cloud-build)\.yml$')
        if ($extraNode.Count -or $extraPython.Count -or $installer) {
            $frontend = $true; $backend = $true
        }
    }
    return [pscustomobject]@{
        Frontend = $frontend; Backend = $backend; Hook = $hook
        ExtraNode = $extraNode; ExtraPython = $extraPython; Installer = $installer
        Storybook = Get-StorybookScope $Scope
        Reason = $Scope.Reason
    }
}

function Get-PrePushPython {
    foreach ($relative in @("backend\.venv-desktop\Scripts\python.exe", "backend\.venv\Scripts\python.exe")) {
        $candidate = Join-Path $PrePushRepoRoot $relative
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return (& (Join-Path $PSScriptRoot 'Resolve-SecurePython.ps1') $candidate) }
    }
    throw "Pre-push requires an existing Windows backend virtual environment."
}

function Get-PrePushMakensis {
    # The installer checks also start PowerShell 7, as the GitHub runner does.
    if (-not (Get-Command pwsh -ErrorAction SilentlyContinue)) {
        throw "Installer changes need PowerShell 7 (pwsh) for their pre-push checks. Install it and open a new terminal."
    }
    $candidates = @($env:LMO_MAKENSIS)
    if ($env:LOCALAPPDATA) { $candidates += Join-Path $env:LOCALAPPDATA "tauri\NSIS\makensis.exe" }
    if (${env:ProgramFiles(x86)}) { $candidates += Join-Path ${env:ProgramFiles(x86)} "NSIS\makensis.exe" }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    throw "Installer changes need NSIS for their pre-push checks. Install NSIS 3.11 or later, or set LMO_MAKENSIS to makensis.exe."
}

function Invoke-PrePushChecks(
    [bool]$Frontend = $true, [bool]$Backend = $true, [bool]$Hook = $false, [string]$Storybook = "",
    [string[]]$ExtraNode = @(), [string[]]$ExtraPython = @(), [bool]$Installer = $false
) {
    $previousPythonPath = $env:PYTHONPATH
    Push-Location $PrePushRepoRoot
    try {
        Write-Host "Pre-push groups: frontend=$Frontend backend=$Backend hook=$Hook installer=$Installer"
        # Report a missing compiler before the other checks spend several minutes.
        if ($Installer) { $makensis = Get-PrePushMakensis }
        if ($Frontend) {
            Invoke-PrePushCommand "corepack" @("pnpm", "--dir", "desktop-app", "typecheck")
            Invoke-PrePushCommand "corepack" (@(
                "pnpm", "--dir", "desktop-app", "exec", "node", "--experimental-strip-types",
                "--test", "--test-concurrency=1", "scripts/test-api-auth-boundary.mjs",
                "scripts/test-desktop-release.mjs", "scripts/test-update-activity.mjs",
                "scripts/test-local-engine-browser-access.mjs", "scripts/test-finite-engine-json.mjs"
            ) + $ExtraNode)
        }
        if ($Backend -or $Hook -or $Installer) {
            $python = Get-PrePushPython
            $env:PYTHONPATH = (Join-Path $PrePushRepoRoot "backend") + ";" + $PrePushRepoRoot
            if ($previousPythonPath) { $env:PYTHONPATH += ";" + $previousPythonPath }
        }
        if ($Backend) {
            Invoke-PrePushCommand $python (@(
                "-X", "utf8", "-B", "-m", "unittest", "backend.test_analysis_errors",
                "backend.test_brand", "backend.test_job_checkpoints", "backend.test_storage_preflight",
                "backend.test_update_activity", "backend.test_web_local_engine_process_exit"
            ) + $ExtraPython)
        }
        if ($Hook) {
            Invoke-PrePushCommand $python @("-X", "utf8", "-B", "-m", "unittest", "tests.test_pre_push_hook")
        }
        if ($Installer) {
            Write-Host "Installer checks with inert programs"
            Invoke-PrePushCommand "powershell" @(
                "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $PSScriptRoot "check_engine_installer.ps1"),
                "-Python", $python, "-Makensis", $makensis
            )
        }
        if ($Storybook) {
            Write-Host "Storybook scope: $Storybook"
            Invoke-PrePushCommand "corepack" @("pnpm", "--dir", "desktop-app", "run", "storybook:verify", $Storybook)
        }
        Write-Host "Pre-push checks passed."
    }
    finally {
        if ($null -eq $previousPythonPath) { Remove-Item Env:\PYTHONPATH -ErrorAction SilentlyContinue }
        else { $env:PYTHONPATH = $previousPythonPath }
        Pop-Location
    }
}

if ($MyInvocation.InvocationName -ne ".") {
    try {
        Push-Location $PrePushRepoRoot
        $scope = $null
        try {
            $refUpdates = if ([Console]::IsInputRedirected) { [Console]::In.ReadToEnd() } else { "" }
            $scope = Get-PrePushScope $refUpdates
            if (-not $scope.DocumentationOnly) { Assert-PrePushSourcesCommitted }
        }
        finally { Pop-Location }
        if ($scope.DocumentationOnly) {
            Write-Host "Pre-push: documentation-only push; skipping typecheck, Node and Python tests."
        }
        else {
            Write-Host ("Pre-push: " + $scope.Reason)
            $plan = Get-PrePushCheckPlan $scope
            Invoke-PrePushChecks -Frontend $plan.Frontend -Backend $plan.Backend -Hook $plan.Hook -Storybook $plan.Storybook `
                -ExtraNode $plan.ExtraNode -ExtraPython $plan.ExtraPython -Installer $plan.Installer
        }
    }
    catch {
        [Console]::Error.WriteLine($_.Exception.Message)
        exit 1
    }
}
