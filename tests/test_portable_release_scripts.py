import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
MODEL_LAYOUT_PATH = ROOT / "scripts" / "portable_model_layout.json"


def _fixture_verifier(root: Path) -> Path:
    # Keep production scripts intact. Only scale the weights in a private layout.
    scripts = root / "scripts"
    scripts.mkdir()
    for name in ("verify_portable.ps1", "portable_data_safety.ps1"):
        shutil.copyfile(ROOT / "scripts" / name, scripts / name)
    layout = json.loads(MODEL_LAYOUT_PATH.read_text(encoding="utf-8"))
    for model in layout["models"]:
        if "minimumBytes" in model:
            model["minimumBytes"] = dict.fromkeys(model["minimumBytes"], len("model fixture"))
    (scripts / MODEL_LAYOUT_PATH.name).write_text(json.dumps(layout), encoding="utf-8")
    return scripts / "verify_portable.ps1"


def _run_powershell(command: str, timeout: int = 60) -> subprocess.CompletedProcess[str]:
    with tempfile.NamedTemporaryFile("w", suffix=".ps1", encoding="utf-8", delete=False) as script_file:
        script_file.write(command)
        script_path = Path(script_file.name)
    try:
        return subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script_path)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    finally:
        script_path.unlink(missing_ok=True)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _release_function(name: str) -> str:
    source = (ROOT / "scripts/release_portable.ps1").read_text(encoding="utf-8")
    match = re.search(
        rf"^function {re.escape(name)}\b[\s\S]+?(?=^function |^\$DeployPath =|\Z)",
        source,
        re.MULTILINE,
    )
    if match is None:
        raise AssertionError(f"Could not find release helper: {name}")
    return match.group(0)


def _payload_entry(root: Path, relative: str) -> dict:
    path = root / relative.replace("\\", "/")
    return {"path": relative, "sha256": _sha256(path).upper(), "bytes": path.stat().st_size}


def _portable_model_markers(role: str | None = None) -> list[str]:
    layout = json.loads(MODEL_LAYOUT_PATH.read_text(encoding="utf-8"))
    return [
        f"{layout['canonical']}/{model['portableDir']}/{marker}"
        for model in layout["models"]
        if role is None or model["role"] == role
        for marker in model["requiredMarkers"]
    ]


def _packaged_ollama_readme() -> bytes:
    source = (ROOT / "scripts/portable_data_safety.ps1").read_text(encoding="utf-8")
    match = re.search(r'function Get-PortableOllamaReadmeText[\s\S]+?FromBase64String\("([^"]+)"\)', source)
    assert match is not None, "Could not find the packaged Ollama guide"
    import base64
    return base64.b64decode(match.group(1))


def _run_handoff(portable: Path, package_name: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
         str(ROOT / "scripts" / "create_handoff_package.ps1"), "-PortableDir", str(portable),
         "-PackageName", package_name, "-AllowStale", "-Force"],
        cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
    )


# Files users or the app put inside backend. Neither the deploy sync nor a
# handoff may delete, replace or ship them.
BACKEND_USER_FILES = {
    "backend/outputs - 복사본/result.json": "user copy of results",
    "backend/models/stt/model.bin": "alias model folder",
}


