"""Exercise the Windows source startup guard without opening a server or database."""
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
ENTRY = ROOT / "backend" / "main.py"
POLICY = ROOT / "scripts" / "python_security.py"


@unittest.skipUnless(sys.platform == "win32", "Windows source startup")
class SourcePythonRuntimeTests(unittest.TestCase):
    def probe(self, version, *, frozen=False):
        # Stop on the first framework import, well before app initialization.
        original_import = __import__

        def intercept(name, *args, **kwargs):
            if name == "fastapi":
                raise RuntimeError("reached framework")
            return original_import(name, *args, **kwargs)

        with patch.object(sys, "version_info", version), patch.object(sys, "frozen", frozen, create=True), \
                patch.object(sys, "path", sys.path.copy()), patch("builtins.__import__", intercept):
            runpy.run_path(str(ENTRY))

    def test_old_wrong_series_and_preview_stop_before_framework(self):
        major, minor, patch_level = runpy.run_path(str(POLICY))["MINIMUM"]
        for version in ((major, minor, patch_level - 1, "final", 0),
                        (major, minor + 1, patch_level, "final", 0),
                        (major, minor, patch_level, "candidate", 1)):
            with self.subTest(version=version), self.assertRaisesRegex(SystemExit, "Require stable"):
                self.probe(version)

    def test_allowed_interpreter_reaches_framework(self):
        major, minor, patch_level = runpy.run_path(str(POLICY))["MINIMUM"]
        for level in (patch_level, patch_level + 1):
            with self.subTest(level=level), self.assertRaisesRegex(RuntimeError, "reached framework"):
                self.probe((major, minor, level, "final", 0))

    def test_frozen_process_does_not_require_source_policy(self):
        with self.assertRaisesRegex(RuntimeError, "reached framework"):
            self.probe((3, 10, 0, "final", 0), frozen=True)

    def test_dev_launcher_reuses_only_matching_mode(self):
        probe = r"""
$ErrorActionPreference = 'Stop'
$venv = Join-Path $env:RUNNER_TEMP 'backend\.venv\Scripts'
New-Item -ItemType Directory -Path $venv -Force | Out-Null
Set-Content -LiteralPath (Join-Path $venv 'python.exe') -Value 'fixture'
function Get-NetTCPConnection { [pscustomobject]@{ LocalPort = 17863 } }
function Start-Process { throw 'Unexpected process start' }
function Stop-Process { throw 'Unexpected process stop' }
function Invoke-RestMethod {
    param($Uri)
    if ($Uri -eq 'http://127.0.0.1:17863/api/settings') {
        return @{ analysis_mode = $running }
    }
    if ($Uri -ne 'http://127.0.0.1:17863/api/health') { throw 'Unexpected endpoint' }
    return @{ ok = $true; service = 'NIFS AI Meeting API'; runtime_id = $runtimeId
              backend_dir = $backendDir; python_executable = $python }
}
foreach ($requested in @('', 'mock')) {
    foreach ($running in @('mock', 'real')) {
        $env:ANALYSIS_MODE = $requested
        $expected = if ($requested) { $requested } else { 'real' }
        $accepted = $true
        try { & .\start_dev_backend.ps1 }
        catch {
            if ($_.Exception.Message -notmatch 'unverified') { throw }
            $accepted = $false
        }
        if ($accepted -ne ($expected -eq $running)) { throw "Wrong result for $expected / $running" }
    }
}
"""
        self.run_fixture("start_dev_backend.ps1", probe, "python_security.py")

    def test_runtime_identifier_distinguishes_environments(self):
        identify = runpy.run_path(str(POLICY))["runtime_id"]
        actual = identify()
        with patch.object(sys, "executable", str(ROOT / "another" / "python.exe")):
            self.assertNotEqual(actual, identify())
        with patch.object(sys, "version", "other build"):
            self.assertNotEqual(actual, identify())

    def test_ci_verifies_archive_before_extracting_and_selecting_python(self):
        workflow = (ROOT / ".github/workflows/cloud-build-jobs.yml").read_text(encoding="utf-8")
        self.assertEqual(workflow.count("run: ./scripts/prepare_ci_python.ps1"), 2)
        self.assertEqual(workflow.count("ensure_backend_build_env.ps1 -Python $env:LMO_BUILD_PYTHON"), 2)
        probe = r"""
$ErrorActionPreference = 'Stop'
$env:GITHUB_ACTIONS = 'true'
$env:RUNNER_ARCH = 'X64'
$env:RUNNER_OS = 'Windows'
$env:GITHUB_ENV = Join-Path $env:RUNNER_TEMP 'environment'
function Invoke-WebRequest { param($Uri, $OutFile) }
function Get-FileHash { param($LiteralPath, $Algorithm) @{ Hash = $digest } }
function tar.exe {
    if (!$valid) { throw 'Unverified archive was extracted' }
    $target = Join-Path $args[-1] 'python'
    New-Item -ItemType Directory -Path $target | Out-Null
    Set-Content -LiteralPath (Join-Path $target 'python.exe') -Value 'fixture'
    $global:LASTEXITCODE = 0
}
$valid = $false
$digest = 'wrong'
try { & ./prepare_ci_python.ps1; throw 'Accepted invalid digest' }
catch { if ($_.Exception.Message -notmatch 'SHA-256 mismatch') { throw } }
if (Test-Path $env:GITHUB_ENV) { throw 'Published unverified runtime' }
$valid = $true
$digest = 'b5bd28026facbca690b9bd546d98e638a1fa9351298de0896f0d31073c4e7a81'
& ./prepare_ci_python.ps1
if ((Get-Content $env:GITHUB_ENV) -ne "LMO_BUILD_PYTHON=$env:TEST_PYTHON") { throw 'Wrong runtime' }
"""
        self.run_fixture("prepare_ci_python.ps1", probe)

    def test_asr_force_preserves_broken_environment_on_creation_failure(self):
        probe = r"""
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:RUNNER_TEMP 'backend\.venv-asr-qwen3'
New-Item -ItemType Directory -Path $dir | Out-Null
Set-Content -LiteralPath (Join-Path $dir 'marker') -Value 'old'
$env:TEST_PYTHON = 'Fail-Creation'
function Fail-Creation { throw 'simulated creation failure' }
try { & ./setup_asr_benchmark_env.ps1 -Force; throw 'Unexpected success' }
catch { if ($_.Exception.Message -ne 'simulated creation failure') { throw } }
$backup = Get-Item "$dir.backup-*"
if ((Get-Content (Join-Path $backup.FullName 'marker')) -ne 'old') { throw 'Lost old environment' }
"""
        self.run_fixture("setup_asr_benchmark_env.ps1", probe)

    def run_fixture(self, script, probe, *dependencies):
        import os
        import shutil

        with tempfile.TemporaryDirectory() as folder:
            scripts = Path(folder, "scripts")
            scripts.mkdir()
            for name in (script, *dependencies):
                shutil.copy(ROOT / "scripts" / name, scripts)
            (scripts / "Resolve-SecurePython.ps1").write_text(
                "param($Candidate)\nif ($Candidate -and !(Test-Path $Candidate)) { throw 'Missing candidate' }\n"
                "return $env:TEST_PYTHON\n", encoding="utf-8")
            subprocess.run(["pwsh.exe", "-NoProfile", "-NonInteractive", "-Command", probe],
                           cwd=scripts, env={**os.environ, "RUNNER_TEMP": folder, "TEST_PYTHON": sys.executable},
                           check=True, timeout=30)


if __name__ == "__main__":
    unittest.main()
