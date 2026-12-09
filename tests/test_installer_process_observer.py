"""Compile only inert NSIS children and exercise the Windows observer."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from test_installer_diagnostic_log import COMPILER, ROOT


@unittest.skipUnless(os.name == "nt" and COMPILER.is_file(), "Windows NSIS compiler required")
class InstallerProcessObserverTest(unittest.TestCase):
    def _compile(self, folder, name, source):
        executable = folder / f"{name}.exe"
        script = folder / f"{name}.nsi"
        script.write_text(
            f'Unicode True\nRequestExecutionLevel user\nSilentInstall silent\n'
            f'Name "Observer fixture"\nOutFile "{executable}"\n' + source,
            encoding="utf-8",
        )
        result = subprocess.run(
            [str(COMPILER), "/V2", "/INPUTCHARSET", "UTF8", str(script)],
            cwd=ROOT, capture_output=True, encoding="utf-8", errors="replace", timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return executable

    def test_exit_launch_failure_timeout_tree_and_async_engine(self):
        with tempfile.TemporaryDirectory(prefix="nsis-observer-", dir=ROOT / ".tmp") as value:
            folder = Path(value)
            self._compile(folder, "exit", "Section\n  SetErrorLevel 259\nSectionEnd\n")
            self._compile(folder, "responsive", "Section\n  Sleep 200\n  SetErrorLevel 0\nSectionEnd\n")
            self._compile(folder, "descendant", r'''
Section
  FileOpen $0 "$EXEDIR\descendant-started" w
  FileClose $0
  Sleep 3000
  FileOpen $0 "$EXEDIR\escaped-job" w
  FileClose $0
SectionEnd
''')
            self._compile(folder, "wait", r'''
Section
  Exec '"$EXEDIR\descendant.exe"'
  Sleep 5000
SectionEnd
''')
            parent = self._compile(folder, "parent", rf'''
!include "LogicLib.nsh"
!define ENGINE_VERSION "observer-fixture"
!define INSTALLER_STARTUP_TRACE
!include "{ROOT / "installer/startup-log.nsh"}"
!include "{ROOT / "installer/diagnostic-log.nsh"}"
!include "{ROOT / "installer/process-observer.nsh"}"
Section
  Call InitInstallerStartup
  !insertmacro RunInstallerChild "exit" "$EXEDIR\exit.exe" '' 5000 $0
  StrCmp $0 "259" 0 failed
  !insertmacro RunInstallerChild "missing" "$EXEDIR\missing.exe" '' 5000 $0
  StrCmp $0 "launch_failed" 0 failed
  !insertmacro RunInstallerChild "deadline" "$EXEDIR\wait.exe" '' 1500 $0
  StrCmp $0 "timeout" 0 failed
  !insertmacro StartObservedInstallerEngine "engine" "$EXEDIR\exit.exe"
  ; A responsive probe can exit after the engine it just observed. A
  ; signaled engine process can still have exit code 259.
  !insertmacro RunInstallerChild "response" "$EXEDIR\responsive.exe" '' 5000 $0
  StrCmp $0 0 0 failed
  Call ObserveInstallerEngineExit
  StrCmp $ObservedEngineExit "259" 0 failed
  Call CloseInstallerEngineHandle
  Sleep 1700
  SetErrorLevel 0
  Goto done
failed:
  SetErrorLevel 91
done:
SectionEnd
''')
            environment = {**os.environ, "TEMP": str(folder), "TMP": str(folder)}
            result = subprocess.run([str(parent)], cwd=folder, env=environment, capture_output=True, timeout=18)
            trace, = folder.glob("LMO-engine-install-*.txt")
            output = trace.read_text(encoding="ascii")
            self.assertEqual(result.returncode, 0, output)
            self.assertRegex(output, r"stage=exit pid=\d+ result=259 win32=0 tree=empty")
            self.assertRegex(output, r"stage=missing pid=0 result=launch_failed win32=2 tree=none")
            self.assertRegex(output, r"stage=deadline pid=\d+ result=timeout win32=0 tree=empty")
            self.assertRegex(output, r"stage=response pid=\d+ result=0 win32=0 tree=empty")
            self.assertRegex(output, r"engine.process.exit pid=\d+ exit=259")
            self.assertTrue((folder / "descendant-started").exists())
            self.assertFalse((folder / "escaped-job").exists())

    def test_restored_program_files_and_previous_engine_readiness_are_separate(self):
        for healthy in (True, False):
            with self.subTest(previous_engine_responds=healthy):
                with tempfile.TemporaryDirectory(prefix="nsis-restored-", dir=ROOT / ".tmp") as value:
                    folder = Path(value)
                    rollback_dir = folder / "rollback"
                    rollback_dir.mkdir()
                    installed_dir = folder / "restored"
                    (rollback_dir / "poc-manifest.json").write_text("previous-version", encoding="ascii")
                    sentinel = folder / "synthetic-meeting.txt"
                    sentinel.write_text("preserve this", encoding="ascii")
                    self._compile(rollback_dir, "engine", (
                        "Section\n  Sleep 3500\n  SetErrorLevel 0\nSectionEnd\n" if healthy
                        else "Section\n  SetErrorLevel 17\nSectionEnd\n"
                    ))
                    probe = self._compile(folder, "probe", rf'''
!include "FileFunc.nsh"
Section
  Sleep 200
  ${{GetParameters}} $0
  FileOpen $1 "{folder}\probe-parameters.txt" w
  FileWrite $1 $0
  FileClose $1
  StrCmp $0 '--probe-running-engine --manifest "{installed_dir}\poc-manifest.json"' 0 failed
  ClearErrors
  FileOpen $0 "{installed_dir}\poc-manifest.json" r
  IfErrors failed
  FileRead $0 $1
  FileClose $0
  StrCmp $1 "previous-version" 0 failed
  SetErrorLevel 0
  Goto done
failed:
  SetErrorLevel 23
done:
SectionEnd
''')
                    installer = (ROOT / "installer/web-local-engine.nsi").read_text(encoding="utf-8")
                    restore = ("Function StartRestoredInstallerEngine\n" +
                               installer.split("Function StartRestoredInstallerEngine\n", 1)[1].split("\nSection ", 1)[0])
                    fixture = self._compile(folder, "restore-fixture", rf'''
!include "LogicLib.nsh"
!define ENGINE_VERSION "restore-fixture"
!define BRAND_NAME "Fixture"
!define INSTALLER_STARTUP_TRACE
!include "{ROOT / "installer/startup-log.nsh"}"
!include "{ROOT / "installer/diagnostic-log.nsh"}"
!include "{ROOT / "installer/process-observer.nsh"}"
Var EngineExe
Var PreviousStopped
Var PreviousEngineHint
{restore}
Section
  Call InitInstallerStartup
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=barorok-installer-preflight.exe "{probe}"
  StrCpy $INSTDIR "{installed_dir}"
  StrCpy $EngineExe "$INSTDIR\engine.exe"
  !insertmacro InstallerStartupFailure "ENGINE_START_NOT_READY"
  Rename "{rollback_dir}" "$INSTDIR"
  IfErrors failed
  !insertmacro InstallerStartup "rollback.files_restored"
  Call StartRestoredInstallerEngine
  Sleep 3700
  !insertmacro InstallerDiagnosticAbort
failed:
  SetErrorLevel 91
SectionEnd
''')
                    env = {**os.environ, "TEMP": str(folder), "TMP": str(folder)}
                    result = subprocess.run([str(fixture)], cwd=folder, env=env, capture_output=True, timeout=15)
                    self.assertNotEqual(result.returncode, 91)
                    self.assertEqual(sentinel.read_text(encoding="ascii"), "preserve this")
                    self.assertTrue((installed_dir / "poc-manifest.json").is_file())
                    trace, = folder.glob("LMO-engine-install-*.txt")
                    output = trace.read_text(encoding="ascii")
                    self.assertIn("rollback.files_restored", output)
                    self.assertRegex(output, r"stage=rollback.engine.probe pid=\d+ result=0",
                                     (folder / "probe-parameters.txt").read_text(encoding="ascii"))
                    self.assertIn("first_failure=ENGINE_START_NOT_READY", output)
                    if healthy:
                        self.assertIn("rollback.previous_engine_ready", output)
                    else:
                        self.assertIn("rollback.previous_engine_not_ready result=engine_exited", output)
                        self.assertIn("failure code=ROLLBACK_PREVIOUS_ENGINE_NOT_READY", output)