class PortableReleaseScriptTest(unittest.TestCase):
    def test_usage_guide_uses_korean_build_date_and_package_contents(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = _run_powershell(f"""
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
Write-PortableUsageGuide (Join-Path '{tmp}' $PortableGuideName) ([datetimeoffset]'2027-06-30T14:59:59Z')
Write-PortableUsageGuide (Join-Path '{tmp}' 'handoff.txt') ([datetimeoffset]'2027-06-30T15:00:00Z') -Handoff
""")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            portable = (Path(tmp) / "사용안내.txt").read_text(encoding="utf-8")
            handoff = (Path(tmp) / "handoff.txt").read_text(encoding="utf-8")
            self.assertIn("문의 ecomarine@korea.kr", portable)
            self.assertIn("문의 ecomarin@naver.com", handoff)
            self.assertNotIn("모델 준비", portable)
            self.assertIn("모델 준비", handoff)
            self.assertIn("Nano", handoff)
            self.assertNotIn("문제", portable + handoff)
            self.assertNotIn("{{", portable + handoff)

    def test_root_build_script_targets_user_ready_portable_release(self):
        root_package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        desktop_package = json.loads((ROOT / "desktop-app" / "package.json").read_text(encoding="utf-8"))

        self.assertEqual(
            root_package["scripts"]["build"],
            "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\build_user_release.ps1",
        )
        self.assertEqual(
            root_package["scripts"]["verify:portable"],
            "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\verify_portable.ps1 -PortableDir releases\\lmo_audio -ExistingInstallation",
        )
        self.assertEqual(
            root_package["scripts"]["package:handoff"],
            "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\create_handoff_package.ps1",
        )
        self.assertEqual(desktop_package["scripts"]["build"], "vite build")
        self.assertEqual(desktop_package["scripts"]["build:web"], "vite build")
        self.assertIn("..\\scripts\\build_user_release.ps1", desktop_package["scripts"]["build:portable"])

    def test_root_release_check_scripts_define_tiered_gates(self):
        root_package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        scripts = root_package["scripts"]

        self.assertEqual(
            scripts["check"],
            "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\run_release_checks.ps1 -Tier quick",
        )
        self.assertEqual(
            scripts["check:quick"],
            "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\run_release_checks.ps1 -Tier quick",
        )
        self.assertEqual(
            scripts["check:release"],
            "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\run_release_checks.ps1 -Tier release",
        )
        self.assertEqual(
            scripts["check:portable"],
            "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\run_release_checks.ps1 -Tier portable",
        )

        check_script = (ROOT / "scripts" / "run_release_checks.ps1").read_text(encoding="utf-8")
        self.assertIn('[ValidateSet("quick", "release", "portable")]', check_script)
        self.assertIn('"backend.test_api"', check_script)
        self.assertIn('"test:analysis-stop-flow"', check_script)
        self.assertIn("verify_portable.ps1", check_script)
        # The deploy folder may hold user records; its gate must stay read-only.
        self.assertRegex(check_script, r'"releases\\lmo_audio",\s*"-ExistingInstallation"')
        self.assertEqual(check_script.count("verify_portable.ps1"), 1)
        self.assertIn("PYTHONPATH", check_script)
        self.assertIn("IncludeModelSmoke", check_script)

    def test_release_checks_continue_after_a_failed_step(self):
        # One failed step must not hide later ones; the run reports every failure and then fails.
        script = ROOT / "scripts" / "run_release_checks.ps1"
        result = _run_powershell(
            "$ErrorActionPreference = 'Stop'\n"
            f"$ast = [System.Management.Automation.Language.Parser]::ParseFile('{script}', [ref]$null, [ref]$null)\n"
            "$functions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)\n"
            "Invoke-Expression (($functions | ForEach-Object { $_.Extent.Text }) -join [Environment]::NewLine)\n"
            "$script:FailedSteps = New-Object System.Collections.Generic.List[string]\n"
            "Invoke-Step 'first' { throw 'first broke' }\n"
            "Invoke-Step 'second' { Write-Host 'second ran' }\n"
            "Invoke-Step 'third' { Invoke-External 'cmd.exe' @('/c', 'exit', '3') }\n"
            "Write-Host ('FAILED=' + ($script:FailedSteps -join ','))\n"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("FAIL first", result.stdout)
        self.assertIn("first broke", result.stdout)
        self.assertIn("second ran", result.stdout)
        self.assertIn("PASS second", result.stdout)
        self.assertIn("FAILED=first,third", result.stdout)

        check_script = script.read_text(encoding="utf-8")
        summary = check_script[check_script.index("if ($script:FailedSteps.Count -gt 0)"):]
        self.assertIn("exit 1", summary)
        self.assertLess(summary.index("exit 1"), summary.index("Release checks completed"))

    def test_project_local_release_build_skill_is_not_global(self):
        skill_path = ROOT / ".agents" / "skills" / "lmo-audio-release-build" / "SKILL.md"
        self.assertTrue(skill_path.exists())
        skill = skill_path.read_text(encoding="utf-8")
        self.assertIn("Use this skill only inside", skill)
        self.assertIn("corepack pnpm build", skill)
        self.assertIn("-PortableDir releases\\lmo_audio -ExistingInstallation", skill)
        self.assertNotRegex(skill, r"-PortableDir releases\\lmo_audio\s*\n")
        self.assertIn("git -c core.excludesFile= status --short --branch --untracked-files=all", skill)
        self.assertNotIn("C:\\Users\\User\\.codex\\skills", skill)

    def test_release_wrapper_passes_named_switches(self):
        wrapper = (ROOT / "scripts" / "build_user_release.ps1").read_text(encoding="utf-8")
        self.assertIn('-Python $Python', wrapper)
        self.assertIn('-ClearWebViewCache:(!$NoClearWebViewCache)', wrapper)
        self.assertIn('-SkipSidecarBuild:$SkipSidecarBuild', wrapper)
        self.assertIn('-SkipTauriBuild:$SkipTauriBuild', wrapper)
        self.assertNotIn('@releaseArgs', wrapper)

    def test_packager_copies_backend_code_without_runtime_artifacts(self):
        script = (ROOT / "scripts/package_desktop_portable.ps1").read_text(encoding="utf-8")
        helper = re.search(r"^function Copy-PortableBackendResources[\s\S]+?(?=^function |^if \()", script, re.MULTILINE)
        copy_line = next(line for line in script.splitlines() if line.startswith(("Copy-Item ", "Copy-PortableBackendResources ")) and "$ResourceBackendDir" in line)
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            source, target = root / "resources", root / "portable" / "backend"
            shipped = {"main.py": "code", "config.json": "{}", "pipeline/summary.py": "pipeline", "templates/report.xml": "template"}
            excluded = {"__pycache__/main.cpython-313.pyc": "old cache", "pipeline/__pycache__/summary.cpython-312.pyc": "nested cache", "pipeline/orphan.pyc": "bytecode", "outputs/private.json": "private", "logs/analysis.log": "log", "temp/source.wav": "audio", "database/records.sqlite": "db", "records.db-wal": "wal"}
            for relative, content in {**shipped, **excluded}.items():
                file = source / relative
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(content, encoding="utf-8")
            before = {str(file.relative_to(source)): _sha256(file) for file in source.rglob("*") if file.is_file()}
            command = f"{helper.group(0) if helper else ''}\n$ResourceBackendDir = '{source}'\n$PortableDir = '{target.parent}'\nNew-Item -ItemType Directory -Force $PortableDir | Out-Null\n{copy_line}"
            completed = _run_powershell(command)
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
            self.assertEqual({file.relative_to(target).as_posix() for file in target.rglob("*") if file.is_file()}, set(shipped))
            self.assertFalse(any(file.name == "__pycache__" for file in target.rglob("*")))
            self.assertEqual({str(file.relative_to(source)): _sha256(file) for file in source.rglob("*") if file.is_file()}, before)

    def test_packager_rejects_missing_required_model_markers(self):
        script = (ROOT / "scripts" / "package_desktop_portable.ps1").read_text(encoding="utf-8")
        match = re.search(
            r"function Test-RequiredMarkers[\s\S]+?(?=\r?\nforeach \(\$model)",
            script,
        )
        self.assertIsNotNone(match, "Could not find portable model helper functions")
        helpers = match.group(0)

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            model_dir = temp_path / "model"
            model_dir.mkdir()
            (model_dir / "config.json").write_text("{}", encoding="utf-8")

            command = f"""
$ErrorActionPreference = "Stop"
{helpers}
. '{ROOT / "scripts" / "portable_data_safety.ps1"}'
$modelDir = "{model_dir}"
$model = @{{portableDir='model'; label='sample'; requiredMarkers=@("config.json", "missing.bin")}}
try {{
    Test-RequiredMarkers $modelDir $model
    throw "Expected missing marker failure"
}} catch {{
    if ($_.Exception.Message -notlike "*Missing: missing.bin*") {{
        throw
    }}
}}
$model.requiredMarkers = @("config.json")
Test-RequiredMarkers $modelDir $model
$model.minimumBytes = @{{"config.json"=100}}
try {{
    Test-RequiredMarkers $modelDir $model
    throw "Expected undersized marker failure"
}} catch {{
    if ($_.Exception.Message -notlike "*Missing: config.json*") {{ throw }}
}}
"""
            completed = _run_powershell(command)
            self.assertEqual(
                completed.returncode,
                0,
                completed.stdout + completed.stderr,
            )

    def test_model_marker_contract_is_defined_once(self):
        layout = json.loads(MODEL_LAYOUT_PATH.read_text(encoding="utf-8"))
        expected_paths = {
            "models\\faster-whisper-large-v3\\model.bin",
            "models\\faster-whisper-large-v3\\tokenizer.json",
            "models\\faster-whisper-large-v3\\config.json",
            "models\\speaker-diarization-community-1\\config.yaml",
            "models\\speaker-diarization-community-1\\embedding\\pytorch_model.bin",
            "models\\speaker-diarization-community-1\\segmentation\\pytorch_model.bin",
            "models\\speaker-diarization-community-1\\plda\\plda.npz",
            "models\\speaker-diarization-community-1\\plda\\xvec_transform.npz",
        }
        actual_paths = {
            "\\".join(["models", model["portableDir"], marker.replace("/", "\\")])
            for model in layout["models"]
            for marker in model["requiredMarkers"]
        }
        self.assertEqual(expected_paths, actual_paths)

        for model in layout["models"]:
            self.assertTrue(model["key"])
            self.assertTrue(model["label"])
            self.assertTrue(model["source"])
            self.assertTrue(model["portableDir"])
            self.assertTrue(model["requiredMarkers"])

        release_script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        verify_script = (ROOT / "scripts" / "verify_portable.ps1").read_text(encoding="utf-8")
        package_script = (ROOT / "scripts" / "package_desktop_portable.ps1").read_text(encoding="utf-8")

        for script in (release_script, verify_script, package_script):
            self.assertIn("portable_model_layout.json", script)

    def test_handoff_package_excludes_only_default_stt_model(self):
        package_name = f"test_no_whisper_{id(self)}"
        handoff_root = ROOT / "releases" / "handoff"
        package_zip = handoff_root / f"{package_name}.zip"
        staging_root = handoff_root / ".staging" / package_name

        with tempfile.TemporaryDirectory() as temp_dir:
            portable = Path(temp_dir) / "lmo_audio"
            (portable / "backend").mkdir(parents=True)
            (portable / "binaries").mkdir()
            (portable / "runtime" / "ollama").mkdir(parents=True)

            (portable / "lmo_audio.exe").write_text("app", encoding="utf-8")
            (portable / "START_HERE.txt").write_text("full package", encoding="utf-8")
            (portable / "backend" / "main.py").write_text("backend", encoding="utf-8")
            (portable / "backend" / "config.json").write_text('{"private":"D:/private-meetings"}', encoding="utf-8")
            private_paths = ("personal-backup.json", "logs/private.log", "backend/database/records",
                             "backend/history.db", "backend/history.db-wal", "backend/history.sqlite3-shm",
                             "backend/outputs/result.json", "backend/temp/resume.json", "backend/logs/private.log",
                             *BACKEND_USER_FILES)
            for relative in private_paths:
                private_path = portable / relative
                private_path.parent.mkdir(parents=True, exist_ok=True)
                private_path.write_text("private fixture", encoding="utf-8")
            (portable / "binaries" / "meeting-backend-x86_64-pc-windows-msvc.exe").write_text("sidecar", encoding="utf-8")
            (portable / "runtime" / "ollama" / "README.txt").write_text("placeholder", encoding="utf-8")
            (portable / "runtime" / "ollama" / "ollama.exe").write_text("large runtime", encoding="utf-8")
            (portable / "runtime" / "ollama" / "ollama.dll").write_text("large runtime dependency", encoding="utf-8")
            model_markers = []
            for relative in _portable_model_markers():
                path = portable / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(path.name, encoding="utf-8")
                model_markers.append({"path": relative.replace("/", "\\"), "exists": True, "bytes": path.stat().st_size})

            release_manifest = {
                "app": "lmo_audio",
                "commit": "abcdef1234567890",
                "dirty": False,
                "files": {
                    "backendConfig": {
                        "path": "backend\\config.json",
                        "sha256": _sha256(portable / "backend" / "config.json"),
                    },
                    "startHere": {
                        "path": "START_HERE.txt",
                        "sha256": _sha256(portable / "START_HERE.txt"),
                    },
                },
                "modelMarkers": model_markers,
                "portablePayloadFiles": [
                    _payload_entry(portable, relative) for relative in (
                        "lmo_audio.exe", "START_HERE.txt", "backend\\main.py",
                        "binaries\\meeting-backend-x86_64-pc-windows-msvc.exe", "runtime\\ollama\\README.txt",
                        "runtime\\ollama\\ollama.exe", "runtime\\ollama\\ollama.dll",
                    )
                ],
            }
            (portable / "release-manifest.json").write_text(json.dumps(release_manifest), encoding="utf-8")

            try:
                completed = subprocess.run(
                    [
                        "powershell",
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-File",
                        str(ROOT / "scripts" / "create_handoff_package.ps1"),
                        "-PortableDir",
                        str(portable),
                        "-PackageName",
                        package_name,
                        "-AllowStale",
                        "-Force",
                    ],
                    cwd=ROOT,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=60,
                )
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                self.assertTrue(package_zip.exists())

                with zipfile.ZipFile(package_zip) as archive:
                    names = set(archive.namelist())
                    for relative in private_paths:
                        self.assertNotIn(f"lmo_audio/{relative}", names)
                    packaged_config = archive.read("lmo_audio/backend/config.json").decode("utf-8")
                    committed_config = subprocess.run(
                        ["git", "-c", "core.excludesFile=", "show", "HEAD:backend/config.json"],
                        cwd=ROOT, capture_output=True, text=True, encoding="utf-8", check=True,
                    ).stdout
                    self.assertEqual(json.loads(packaged_config), json.loads(committed_config))
                    self.assertNotIn("private-meetings", packaged_config)
                    self.assertIn("용량과 속도를 우선할 때 사용합니다.", packaged_config)
                    self.assertTrue({f"lmo_audio/{marker}" for marker in _portable_model_markers("diarization")} <= names)
                    self.assertNotIn(
                        "lmo_audio/models/faster-whisper-large-v3/model.bin",
                        names,
                    )
                    self.assertIn("lmo_audio/models/README.txt", names)
                    self.assertIn("lmo_audio/사용안내.txt", names)
                    self.assertNotIn("lmo_audio/START_HERE.txt", names)
                    start_here = archive.read("lmo_audio/사용안내.txt").decode("utf-8")
                    self.assertIn("모델 받기를 누르면 음성 인식 모델 Nano를 받습니다.", start_here)
                    self.assertIn("요약 프로그램", start_here)
                    self.assertNotIn("Ollama", start_here)
                    models_readme_bytes = archive.read("lmo_audio/models/README.txt")
                    self.assertFalse(models_readme_bytes.startswith(b"\xef\xbb\xbf"))
                    models_readme = models_readme_bytes.decode("utf-8")
                    self.assertIn("모델 받기를 누르면 Nano를 받습니다.", models_readme)
                    self.assertIn("cohere-transcribe-2.0-nano", models_readme)
                    self.assertIn("lmo_audio/runtime/ollama/README.txt", names)
                    self.assertNotIn("lmo_audio/runtime/ollama/ollama.exe", names)
                    self.assertNotIn("lmo_audio/runtime/ollama/ollama.dll", names)
                    manifest = json.loads(archive.read("lmo_audio/release-manifest.json").decode("utf-8-sig"))
                    self.assertEqual(manifest["files"]["backendConfig"]["sha256"],
                                     hashlib.sha256(archive.read("lmo_audio/backend/config.json")).hexdigest())
                    self.assertEqual(manifest["handoff"]["packageFormat"], "lmo-audio-slim-handoff-v1")
                    payload_by_path = {entry["path"]: entry for entry in manifest["portablePayloadFiles"]}
                    self.assertEqual(
                        payload_by_path["사용안내.txt"]["sha256"],
                        hashlib.sha256(archive.read("lmo_audio/사용안내.txt")).hexdigest(),
                    )
                    # The archive lists the build's verified files, minus the Ollama runtime.
                    self.assertEqual(set(payload_by_path), {
                        "lmo_audio.exe", "사용안내.txt", "backend\\main.py",
                        "binaries\\meeting-backend-x86_64-pc-windows-msvc.exe", "runtime\\ollama\\README.txt",
                    })
                    marker_by_path = {marker["path"]: marker for marker in manifest["modelMarkers"]}
                    self.assertFalse(marker_by_path["models\\faster-whisper-large-v3\\model.bin"]["exists"])
                    self.assertTrue(marker_by_path["models\\faster-whisper-large-v3\\model.bin"]["excludedFromHandoff"])
                    self.assertTrue(marker_by_path["models\\speaker-diarization-community-1\\config.yaml"]["exists"])
            finally:
                package_zip.unlink(missing_ok=True)
                shutil.rmtree(staging_root, ignore_errors=True)

    def test_handoff_package_rejects_unsafe_package_name(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            portable = Path(temp_dir) / "lmo_audio"
            (portable / "backend").mkdir(parents=True)
            (portable / "binaries").mkdir()
            (portable / "models").mkdir()
            (portable / "release-manifest.json").write_text(
                json.dumps({"app": "lmo_audio", "commit": "abcdef1", "dirty": False, "files": {}, "modelMarkers": []}),
                encoding="utf-8",
            )

            completed = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(ROOT / "scripts" / "create_handoff_package.ps1"),
                    "-PortableDir",
                    str(portable),
                    "-PackageName",
                    "..\\escape",
                    "-Force",
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
            )

        self.assertNotEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertIn("PackageName contains invalid path characters", completed.stdout + completed.stderr)

    def test_handoff_package_rejects_stale_release_manifest(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            portable = Path(temp_dir) / "lmo_audio"
            (portable / "backend").mkdir(parents=True)
            (portable / "binaries").mkdir()
            (portable / "models").mkdir()
            (portable / "release-manifest.json").write_text(
                json.dumps({"app": "lmo_audio", "commit": "abcdef1", "dirty": False, "files": {}, "modelMarkers": []}),
                encoding="utf-8",
            )

            completed = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(ROOT / "scripts" / "create_handoff_package.ps1"),
                    "-PortableDir",
                    str(portable),
                    "-PackageName",
                    f"test_stale_{id(self)}",
                    "-Force",
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
            )

        self.assertNotEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertIn("does not match current HEAD", completed.stdout + completed.stderr)

    def test_release_script_rejects_unsafe_deploy_paths(self):
        script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        match = re.search(
            r"function Resolve-InRepoPath[\s\S]+?(?=\r?\nfunction Stop-AppProcesses)",
            script,
        )
        self.assertIsNotNone(match, "Could not find release path helper functions")
        helpers = match.group(0)

        command = f"""
$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path "{ROOT}"
$PortableFolderName = "lmo_audio"
{helpers}
$safe = Assert-SafeDeployPath (Join-Path (Join-Path $RepoRoot "releases") "lmo_audio")
if (-not $safe.EndsWith("releases\\lmo_audio")) {{
    throw "Expected releases\\lmo_audio deploy path"
}}
$safeTrailing = Assert-SafeDeployPath ((Join-Path (Join-Path $RepoRoot "releases") "lmo_audio") + "\\")
if (-not $safeTrailing.EndsWith("releases\\lmo_audio")) {{
    throw "Expected trailing slash deploy path to normalize"
}}
foreach ($unsafe in @($RepoRoot.Path, (Join-Path $RepoRoot "lmo_audio"), (Join-Path $RepoRoot "desktop-app"), (Join-Path $RepoRoot "Wrong App"))) {{
    try {{
        Assert-SafeDeployPath $unsafe | Out-Null
        throw "Expected unsafe deploy path failure for $unsafe"
    }} catch {{
        if ($_.Exception.Message -notlike "*Unsafe DeployDir*") {{
            throw
        }}
    }}
}}
"""
        completed = _run_powershell(command)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)

    def test_release_manifest_helpers_do_not_depend_on_global_git_or_get_file_hash(self):
        script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        self.assertIn('"backend\\.venv-desktop\\Scripts\\python.exe"', script)
        self.assertIn('"-c", "core.excludesFile="', script)
        self.assertIn("status --short --untracked-files=all", script)
        self.assertIn("Unable to read git metadata for release manifest", script)
        self.assertIn("Get-PortableGuideFileName", script)
        self.assertIn("startHere", script)
        self.assertIn("[System.Security.Cryptography.SHA256]::Create()", script)

        match = re.search(
            r"function Get-FileHashValue[\s\S]+?(?=\r?\nfunction Get-GitValue)",
            script,
        )
        self.assertIsNotNone(match, "Could not find release hash helper")
        hash_helper = match.group(0)

        with tempfile.TemporaryDirectory() as temp_dir:
            sample = Path(temp_dir) / "sample.txt"
            sample.write_text("hash me", encoding="utf-8")
            expected = hashlib.sha256(sample.read_bytes()).hexdigest().upper()
            command = f"""
$ErrorActionPreference = "Stop"
function Get-Command {{
    param([string]$Name)
    if ($Name -eq "Get-FileHash") {{
        throw "simulate missing Get-FileHash"
    }}
    Microsoft.PowerShell.Core\\Get-Command @PSBoundParameters
}}
{hash_helper}
$actual = Get-FileHashValue "{sample}"
if ($actual -ne "{expected}") {{
    throw "Expected {expected}, got $actual"
}}
"""
            completed = _run_powershell(command)
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)

    def test_release_manifest_git_failures_are_not_treated_as_clean(self):
        script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        match = re.search(
            r"function Get-GitValue[\s\S]+?(?=\r?\nfunction Get-FrontendAssets)",
            script,
        )
        self.assertIsNotNone(match, "Could not find release git helper")
        git_helper = match.group(0)

        command = f"""
$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path "{ROOT}"
function git {{
    $global:LASTEXITCODE = 128
    return $null
}}
{git_helper}
try {{
    Get-GitValue "status --short --untracked-files=all" | Out-Null
    throw "Expected git metadata failure"
}} catch {{
    if ($_.Exception.Message -notlike "*Unable to read git metadata for release manifest*") {{
        throw
    }}
}}
"""
        completed = _run_powershell(command)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)

    def test_start_backend_sidecar_fallback_environment_is_inherited(self):
        script = (ROOT / "scripts" / "verify_portable.ps1").read_text(encoding="utf-8")
        match = re.search(
            r"function Start-BackendSidecar[\s\S]+?(?=\r?\nfunction Test-BackendHealth)",
            script,
        )
        self.assertIsNotNone(match, "Could not find sidecar start helper")
        start_helper = match.group(0)

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            output = temp_path / "env.txt"
            command = f"""
$ErrorActionPreference = "Stop"
{start_helper}
$exe = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
$out = "{output}"
$args = "-NoProfile -Command `"Set-Content -Path '$out' -Value (([Environment]::GetEnvironmentVariable('PORT','Process')) + '|' + ([Environment]::GetEnvironmentVariable('MEETING_AI_BACKEND_DIR','Process')) + '|' + ([Environment]::GetEnvironmentVariable('ANALYSIS_MODE','Process'))) -Encoding UTF8`""
$process = Start-BackendSidecar $exe "{temp_path}" 18777 $args
$process.WaitForExit(15000) | Out-Null
if (-not (Test-Path -LiteralPath $out)) {{
    throw "Expected child process to write inherited environment"
}}
$actual = Get-Content -LiteralPath $out -Raw
if ($actual -notlike "18777|{temp_path}|real*") {{
    throw "Unexpected inherited env: $actual"
}}
"""
            completed = _run_powershell(command)
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)

    def test_installed_handoff_accepts_nano_alone_but_rejects_partial_models(self):
        script = (ROOT / "scripts" / "verify_portable.ps1").read_text(encoding="utf-8")
        layout_check = script[script.index("$modelsToVerify ="):script.index("if (Test-Path -LiteralPath $appExe) {")]
        with tempfile.TemporaryDirectory() as temp_dir:
            result = _run_powershell(f"""
$ErrorActionPreference = "Stop"
. '{ROOT / "scripts" / "portable_data_safety.ps1"}'
$modelsDir = '{temp_dir}'
$ModelLayout = Get-Content '{MODEL_LAYOUT_PATH}' -Raw | ConvertFrom-Json
$nano = $ModelLayout.fullBuildModels[0]
$nano.minimumBytes.'model.safetensors' = 3
$ExistingInstallation = $true
$InstalledHandoff = $true
function Add-Result($label, $passed, $detail) {{ if (-not $passed) {{ $script:failed = $true }} }}
function Check-Layout($expectFailure) {{
    $script:failed = $false
    {layout_check}
    if ($script:failed -ne $expectFailure) {{ throw "Unexpected layout result: $script:failed" }}
}}
function Write-Fixture($model) {{
    foreach ($marker in $model.requiredMarkers) {{
        $path = Join-Path (Join-Path $modelsDir $model.portableDir) $marker
        New-Item -ItemType Directory -Force -Path (Split-Path $path) | Out-Null
        [IO.File]::WriteAllText($path, "data")
    }}
}}
Write-Fixture ($ModelLayout.models | Where-Object role -eq 'diarization')
Check-Layout $true
Write-Fixture $nano
Check-Layout $false
$InstalledHandoff = $false
Check-Layout $true
$InstalledUpdate = $true
Check-Layout $false
$InstalledUpdate = $false
$InstalledHandoff = $true
[IO.File]::WriteAllText((Join-Path (Join-Path $modelsDir $nano.portableDir) 'model.safetensors'), "x")
Check-Layout $true
Write-Fixture $nano
New-Item -ItemType Directory -Path (Join-Path $modelsDir 'faster-whisper-large-v3') | Out-Null
Check-Layout $true
$whisper = $ModelLayout.models | Where-Object role -eq 'default_stt'
Write-Fixture $whisper
Check-Layout $true
foreach ($marker in $whisper.requiredMarkers) {{ $whisper.minimumBytes.$marker = 4 }}
Check-Layout $false
""")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_verify_portable_has_handoff_mode_for_slim_packages(self):
        script = (ROOT / "scripts" / "verify_portable.ps1").read_text(encoding="utf-8")

        self.assertIn("[switch]$Handoff", script)
        self.assertIn("[string]$_.role -eq \"diarization\"", script)
        self.assertIn("[string]$_.role -eq \"default_stt\"", script)
        self.assertIn("excluded from handoff", script)
        self.assertIn("required handoff models ready", script)
        self.assertIn("Nano ready", script)

    def test_release_and_diagnose_scripts_fallback_when_cim_is_unavailable(self):
        release_script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        diagnose_script = (ROOT / "scripts" / "diagnose_portable.ps1").read_text(encoding="utf-8")

        self.assertIn("Could not inspect Win32_Process command lines", release_script)
        self.assertIn("Get-Process -ErrorAction SilentlyContinue", release_script)
        self.assertIn("Could not inspect Win32_Process command lines", diagnose_script)
        self.assertIn("Get-Process -ErrorAction SilentlyContinue", diagnose_script)

    def test_verify_script_resolves_default_from_repo_root_and_rejects_broad_paths(self):
        script = (ROOT / "scripts" / "verify_portable.ps1").read_text(encoding="utf-8")
        match = re.search(
            r"function Normalize-FullPath[\s\S]+?(?=\r?\nfunction Add-Result)",
            script,
        )
        self.assertIsNotNone(match, "Could not find verify path helper functions")
        helpers = match.group(0)

        command = f"""
$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path "{ROOT}"
{helpers}
Set-Location $env:TEMP
$resolved = Resolve-InRepoPath "releases\\lmo_audio"
$expected = Normalize-FullPath (Join-Path $RepoRoot "releases\\lmo_audio")
if (-not $resolved.Equals($expected, [System.StringComparison]::OrdinalIgnoreCase)) {{
    throw "Expected default portable path to resolve from repo root, got $resolved"
}}
$safe = Assert-SafePortablePath $resolved
if (-not $safe.EndsWith("releases\\lmo_audio")) {{
    throw "Expected safe portable path"
}}
foreach ($unsafe in @($RepoRoot.Path, (Join-Path $RepoRoot "releases"), (Join-Path $RepoRoot "desktop-app"))) {{
    try {{
        Assert-SafePortablePath $unsafe | Out-Null
        throw "Expected unsafe portable path failure for $unsafe"
    }} catch {{
        if ($_.Exception.Message -notlike "*Unsafe PortableDir*") {{
            throw
        }}
    }}
}}
"""
        completed = _run_powershell(command)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)

    def test_verify_portable_preserves_config_and_manifest(self):
        # Never launch a real user's installed sidecar from this test module.
        with tempfile.TemporaryDirectory() as temp_dir:
            portable = Path(temp_dir) / "lmo_audio"
            fixture = {
                "backend/config.json": '{"paths":{"output_dir":"./outputs","temp_dir":"./temp"}}',
                "backend/main.py": "packaged code",
                "backend/ffmpeg.exe": "fixture", "backend/outputs/meeting.json": "meeting",
                "backend/temp/resume.json": "resume", "backend/logs/private.log": "private",
                "logs/analysis.log": "existing log", "personal-backup.json": "backup",
            }
            for relative, text in fixture.items():
                target = portable / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text, encoding="utf-8")
            # Minimal headers are only for structural checks, never executable.
            pe = bytearray(4096)
            pe[0x3c:0x40] = (128).to_bytes(4, "little")
            pe[128 + 24 + 68:128 + 24 + 70] = (2).to_bytes(2, "little")
            for relative in ("lmo_audio.exe", "binaries/meeting-backend-x86_64-pc-windows-msvc.exe"):
                path = portable / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(pe)
            (portable / "runtime/ollama").mkdir(parents=True)
            verifier = _fixture_verifier(Path(temp_dir))
            layout = json.loads(MODEL_LAYOUT_PATH.read_text(encoding="utf-8"))
            for model in layout["models"]:
                for marker in model["requiredMarkers"]:
                    path = portable / "models" / model["portableDir"] / marker
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text("model fixture", encoding="utf-8")
            manifest = {"dirty": True, "modelMarkers": [], "files": {"backendConfig": {
                "path": "backend/config.json", "sha256": _sha256(portable / "backend/config.json"),
            }, "backendMain": {"path": "backend/main.py", "sha256": _sha256(portable / "backend/main.py")}}}
            (portable / "release-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            # A valid user setting change is intentional mutable state; its old
            # release hash must not invalidate installed integrity checks.
            (portable / "backend/config.json").write_text('{"paths":{"output_dir":"./outputs","temp_dir":"./temp"},"user_setting":true}', encoding="utf-8")
            before = {path.relative_to(portable).as_posix(): _sha256(path) for path in portable.rglob("*") if path.is_file()}
            for mode, expected_code in (("-ExistingInstallation", 0), ("", 1)):
                with self.subTest(mode=mode):
                    command = f"& '{verifier}' -PortableDir '{portable}' -AllowDirty {mode}"
                    result = _run_powershell(command)
                    self.assertEqual(result.returncode, expected_code, result.stdout + result.stderr)
                    self.assertIn("runtime smoke deferred" if mode else "preflight failed", result.stdout + result.stderr)
                    if not mode:
                        # A refused smoke must name the failing checks, not only the refusal.
                        self.assertRegex(result.stdout, r"runtime folders excluded\s+FAIL")
                        self.assertRegex(result.stdout, r"portable root clean\s+FAIL")
                        self.assertNotRegex(result.stdout, r"app exe exists\s+FAIL")
                    after = {path.relative_to(portable).as_posix(): _sha256(path) for path in portable.rglob("*") if path.is_file()}
                    self.assertEqual(before, after)
            command = f"& '{verifier}' -PortableDir '{portable}' -AllowDirty -ExistingInstallation"
            for relative, modified in (("backend/main.py", "tampered code"), ("backend/config.json", "invalid json")):
                with self.subTest(invalid=relative):
                    path = portable / relative
                    original = path.read_bytes()
                    path.write_text(modified, encoding="utf-8")
                    result = _run_powershell(command)
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertIn("integrity verification failed", result.stdout + result.stderr)
                    self.assertEqual(path.read_text(encoding="utf-8"), modified)
                    path.write_bytes(original)

    def test_verifier_cleanup_never_deletes_nonempty_user_data(self):
        script = (ROOT / "scripts/verify_portable.ps1").read_text(encoding="utf-8")
        cleanup = re.search(r"function Remove-PortableRuntimeArtifacts[\s\S]+?(?=\r?\nfunction Assert-NoPortableProcesses)", script)
        self.assertIsNotNone(cleanup)
        self.assertNotIn("Stop-PortableProcesses", script)
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            for relative in ("logs/analysis.log", "backend/outputs/meeting.json", "backend/temp/resume.json"):
                path = root / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("existing private data", encoding="utf-8")
            before = {path: _sha256(path) for path in root.rglob("*") if path.is_file()}
            result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
function Normalize-FullPath([string]$Path) {{ return [System.IO.Path]::GetFullPath($Path).TrimEnd('\\', '/') }}
{cleanup.group(0)}
Remove-PortableRuntimeArtifacts '{root}' | Out-Null
''')
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(before, {path: _sha256(path) for path in root.rglob("*") if path.is_file()})

    def test_custom_data_layout_is_rejected_before_update_or_handoff(self):
        script = (ROOT / "scripts/release_portable.ps1").read_text(encoding="utf-8")
        sync = re.search(r"function Sync-PortableToDeploy[\s\S]+?(?=\r?\n\$DeployPath =)", script)
        self.assertIsNotNone(sync)
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            source, portable = root / "source", root / "lmo_audio"
            source.mkdir()
            for directory in ("backend/saved-meetings", "binaries", "models"):
                (portable / directory).mkdir(parents=True, exist_ok=True)
            (portable / "lmo_audio.exe").write_text("existing app", encoding="utf-8")
            record = portable / "backend/saved-meetings/private.json"
            record.write_text("private meeting", encoding="utf-8")
            config = portable / "backend/config.json"
            config.write_text('{"paths":{"output_dir":"./saved-meetings"}}', encoding="utf-8")
            before = {path: _sha256(path) for path in portable.rglob("*") if path.is_file()}
            result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$PortableAppExeName = "lmo_audio.exe"
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
{sync.group(0)}
try {{ Sync-PortableToDeploy '{source}' '{portable}'; throw 'Expected rejection' }}
catch {{ if ($_.Exception.Message -notlike '*Unsupported portable data layout*') {{ throw }} }}
''')
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            result = _run_powershell(f"& '{ROOT / 'scripts/create_handoff_package.ps1'}' -PortableDir '{portable}' -AllowStale -PackageName 'must-not-create-custom-data-package'")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Unsupported portable data layout", result.stdout + result.stderr)
            self.assertEqual(before, {path: _sha256(path) for path in portable.rglob("*") if path.is_file()})

    def test_selected_summary_model_is_rejected_before_update_or_handoff(self):
        for reference in ("./private-model.gguf", "private-model.gguf", ".\\private-model.bin", "absolute",
                          "private-model", "models/private-model", "  ./private-model.gguf  ",
                          "drive-relative", "drive-relative-lowercase", "root-relative"):
            with self.subTest(reference=reference), tempfile.TemporaryDirectory() as temp_dir:
                root = Path(temp_dir)
                portable, other = root / "lmo_audio", root / "other"
                backend = portable / "backend"
                backend.mkdir(parents=True)
                other.mkdir()
                special = reference in ("absolute", "drive-relative", "drive-relative-lowercase", "root-relative")
                model = backend / ("private-model.gguf" if special else reference.strip())
                model.parent.mkdir(parents=True, exist_ok=True)
                model.write_text("private model fixture", encoding="utf-8")
                configured = str(model) if reference == "absolute" else reference
                if reference.startswith("drive-relative"):
                    configured = (backend.drive.lower() if reference.endswith("lowercase") else backend.drive) + model.name
                elif reference == "root-relative":
                    configured = str(model)[len(model.drive):]
                if special:
                    previous = Path.cwd()
                    try:
                        os.chdir(backend)
                        self.assertTrue(os.path.isfile(configured), "the actual backend cwd recognizes this local model")
                    finally:
                        os.chdir(previous)
                config = {"paths": {"llm_model": "./models/llm/gemma.gguf"}, "summary": {
                    "model": configured,
                }}
                (backend / "config.json").write_text(json.dumps(config), encoding="utf-8")
                (portable / "personal-backup.json").write_text("keep", encoding="utf-8")
                before = {path: _sha256(path) for path in portable.rglob("*") if path.is_file()}
                for source, destination in ((other, portable), (portable, other)):
                    result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$PortableAppExeName = "lmo_audio.exe"
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
{_release_function('Sync-PortableToDeploy')}
Set-Location '{other}'
Sync-PortableToDeploy '{source}' '{destination}'
''')
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Unsupported portable data layout", result.stdout + result.stderr)
                    self.assertEqual(list(other.iterdir()), [])
                    self.assertEqual(before, {path: _sha256(path) for path in portable.rglob("*") if path.is_file()})
                # The real handoff entry must refuse before even validating or
                # creating an output root; this test never writes to releases/.
                output = root / "handoff"
                result = _run_powershell(
                    f"& '{ROOT / 'scripts/create_handoff_package.ps1'}' -PortableDir '{portable}' "
                    f"-OutputRoot '{output}' -AllowStale -PackageName 'private-model-must-not-be-packaged'"
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Unsupported portable data layout", result.stdout + result.stderr)
                self.assertFalse(output.exists())
                self.assertEqual(before, {path: _sha256(path) for path in portable.rglob("*") if path.is_file()})

    def test_summary_models_outside_backend_and_ollama_names_are_allowed(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            portable = root / "lmo_audio"
            (portable / "backend").mkdir(parents=True)
            for model in (portable / "models/user.gguf", root / "external/model.bin"):
                model.parent.mkdir(parents=True, exist_ok=True)
                model.write_text("user model", encoding="utf-8")
            for reference in ("gemma4:e2b", "q:7b", f"{portable.drive}not-a-local-file", "library/gemma4:e2b",
                              "../models/user.gguf", str(root / "external/model.bin")):
                with self.subTest(reference=reference):
                    (portable / "backend/config.json").write_text(json.dumps({"summary": {"model": reference}}), encoding="utf-8")
                    before = {path: _sha256(path) for path in root.rglob("*") if path.is_file()}
                    result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
Assert-PortableDataLayout '{portable}'
''')
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(before, {path: _sha256(path) for path in root.rglob("*") if path.is_file()})

    def test_existing_installation_accepts_missing_legacy_ollama_readme_only(self):
        verifier = (ROOT / "scripts/verify_portable.ps1").read_text(encoding="utf-8")
        add_result = re.search(r"function Add-Result[\s\S]+?(?=\r?\nfunction Get-PeSubsystem)", verifier).group(0)
        check = re.search(r"function Test-ReleaseManifest[\s\S]+?(?=\r?\nfunction Test-CleanPortableSurface)", verifier).group(0)
        helpers = "\n".join(_release_function(name) for name in (
            "Normalize-FullPath", "Get-FileHashValue", "Get-PortablePayloadFiles",
        ))
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            portable = root / "lmo_audio"
            runtime = portable / "runtime/ollama"
            runtime.mkdir(parents=True)
            (portable / "backend").mkdir()
            (portable / "backend/config.json").write_text("{}", encoding="utf-8")
            code = portable / "backend/main.py"
            code.write_bytes(b"packaged backend code")
            readme = runtime / "README.txt"
            readme.write_bytes(b"download runtime on first use")
            manifest = portable / "release-manifest.json"
            result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$PortableAppExeName = "lmo_audio.exe"
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
{helpers}
[ordered]@{{dirty=$false; files=@{{}}; modelMarkers=@(); portablePayloadFiles=@(Get-PortablePayloadFiles '{portable}')}} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath '{manifest}' -Encoding UTF8
''')
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

            def verify(existing: bool, failed: bool, detail: str = ""):
                before = {path: _sha256(path) for path in portable.rglob("*") if path.is_file()}
                result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$ExistingInstallation = ${str(existing).lower()}
$script:Results = @(); $script:Failed = $false
{helpers}
{add_result}
{check}
Test-ReleaseManifest '{portable}' '{manifest}' $false
$Results | ConvertTo-Json -Depth 5
if ($Failed -ne ${str(failed).lower()}) {{ throw 'Unexpected manifest verification result' }}
''')
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                if detail:
                    reports = json.loads(result.stdout)
                    self.assertIn(detail, "; ".join(report["Detail"] for report in reports))
                self.assertEqual(before, {path: _sha256(path) for path in portable.rglob("*") if path.is_file()})

            verify(False, False)
            # Older installers replaced the guide with the downloaded runtime.
            # Recreate their installed files under the original build manifest.
            readme.unlink()
            executable = runtime / "ollama.exe"
            executable.write_bytes(b"fake downloaded executable; never run")
            verify(True, False)
            verify(False, True, "README.txt missing")
            original = executable.read_bytes()
            executable.unlink()
            verify(True, True, "README.txt missing")
            executable.write_bytes(original)
            # Only the guide can disappear. Packaged backend and runtime code
            # still require their original hashes, including legacy manifests.
            payload = json.loads(manifest.read_text(encoding="utf-8-sig"))
            payload["portablePayloadFiles"].append({"path": "runtime\\ollama\\ollama.exe", "sha256": _sha256(executable)})
            manifest.write_text(json.dumps(payload), encoding="utf-8")
            verify(True, False)
            for target in (code, executable):
                saved = target.read_bytes()
                target.unlink()
                verify(True, True, f"{target.relative_to(portable)} missing")
                target.write_bytes(b"tampered packaged code")
                verify(True, True, f"{target.relative_to(portable)} hash mismatch")
                target.write_bytes(saved)

    def test_deploy_completion_uses_build_manifest_and_rejects_skipped_wrong_code(self):
        release = (ROOT / "scripts/release_portable.ps1").read_text(encoding="utf-8")
        completion = release[release.index("\nSync-PortableToDeploy $TargetPortableDir $DeployPath"):]
        # Exercise the actual completion sequence, including any manifest writes,
        # with the real read-only verifier and fake, never executable PE headers.
        helpers = "\n".join(_release_function(name) for name in (
            "Normalize-FullPath", "Get-FileHashValue", "Get-PortablePayloadFiles",
            "Write-ReleaseManifest", "Sync-PortableToDeploy",
        ))
        for wrong_code in (False, True):
            with self.subTest(wrong_code=wrong_code), tempfile.TemporaryDirectory() as temp_dir:
                root = Path(temp_dir)
                fixture_completion = completion.replace(
                    '(Join-Path $PSScriptRoot "verify_portable.ps1")', f"'{_fixture_verifier(root)}'",
                )
                source, destination = root / "source/lmo_audio", root / "destination/lmo_audio"
                pe = bytearray(4096)
                pe[0x3c:0x40] = (128).to_bytes(4, "little")
                pe[128 + 24 + 68:128 + 24 + 70] = (2).to_bytes(2, "little")
                packaged = {
                    "lmo_audio.exe": pe, "binaries/meeting-backend-x86_64-pc-windows-msvc.exe": pe,
                    "backend/main.py": b"NEW CODE", "backend/config.json": b"{}",
                    "backend/ffmpeg.exe": b"fake", "runtime/ollama/README.txt": b"download later",
                    "START_HERE.txt": b"help",
                }
                for relative, content in packaged.items():
                    path = source / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(content)
                for model in json.loads(MODEL_LAYOUT_PATH.read_text(encoding="utf-8"))["models"]:
                    for marker in model["requiredMarkers"]:
                        path = source / "models" / model["portableDir"] / marker
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(b"model fixture")
                protected = {
                    "backend/config.json": b'{"user_setting":true}',
                    "backend/outputs/meeting.json": b"private record",
                    "models/downloaded/user.bin": b"user model",
                    "runtime/ollama/ollama.exe": b"downloaded runtime",
                }
                for relative, content in protected.items():
                    path = destination / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(content)
                if wrong_code:
                    stale = destination / "backend/main.py"
                    stale.write_bytes(b"OLD CODE")
                    stamp = (source / "backend/main.py").stat().st_mtime_ns
                    os.utime(stale, ns=(stamp, stamp))
                    self.assertEqual(stale.stat().st_size, (source / "backend/main.py").stat().st_size)
                    self.assertEqual(stale.stat().st_mtime_ns, stamp)
                    self.assertNotEqual(_sha256(stale), _sha256(source / "backend/main.py"))
                result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path '{ROOT}'
