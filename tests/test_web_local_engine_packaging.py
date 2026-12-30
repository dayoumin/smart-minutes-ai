import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class WebLocalEnginePackagingTest(unittest.TestCase):
    def test_bundled_diarization_stages_only_verified_release_files(self) -> None:
        from scripts.bundle_web_diarization import stage_model

        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            source = root / "source"
            source.mkdir()
            model = source / "config.yaml"
            model.write_bytes(b"fixture")
            (source / "private.txt").write_bytes(b"excluded")
            release = {"files": {"config.yaml": hashlib.sha256(b"fixture").hexdigest()},
                       "repository": "example/model", "revision": "fixture", "attribution": "fixture"}
            destination = root / "bundle"
            stage_model(source, destination, release)
            self.assertEqual((destination / "config.yaml").read_bytes(), b"fixture")
            self.assertEqual({file.name for file in destination.iterdir()}, {"config.yaml", "MODEL-SOURCE.txt"})
            model.write_bytes(b"corrupt")
            with self.assertRaisesRegex(ValueError, "hash mismatch"):
                stage_model(source, root / "bad", release)
            self.assertFalse((root / "bad").exists())

    def test_pinned_diarization_covers_required_runtime_files(self) -> None:
        release = json.loads((ROOT / "scripts" / "diarization_model_release.json").read_text(encoding="utf-8"))
        layout = json.loads((ROOT / "scripts" / "portable_model_layout.json").read_text(encoding="utf-8"))
        diarization = next(model for model in layout["models"] if model["key"] == "diarization")
        self.assertEqual(release["folder"], diarization["portableDir"])
        self.assertLessEqual(set(diarization["requiredMarkers"]), set(release["files"]))

    def test_sidecar_packager_keeps_desktop_defaults_and_accepts_web_entrypoint(self) -> None:
        script = (ROOT / "scripts" / "package_backend_sidecar.ps1").read_text(encoding="utf-8")
        self.assertIn('[string]$EntryPoint = "desktop_server.py"', script)
        self.assertIn('[string]$ExecutableBaseName = "meeting-backend"', script)
        self.assertIn('$EntryPointPath', script)
        self.assertIn('--noconsole', script)
        self.assertIn('Get-PeSubsystem $OutputPath', script)
        # backend/brand.py reads the display name from the bundled copy (sys._MEIPASS/configs).
        self.assertIn('Join-Path $RepoRoot "configs\\brand.json"', script)
        self.assertIn('--add-data "${BrandConfigPath}:configs"', script)
        self.assertIn('"_internal\\configs\\brand.json"', script)
        self.assertIn('--collect-data "kernels"', script)
        self.assertIn('"_internals\\python_depends.json"', script)

        completed = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(ROOT / "scripts" / "package_backend_sidecar.ps1"),
                "-EntryPoint",
                "..\\outside.py",
                "-Python",
                "missing-python.exe",
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("EntryPoint must stay inside the backend directory", completed.stdout + completed.stderr)

        unsafe_destination = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(ROOT / "scripts" / "package_backend_sidecar.ps1"),
                "-DestinationDir",
                str(ROOT),
                "-Python",
                "missing-python.exe",
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        self.assertNotEqual(unsafe_destination.returncode, 0)
        self.assertIn("dedicated sidecar output directory", unsafe_destination.stdout + unsafe_destination.stderr)

        unsafe_target = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(ROOT / "scripts" / "package_backend_sidecar.ps1"),
                "-TargetTriple",
                "..\\escape",
                "-Python",
                "missing-python.exe",
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        self.assertNotEqual(unsafe_target.returncode, 0)
        self.assertIn("TargetTriple contains unsupported characters", unsafe_target.stdout + unsafe_target.stderr)

    def test_web_poc_builder_is_current_user_unsigned_and_excludes_user_data(self) -> None:
        script = (ROOT / "scripts" / "build_web_local_engine_poc.ps1").read_text(encoding="utf-8")
        self.assertIn('web_local_engine_server.py', script)
        self.assertIn('barorok-local-engine', script)
        self.assertIn('installScope = "current-user"', script)
        self.assertIn('bind = "127.0.0.1:17863"', script)
        self.assertIn('signed = $false', script)
        self.assertIn('distributionReady = $false', script)
        self.assertIn('engine-settings.json', script)
        self.assertIn('UTF8Encoding($false)', script)
        self.assertIn('ffmpeg.exe is required', script)
        self.assertIn('ReadToEndAsync()', script)
        for excluded in ('"models"', '"database"', '"results"', '"temp"', '"logs"'):
            self.assertIn(excluded, script)

        invalid_origin = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(ROOT / "scripts" / "build_web_local_engine_poc.ps1"),
                "-Origin",
                "http://invalid.example",
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        self.assertNotEqual(invalid_origin.returncode, 0)
        combined_output = invalid_origin.stdout + invalid_origin.stderr
        self.assertIn("Origin validation failed", combined_output)
        self.assertNotIn("ModuleNotFoundError", combined_output)

        ffmpeg_preflight = script.index('if (-not (Test-Path -LiteralPath $ResolvedFfmpegPath')
        ffmpeg_version_validated = script.index('$FfmpegVersionLine = $ffmpegVersionMatch.Value.Trim()')
        ffmpeg_probe_disposed = script.index('$ffmpegProbe.Dispose()')
        storage_derived = script.index('web_local_engine_storage_requirements.py')
        output_replacement = script.index('if (Test-Path -LiteralPath $ResolvedOutputDir)')
        self.assertLess(ffmpeg_preflight, output_replacement)
        self.assertLess(ffmpeg_version_validated, output_replacement)
        self.assertLess(ffmpeg_probe_disposed, output_replacement)
        self.assertLess(storage_derived, output_replacement)
        self.assertLess(script.index('& $PythonCommand $DiarizationBundler $DiarizationDir'), output_replacement)
        self.assertIn('Storage requirement derivation failed.', script)
        self.assertIn('storageRequirements = $StorageRequirements', script)

    def test_web_poc_builder_embeds_storage_requirements_as_exact_integers(self) -> None:
        script = (ROOT / "scripts" / "build_web_local_engine_poc.ps1").read_text(encoding="utf-8")
        start = script.index('$storageRequirementsJson = ')
        end = script.index('$DiarizationDir = ')
        snippet = script[start:end]
        harness = (
            '$ErrorActionPreference = "Stop"\n'
            f'$PythonCommand = "{sys.executable}"\n'
            f'$BackendDir = "{ROOT / "backend"}"\n'
            + snippet
            + '[ordered]@{ storageRequirements = $StorageRequirements } | ConvertTo-Json -Depth 8\n'
        )
        with tempfile.TemporaryDirectory() as temp_dir:
            harness_path = Path(temp_dir) / "storage-harness.ps1"
            harness_path.write_text(harness, encoding="utf-8-sig")
            completed = subprocess.run(
                ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness_path)],
                cwd=ROOT,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
            )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        storage = json.loads(completed.stdout)["storageRequirements"]
        self.assertEqual(storage["models"]["requiredBytes"], 11_185_989_538)
        self.assertEqual(storage["models"]["recommendedBytes"], 11_722_860_450)
        self.assertEqual(storage["analysisTemp"]["requiredBytes"], 1_764_941_824)
        self.assertEqual(storage["analysisTemp"]["recommendedBytes"], 2_916_941_824)
        self.assertEqual(storage["results"]["requiredBytes"], 268_435_456)
        self.assertEqual(storage["results"]["recommendedBytes"], 1_073_741_824)
        self.assertEqual(set(storage), {"models", "analysisTemp", "results"})

    def test_web_server_hard_codes_loopback_and_security_profile(self) -> None:
        server = (ROOT / "backend" / "web_local_engine_server.py").read_text(encoding="utf-8")
        runtime = (ROOT / "backend" / "web_local_engine_runtime.py").read_text(encoding="utf-8")
        self.assertIn('LOCAL_ENGINE_PORT = 17863', server)
        self.assertIn('host="127.0.0.1"', server)
        self.assertNotIn('host="0.0.0.0"', server)
        self.assertIn('"LMO_RUNTIME_PROFILE": "production"', runtime)
        self.assertIn('"LMO_API_AUTH_ENFORCEMENT": "enabled"', runtime)
        self.assertIn('if frozen:', server)
        self.assertIn('Packaged local-engine paths cannot be overridden', server)
        self.assertIn('mode.add_argument("--stop"', server)
        self.assertIn('"--installer-target-preflight-json"', server)

        verifier = (ROOT / "scripts" / "verify_web_local_engine_poc.py").read_text(encoding="utf-8")
        self.assertIn('"engine/ffmpeg.exe"', verifier)
        self.assertIn('Concurrent browser-connection starts exceeded the request limit', verifier)
        self.assertIn('The packaged --stop command', verifier)
        self.assertIn('The --stop command lost the engine-startup race', verifier)
        self.assertIn('An expired automatic browser-connection request was accepted', verifier)
        self.assertIn('The frozen --preflight-json command did not create a result', verifier)
        self.assertIn('The frozen preflight command overwrote an existing result', verifier)
        self.assertIn('The frozen installer target preflight did not create a result', verifier)
        self.assertIn('own/foreign fixed-port classification', verifier)
        self.assertIn('rename_directory_with_retry(artifact, relocated)', verifier)
        self.assertIn('rename_directory_with_retry(relocated, artifact)', verifier)

    def test_web_installer_builder_is_unsigned_current_user_and_compiler_gated(self) -> None:
        builder = (ROOT / "scripts" / "build_web_local_engine_installer_poc.ps1").read_text(
            encoding="utf-8"
        )
        helper_builder = (
            ROOT / "scripts" / "build_web_local_engine_installer_helper.ps1"
        ).read_text(encoding="utf-8")
        self.assertIn('Get-Command $Makensis', builder)
        replace_output = builder.index('Remove-Item -LiteralPath $resolvedExisting')
        for name in ('test_installer_stage_engine.py', 'test_installer_process_observer.py'):
            gate = builder.index('tests\\' + name)
            self.assertLess(builder.index('$env:LMO_MAKENSIS = $ResolvedMakensis'), gate)
            self.assertLess(gate, replace_output)
            self.assertRegex(builder[gate:replace_output], r'^[^\n]+\n    if \(\$LASTEXITCODE -ne 0\) \{\n        throw ')
        self.assertIn('"/INPUTCHARSET" "UTF8"', builder)
        self.assertIn('before the home-PC build gate', builder)
        self.assertIn('build_web_local_engine_installer_helper.ps1', builder)
        self.assertIn('installScope = "current-user"', builder)
        self.assertIn('stagingMode = "same-volume-stage-atomic-rename"', builder)
        self.assertIn('signed = $false', builder)
        self.assertIn('distributionReady = $false', builder)
        self.assertIn('--manifest-only', builder)
        self.assertIn('Join-Path $RepoRoot "configs\\brand.json"', builder)
        self.assertIn('"/DBRAND_NAME=$BrandName"', builder)
        self.assertNotIn('/DBRAND_NAME=바로록', builder)
        # The brand comes only from configs/brand.json; there is no parameter or default.
        self.assertNotIn('[string]$BrandName', builder)
        self.assertNotIn('0xBC14', builder)
        self.assertNotIn("-match '[\"$`\\r\\n]'", builder)
        self.assertEqual(builder.count('$BrandName -notmatch'), 1)
        self.assertLess(
            builder.index('ConvertFrom-Json).brandName'),
            builder.index('$BrandName -notmatch'),
        )
        self.assertTrue(builder.isascii())
        compiler_gate = builder.index('$MakensisCommand = Get-Command $Makensis')
        python_gate = builder.index('& $PythonCommand -c "import PyInstaller"')
        manifest_gate = builder.index('--manifest-only')
        output_replacement = builder.index('if (Test-Path -LiteralPath $ResolvedOutputDir)')
        self.assertLess(compiler_gate, output_replacement)
        self.assertLess(python_gate, output_replacement)
        self.assertLess(manifest_gate, output_replacement)
        self.assertLess(builder.index('brandName must be'), output_replacement)
        brand_name = json.loads((ROOT / "configs" / "brand.json").read_text(encoding="utf-8-sig"))["brandName"]
        pattern = builder.split("if ($BrandName -notmatch '", 1)[1].split("')", 1)[0]
        cases = {
            brand_name: True,
            "바로록": True,
            "Foo Bar": True,
            "A": True,
            "a" * 40: True,
            "a" * 41: False,
            "바로록\n": False,
            " lead": False,
            "trail ": False,
            'bad"name': False,
            "a$b": False,
            "a.b": False,
        }
        checked = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-Command",
                # The same read as the build script, so the real brand.json value is checked too.
                "$fromFile = [string](Get-Content -LiteralPath $env:BRAND_FILE -Raw -Encoding UTF8 | ConvertFrom-Json).brandName; "
                "[Console]::Out.WriteLine([string]($fromFile -match $env:BRAND_PATTERN)); "
                "$cases = $env:BRAND_CASES | ConvertFrom-Json; "
                "foreach ($case in $cases) { [Console]::Out.WriteLine([string]($case -match $env:BRAND_PATTERN)) }",
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            env={
                **os.environ,
                "BRAND_CASES": json.dumps(list(cases)),
                "BRAND_PATTERN": pattern,
                "BRAND_FILE": str(ROOT / "configs" / "brand.json"),
            },
        )
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertEqual(
            checked.stdout.split(),
            ["True", *(str(accepted) for accepted in cases.values())],
        )

        self.assertIn('--onefile', helper_builder)
        # Setup starts its helper about ten times, so that copy must not unpack itself.
        self.assertIn('Mode = "--onedir"; Dist = $SetupRoot', helper_builder)
        self.assertIn('Mode = "--onefile"; Dist = $DistRoot', helper_builder)
        self.assertIn('"/DHELPER_DIR=$HelperDir"', builder)
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")
        setup, program = installer.split('Section "Install"\n', 1)
        self.assertEqual(setup.count('File /r "${HELPER_DIR}\\*.*"'), 1)
        self.assertNotIn('"${HELPER_PATH}"', setup)
        self.assertIn('SetOutPath "$StageDir\\installer"\n  File /oname=barorok-installer-preflight.exe "${HELPER_PATH}"', program)
        self.assertNotIn('${HELPER_DIR}', program)
        self.assertIn('--noconsole', helper_builder)
        self.assertIn('web_local_engine_installer_preflight.py', helper_builder)

    def test_web_nsis_installer_preserves_data_and_uses_preflight_rollback(self) -> None:
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")
        self.assertIn('RequestExecutionLevel user', installer)
        self.assertIn('!ifndef BRAND_NAME\n  !error "BRAND_NAME is required"', installer)
        self.assertNotIn('SetShellVarContext', installer.split('Function ', 1)[0])
        for callback in ('.onInit', 'un.onInit'):
            initialization = installer.split(f'Function {callback}\n', 1)[1].split('FunctionEnd', 1)[0]
            self.assertIn('SetShellVarContext current', initialization)
        self.assertIn('InstallDir "$LOCALAPPDATA\\Programs\\Barorok\\LocalEngine"', installer)
        self.assertNotIn('MUI_PAGE_DIRECTORY', installer)
        self.assertIn('barorok-installer-preflight.exe', installer)
        self.assertIn('--request-generation $RequestGeneration', installer)
        self.assertIn('$PreflightExit == 10', installer)
        self.assertIn('$PreflightExit == 20', installer)
        self.assertIn('$PreflightExit == 30', installer)
        preflight_run = installer.split('Function RunInstallerPreflight\n', 1)[1].split('FunctionEnd', 1)[0]
        self.assertRegex(preflight_run, r'RunInstallerChild "preflight"[^\n]+ \$\{INSTALLER_HELPER_START_MS\} \$PreflightExit')
        self.assertLess(preflight_run.index('Delete "$PreflightDecision"'), preflight_run.index('RunInstallerChild'))
        self.assertIn('IfFileExists "$PreflightDecision" decision_ready', preflight_run)
        self.assertIn('$PreflightExit == "launch_failed"', installer)
        self.assertIn('설치 점검 도구를 실행하지 못했습니다', installer)
        self.assertLess(
            installer.index('$PreflightExit == "launch_failed"'),
            installer.index('설치 전 점검 결과를 확인하지 못했습니다'),
        )
        installer_lines = installer.splitlines()
        helper_calls = [
            index for index, line in enumerate(installer_lines)
            if line.lstrip().startswith('ExecWait')
            and ('barorok-installer-preflight.exe"' in line or '"$InstalledHelper"' in line)
            and '--result-json' not in line
        ]
        guarded_outputs = []
        for index in helper_calls:
            call = installer_lines[index]
            indent = call[: len(call) - len(call.lstrip())]
            output_var = call.rsplit(' ', 1)[1]
            self.assertEqual(installer_lines[index - 1], f'{indent}ClearErrors', call)
            self.assertEqual(installer_lines[index + 1], f'{indent}IfErrors 0 +2', call)
            self.assertEqual(installer_lines[index + 2], f'{indent}StrCpy {output_var} "launch_failed"', call)
            guarded_outputs.append((call.split("' ", 1)[0].split('" ', 1)[1].split(' ', 1)[0], output_var))
        self.assertEqual(
            guarded_outputs,
            [
                ('--probe-stopped-engine', '$1'),
                ('--cleanup-owned-tree', '$0'),
            ],
        )
        for stage, command in (
            ('engine.stop.probe', '--probe-stopped-engine'),
            ('program.cleanup', '--cleanup-owned-tree'),
            ('program.validate', '--validate-owned-tree'),
            ('stage.validate', '--validate-owned-tree'),
            ('recovery.uninstall', '--cleanup-uninstall-tombstone'),
        ):
            self.assertRegex(installer, rf'RunInstallerChild "{stage}"[^\n]+{command}')
        observer = (ROOT / "installer" / "process-observer.nsh").read_text(encoding="utf-8")
        self.assertRegex(observer, r'RunInstallerChild "\$ReadinessStage"[^\n]+--probe-running-engine')
        self.assertNotIn('StrCpy $CleanupExit 0', installer)
        self.assertNotIn('$CleanupExit <> 0', installer)
        self.assertIn('stop_local_engine_and_retry', installer)
        self.assertIn('${INSTALLER_MUTEX}', installer)
        self.assertIn('.LocalEngine-stage', installer)
        self.assertIn('.LocalEngine-rollback', installer)
        self.assertIn('${INSTALL_MARKER}', installer)
        self.assertIn('${TRANSACTION_MARKER}', installer)
        self.assertIn('--probe-running-engine --wait-for-ready --manifest', observer)
        self.assertIn('--probe-stopped-engine', installer)
        self.assertIn('--cleanup-owned-tree', installer)
        self.assertIn('--validate-owned-tree', installer)
        self.assertIn('--require-complete-tree --require-transaction-marker', installer)
        self.assertIn('WriteUninstaller "$StageDir\\Uninstall.exe"\n  IfErrors stage_failed', installer)
        self.assertIn('--cleanup-uninstall-tombstone', installer)
        self.assertIn('${UNINSTALL_MARKER}', installer)
        self.assertIn('StrCpy $CleanupManifest "$RollbackDir\\poc-manifest.json"', installer)
        self.assertIn('StrCpy $CleanupManifest "$INSTDIR\\poc-manifest.json"', installer)
        self.assertIn('IfErrors stage_failed', installer)
        self.assertIn('rollback_cleanup_warning:', installer)
        self.assertIn('Call RecoverInterruptedTransaction', installer)
        self.assertLess(
            installer.index('Call RecoverInterruptedTransaction'),
            installer.index('Call RunInstallerPreflight'),
        )
        self.assertIn('Goto recovery_failed', installer[installer.index('readiness_failed:'):])
        self.assertIn('Delete "$INSTDIR\\${TRANSACTION_MARKER}"\n  IfErrors finalize_failed', installer)
        # A failed rollback has already replaced files, so never claim otherwise.
        self.assertNotIn('설치 파일을 변경하지 않고', installer)
        for failure in ('RECOVERY_FAILED', 'INSTALL_ROLLBACK_FAILED', 'ENGINE_STOP_DEFERRED'):
            report = installer.split(f'InstallerDiagnosticError "{failure}"', 1)[1].split('MessageBox ', 2)[:2]
            self.assertIn('Call DescribeProgramState', report[0])
            self.assertIn('$ProgramStateHint', report[1].split('\n', 1)[0])
        self.assertIn('Rename "$INSTDIR" "$RollbackDir"', installer)
        # A helper that was only partly extracted stops setup before any recovery.
        extracted = installer.split('File /r "${HELPER_DIR}', 1)[1].split('!insertmacro InstallerStartup "extract.end"', 1)[0]
        self.assertLess(extracted.index("${If} ${Errors}"), extracted.index('"SETUP_EXTRACT_FAILED"'))
        self.assertLess(extracted.index('"SETUP_EXTRACT_FAILED"'), extracted.index("!insertmacro InstallerDiagnosticAbort"))
        self.assertNotIn("RecoverInterruptedTransaction", extracted)
        stop_failure = installer.split("Function WaitForEngineStopped\n", 1)[1].split("FunctionEnd", 1)[0]
        self.assertLess(stop_failure.index("Call DescribeProgramState"), stop_failure.index("$ProgramStateHint"))
        # Every path that brings the previous version back retries a brief lock.
        self.assertEqual(installer.count('!insertmacro MoveProgramFolder "$RollbackDir" "$INSTDIR"'), 5)
        self.assertNotIn('Rename "$RollbackDir" "$INSTDIR"', installer)
        first_stage_validation = installer.index(
            'Call ValidateCompleteStage',
            installer.index('WriteUninstaller'),
        )
        current_rename = installer.index('Rename "$INSTDIR" "$RollbackDir"')
        second_stage_validation = installer.index(
            'Call ValidateCompleteStage',
            first_stage_validation + 1,
        )
        stage_rename = installer.index('Rename "$StageDir" "$INSTDIR"')
        self.assertLess(first_stage_validation, current_rename)
        self.assertLess(current_rename, second_stage_validation)
        self.assertLess(second_stage_validation, stage_rename)
        self.assertLess(
            installer.index('SetOutPath "$PLUGINSDIR"', installer.index('WriteUninstaller')),
            installer.index('Rename "$StageDir" "$INSTDIR"'),
        )
        self.assertIn('WriteRegStr HKCU', installer)
        self.assertIn('음성 분석 시작.lnk', installer)
        self.assertIn('${BRAND_NAME} 연결.lnk', installer)
        self.assertIn('음성 분석 종료.lnk', installer)
        self.assertIn('사용자 데이터는 보존했습니다', installer)
        self.assertNotIn('RMDir /r "$INSTDIR"', installer)
        self.assertNotIn('RMDir /r "$RollbackDir"', installer)
        self.assertNotIn('RMDir /r "$StageDir"', installer)
        self.assertNotIn('RMDir /r "$LOCALAPPDATA\\Barorok\\LocalEngine"', installer)

    def test_installer_defers_upgrade_and_rollback_without_safe_shutdown(self) -> None:
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")
        stop = installer.split('Function StopInstalledEngine\n', 1)[1].split('FunctionEnd', 1)[0]
        self.assertIn("'--stop-if-idle'", stop)
        self.assertNotIn("'--stop'", stop)
        self.assertLess(stop.index('--probe-stopped-engine'), stop.index('--stop-if-idle'))
        self.assertRegex(stop, r'\$0 == 0\n    StrCpy \$PreviousStopped 1\n    Call WaitForEngineStopped')
        self.assertIn('!define ENGINE_STOP_CHILD_TIMEOUT_MS 120000', installer)
        check, recheck = (next(line for line in stop.splitlines() if f'"{stage}"' in line)
                          for stage in ('engine.stop.check', 'engine.stop.recheck'))
        self.assertIn("'--probe-stopped-engine' ${ENGINE_STOP_CHILD_TIMEOUT_MS} $0", check)
        self.assertIn("'--probe-stopped-engine --wait-for-stop' ${ENGINE_STOP_CHILD_TIMEOUT_MS} $0", recheck)
        self.assertLess(stop.index(check), stop.index("'--stop-if-idle'"))
        after_recheck = stop.split(recheck, 1)[1].split('defer_stop:', 1)[0]
        self.assertRegex(after_recheck, r'\$0 == 0\n(?:    ;[^\n]+\n)*    Return\n  \$\{EndIf\}')
        self.assertNotIn('StrCpy $PreviousStopped', after_recheck)
        wait = installer.split('Function WaitForEngineStopped\n', 1)[1].split('FunctionEnd', 1)[0]
        self.assertEqual(wait.count('RunInstallerChild'), 1)
        self.assertIn("'--probe-stopped-engine --wait-for-stop' ${ENGINE_STOP_CHILD_TIMEOUT_MS}", wait)
        self.assertIn('ENGINE_STOP_TIMEOUT', wait)

        swap = installer.split('create_stage:\n', 1)[1].split('Rename "$INSTDIR" "$RollbackDir"', 1)[0]
        self.assertLess(swap.index('Call ValidateCompleteStage'), swap.index('Call StopInstalledEngine'))
        self.assertIn('Call AbortDeferredEngineStop', swap)
        rollback = installer.split('\nengine_rollback:\n', 1)[1].split('Call CleanupOwnedTree', 1)[0]
        self.assertIn('Call StopInstalledEngine', rollback)
        self.assertIn('Call AbortDeferredEngineStop', rollback)

    def test_unattended_setup_never_waits_on_a_message(self) -> None:
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")
        boxes = [line.strip() for line in installer.splitlines() if line.strip().startswith("MessageBox ")]
        questions = [box for box in boxes if not box.startswith("MessageBox MB_OK|")]
        for box in boxes:
            if box not in questions:
                self.assertTrue(box.endswith(" /SD IDOK"), box)
        # The only questions are skipped by a silent installation.
        self.assertEqual(len(questions), 3)
        first = installer.index(questions[0])
        self.assertIn("    IfSilent preflight_ready\n", installer[installer.rindex("$PreflightExit == 10", 0, first):first])

    def test_every_installer_helper_call_allows_for_a_slow_helper_start(self) -> None:
        # The same 5 s limit was fixed for one caller at a time and came back
        # in the next one, so check all helper calls together.
        sources = {path.name: path.read_text(encoding="utf-8") for path in (ROOT / "installer").glob("*.ns?")}
        joined = "\n".join(sources.values())
        limits = {name: int(value) for name, value in re.findall(r"!define (\w+_MS) (\d+)", joined)}
        helper_start = limits["INSTALLER_HELPER_START_MS"]
        self.assertEqual(helper_start, 120000)
        calls = [line.strip() for line in joined.splitlines()
                 if "!insertmacro RunInstallerChild " in line and "barorok-installer-preflight.exe" in line]
        found = {}
        for call in calls:
            stage, limit = re.search(r'RunInstallerChild "([^"]+)".*\' (\S+) \$\w+$', call).groups()
            found[stage] = limit
            if stage != "$ReadinessStage":
                name = re.fullmatch(r"\$\{(\w+)\}", limit)
                self.assertGreaterEqual(limits[name.group(1)] if name else int(limit), helper_start, call)
        self.assertEqual(set(found), {
            "preflight", "engine.stop.check", "engine.stop.recheck", "engine.stop.probe",
            "program.cleanup", "program.validate", "stage.validate", "recovery.uninstall", "$ReadinessStage",
        })
        for stage in ("program.cleanup", "program.validate", "stage.validate", "recovery.uninstall"):
            self.assertGreaterEqual(int(found[stage]), helper_start + 60000, stage)
        # The release check must outwait the installer's own limits.
        ci = (ROOT / "scripts/verify_web_local_engine_installer_ci.ps1").read_text(encoding="utf-8-sig")
        probes = re.findall(r"'--probe-(running|stopped)-engine'.*?\) (\S+) '", ci)
        self.assertEqual(probes, [("running", "120000"), ("stopped", "120000"), ("stopped", "$remaining")])
        # Shutdown shares one deadline across retries, including the first helper start.
        shutdown = ci.split("function Stop-InstalledTestEngine {", 1)[1].split("\n}", 1)[0]
        self.assertIn("$remaining = 120000 - [int]$timer.ElapsedMilliseconds", shutdown)
        self.assertIn("if ($remaining -le 0) { throw", shutdown)
        self.assertIn("@('--probe-stopped-engine') $remaining", shutdown)
        self.assertIn("-ExpectedExitCodes @(0, 3)", shutdown)
        self.assertIn("} while ($probeExit -eq 3)", shutdown)
        self.assertEqual(re.findall(r"\$first\.WaitForExit\((\d+)\) -or|@\('/S'\) (\d+) \$Operation -ExpectedExitCodes \$expectedExits", ci),
                         [("900000", ""), ("", "900000")])
        # Readiness: one helper start plus the wait that the helper performs itself.
        self.assertEqual(found["$ReadinessStage"], "$ReadinessBudget")
        helper = (ROOT / "backend/web_local_engine_installer_preflight.py").read_text(encoding="utf-8")
        wait_seconds = int(re.search(r"^ENGINE_READY_WAIT_SECONDS = (\d+)$", helper, re.M).group(1))
        self.assertEqual(wait_seconds, 90)
        self.assertEqual(limits["ENGINE_READY_TIMEOUT_MS"], helper_start + wait_seconds * 1000)
        wait = sources["process-observer.nsh"].split("Function WaitForInstallerEngine\n", 1)[1].split("FunctionEnd", 1)[0]
        self.assertEqual(re.findall(r"IntOp \$ReadinessBudget (\S+) - \$ReadinessBudget", wait), ["${ENGINE_READY_TIMEOUT_MS}"] * 2)
        self.assertNotRegex(wait, r"StrCpy \$ReadinessBudget \d")

    def test_installer_registers_owned_on_demand_web_protocol(self) -> None:
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")
        register = installer.split('Function RegisterWebProtocol\n', 1)[1].split('FunctionEnd', 1)[0]
        unregister = installer.split('Function un.RemoveWebProtocol\n', 1)[1].split('FunctionEnd', 1)[0]
        install_shortcuts = installer.split('\nshortcuts:\n', 1)[1].split('\nfinalize_failed:\n', 1)[0]
        uninstall = installer.split('Section "Uninstall"', 1)[1]
        self.assertIn('!define WEB_PROTOCOL_SCHEME "lmo-meeting"', installer)
        self.assertIn('!define WEB_PROTOCOL_KEY "Software\\Classes\\${WEB_PROTOCOL_SCHEME}"', installer)
        command = '"$EngineExe" --web-start "%1"'
        self.assertIn(command, register)
        self.assertIn(command, unregister)
        self.assertIn('LMOInstallerOwner', register)
        self.assertIn('LMOInstallerOwner', unregister)
        self.assertIn('${If} $0 == "${WEB_PROTOCOL_OWNER}"', unregister)
        self.assertIn('${AndIf} $1 != ""\n      Return', unregister)
        self.assertIn('EnumRegValue $0 HKCR', register)
        self.assertIn('EnumRegKey $0 HKCR', register)
        self.assertNotIn('WriteRegStr HKLM', register)
        self.assertNotIn('DeleteRegKey HKCU "${WEB_PROTOCOL_KEY}"', unregister)
        self.assertLess(install_shortcuts.index('WriteRegDWORD HKCU "${PRODUCT_KEY}" "NoRepair"'), install_shortcuts.index('Call RegisterWebProtocol'))
        self.assertLess(uninstall.index('RMDir "$INSTDIR"'), uninstall.index('Call un.RemoveWebProtocol'))
        verifier = (ROOT / "scripts" / "verify_web_local_engine_installer_ci.ps1").read_text(encoding="utf-8")
        self.assertIn("Start-Process -FilePath 'lmo-meeting://start'", verifier)
        self.assertIn("Invoke-TestUninstall 'Uninstall with partial owned web protocol'", verifier)
        self.assertIn("Invoke-TestUninstall 'Uninstall with changed foreign web protocol command' -PreserveProtocol", verifier)

    def test_installer_rollback_hint_uses_existing_shortcut_names(self) -> None:
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")
        restore = installer.split('Function StartRestoredInstallerEngine\n', 1)[1].split('FunctionEnd', 1)[0]
        self.assertNotIn('${BRAND_NAME}', restore)
        self.assertIn('${If} ${FileExists} "$SMPROGRAMS\\${START_MENU_DIR}\\음성 분석 시작.lnk"', restore)
        self.assertIn('Windows 시작 메뉴에서 ‘음성 분석 시작’을 실행해 주세요.', restore)
        self.assertIn('${ElseIf} ${FileExists} "$SMPROGRAMS\\${LEGACY_START_MENU_DIR}\\로컬 엔진 시작.lnk"', restore)
        self.assertIn('Windows 시작 메뉴에서 ‘로컬 엔진 시작’을 실행해 주세요.', restore)
        self.assertIn('Windows 시작 메뉴에서 기존 연결 프로그램을 실행해 주세요.', restore)

    def test_settings_removal_guide_matches_installer_names_and_data_folder(self) -> None:
        guide = (ROOT / "desktop-app" / "src" / "localEngineRemoval.ts").read_text(encoding="utf-8")
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")

        def shown(name: str) -> str:
            match = re.search(rf"export const {name} = (?:String[.]raw)?['`]([^'`]+)['`];", guide)
            self.assertIsNotNone(match, name)
            return match.group(1)

        def defined(name: str) -> str:
            match = re.search(rf'^!define {name} "([^"]+)"$', installer, re.MULTILINE)
            self.assertIsNotNone(match, name)
            return match.group(1)

        self.assertEqual(shown("LOCAL_ENGINE_APP_NAME"), defined("PRODUCT_NAME"))
        folder = shown("LOCAL_ENGINE_DATA_FOLDER")
        for script in ("build_web_local_engine_poc.ps1", "build_web_local_engine_installer_poc.ps1"):
            source = (ROOT / "scripts" / script).read_text(encoding="utf-8-sig")
            self.assertIn(f'userDataRoot = "{folder}"', source)
        runtime = (ROOT / "backend" / "web_local_engine_runtime.py").read_text(encoding="utf-8")
        _, product, engine = folder.split("\\")
        self.assertIn(f'PRODUCT_DIR_NAME = "{product}"', runtime)
        self.assertIn(f'ENGINE_DIR_NAME = "{engine}"', runtime)
        self.assertIn(f'models_dir=resolved_data_root / "{shown("LOCAL_ENGINE_MODELS_FOLDER")}"', runtime)

    def test_web_nsis_installer_uses_unbranded_name_and_keeps_upgrade_identity(self) -> None:
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")
        self.assertIn('!define PRODUCT_NAME "음성 분석"', installer)
        self.assertIn('!define START_MENU_DIR "음성 분석"', installer)
        self.assertIn('!ifndef BRAND_NAME\n  !error "BRAND_NAME is required"\n!endif', installer)
        self.assertIn('!define LEGACY_START_MENU_DIR "바로록 로컬 엔진"', installer)
        # Upgrade identity stays unchanged so earlier installs are found and replaced.
        self.assertIn(
            '!define PRODUCT_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\BarorokLocalEngine"',
            installer,
        )
        self.assertIn('InstallDir "$LOCALAPPDATA\\Programs\\Barorok\\LocalEngine"', installer)
        self.assertIn('StrCpy $EngineExe "$INSTDIR\\engine\\${ENGINE_EXE_NAME}"', installer)
        self.assertIn('!define INSTALLER_MUTEX "Local\\BarorokLocalEngineInstaller"', installer)

        # The brand is never hard-coded; only historical file names of old releases keep it.
        brand_lines = [line.strip() for line in installer.splitlines() if '바로록' in line]
        self.assertEqual(
            brand_lines,
            [
                '!define LEGACY_START_MENU_DIR "바로록 로컬 엔진"',
                'Delete "$SMPROGRAMS\\${LEGACY_START_MENU_DIR}\\바로록 연결.lnk"',
            ],
        )
        self.assertIn('WriteRegStr HKCU "${PRODUCT_KEY}" "Publisher" "${BRAND_NAME}"', installer)
        self.assertNotIn('"Publisher" "Barorok"', installer)

        message_lines = [line for line in installer.splitlines() if 'MessageBox' in line]
        self.assertEqual([line for line in message_lines if '엔진' in line], [])
        self.assertTrue(any(
            '음성 분석 프로그램의 연결(포트 17863)을 쓰고 있습니다. ${BRAND_NAME} 데스크톱 앱 등' in line
            for line in message_lines
        ))
        self.assertTrue(any('컴퓨터를 다시 시작한 뒤 설치 파일을 다시 실행해 주세요' in line for line in message_lines))
        self.assertEqual([line for line in message_lines if '선언되지 않은' in line], [])
        self.assertTrue(any('진행 중인 분석이나 모델 받기를 마친 뒤' in line for line in message_lines))
        self.assertTrue(any('이전 버전 백업 파일을 정리하지 못했습니다' in line for line in message_lines))
        self.assertTrue(any('이 설치 프로그램이 만들지 않은 파일' in line for line in message_lines))
        old_name_lines = [line.strip() for line in installer.splitlines() if '로컬 엔진' in line]
        self.assertEqual(
            old_name_lines,
            [
                '!define LEGACY_START_MENU_DIR "바로록 로컬 엔진"',
                'Delete "$SMPROGRAMS\\${LEGACY_START_MENU_DIR}\\로컬 엔진 시작.lnk"',
                'Delete "$SMPROGRAMS\\${LEGACY_START_MENU_DIR}\\로컬 엔진 종료.lnk"',
                '${ElseIf} ${FileExists} "$SMPROGRAMS\\${LEGACY_START_MENU_DIR}\\로컬 엔진 시작.lnk"',
                'StrCpy $PreviousEngineHint "$\\r$\\n이전 엔진이 다시 연결되지 않으면 Windows 시작 메뉴에서 ‘로컬 엔진 시작’을 실행해 주세요."',
            ],
        )

        legacy_macro = installer.split('!macro RemoveLegacyStartMenuEntries\n', 1)[1].split('!macroend', 1)[0]
        self.assertIn('Delete "$SMPROGRAMS\\${LEGACY_START_MENU_DIR}\\제거.lnk"', legacy_macro)
        self.assertIn('RMDir "$SMPROGRAMS\\${LEGACY_START_MENU_DIR}"', legacy_macro)
        self.assertNotIn('RMDir /r', legacy_macro)

        install_shortcuts = installer.split('\nshortcuts:\n', 1)[1].split('Goto install_done', 1)[0]
        self.assertLess(install_shortcuts.index('SetOutPath "$INSTDIR"'), install_shortcuts.index('CreateShortcut "'))
        self.assertIn('CreateShortcut "$SMPROGRAMS\\${START_MENU_DIR}\\${BRAND_NAME} 연결.lnk" "$EngineExe" "--pair"', install_shortcuts)
        # The old folder goes only after every new shortcut exists.
        new_uninstall_shortcut = (
            'CreateShortcut "$SMPROGRAMS\\${START_MENU_DIR}\\음성 분석 제거.lnk" "$INSTDIR\\Uninstall.exe"'
        )
        self.assertLess(
            install_shortcuts.index('CreateDirectory "$SMPROGRAMS\\${START_MENU_DIR}"'),
            install_shortcuts.index(new_uninstall_shortcut),
        )
        self.assertLess(
            install_shortcuts.index(new_uninstall_shortcut),
            install_shortcuts.index('!insertmacro RemoveLegacyStartMenuEntries'),
        )
        # Every fixed shortcut name in the shared folder carries the product name.
        current_folder_names = [
            line.split('${START_MENU_DIR}\\', 1)[1].split('"', 1)[0]
            for line in installer.splitlines()
            if '${START_MENU_DIR}\\' in line and '.lnk' in line and '$2' not in line
        ]
        self.assertEqual(
            sorted(set(current_folder_names)),
            sorted({'음성 분석 시작.lnk', '${BRAND_NAME} 연결.lnk', '음성 분석 종료.lnk', '음성 분석 제거.lnk'}),
        )
        # The recorded connect shortcut (maybe from an earlier brand) is removed before
        # the current one is made, and the new name is recorded for the next run.
        recorded_macro = installer.split('!macro RemoveRecordedConnectShortcut\n', 1)[1].split('!macroend', 1)[0]
        self.assertIn('ReadRegStr $2 HKCU "${PRODUCT_KEY}" "ConnectShortcut"', recorded_macro)
        self.assertIn('StrCpy $3 $2 "" -7\n  ${If} $3 == " 연결.lnk"', recorded_macro)
        self.assertIn('Delete "$SMPROGRAMS\\${START_MENU_DIR}\\$2"', recorded_macro)
        self.assertNotIn('* 연결.lnk', installer)
        self.assertLess(
            install_shortcuts.index('!insertmacro RemoveRecordedConnectShortcut'),
            install_shortcuts.index('CreateShortcut "$SMPROGRAMS\\${START_MENU_DIR}\\${BRAND_NAME} 연결.lnk"'),
        )
        self.assertIn(
            'WriteRegStr HKCU "${PRODUCT_KEY}" "ConnectShortcut" "${BRAND_NAME} 연결.lnk"',
            install_shortcuts,
        )
        self.assertIn(
            'CreateShortcut "$SMPROGRAMS\\${START_MENU_DIR}\\음성 분석 시작.lnk" "$EngineExe"',
            install_shortcuts,
        )
        self.assertIn(
            'CreateShortcut "$SMPROGRAMS\\${START_MENU_DIR}\\음성 분석 종료.lnk" "$EngineExe" "--stop"',
            install_shortcuts,
        )
        self.assertIn('WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayName" "${PRODUCT_NAME}"', install_shortcuts)
        uninstall = installer.split('Section "Uninstall"\n', 1)[1].split('SectionEnd', 1)[0]
        self.assertIn('Delete "$SMPROGRAMS\\${START_MENU_DIR}\\음성 분석 시작.lnk"', uninstall)
        self.assertLess(
            uninstall.index('!insertmacro RemoveRecordedConnectShortcut'),
            uninstall.index('DeleteRegKey HKCU "${PRODUCT_KEY}"'),
        )
        self.assertIn('Delete "$SMPROGRAMS\\${START_MENU_DIR}\\${BRAND_NAME} 연결.lnk"', uninstall)
        self.assertIn('Delete "$SMPROGRAMS\\${START_MENU_DIR}\\음성 분석 종료.lnk"', uninstall)
        self.assertIn('Delete "$SMPROGRAMS\\${START_MENU_DIR}\\음성 분석 제거.lnk"', uninstall)
        self.assertIn('!insertmacro RemoveLegacyStartMenuEntries', uninstall)
        self.assertNotIn('${START_MENU_DIR}\\로컬 엔진', installer)

    def test_web_nsis_low_space_question_names_space_to_free(self) -> None:
        installer = (ROOT / "installer" / "web-local-engine.nsi").read_text(encoding="utf-8")
        self.assertNotIn('권장값', installer)
        preflight_run = installer.split('Function RunInstallerPreflight\n', 1)[1].split('FunctionEnd', 1)[0]
        self.assertIn(
            'ReadINIStr $PreflightFreeSpaceGb "$PreflightDecision" "preflight" "free_space_gb"',
            preflight_run,
        )
        self.assertIn(
            'ReadINIStr $PreflightFreeSpaceDrive "$PreflightDecision" "preflight" "free_space_drive"',
            preflight_run,
        )
        self.assertLess(preflight_run.index('StrCpy $PreflightFreeSpaceGb ""'), preflight_run.index('IfFileExists "$PreflightDecision"'))
        confirm_branch = installer.split('${ElseIf} $PreflightExit == 10\n', 1)[1].split(
            '${ElseIf} $PreflightExit == 20', 1
        )[0]
        self.assertLess(
            confirm_branch.index('IfSilent preflight_ready'),
            confirm_branch.index('${If} $PreflightAction == "free_space_and_retry"'),
        )
        self.assertIn(
            '$PreflightFreeSpaceDrive 드라이브에서 약 $PreflightFreeSpaceGb GB를 비워 주세요.',
            confirm_branch,
        )
        self.assertEqual(
            confirm_branch.count('음성 분석에 필요한 모델과 회의 작업 파일을 저장할 공간이 부족합니다'),
            2,
        )
        self.assertEqual(confirm_branch.count('‘아니요’를 누르면 설치를 멈춥니다.'), 2)
        self.assertIn('설치 전 점검 중 일부를 마치지 못했습니다. 설치는 계속할 수 있고', confirm_branch)
        self.assertNotIn('저장 공간 확인이나 임시 파일 정리', installer)
        blocked_branch = installer.split('${ElseIf} $PreflightExit == 20\n', 1)[1].split(
            '${ElseIf} $PreflightExit == 30', 1
        )[0]
        self.assertIn(
            '$PreflightFreeSpaceDrive 드라이브에서 약 $PreflightFreeSpaceGb GB를 비운 뒤 설치 파일을 다시 실행해 주세요.',
            blocked_branch,
        )
        self.assertIn('공간을 확보한 뒤 설치 파일을 다시 실행해 주세요.', blocked_branch)
        self.assertEqual(confirm_branch.count('IDYES preflight_ready'), 3)
        self.assertRegex(confirm_branch, r'SetErrorLevel 10\n(?:    !insertmacro InstallerStartup[^\n]*\n)?    !insertmacro InstallerDiagnosticAbort')


if __name__ == "__main__":
    unittest.main()
