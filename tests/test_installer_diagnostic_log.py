"""Execute only isolated NSIS logger fixtures, never the real installer."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
COMPILER = Path(os.environ.get("LMO_MAKENSIS", str(
    Path(os.environ.get("LOCALAPPDATA", "")) / "tauri/NSIS/makensis.exe"
)))


ENGINE_REPORT_LINES = (
    "[엔진 보고서 시작] stage=fixture engine=C:\\엔진\\barorok-local-engine-x.exe",
    "[엔진 창] pid=7 class=#32770 title=Fatal error detected",
    "  | 내용: Failed to load Python DLL python312.dll",
    "",
    "[엔진 보고서 끝]",
)


@unittest.skipUnless(os.name == "nt" and COMPILER.is_file(), "Windows NSIS compiler required")
class InstallerDiagnosticLogTest(unittest.TestCase):
    def _compile(self, folder, *, enabled=True, blocked=False, init_abort=False):
        log_dir = folder / "다운로드 진단"
        if blocked:
            log_dir.write_bytes(b"user sentinel")
        source = folder / "logger.nsi"
        binary = folder / "logger.exe"
        engine_report = folder / "engine-report-fixture.txt"
        engine_report.write_bytes("\r\n".join(ENGINE_REPORT_LINES).encode("utf-16-le") + b"\r\n\x00")
        defines = (f'!define INSTALLER_DIAGNOSTICS\n'
                   f'!define INSTALLER_DIAGNOSTIC_TEST_DIR "{log_dir}"\n'
                   f'!define ENGINE_REPORT_FIXTURE "{engine_report}"\n') if enabled else ""
        initialization = ""
        if init_abort:
            # Reuse a real early-failure branch. Only its visible MessageBox is omitted;
            # no actual installer .onInit, program files, registry, or helper is executed.
            installer = (ROOT / "installer/web-local-engine.nsi").read_text(encoding="utf-8")
            branch = installer.split("running_engine_missing:\n", 1)[1].split("preflight_ready:", 1)[0]
            branch = "\n".join(line for line in branch.splitlines() if not line.strip().startswith("MessageBox "))
            defines += f'!define INSTALLER_STARTUP_TRACE\n!include "{ROOT / "installer/startup-log.nsh"}"\n'
            initialization = ("Function .onInit\n  Call InitInstallerStartup\n  Call InitInstallerDiagnostic\n"
                              + branch + "\nFunctionEnd\n")
        source.write_text('''Unicode True
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "Isolated installer logger regression"
OutFile "''' + str(binary) + '''"
!include "LogicLib.nsh"
!define ENGINE_VERSION "diagnostic-fixture"
''' + defines + f'!include "{ROOT / "installer/diagnostic-log.nsh"}"\n' + initialization + '''
Section
  StrCpy $0 "register-zero"
  StrCpy $1 "register-one"
  StrCpy $R0 "register-r-zero"
!ifdef INSTALLER_DIAGNOSTICS
  Call InitInstallerDiagnostic
!endif
  StrCmp $0 "register-zero" 0 failed
  StrCmp $1 "register-one" 0 failed
  StrCmp $R0 "register-r-zero" 0 failed
  Push "caller-stack-sentinel"
  SetErrors
  !insertmacro InstallerDiagnostic "before child launch exit=$0"
  IfErrors +2
  Goto failed
  SetErrors
  !insertmacro InstallerDiagnosticError "PYTHON_START_FAILED" "첫 시작 실패 exit=1"
  IfErrors +2
  Goto failed
  ClearErrors
  !insertmacro InstallerDiagnosticError "CLEANUP_STOP_FAILED" "후속 정리 실패 exit=2"
  IfErrors failed
  SetErrors
  !insertmacro InstallerDiagnosticFile "$EXEPATH"
  IfErrors +2
  Goto failed
  ClearErrors
  !insertmacro InstallerDiagnosticFile "$EXEDIR\\missing-python-library.zip"
  IfErrors failed
  !insertmacro InstallerDiagnostic "after two independent errors"
  IfErrors failed
  InitPluginsDir
  SetErrors
  !insertmacro InstallerDiagnosticEngineReport "fixture.stage" "$EXEPATH"
  IfErrors +2
  Goto failed
  ClearErrors
!ifdef INSTALLER_DIAGNOSTICS
  Push "${ENGINE_REPORT_FIXTURE}"
  Call AppendInstallerEngineReportFile
  IfErrors failed
  ; No report program in this fixture: stop falls back to the plain command, which
  ; also cannot run, so the caller must see launch_failed (a failed stop).
  SetErrors
  !insertmacro InstallerEngineStop "fixture.stop" "$EXEDIR\\missing-engine.exe" $3
  IfErrors +2
  Goto failed
  StrCmp $3 "launch_failed" 0 failed
  ClearErrors
  !insertmacro InstallerEngineStart "$EXEDIR\\missing-engine.exe"
  ; A report program that runs but writes nothing (blocked onefile extraction,
  ; crash) must not decide the stop result: the plain command runs instead.
  CopyFiles /SILENT "$SYSDIR\\whoami.exe" "$PLUGINSDIR\\barorok-installer-diagnostic-report.exe"
  StrCpy $3 "unchanged"
  SetErrors
  !insertmacro InstallerEngineStop "fixture.unfinished" "$EXEDIR\\missing-engine.exe" $3
  IfErrors +2
  Goto failed
  StrCmp $3 "launch_failed" 0 failed
  ClearErrors
  !insertmacro InstallerEngineStart "$EXEDIR\\missing-engine.exe"
!endif
  IfErrors failed
  StrCmp $0 "register-zero" 0 failed
  StrCmp $1 "register-one" 0 failed
  StrCmp $R0 "register-r-zero" 0 failed
  Pop $2
  StrCmp $2 "caller-stack-sentinel" 0 failed
  SetErrorLevel 0
  Goto done
failed:
  SetErrorLevel 91
done:
SectionEnd
''', encoding="utf-8")
        compile_result = subprocess.run(
            [str(COMPILER), "/V2", "/INPUTCHARSET", "UTF8", str(source)],
            cwd=ROOT, capture_output=True, encoding="utf-8", errors="replace", timeout=30,
        )
        self.assertEqual(compile_result.returncode, 0, compile_result.stdout + compile_result.stderr)
        return binary, log_dir

    def _run(self, binary, expected_code=0, environment=None):
        result = subprocess.run([str(binary)], cwd=binary.parent, env=environment, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, expected_code, result.stderr)

    def test_preparation_updates_and_closes_before_errors_or_stays_silent(self):
        with tempfile.TemporaryDirectory(prefix="nsis-banner-", dir=ROOT / ".tmp") as value:
            folder = Path(value)
            source = folder / "banner.nsi"
            binary = folder / "banner.exe"
            source.write_text(f'''Unicode true
RequestExecutionLevel user
Name "Preparation fixture"
OutFile "{binary}"
!include "MUI2.nsh"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Korean"
!define INSTALLER_PREPARATION
!include "{ROOT / "installer/preparation.nsh"}"
!include "{ROOT / "installer/diagnostic-log.nsh"}"
Function .onInit
  Call ShowPreparation
  !insertmacro PreparationStatus "기존 설치 확인 중…"
  IfSilent silent
  IsWindow $PreparationWindow 0 failed
  System::Call 'user32::GetWindowTextW(p $PreparationLabel, w .r0, i 100)'
  StrCmp $0 "기존 설치 확인 중…" 0 failed
  StrCpy $1 $PreparationWindow
  !insertmacro InstallerDiagnosticError "RECOVERY_FAILED" "fixture"
  IsWindow $1 failed success
silent:
  StrCmp $PreparationWindow "" success failed
success:
  Call ClosePreparation
  SetErrorLevel 0
  Quit
failed:
  Call ClosePreparation
  SetErrorLevel 91
  Quit
FunctionEnd
Section
SectionEnd
''', encoding="utf-8")
            subprocess.run([str(COMPILER), "/V2", "/INPUTCHARSET", "UTF8", str(source)],
                           cwd=ROOT, check=True, timeout=30)
            self._run(binary)
            subprocess.run([str(binary), "/S"], cwd=folder, check=True, timeout=15)

    def test_native_startup_trace_survives_abort_before_installation(self):
        with tempfile.TemporaryDirectory(prefix="nsis-startup-", dir=ROOT / ".tmp") as value:
            folder = Path(value)
            binary = folder / "startup-fixture.exe"
            source = folder / "startup-fixture.nsi"
            source.write_text(f'''Unicode True
RequestExecutionLevel user
SilentInstall silent
Name "Isolated startup trace regression"
OutFile "{binary}"
!include "LogicLib.nsh"
!define ENGINE_VERSION "startup-fixture"
!define INSTALLER_STARTUP_TRACE
!include "{ROOT / "installer/startup-log.nsh"}"
!include "{ROOT / "installer/diagnostic-log.nsh"}"
Function .onInit
  StrCpy $0 "sentinel-register"
  Call InitInstallerStartup
  Push "sentinel-stack"
  ClearErrors
  !insertmacro InstallerStartup "preflight.begin program=missing-helper.exe"
  IfErrors failed
  ExecWait '"$EXEDIR\\missing-helper.exe"' $3
  !insertmacro InstallerStartup "preflight.end exit=launch_failed"
  !insertmacro InstallerDiagnosticError "PREFLIGHT_LAUNCH_FAILED" "Non-public detail $EXEDIR"
  IfErrors 0 failed
  StrCmp $0 "sentinel-register" 0 failed
  Pop $1
  StrCmp $1 "sentinel-stack" 0 failed
  !insertmacro InstallerDiagnosticError "RECOVERY_FAILED" "Non-public recovery detail $EXEDIR"
  SetErrorLevel 30
  !insertmacro InstallerDiagnosticAbort
failed:
  SetErrorLevel 91
  Abort
FunctionEnd
Section
SectionEnd
''', encoding="utf-8")
            compile_result = subprocess.run(
                [str(COMPILER), "/V2", "/INPUTCHARSET", "UTF8", str(source)],
                cwd=ROOT, capture_output=True, encoding="utf-8", errors="replace", timeout=30,
            )
            self.assertEqual(compile_result.returncode, 0, compile_result.stdout + compile_result.stderr)
            environment = {**os.environ, "TEMP": str(folder), "TMP": str(folder)}
            for _ in range(2):
                self._run(binary, expected_code=30, environment=environment)
            traces = sorted(folder.glob("LMO-engine-install-*.txt"))
            self.assertEqual(len(traces), 2)
            for trace in traces:
                lines = trace.read_text(encoding="ascii").splitlines()
                self.assertEqual(len(lines), 12)
                previous = 0
                for timing in lines[::2]:
                    self.assertRegex(timing, r"^time local=\d{1,2}:\d\d:\d\d elapsed_ms=\d+ delta_ms=\d+$")
                    elapsed, delta = (int(item.split("=")[1]) for item in timing.split()[-2:])
                    self.assertEqual(elapsed - previous, delta)
                    previous = elapsed
                self.assertEqual(lines[1::2], [
                    "installer.begin version=startup-fixture",
                    "preflight.begin program=missing-helper.exe",
                    "preflight.end exit=launch_failed",
                    "failure code=PREFLIGHT_LAUNCH_FAILED",
                    "failure code=RECOVERY_FAILED",
                    "installer.aborted exit=30 first_failure=PREFLIGHT_LAUNCH_FAILED",
                ])

    def test_multiple_errors_append_in_one_unicode_log_and_preserve_installer_state(self):
        with tempfile.TemporaryDirectory(prefix="nsis-log-", dir=ROOT / ".tmp") as value:
            binary, folder = self._compile(Path(value))
            self._run(binary)
            log = folder / "LMO-install-diagnostic.log"
            first = log.read_bytes()
            text = first.decode("utf-16")
            self.assertIn("[오류 #1] PYTHON_START_FAILED", text)
            self.assertIn("[오류 #2] CLEANUP_STOP_FAILED", text)
            self.assertLess(text.index("PYTHON_START_FAILED"), text.index("CLEANUP_STOP_FAILED"))
            self.assertIn("errors=2 first-error=PYTHON_START_FAILED", text)
            self.assertIn("after two independent errors", text)
            self.assertIn("[실행 파일 확인] path=", text)
            self.assertIn("없거나 읽을 수 없음", text)
            self._run(binary)
            appended = log.read_bytes()
            self.assertTrue(appended.startswith(first), "another attempt must not truncate earlier evidence")
            self.assertEqual(appended.count(b"\xff\xfe"), 1, "one UTF-16 BOM for the entire file")
            self.assertEqual(appended.decode("utf-16").count("=== 실행 시도 시작"), 2)

    def test_engine_report_is_copied_and_a_missing_report_program_is_recorded(self):
        with tempfile.TemporaryDirectory(prefix="nsis-engine-report-", dir=ROOT / ".tmp") as value:
            binary, folder = self._compile(Path(value))
            self._run(binary)
            text = (folder / "LMO-install-diagnostic.log").read_bytes().decode("utf-16")
            self.assertIn("[엔진 보고서 요청] stage=fixture.stage", text)
            self.assertIn("[엔진 보고서] report-exit=launch_failed", text)
            self.assertIn("[엔진 보고서] 결과 파일 없음", text)
            positions = [text.index(line) for line in ENGINE_REPORT_LINES if line]
            self.assertEqual(positions, sorted(positions), "report lines keep their order")
            self.assertIn("Failed to load Python DLL python312.dll (error_flag=0)", text, "trailing line breaks are trimmed")
            self.assertIn("errors=2 first-error=PYTHON_START_FAILED", text, "a report is evidence, not another error")
            self.assertIn("[엔진 실행 관찰] 보고 프로그램 실행 실패, 일반 방식으로 종료", text)
            self.assertIn("[엔진 실행 관찰] 보고 프로그램 실행 실패, 일반 방식으로 시작", text)
            self.assertIn("보고 프로그램이 관찰을 끝내지 못함", text)
            self.assertIn("일반 방식으로 종료", text.split("보고 프로그램이 관찰을 끝내지 못함", 1)[1])
            self.assertIn("일반 방식으로 시작", text.split("보고 프로그램이 관찰을 끝내지 못함", 2)[2])

    def test_disabled_build_has_no_downloads_log_or_logging_side_effects(self):
        with tempfile.TemporaryDirectory(prefix="nsis-no-log-", dir=ROOT / ".tmp") as value:
            binary, folder = self._compile(Path(value), enabled=False)
            self._run(binary)
            self.assertFalse(folder.exists())

    def test_unwritable_log_does_not_change_error_flags_registers_or_stack(self):
        with tempfile.TemporaryDirectory(prefix="nsis-blocked-log-", dir=ROOT / ".tmp") as value:
            binary, folder = self._compile(Path(value), blocked=True)
            self._run(binary)
            self.assertEqual(folder.read_bytes(), b"user sentinel")

    def test_abort_before_installer_screen_records_the_failure_and_final_result(self):
        with tempfile.TemporaryDirectory(prefix="nsis-init-abort-", dir=ROOT / ".tmp") as value:
            binary, folder = self._compile(Path(value), init_abort=True)
            environment = {**os.environ, "TEMP": folder.parent.as_posix(), "TMP": folder.parent.as_posix()}
            self._run(binary, expected_code=30, environment=environment)
            text = (folder / "LMO-install-diagnostic.log").read_text(encoding="utf-16")
            self.assertIn("[오류 #1] ENGINE_FILE_MISSING", text)
            self.assertIn("[최종 결과]", text)
            self.assertIn("exit=30 errors=1 first-error=ENGINE_FILE_MISSING", text)
            trace, = folder.parent.glob("LMO-engine-install-*.txt")
            self.assertIn("installer.aborted exit=30 first_failure=ENGINE_FILE_MISSING", trace.read_text(encoding="ascii"))

    def test_real_installer_compiles_with_and_without_diagnostics_using_inert_payload(self):
        with tempfile.TemporaryDirectory(prefix="nsis-ui-compile-", dir=ROOT / ".tmp") as value:
            folder = Path(value)
            artifact = folder / "artifact"
            (artifact / "engine").mkdir(parents=True)
            (artifact / "engine/fixture.exe").write_bytes(b"MZ inert fixture, never executed")
            (artifact / "engine/support.dll").write_bytes(b"fixture")
            (artifact / "poc-manifest.json").write_text("{}", encoding="utf-8")
            helper = folder / "helper.exe"
            helper.write_bytes(b"MZ inert helper, never executed")
            setup_helper = folder / "setup-helper"
            (setup_helper / "_internal").mkdir(parents=True)
            (setup_helper / "barorok-installer-preflight.exe").write_bytes(b"MZ inert setup helper, never executed")
            (setup_helper / "_internal/library.dll").write_bytes(b"fixture")
            report = folder / "report.exe"
            report.write_bytes(b"MZ inert report, never executed")
            for enabled in (False, True):
                with self.subTest(enabled=enabled):
                    arguments = [str(COMPILER), "/V2", "/INPUTCHARSET", "UTF8",
                                 f"/DARTIFACT_DIR={artifact}", f"/DHELPER_PATH={helper}", f"/DHELPER_DIR={setup_helper}",
                                 f"/DOUTPUT_FILE={folder / ('diagnostic.exe' if enabled else 'normal.exe')}",
                                 "/DENGINE_EXE_NAME=fixture.exe", "/DENGINE_VERSION=fixture",
                                 f"/DICON_PATH={ROOT / 'desktop-app/src-tauri/icons/icon.ico'}", "/DBRAND_NAME=LMO"]
                    if enabled:
                        arguments += ["/DINSTALLER_DIAGNOSTICS", f"/DDIAGNOSTIC_REPORT_PATH={report}"]
                    arguments.append(str(ROOT / "installer/web-local-engine.nsi"))
                    result = subprocess.run(arguments, cwd=ROOT, capture_output=True, timeout=30)
                    self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", "replace"))


if __name__ == "__main__":
    unittest.main()