$PortableAppExeName = "lmo_audio.exe"
$ModelLayout = Get-Content '{MODEL_LAYOUT_PATH}' -Raw | ConvertFrom-Json
$TargetPortableDir = '{source}'
$DeployPath = '{destination}'
$AllowDirty = $false
$AllowMissingEmbeddedOllama = $false
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
{helpers}
function Get-GitValue([string]$Command) {{ if ($Command -like 'status*') {{ return '' }}; return 'fixture' }}
function Get-FrontendAssets {{ return @() }}
Write-ReleaseManifest $TargetPortableDir | Out-Null
{fixture_completion}
''')
                self.assertEqual(result.returncode, 1 if wrong_code else 0, result.stdout + result.stderr)
                self.assertIn("integrity verification failed" if wrong_code else "runtime smoke deferred", result.stdout + result.stderr)
                self.assertEqual((destination / "backend/main.py").read_bytes(), b"OLD CODE" if wrong_code else b"NEW CODE")
                # The trusted build manifest must survive the completion sequence
                # byte for byte, even when a mismatched deploy is rejected.
                self.assertEqual((source / "release-manifest.json").read_bytes(),
                                 (destination / "release-manifest.json").read_bytes())
                for relative, content in protected.items():
                    self.assertEqual((destination / relative).read_bytes(), content)

    def test_external_data_paths_are_allowed_but_runtime_smoke_is_refused(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            portable = root / "lmo_audio"
            (portable / "backend").mkdir(parents=True)
            (portable / "backend/config.json").write_text(json.dumps({"paths": {
                "output_dir": str(root / "external-meetings"), "temp_dir": "./temp/",
            }}), encoding="utf-8")
            result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
Assert-PortableDataLayout '{portable}'
try {{ Assert-PortableDataLayout '{portable}' -ForRuntimeSmoke; throw 'Expected smoke rejection' }}
catch {{ if ($_.Exception.Message -notlike '*Unsupported portable data layout*') {{ throw }} }}
''')
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_verifier_refuses_live_target_without_stopping_sibling_installation(self):
        script = (ROOT / "scripts/verify_portable.ps1").read_text(encoding="utf-8")
        guard = re.search(r"function Assert-NoPortableProcesses[\s\S]+?(?=\r?\nfunction Test-PortAvailable)", script)
        self.assertIsNotNone(guard)
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "lmo_audio"
            result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
{guard.group(0)}
function Stop-Process {{ throw 'Must not stop any existing process' }}
function Get-Process {{ return [pscustomobject]@{{Path='{root}_other\\app.exe'}} }}
Assert-NoPortableProcesses '{root}'
function Get-Process {{ return [pscustomobject]@{{Path='{root}\\app.exe'}} }}
try {{ Assert-NoPortableProcesses '{root}'; throw 'Expected live target rejection' }}
catch {{ if ($_.Exception.Message -notlike '*this installation is running*') {{ throw }} }}
''')
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_verify_portable_checks_export_zip_structure(self):
        script = (ROOT / "scripts" / "verify_portable.ps1").read_text(encoding="utf-8")
        self.assertIn("Get-ZipMissingEntries", script)
        self.assertIn("[System.Security.Cryptography.SHA256]::Create()", script)
        self.assertIn("[System.Environment]::SetEnvironmentVariable", script)
        self.assertIn("[switch]$AllowDirty", script)
        self.assertIn("manifest clean", script)
        for required in (
            "[Content_Types].xml",
            "_rels/.rels",
            "word/document.xml",
            "META-INF/container.xml",
            "Contents/content.hpf",
            "Contents/section0.xml",
        ):
            self.assertIn(required, script)

    def test_release_stops_only_processes_inside_deploy_and_build_folders(self):
        script = (ROOT / "scripts/release_portable.ps1").read_text(encoding="utf-8")
        # Leftover smoke processes in the build folder are stopped before packaging replaces it.
        self.assertLess(script.index("Stop-AppProcesses $TargetPortableDir"),
                        script.index('"package_desktop_portable.ps1"'))
        helpers = "\n".join(_release_function(name) for name in (
            "Normalize-FullPath", "Test-IsPathWithin", "Stop-AppProcesses",
        ))
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            target, deploy = root / "target/lmo_audio", root / "releases/lmo_audio"
            processes = {
                11: target / "binaries/meeting-backend.exe",
                12: deploy / "lmo_audio.exe",
                13: root / "target/lmo_audio_other/binaries/meeting-backend.exe",
                14: root / "Programs/Barorok/LocalEngine/engine/barorok-local-engine.exe",
            }
            listing = ", ".join(f"[pscustomobject]@{{ProcessId={pid}; ExecutablePath='{path}'}}" for pid, path in processes.items())
            result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$script:Stopped = @()
{helpers}
function Get-CimInstance {{ return @({listing}) }}
function Stop-Process {{ param([int]$Id) $script:Stopped += $Id }}
Stop-AppProcesses '{target}'
"target=" + (($script:Stopped | Sort-Object) -join ",")
$script:Stopped = @()
Stop-AppProcesses '{deploy}'
"deploy=" + (($script:Stopped | Sort-Object) -join ",")
''')
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            stopped = dict(line.split("=", 1) for line in result.stdout.split() if "=" in line)
            # A sibling build folder and the installed web engine are never stopped.
            self.assertEqual(stopped, {"target": "11", "deploy": "12"})

    def test_diagnose_accepts_user_settings_but_reports_code_drift(self):
        script = (ROOT / "scripts/diagnose_portable.ps1").read_text(encoding="utf-8")
        helpers = re.search(r"function Get-HashIfExists[\s\S]+?(?=\r?\nfunction Write-Section)", script)
        self.assertIsNotNone(helpers)
        with tempfile.TemporaryDirectory() as temp_dir:
            portable = Path(temp_dir) / "lmo_audio"
            files = {"backend/config.json": b'{"default":true}', "backend/main.py": b"packaged code"}
            for relative, content in files.items():
                path = portable / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
            manifest = portable / "release-manifest.json"
            manifest.write_text(json.dumps({"files": {
                "backendConfig": {"path": "backend\\config.json", "sha256": _sha256(portable / "backend/config.json")},
                "backendMain": {"path": "backend\\main.py", "sha256": _sha256(portable / "backend/main.py")},
            }, "modelMarkers": []}), encoding="utf-8")

            def drift():
                result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
{helpers.group(0)}
Test-ManifestDrift '{portable}' '{manifest}' | ConvertTo-Json -Depth 3
''')
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                return {row["Item"]: (row["Result"], row["Detail"]) for row in json.loads(result.stdout)}

            self.assertEqual(drift()["backend\\config.json"][0], "PASS")
            (portable / "backend/config.json").write_bytes(b'{"default":true,"user_setting":1}')
            self.assertEqual(drift()["backend\\config.json"], ("PASS", "user settings differ from build default"))
            (portable / "backend/config.json").write_bytes(b"not json")
            self.assertEqual(drift()["backend\\config.json"], ("FAIL", "invalid JSON"))
            (portable / "backend/config.json").unlink()
            self.assertEqual(drift()["backend\\config.json"], ("FAIL", "missing"))
            # The settings exception never extends to packaged code.
            (portable / "backend/main.py").write_bytes(b"tampered code")
            self.assertEqual(drift()["backend\\main.py"][0], "FAIL")

    def test_release_process_cleanup_uses_path_boundary_check(self):
        script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        self.assertIn("function Test-IsPathWithin", script)
        self.assertIn("Test-IsPathWithin $_.ExecutablePath $portableFullPath", script)
        self.assertIn("Test-IsPathWithin $_.Path $portableFullPath", script)
        self.assertNotIn("ExecutablePath.StartsWith($portableFullPath", script)
        self.assertNotIn('$_.CommandLine -match', script)

    def test_deploy_update_preserves_records_settings_and_downloads(self):
        script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        sync = re.search(r"function Sync-PortableToDeploy[\s\S]+?(?=\r?\n\$DeployPath =)", script)
        self.assertIsNotNone(sync)
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            source, destination, fresh = (root / name for name in ("source", "existing", "fresh"))
            packaged = {
                "lmo_audio.exe": "new app", "release-manifest.json": "{}", "START_HERE.txt": "help",
                "binaries/sidecar.exe": "new sidecar", "backend/main.py": "new code",
                "backend/config.json": '{"default":true}', "runtime/ffmpeg/ffmpeg.exe": "ffmpeg",
                "models/default/model.bin": "default model",
                "models/cohere-transcribe-2.0-nano/model.safetensors": "new Nano",
            }
            preserved = {
                "backend/config.json": '{"custom":true}', "backend/outputs/result.json": "meeting",
                "backend/temp/resume.json": "resume", "backend/logs/engine.log": "log",
                "backend/database/records": "database", "backend/history.db": "db",
                "backend/history.db-wal": "wal", "backend/history.sqlite3-shm": "shm",
                "models/downloaded/model.bin": "downloaded model",
                "models/cohere-transcribe-2.0-nano/model.safetensors": "local Nano",
                "runtime/ollama/ollama.exe": "downloaded runtime", "personal-backup.json": "backup",
            }
            for base, entries in ((source, packaged), (destination, preserved)):
                for relative, content in entries.items():
                    path = base / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(content, encoding="utf-8")
            for relative in ("backend/obsolete.py", "binaries/obsolete.dll", "backend/edited.py"):
                path = destination / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("obsolete", encoding="utf-8")
            # The installed build listed its backend code. Only listed, unchanged
            # files that the new build drops may go.
            for relative, content in BACKEND_USER_FILES.items():
                preserved[relative] = content
                path = destination / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")
            result = _payload_entry(destination, "backend\\outputs\\result.json")
            config = _payload_entry(destination, "backend\\config.json")
            (destination / "release-manifest.json").write_text(json.dumps({"portablePayloadFiles": [
                _payload_entry(destination, "backend\\obsolete.py"), _payload_entry(destination, "backend\\edited.py"),
                # User data a damaged list might name, some in spellings that
                # resolve to the same file, and an entry without a hash.
                result, config, _payload_entry(destination, "backend\\history.db"),
                {**result, "path": "backend\\.\\outputs\\result.json"},
                {**result, "path": "backend\\x\\..\\outputs\\result.json"},
                {**config, "path": "backend\\config.json."},
                {"path": "backend\\models\\stt\\model.bin"},
            ]}), encoding="utf-8")
            (destination / "backend/edited.py").write_text("edited by user", encoding="utf-8")
            legacy = root / "legacy"
            for relative, content in {"backend/obsolete.py": "obsolete", "release-manifest.json": "{}"}.items():
                path = legacy / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")
            # Source-side runtime data must neither replace existing records nor
            # be copied to a fresh installation.
            for relative in ("backend/outputs/private.json", "backend/history.db-wal"):
                path = source / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("source private data", encoding="utf-8")
            before = {relative: _sha256(destination / relative) for relative in preserved}
            completed = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$PortableAppExeName = "lmo_audio.exe"
$ModelLayout = Get-Content '{MODEL_LAYOUT_PATH}' -Raw | ConvertFrom-Json
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
{sync.group(0)}
Sync-PortableToDeploy '{source}' '{destination}'
Write-Host "=== fresh"
Sync-PortableToDeploy '{source}' '{fresh}'
Write-Host "=== legacy"
Sync-PortableToDeploy '{source}' '{legacy}'
exit 0
''')
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
            self.assertEqual(before, {relative: _sha256(destination / relative) for relative in preserved})
            # Only a manifest without a list warns; a fresh folder has nothing to clean.
            fresh_output, legacy_output = completed.stdout.split("=== fresh")[1].split("=== legacy")
            self.assertNotIn("no package file list", fresh_output)
            self.assertIn("no package file list", legacy_output)
            self.assertEqual((legacy / "backend/obsolete.py").read_text(encoding="utf-8"), "obsolete")
            for relative, content in packaged.items():
                self.assertEqual((fresh / relative).read_text(encoding="utf-8"), content)
                if relative not in ("backend/config.json", "models/cohere-transcribe-2.0-nano/model.safetensors"):
                    self.assertEqual((destination / relative).read_text(encoding="utf-8"), content)
            for relative in ("backend/obsolete.py", "binaries/obsolete.dll"):
                self.assertFalse((destination / relative).exists())
            self.assertEqual((destination / "backend/edited.py").read_text(encoding="utf-8"), "edited by user")
            for base in (destination, fresh):
                self.assertFalse((base / "backend/outputs/private.json").exists())
            self.assertFalse((fresh / "backend/history.db-wal").exists())

    def test_deploy_update_replaces_packaged_ollama_as_a_unit(self):
        script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        sync = re.search(r"function Sync-PortableToDeploy[\s\S]+?(?=\r?\n\$DeployPath =)", script)
        self.assertIsNotNone(sync)
        packaged = {
            "lmo_audio.exe": "new app", "release-manifest.json": "{}", "START_HERE.txt": "help",
            "binaries/sidecar.exe": "new sidecar", "backend/main.py": "new code",
            "backend/config.json": '{"default":true}', "runtime/ffmpeg/ffmpeg.exe": "new ffmpeg",
            "models/default/model.bin": "default model",
        }
        embedded_ollama = {
            "runtime/ollama/ollama.exe": "new ollama",
            "runtime/ollama/lib/ollama/ggml-base.dll": "new base",
            "runtime/ollama/lib/ollama/cuda_v13/ggml-cuda.dll": "new cuda",
        }
        user_ollama = {
            "runtime/ollama/ollama.exe": "user ollama",
            "runtime/ollama/lib/ollama/ggml-cpu-old.dll": "user cpu",
            "runtime/ollama/lib/ollama/cuda_v12/ggml-cuda.dll": "user cuda",
        }
        # Ollama models live outside the runtime and other runtime folders are
        # never mirrored, so both survive either update.
        user_kept = {"models/ollama/blobs/sha256-model": "user model", "runtime/other/keep.txt": "user runtime"}
        cases = {
            "packaged": {**packaged, **embedded_ollama},
            "downloaded": {**packaged, "runtime/ollama/README.txt": "downloaded on first use"},
        }

        def write_tree(base, entries):
            for relative, content in entries.items():
                path = base / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")

        def ollama_files(base):
            root = base / "runtime/ollama"
            return {path.relative_to(base).as_posix(): path.read_text(encoding="utf-8")
                    for path in root.rglob("*") if path.is_file()}

        for case, source_entries in cases.items():
            with self.subTest(source=case), tempfile.TemporaryDirectory() as temp_dir:
                root = Path(temp_dir)
                source, destination = root / "source", root / "existing"
                write_tree(source, source_entries)
                write_tree(destination, {**user_ollama, **user_kept})
                self.assertEqual(ollama_files(destination), user_ollama)
                completed = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$PortableAppExeName = "lmo_audio.exe"
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
{sync.group(0)}
Sync-PortableToDeploy '{source}' '{destination}'
exit 0
''')
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                if case == "packaged":
                    self.assertEqual(ollama_files(destination), embedded_ollama)
                    for relative in ("runtime/ollama/lib/ollama/ggml-cpu-old.dll",
                                     "runtime/ollama/lib/ollama/cuda_v12/ggml-cuda.dll"):
                        self.assertFalse((destination / relative).exists(), relative)
                else:
                    self.assertEqual(ollama_files(destination),
                                     {**user_ollama, "runtime/ollama/README.txt": "downloaded on first use"})
                for relative, content in user_kept.items():
                    self.assertEqual((destination / relative).read_text(encoding="utf-8"), content)
                self.assertEqual((destination / "runtime/ffmpeg/ffmpeg.exe").read_text(encoding="utf-8"), "new ffmpeg")

    def test_release_payload_manifest_excludes_mutable_record_data(self):
        script = (ROOT / "scripts" / "release_portable.ps1").read_text(encoding="utf-8")
        payload = re.search(r"function Get-PortablePayloadFiles[\s\S]+?(?=\r?\nfunction Write-ReleaseManifest)", script)
        self.assertIsNotNone(payload)
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            private = ("backend/outputs/result.json", "backend/temp/resume.json", "backend/logs/engine.log",
                       "backend/database/records", "backend/history.db", "backend/history.db-wal",
                       "backend/history.sqlite3-shm", "backend/config.json")
            for relative in (*private, "backend/main.py", "runtime/ffmpeg.exe"):
                path = root / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("fixture", encoding="utf-8")
            output = root / "payload.json"
            completed = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$PortableAppExeName = "lmo_audio.exe"
. '{ROOT / 'scripts/portable_data_safety.ps1'}'
function Normalize-FullPath([string]$Path) {{ return [System.IO.Path]::GetFullPath($Path) }}
function Get-FileHashValue([string]$Path) {{ return "fixture-hash" }}
{payload.group(0)}
@(Get-PortablePayloadFiles '{root}') | ConvertTo-Json | Set-Content -LiteralPath '{output}' -Encoding UTF8
''')
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
            entries = json.loads(output.read_text(encoding="utf-8-sig"))
            self.assertEqual({entry["path"].replace("\\", "/") for entry in entries},
                             {"backend/main.py", "runtime/ffmpeg.exe"})

    def test_verify_manifest_dirty_requires_allow_dirty(self):
        script = (ROOT / "scripts" / "verify_portable.ps1").read_text(encoding="utf-8")
        add_result = re.search(
            r"function Add-Result[\s\S]+?(?=\r?\nfunction Get-PeSubsystem)",
            script,
        )
        manifest_check = re.search(
            r"function Test-ReleaseManifest[\s\S]+?(?=\r?\nfunction Test-CleanPortableSurface)",
            script,
        )
        self.assertIsNotNone(add_result, "Could not find Add-Result helper")
        self.assertIsNotNone(manifest_check, "Could not find manifest helper")

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            manifest_path = temp_path / "release-manifest.json"
            manifest_path.write_text(
                json.dumps({"dirty": True, "files": {}, "modelMarkers": []}),
                encoding="utf-8",
            )
            command = f"""
$ErrorActionPreference = "Stop"
$script:Results = @()
$script:Failed = $false
{add_result.group(0)}
{manifest_check.group(0)}
function Get-FileHashValue([string]$Path) {{ return $null }}
Test-ReleaseManifest "{temp_path}" "{manifest_path}" $false
if (-not $script:Failed) {{
    throw "Expected dirty manifest to fail without AllowDirty"
}}
$script:Results = @()
$script:Failed = $false
Test-ReleaseManifest "{temp_path}" "{manifest_path}" $true
if ($script:Failed) {{
    throw "Expected dirty manifest to pass with AllowDirty"
}}
"""
            completed = _run_powershell(command)
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)


