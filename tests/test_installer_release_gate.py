"""Check the release-only installer checks without installing or changing Windows."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
TIMING = ROOT / "scripts/installer_trace_timing.ps1"
BASELINE = ROOT / "scripts/engine_baseline_installer.ps1"
DELAY = ROOT / "scripts/installer_helper_delay.cs"
VERIFIER = ROOT / "scripts/verify_web_local_engine_installer_ci.ps1"
COMPILER = Path(os.environ.get("SystemRoot", "C:/Windows")) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
PWSH = shutil.which("pwsh")

# Durations and limits of a normal upgrade on the hosted runner.
STEPS = [
    ("preflight", 1400, 120000, "0"),
    ("stage.validate", 2300, 180000, "0"),
    ("program.validate", 2300, 180000, "0"),
    ("engine.stop.check", 1000, 120000, "3"),
    ("engine.stop", 1500, 120000, "0"),
    ("engine.start.probe", 4080, 210000, "0"),
    ("program.cleanup", 3000, 180000, "0"),
]


def make_trace(steps=STEPS, *, limits=True, success=True):
    """Write the same lines as startup-log.nsh and process-observer.nsh."""
    lines, elapsed = [], 0

    def add(entry, delta):
        nonlocal elapsed
        elapsed += delta
        lines.extend([f"time local=15:55:37 elapsed_ms={elapsed} delta_ms={delta}", entry])

    add("installer.begin version=0.1.27-fixture", 0)
    for pid, (stage, duration, limit, result) in enumerate(steps, 1000):
        if limit is not None:
            add(f"process.begin stage={stage} pid={pid}" + (f" limit_ms={limit}" if limits else ""), 47)
        if result is not None:
            add(f"process.end stage={stage} pid={pid} result={result} win32=0 tree=empty", duration)
    if success:
        add("installer.success", 16)
    return "\r\n".join(lines) + "\r\n"


def change(stage, **values):
    names = ("stage", "duration", "limit", "result")
    return [tuple(values.get(name, old) for name, old in zip(names, step)) if step[0] == stage else step
            for step in STEPS]


def run_powershell(program, command, **environment):
    script = ("[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; "
              f"try {{ {command} }} catch {{ [Console]::Out.WriteLine('FAILED: ' + $_.Exception.Message); exit 1 }}")
    return subprocess.run([program, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
                          capture_output=True, encoding="utf-8", errors="replace", timeout=60,
                          env={**os.environ, **environment})


@unittest.skipUnless(os.name == "nt", "Windows PowerShell required")
class InstallerTraceTimingTest(unittest.TestCase):
    def _judge(self, trace, program="powershell", options=""):
        with tempfile.TemporaryDirectory(prefix="trace-timing-") as folder:
            path = Path(folder) / "LMO-engine-install-fixture.txt"
            path.write_bytes(trace.encode("ascii"))
            return run_powershell(program, f"& '{TIMING}' -TracePath $env:TRACE {options}", TRACE=str(path))

    def _assert_rejected(self, trace, *problems):
        result = self._judge(trace)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertNotIn("Every step finished", result.stdout)
        failure = result.stdout.split("FAILED: ", 1)[1].strip()
        self.assertEqual(failure, "LMO-engine-install-fixture.txt does not have enough time to spare: "
                         + "; ".join(problems) + ".")

    def test_normal_trace_passes_and_lists_every_step(self):
        for program in filter(None, ("powershell", PWSH)):
            with self.subTest(program=program):
                result = self._judge(make_trace(), program)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertNotIn("FAILED", result.stdout)
                self.assertIn("Every step finished within half of its limit.", result.stdout)
                rows = [line.split() for line in result.stdout.splitlines() if "result=" in line]
                self.assertEqual([(row[0], int(row[1]), int(row[4])) for row in rows],
                                 [(stage, duration, limit) for stage, duration, limit, _ in STEPS])

    def test_only_more_than_half_of_the_limit_is_rejected(self):
        self.assertEqual(self._judge(make_trace(change("preflight", duration=60000))).returncode, 0)
        self._assert_rejected(make_trace(change("preflight", duration=60001)),
                              "preflight (pid 1000) took 60001 ms, more than half of its 120000 ms limit")

    def test_step_that_did_not_finish_by_itself_is_rejected(self):
        self._assert_rejected(make_trace(change("program.cleanup", result="timeout", duration=180000)),
                              "program.cleanup (pid 1006) did not finish by itself: result=timeout")
        self._assert_rejected(make_trace(change("engine.start.probe", result="engine_exited"), success=False),
                              "the installation did not finish with installer.success",
                              "engine.start.probe (pid 1005) did not finish by itself: result=engine_exited")
        # The installer was closed in the middle of the step.
        self._assert_rejected(make_trace(STEPS[:-1] + [("program.cleanup", 0, 180000, None)]),
                              "program.cleanup (pid 1006) did not finish by itself: result=unfinished")
        # A program that could not be started has no begin line.
        self._assert_rejected(make_trace(change("program.cleanup", limit=None, result="launch_failed")),
                              "program.cleanup (pid 1006) did not finish by itself: result=launch_failed")

    def test_trace_without_evidence_is_not_accepted(self):
        required = [f"the required step {name} is missing" for name in ("preflight", "stage.validate", "engine.start.probe")]
        self._assert_rejected(make_trace([]), "the trace has no observed steps", *required)
        for name in ("preflight", "stage.validate", "engine.start.probe"):
            with self.subTest(missing=name):
                self._assert_rejected(make_trace([step for step in STEPS if step[0] != name]),
                                      f"the required step {name} is missing")
        self._assert_rejected(make_trace(limits=False),
                              *(f"{step[0]} (pid {pid}) has no recorded limit" for pid, step in enumerate(STEPS, 1000)))
        self._assert_rejected(make_trace() + "process.end stage=recovery.uninstall pid=9 result=0 win32=0 tree=empty\r\n",
                              "recovery.uninstall (pid 9) has no usable start and end time")

    def test_helper_started_again_for_readiness_is_rejected(self):
        steps = STEPS[:5] + [("engine.start.probe", 900, 210000, "41")] + STEPS[5:]
        self._assert_rejected(make_trace(steps), "engine.start.probe had to be started more than once",
                              "engine.start.probe (pid 1005) failed: result=41")

    def test_failed_step_is_rejected_even_after_success(self):
        # Setup only warns when the previous version could not be removed.
        for result in ("2", "-1073741819"):
            with self.subTest(result=result):
                self._assert_rejected(make_trace(change("program.cleanup", result=result)),
                                      f"program.cleanup (pid 1006) failed: result={result}")
        for stage, result in (("preflight", "10"), ("engine.stop.check", "3"), ("engine.stop", "1")):
            with self.subTest(stage=stage):
                self.assertEqual(self._judge(make_trace(change(stage, result=result))).returncode, 0)

    def test_file_entry_point_returns_the_verdict_as_exit_code(self):
        with tempfile.TemporaryDirectory(prefix="trace-timing-") as folder:
            path = Path(folder) / "trace.txt"
            command = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(TIMING)]
            for trace, expected in ((make_trace(), 0), (make_trace(limits=False), 1)):
                path.write_bytes(trace.encode("ascii"))
                run = subprocess.run([*command, "-TracePath", str(path)], capture_output=True, timeout=60)
                self.assertEqual(run.returncode, expected)
            self.assertEqual(subprocess.run(command, capture_output=True, timeout=60).returncode, 1)

    def test_upgrade_version_accepts_only_an_upgrade_by_that_installer(self):
        first_install = [step for step in STEPS if step[0] not in ("program.validate", "engine.stop.check", "engine.stop", "program.cleanup")]
        two_runs = make_trace() + make_trace()
        missing = "; ".join(f"the required step {name} is missing" for name in ("program.validate", "engine.stop.check", "program.cleanup"))
        cases = (
            (make_trace(), "0.1.27-fixture", ""),
            (make_trace(), "0.1.27", "The trace is not from one run of the 0.1.27 installer."),
            (two_runs, "0.1.27-fixture", "The trace is not from one run of the 0.1.27-fixture installer."),
            (make_trace(first_install), "0.1.27-fixture",
             f"LMO-engine-install-fixture.txt does not have enough time to spare: {missing}."),
        )
        # Without the version, a first installation is still accepted.
        self.assertEqual(self._judge(make_trace(first_install)).returncode, 0)
        for trace, version, failure in cases:
            with self.subTest(version=version, failure=failure):
                result = self._judge(trace, options=f"-UpgradeVersion '{version}'")
                self.assertEqual(result.returncode, 1 if failure else 0, result.stdout + result.stderr)
                self.assertEqual("Every step finished" in result.stdout, not failure)
                self.assertEqual(result.stdout.partition("FAILED: ")[2].strip(), failure)

    def test_delayed_upgrade_must_show_the_delay_in_every_helper_step(self):
        delayed = [(stage, duration + (0 if stage == "engine.stop" else 45000), limit, result)
                   for stage, duration, limit, result in STEPS]
        fast_probe = [(*step[:1], 4080, *step[2:]) if step[0] == "engine.start.probe" else step for step in delayed]
        deferred = [step for step in delayed if step[0] not in ("engine.start.probe", "program.cleanup")]
        problem = "engine.start.probe (pid 1005) took 4080 ms, so the 45000 ms start delay was not applied"
        cases = (
            (make_trace(delayed), "-MinimumHelperMs 45000", ""),
            (make_trace(fast_probe), "-MinimumHelperMs 45000", problem),
            (make_trace(fast_probe), "", ""),
            (make_trace(deferred, success=False), "-Deferred -RequiredStages preflight, stage.validate, engine.stop.check", ""),
            (make_trace(deferred), "", "the required step engine.start.probe is missing"),
        )
        for trace, arguments, expected in cases:
            with self.subTest(arguments=arguments, expected=expected):
                result = run_powershell("powershell", f". '{TIMING}'; Assert-InstallerTimings -Lines "
                                        f"($env:TRACE -split \"`r`n\") -Operation Upgrade {arguments}", TRACE=trace)
                self.assertEqual(result.returncode, 1 if expected else 0, result.stdout + result.stderr)
                self.assertEqual("Every step finished" in result.stdout, not expected)
                self.assertEqual(result.stdout.partition("FAILED: Upgrade does not have enough time to spare: ")[2].strip(),
                                 expected + "." if expected else "")


@unittest.skipUnless(os.name == "nt" and COMPILER.is_file(), "Windows .NET Framework compiler required")
class InstallerHelperDelayTest(unittest.TestCase):
    """Run the stand-in directly. Registering it in Windows is left to the runner."""

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="helper delay ")
        cls.addClassCleanup(cls.temp.cleanup)
        cls.folder = Path(cls.temp.name)
        cls.program = cls.folder / "installer_helper_delay.exe"
        result = subprocess.run([str(COMPILER), "/nologo", "/target:winexe", "/platform:x64", "/warnaserror",
                                 f"/out:{cls.program}", str(DELAY)], capture_output=True, timeout=60)
        if result.returncode or not cls.program.is_file():
            raise AssertionError(result.stdout.decode(errors="replace"))
        cls.report = cls.folder / "report.json"
        cls.child = cls.folder / "child program.py"
        cls.child.write_text("import json, os, sys, time\n"
                             "json.dump([time.time(), sys.argv[1:], os.getcwd()], open(sys.argv[1], 'w'))\n"
                             "sys.exit(int(sys.argv[2]))\n", encoding="utf-8")

    def _run(self, delay, code, extra="", environment=None):
        self.report.unlink(missing_ok=True)
        # The original command line follows the registered value unchanged.
        command = (f'"{self.program}" {delay} "{sys.executable}" -I "{self.child}" "{self.report}" {code}{extra}')
        started = time.time()
        result = subprocess.run(command, cwd=self.folder, timeout=60, env=environment)
        return started, time.time() - started, result.returncode

    def test_original_runs_after_the_delay_with_its_own_arguments_and_exit_code(self):
        started, total, code = self._run(1500, 3, r' --manifest "C:\한글 폴더\poc manifest.json" "" "a\"b" --last')
        child_started, arguments, folder = json.loads(self.report.read_text())
        self.assertEqual(code, 3)
        self.assertEqual(arguments[2:], ["--manifest", r"C:\한글 폴더\poc manifest.json", "", 'a"b', "--last"])
        # A hosted runner reports the short form of its temporary folder.
        self.assertTrue(os.path.samefile(folder, self.folder))
        self.assertGreaterEqual(child_started - started, 1.5)
        self.assertGreaterEqual(total, 1.5)

    def test_every_exit_code_used_by_the_helper_is_returned(self):
        for expected in (0, 2, 3, 10, 20, 30):
            with self.subTest(code=expected):
                self.assertEqual(self._run(0, expected)[2], expected)

    def test_nested_start_of_the_same_helper_is_not_delayed_again(self):
        environment = {**os.environ, "LMO_INSTALLER_HELPER_DELAYED": "1"}
        _, total, code = self._run(20000, 0, environment=environment)
        self.assertEqual(code, 0)
        self.assertLess(total, 15)

    def test_fault_applies_only_to_the_candidates_readiness_probe(self):
        fixture = self.folder / "readiness helper.exe"
        source = fixture.with_suffix(".cs")
        source.write_text('class Probe { static int Main() { return int.Parse('
                          'System.Environment.GetEnvironmentVariable("LMO_TEST_PROBE_EXIT")); } }', encoding="ascii")
        subprocess.run([str(COMPILER), "/nologo", "/target:winexe", f"/out:{fixture}", str(source)],
                       capture_output=True, check=True, timeout=30)
        candidate_manifest = self.folder / "fixture manifest.json"
        restored_manifest = self.folder / "previous install" / "fixture manifest.json"
        for manifest, wait, helper_code, expected in (
            (candidate_manifest, " --wait-for-ready", 0, 3),
            (candidate_manifest, " --wait-for-ready", 3, 97),
            (restored_manifest, " --wait-for-ready", 0, 0),
            (candidate_manifest, "", 0, 0),
        ):
            with self.subTest(manifest=manifest, wait=wait, helper_code=helper_code):
                command = (f'"{self.program}" 0 fail-candidate-readiness "{fixture}" '
                           f'--probe-running-engine{wait} --manifest "{manifest}"')
                environment = {**os.environ, "LMO_TEST_PROBE_EXIT": str(helper_code)}
                result = subprocess.run(command, env=environment, timeout=30)
                self.assertEqual(result.returncode, expected)

    def test_invalid_registration_does_not_look_like_a_helper_result(self):
        missing = self.folder / "missing.exe"
        for command in (f'"{self.program}"', f'"{self.program}" soon "{sys.executable}"', f'"{self.program}" 0 "{missing}"'):
            with self.subTest(command=command):
                self.assertEqual(subprocess.run(command, timeout=30).returncode, 97)


class DownloadHandler(BaseHTTPRequestHandler):
    methods = []

    def do_HEAD(self):
        self.methods.append((self.command, self.path))
        status, length = {"/ok.exe": (200, 1234), "/other.exe": (200, 1233), "/moved.exe": (302, 0),
                          "/busy.exe": (503, 0), "/no-length.exe": (200, None)}.get(self.path, (404, 0))
        if self.path == "/recovers.exe":
            status, length = (503, 0) if self.methods.count(("HEAD", self.path)) == 1 else (200, 1234)
        self.send_response(status)
        if length is not None:
            self.send_header("Content-Length", str(length))
        if status == 302:
            self.send_header("Location", "/ok.exe")
        self.end_headers()

    do_GET = do_HEAD

    def log_message(self, *_args):
        pass


@unittest.skipUnless(PWSH, "PowerShell 7 required")
class EngineBaselineInstallerTest(unittest.TestCase):
    def test_installer_must_answer_with_the_committed_size(self):
        server = HTTPServer(("127.0.0.1", 0), DownloadHandler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cases = (
            ("ok.exe", "", 1),
            ("recovers.exe", "", 2),
            ("other.exe", "has [1233] bytes instead of the committed 1234.", 1),
            ("no-length.exe", "has [] bytes instead of the committed 1234.", 1),
            ("missing.exe", "is not available (HTTP 404).", 1),
            ("busy.exe", "is not available (HTTP 503).", 3),
            ("moved.exe", "is not available (HTTP ", 1),
        )
        for name, failure, requests in cases:
            with self.subTest(name=name):
                DownloadHandler.methods = []
                result = run_powershell(PWSH, f". '{BASELINE}'; Assert-BaselineInstallerAvailable -Uri "
                                        f"'http://127.0.0.1:{server.server_port}/{name}' -Bytes 1234 -RetryDelaySeconds 0; 'AVAILABLE'")
                self.assertEqual(result.returncode, 1 if failure else 0, result.stdout + result.stderr)
                self.assertEqual("AVAILABLE" in result.stdout, not failure)
                self.assertIn(failure, result.stdout)
                # Only headers may be requested. The installer is about 505 MB.
                self.assertEqual({method for method, _ in DownloadHandler.methods}, {"HEAD"})
                if name != "moved.exe":
                    self.assertEqual(len(DownloadHandler.methods), requests)
                self.assertNotIn("/ok.exe" if name != "ok.exe" else "/missing.exe",
                                 [path for _, path in DownloadHandler.methods])

    def test_descriptor_and_candidate_version_are_checked_before_any_request(self):
        release = json.loads((ROOT / "deploy/cloudflare/release.json").read_text(encoding="utf-8"))
        version = release["engineVersion"]
        cases = (
            ({}, "9.9.9-fixture", ""),
            ({}, version, "The upgrade check requires a different, public baseline version."),
            ({}, "", "Enter the candidate engine version."),
            ({"origin": "https://example.invalid"}, "9.9.9", "The previous public engine descriptor is invalid."),
            ({"bytes": 0}, "9.9.9", "The previous public engine descriptor is invalid."),
            ({"downloadPath": "/downloads/other.exe"}, "9.9.9", "Unexpected previous installer path."),
        )
        with tempfile.TemporaryDirectory(prefix="baseline-") as folder:
            descriptor = Path(folder) / "release.json"
            for changes, candidate, failure in cases:
                with self.subTest(changes=changes, candidate=candidate):
                    descriptor.write_text(json.dumps({**release, **changes}), encoding="utf-8")
                    # Dot-sourcing must leave the caller's own variables alone.
                    result = run_powershell(PWSH, f"$EngineVersion = 'caller'; . '{BASELINE}'; "
                                            f"$i = Get-BaselineInstallerIdentity '{descriptor}' '{candidate}'; "
                                            "\"$EngineVersion|$($i.Version)|$($i.Uri)|$($i.Bytes)|$($i.Sha256)\"")
                    self.assertEqual(result.returncode, 1 if failure else 0, result.stdout + result.stderr)
                    self.assertEqual(result.stdout.strip(), "FAILED: " + failure if failure else "|".join((
                        "caller", version, release["origin"] + release["downloadPath"],
                        str(release["bytes"]), release["sha256"])))

    def test_entry_point_accepts_the_documented_parameter_names(self):
        version = json.loads((ROOT / "deploy/cloudflare/release.json").read_text(encoding="utf-8"))["engineVersion"]
        result = run_powershell(PWSH, f"& '{BASELINE}' -Descriptor '{ROOT / 'deploy/cloudflare/release.json'}' -EngineVersion '{version}'")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout.strip(), "FAILED: The upgrade check requires a different, public baseline version.")


class SlowUpgradeCheckTest(unittest.TestCase):
    def test_installer_and_upgrade_baseline_are_checked_before_the_long_build(self):
        jobs = (ROOT / ".github/workflows/cloud-build-jobs.yml").read_text(encoding="utf-8")
        steps = ("./scripts/prepare_ci_python.ps1", "./scripts/engine_baseline_installer.ps1 ", "choco install nsis.install ",
                 "./scripts/check_engine_installer.ps1 ", "./scripts/ensure_backend_build_env.ps1 ",
                 "./scripts/prepare_portable_ci_models.ps1 ", "./scripts/build_web_local_engine_installer_poc.ps1",
                 "./scripts/verify_web_local_engine_installer_ci.ps1")
        engine = jobs[jobs.index(steps[1]) - 1500:]
        order = [engine.index(step) for step in steps]
        self.assertEqual(order, sorted(order))
        self.assertEqual([jobs.count(step) for step in steps[1:4]], [1, 1, 1])
        # The installer build may reuse only the checks that passed earlier in this job.
        self.assertEqual(jobs.count("-InstallerChecksPassed"), 1)
        check = re.search(r"      - name: Check the installer with inert programs before building\n        run: ", engine)
        self.assertIsNotNone(check, "The reused checks must run without a condition.")
        builder = (ROOT / "scripts/build_web_local_engine_installer_poc.ps1").read_text(encoding="utf-8")
        self.assertIn('if ($InstallerChecksPassed -and $env:GITHUB_ACTIONS -cne "true") {\n    throw ', builder)
        self.assertIn("if (-not $InstallerChecksPassed) {\n$PreviousMakensis", builder)
        manual = (ROOT / ".github/workflows/manual-cloud-build.yml").read_text(encoding="utf-8")
        release_check = manual.split("\n  release-check:\n", 1)[1]
        for step in steps[1:4]:
            self.assertEqual(release_check.count(step), 1, step)
        checks = (ROOT / "scripts/check_engine_installer.ps1").read_text(encoding="utf-8")
        for name in ("diagnostic_log", "stage_engine", "release_gate"):
            self.assertIn(f"'test_installer_{name}.py'", checks)
        # This file runs in parts, so a new class must not be left out.
        observer = (ROOT / "tests/test_installer_process_observer.py").read_text(encoding="utf-8")
        classes = re.findall(r"^class (\w+)\(.*TestCase\)", observer, re.MULTILINE)
        self.assertEqual(re.findall(r"'test_installer_process_observer\.py (\w+)'", checks), classes)
        self.assertEqual(len(classes), 2)

    def test_delay_covers_only_candidate_upgrades_and_is_removed_before_the_checks(self):
        source = VERIFIER.read_text(encoding="utf-8")
        install = source.split("function Invoke-TestInstall {", 1)[1].split("\nfunction ", 1)[0]
        order = [install.index(text) for text in (
            "Enable-HelperStartDelay $HelperDelayMs", "Invoke-InstallerCheckProcess $Path @('/S')",
            "finally { Disable-HelperStartDelay }", "Assert-InstalledEngine")]
        self.assertEqual(order, sorted(order))
        calls = [line for line in source.splitlines() if line.lstrip().startswith(("Invoke-TestInstall ", "$upgradeExit = Invoke-TestInstall "))]
        self.assertEqual([("$baseline.Path" in line, "-RestoreVersion" in line, "@slowUpgrade" in line) for line in calls],
                         [(False, False, False), (True, False, False), (False, True, False),
                          (False, False, True), (False, False, True)])
        self.assertIn("$slowHelperStartMs = 45000\n", source)
        # An existing Windows setting is refused, and only our own is removed.
        enable = source.split("function Enable-HelperStartDelay {", 1)[1].split("\n}", 1)[0]
        self.assertLess(enable.index("throw 'The helper already has"), enable.index("New-Item -Path"))
        self.assertLess(enable.index("New-Item -Path"), enable.index("$script:helperDelayEnabled = $true"))
        disable = source.split("function Disable-HelperStartDelay {", 1)[1].split("\n}", 1)[0]
        self.assertLess(disable.index("if (!$script:helperDelayEnabled) { return }"), disable.index("Remove-Item"))
        # The registry is used only after the disposable-runner guard.
        self.assertLess(source.index("throw 'Run this installer check on a disposable"), source.index("HKLM:"))

    @unittest.skipUnless(PWSH, "PowerShell 7 required")
    def test_engine_shutdown_retries_until_the_installed_helper_confirms_it(self):
        result = run_powershell(PWSH, r"""
            $tokens = $null; $issues = $null
            $script = [System.Management.Automation.Language.Parser]::ParseFile($env:VERIFIER, [ref]$tokens, [ref]$issues)
            if ($issues) { throw $issues }
            $stop = $script.Find({ param($node)
                $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
                    $node.Name -eq 'Stop-InstalledTestEngine'
            }, $false)
            . ([scriptblock]::Create($stop.Extent.Text))
            $install = 'C:\fixture'
            $script:requests = @()
            $script:remaining = 120001
            function Invoke-InstallerCheckProcess {
                param($Executable, $Flags, $Timeout, $Operation, $ExpectedExitCodes)
                $script:requests += $Flags[0]
                if ($Flags[0] -eq '--stop') { return }
                if ($Timeout -le 0 -or $Timeout -ge $script:remaining -or ($ExpectedExitCodes -join ',') -ne '0,3') {
                    throw 'Shutdown probe retry needs a decreasing timeout and must accept only exit 0 or 3.'
                }
                $script:remaining = $Timeout
                if ($script:requests.Count -eq 2) { return 3 }
            }
            Stop-InstalledTestEngine 'C:\fixture\engine.exe'
            $script:requests -join ','
        """, VERIFIER=str(VERIFIER))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.strip(), "--stop,--probe-stopped-engine,--probe-stopped-engine")


if __name__ == "__main__":
    unittest.main()