class HandoffDataSafetyTest(unittest.TestCase):
    def test_handoff_excludes_only_reviewed_matching_dll_pairs(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            portable = self._make_portable(root, ollama_installed=False)
            manifest_path = portable / "release-manifest.json"
            manifest = json.loads(manifest_path.read_text())
            prefix = "binaries/_internal/"
            for name in ("torch_cpu.dll", "uv.dll", "shm.dll", "unknown.dll"):
                for subdir in ("", "torch/lib/"):
                    if subdir and name == "shm.dll":
                        continue
                    relative = prefix + subdir + name
                    path = portable / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(b"changed" if name == "uv.dll" and not subdir else b"fixture")
                    manifest["portablePayloadFiles"].append(_payload_entry(portable, relative.replace("/", "\\")))
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            scripts = root / "scripts"
            scripts.mkdir()
            for name in ("create_handoff_package.ps1", "portable_data_safety.ps1", "portable_model_layout.json",
                         "portable_usage_guide.txt"):
                shutil.copy(ROOT / "scripts" / name, scripts)
            known = json.loads((ROOT / "scripts/handoff_dll_copies.json").read_text())
            (scripts / "handoff_dll_copies.json").write_text(json.dumps({
                key: hashlib.sha256(b"fixture").hexdigest() for key in known
            }), encoding="utf-8")
            git_dir = subprocess.check_output(["git", "rev-parse", "--absolute-git-dir"], cwd=ROOT, text=True).strip()
            result = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                str(scripts / "create_handoff_package.ps1"), "-PortableDir", str(portable),
                "-PackageName", "fixture", "-AllowStale"],
                cwd=root, env={**os.environ, "GIT_DIR": git_dir}, capture_output=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            with zipfile.ZipFile(root / "releases/handoff/fixture.zip") as archive:
                entries = json.loads(archive.read("lmo_audio/release-manifest.json"))["portablePayloadFiles"]
                paths = {entry["path"].replace("\\", "/") for entry in entries}
                for entry in manifest["portablePayloadFiles"]:
                    path = entry["path"].replace("\\", "/")
                    if path.startswith(prefix):
                        expected = path != prefix + "torch_cpu.dll"
                        self.assertEqual(path in paths, expected)
                        self.assertEqual("lmo_audio/" + path in archive.namelist(), expected)
                        self.assertTrue((portable / path).is_file())

    def _make_portable(self, root: Path, ollama_installed: bool, embedded_ollama: bool = False) -> Path:
        portable = root / "lmo_audio"
        files = {
            "lmo_audio.exe": "app", "START_HERE.txt": "full package", "backend/main.py": "backend",
            "backend/config.json": "{}", "binaries/meeting-backend-x86_64-pc-windows-msvc.exe": "sidecar",
            **{marker: "diarization fixture" for marker in _portable_model_markers("diarization")},
            **BACKEND_USER_FILES,
        }
        for relative, content in files.items():
            path = portable / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        readme = portable / "runtime/ollama/README.txt"
        readme.parent.mkdir(parents=True)
        readme.write_bytes(_packaged_ollama_readme())
        entries = [_payload_entry(portable, relative) for relative in (
            "lmo_audio.exe", "START_HERE.txt", "backend\\main.py",
            "binaries\\meeting-backend-x86_64-pc-windows-msvc.exe", "runtime\\ollama\\README.txt",
        )]
        if ollama_installed:
            # Installing Ollama from the app replaces the guide.
            readme.unlink()
            (portable / "runtime/ollama/ollama.exe").write_text("downloaded runtime", encoding="utf-8")
        if embedded_ollama:
            # A build that ships Ollama has the runtime in its list and no guide.
            readme.unlink()
            (portable / "runtime/ollama/ollama.exe").write_text("embedded runtime", encoding="utf-8")
            entries = [entry for entry in entries if entry["path"] != "runtime\\ollama\\README.txt"]
            entries.append(_payload_entry(portable, "runtime\\ollama\\ollama.exe"))
        manifest = {"app": "lmo_audio", "commit": "abcdef1234567890", "dirty": False, "files": {},
                    "modelMarkers": [], "portablePayloadFiles": entries}
        (portable / "release-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        return portable

    def test_handoff_restores_ollama_guide_from_an_installation_that_installed_ollama(self):
        package_name = f"test_ollama_guide_{id(self)}"
        package_zip = ROOT / "releases" / "handoff" / f"{package_name}.zip"
        with tempfile.TemporaryDirectory() as temp_dir:
            portable = self._make_portable(Path(temp_dir), ollama_installed=True)
            before = {path: _sha256(path) for path in portable.rglob("*") if path.is_file()}
            try:
                completed = _run_handoff(portable, package_name)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                with zipfile.ZipFile(package_zip) as archive:
                    names = set(archive.namelist())
                    self.assertEqual(archive.read("lmo_audio/runtime/ollama/README.txt"), _packaged_ollama_readme())
                    self.assertNotIn("lmo_audio/runtime/ollama/ollama.exe", names)
                    for relative in BACKEND_USER_FILES:
                        self.assertNotIn(f"lmo_audio/{relative}", names)
                self.assertEqual(before, {path: _sha256(path) for path in portable.rglob("*") if path.is_file()})
                self.assertFalse((ROOT / "releases" / "handoff" / ".staging" / package_name).exists())
            finally:
                package_zip.unlink(missing_ok=True)

    def test_handoff_from_embedded_ollama_build_adds_the_guide(self):
        package_name = f"test_embedded_ollama_{id(self)}"
        package_zip = ROOT / "releases" / "handoff" / f"{package_name}.zip"
        with tempfile.TemporaryDirectory() as temp_dir:
            portable = self._make_portable(Path(temp_dir), ollama_installed=False, embedded_ollama=True)
            try:
                completed = _run_handoff(portable, package_name)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                with zipfile.ZipFile(package_zip) as archive:
                    names = set(archive.namelist())
                    guide = archive.read("lmo_audio/runtime/ollama/README.txt")
                    self.assertEqual(guide, _packaged_ollama_readme())
                    self.assertNotIn("lmo_audio/runtime/ollama/ollama.exe", names)
                    manifest = json.loads(archive.read("lmo_audio/release-manifest.json").decode("utf-8-sig"))
                    listed = {entry["path"]: entry for entry in manifest["portablePayloadFiles"]}
                    self.assertNotIn("runtime\\ollama\\ollama.exe", listed)
                    self.assertEqual(listed["runtime\\ollama\\README.txt"]["sha256"], hashlib.sha256(guide).hexdigest())
                    self.assertEqual(manifest["handoff"]["payloadList"], "build")
            finally:
                package_zip.unlink(missing_ok=True)

    def test_handoff_refuses_installation_that_differs_from_its_build(self):
        package_name = f"test_changed_code_{id(self)}"
        package_zip = ROOT / "releases" / "handoff" / f"{package_name}.zip"
        for case in ("changed", "missing", "no list"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as temp_dir:
                portable = self._make_portable(Path(temp_dir), ollama_installed=False)
                code = portable / "backend/main.py"
                if case == "changed":
                    code.write_text("edited after build", encoding="utf-8")
                    expected = "differs from its build manifest"
                elif case == "missing":
                    code.unlink()
                    expected = "missing a file its build manifest lists"
                else:
                    manifest_path = portable / "release-manifest.json"
                    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                    del manifest["portablePayloadFiles"]
                    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
                    expected = "has no package file list"
                try:
                    completed = _run_handoff(portable, package_name)
                    self.assertNotEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                    self.assertIn(expected, completed.stdout + completed.stderr)
                    self.assertFalse(package_zip.exists())
                    self.assertFalse((ROOT / "releases" / "handoff" / ".staging" / package_name).exists())
                finally:
                    package_zip.unlink(missing_ok=True)

    def test_existing_installation_check_accepts_whisper_added_after_handoff(self):
        verifier = (ROOT / "scripts/verify_portable.ps1").read_text(encoding="utf-8")
        add_result = re.search(r"function Add-Result[\s\S]+?(?=\r?\nfunction Get-PeSubsystem)", verifier).group(0)
        check = re.search(r"function Test-ReleaseManifest[\s\S]+?(?=\r?\nfunction Test-CleanPortableSurface)", verifier).group(0)
        hashing = _release_function("Get-FileHashValue")
        with tempfile.TemporaryDirectory() as temp_dir:
            portable = Path(temp_dir) / "lmo_audio"
            whisper = portable / "models/faster-whisper-large-v3/model.bin"
            other = portable / "models/other/model.bin"
            (portable / "backend").mkdir(parents=True)
            (portable / "backend/config.json").write_text("{}", encoding="utf-8")
            manifest = portable / "release-manifest.json"

            def verify(existing: bool, markers: list, failed: bool) -> str:
                manifest.write_text(json.dumps({"dirty": False, "files": {}, "modelMarkers": markers}), encoding="utf-8")
                result = _run_powershell(f'''
$ErrorActionPreference = "Stop"
$ExistingInstallation = ${str(existing).lower()}
$script:Results = @(); $script:Failed = $false
{hashing}
{add_result}
{check}
Test-ReleaseManifest '{portable}' '{manifest}' $false
$Results | ConvertTo-Json -Depth 5
if ($Failed -ne ${str(failed).lower()}) {{ throw 'Unexpected manifest verification result' }}
''')
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                return result.stdout

            handoff_marker = {"path": "models\\faster-whisper-large-v3\\model.bin", "exists": False,
                              "bytes": None, "excludedFromHandoff": True}
            verify(True, [handoff_marker], False)
            for path in (whisper, other):
                path.parent.mkdir(parents=True)
                path.write_text("model", encoding="utf-8")
            verify(True, [handoff_marker], False)
            # The fresh-archive check still expects the handoff layout.
            self.assertIn("existence mismatch", verify(False, [handoff_marker], True))
            # Only markers the handoff left out may appear later.
            plain_marker = {"path": "models\\other\\model.bin", "exists": False, "bytes": None}
            self.assertIn("existence mismatch", verify(True, [plain_marker], True))


if __name__ == "__main__":
    unittest.main()
