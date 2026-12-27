"""Compile only inert NSIS children and exercise the Windows observer."""
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

from test_installer_diagnostic_log import COMPILER, ROOT

# 259 is also Windows' "still running" value (STILL_ACTIVE). If another thread is
# ending when a program exits with 259, Windows can report that thread's status,
# 0xC000004B, instead. Both values mean the program has ended. No other tested
# exit code changed, so fixtures use 259 only to check that this value is not
# mistaken for a running program.
ENDED_WITH_259 = ("259", "-1073741749")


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
        with tempfile.TemporaryDirectory(prefix="nsis-observer-") as value:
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
  StrCmp $0 "{ENDED_WITH_259[0]}" +2
  StrCmp $0 "{ENDED_WITH_259[1]}" 0 failed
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
  StrCmp $ObservedEngineExit "{ENDED_WITH_259[0]}" +2
  StrCmp $ObservedEngineExit "{ENDED_WITH_259[1]}" 0 failed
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
            self.assertRegex(output, r"process.begin stage=exit pid=\d+ limit_ms=5000\n")
            self.assertRegex(output, r"process.begin stage=deadline pid=\d+ limit_ms=1500\n")
            ended = "|".join(ENDED_WITH_259)
            self.assertRegex(output, rf"stage=exit pid=\d+ result=({ended}) win32=0 tree=empty")
            self.assertRegex(output, r"stage=missing pid=0 result=launch_failed win32=2 tree=none")
            self.assertRegex(output, r"stage=deadline pid=\d+ result=timeout win32=0 tree=empty")
            self.assertRegex(output, r"stage=response pid=\d+ result=0 win32=0 tree=empty")
            self.assertRegex(output, rf"engine.process.exit pid=\d+ exit=({ended})\n")
            self.assertTrue((folder / "descendant-started").exists())
            self.assertFalse((folder / "escaped-job").exists())

    def test_removal_waits_in_a_few_helpers_and_never_removes_a_running_engine(self):
        installer = (ROOT / "installer/web-local-engine.nsi").read_text(encoding="utf-8")
        wait = installer.split("Function un.WaitForEngineStopped\n", 1)[1].split("FunctionEnd", 1)[0]
        with tempfile.TemporaryDirectory(prefix="nsis-removal-") as value:
            folder = Path(value)
            self._compile(folder, "helper", r"""
!include "FileFunc.nsh"
Section
  ${GetParameters} $0
  FileOpen $1 "$EXEDIR\calls.txt" a
  FileSeek $1 0 END
  FileWrite $1 "$0$\r$\n"
  FileClose $1
  SetErrorLevel 3
  IfFileExists "$EXEDIR\stopped" 0 done
  SetErrorLevel 0
done:
SectionEnd
""")
            removal = self._compile(folder, "removal", rf"""
!include "LogicLib.nsh"
Var InstalledHelper
Function WaitForStopped
{wait}
FunctionEnd
Section
  StrCpy $InstalledHelper "$EXEDIR\helper.exe"
  Call WaitForStopped
  FileOpen $0 "$EXEDIR\removal-continued" w
  FileClose $0
SectionEnd
""")
            calls = folder / "calls.txt"
            call = "--probe-stopped-engine --wait-for-stop"
            self.assertEqual(subprocess.run([str(removal)], timeout=30).returncode, 30)
            self.assertEqual(calls.read_text(encoding="ascii").splitlines(), [call] * 6)
            self.assertFalse((folder / "removal-continued").exists())
            calls.unlink()
            (folder / "stopped").touch()
            self.assertEqual(subprocess.run([str(removal)], timeout=30).returncode, 0)
            self.assertEqual(calls.read_text(encoding="ascii").splitlines(), [call])
            self.assertTrue((folder / "removal-continued").exists())

    def test_restored_program_files_and_previous_engine_readiness_are_separate(self):
        for healthy in (True, False):
            with self.subTest(previous_engine_responds=healthy):
                with tempfile.TemporaryDirectory(prefix="nsis-restored-") as value:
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
  StrCmp $0 '--probe-running-engine --wait-for-ready --manifest "{installed_dir}\poc-manifest.json"' 0 failed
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
                    self.assertIn("first_failure=ENGINE_START_NOT_READY", output)
                    if healthy:
                        self.assertRegex(output, r"stage=rollback.engine.probe pid=\d+ result=0",
                                         (folder / "probe-parameters.txt").read_text(encoding="ascii"))
                        self.assertIn("rollback.previous_engine_ready", output)
                    else:
                        self.assertNotIn("rollback.previous_engine_ready", output)
                        self.assertNotRegex(output, r"stage=rollback.engine.probe pid=\d+ result=0")
                        self.assertIn("rollback.previous_engine_not_ready result=engine_exited", output)
                        self.assertIn("failure code=ROLLBACK_PREVIOUS_ENGINE_NOT_READY", output)


SLOW_HELPER_START_MS = 6000  # Longer than the 5 s limit that broke 0.1.25 and 0.1.26.


@unittest.skipUnless(os.name == "nt" and COMPILER.is_file(), "Windows NSIS compiler required")
class SlowHelperEngineStartTest(unittest.TestCase):
    """Run the real start, readiness and rollback branches with inert programs."""

    _compile = InstallerProcessObserverTest._compile

    def _run(self, *, engine_ready, engine_exits=False, ready_timeout_ms=None, helper_failures=0, retry_window_ms=None):
        source = (ROOT / "installer/web-local-engine.nsi").read_text(encoding="utf-8")
        restore = ("Function StartRestoredInstallerEngine\n" +
                   source.split("Function StartRestoredInstallerEngine\n", 1)[1].split("\nSection ", 1)[0])
        begin = source.index('  !insertmacro InstallerStartup "engine.start.begin')
        start = source[begin:source.index('  Delete "$INSTDIR\\${TRANSACTION_MARKER}"', begin)]
        set_aside = source[source.index("Var SetAsideFailed\n"):
                           source.index("Function RecoverInterruptedTransaction\n")]
        rollback = source[source.index("\nreadiness_failed:"):source.index("\nswap_failed:")]
        temp = tempfile.TemporaryDirectory(prefix="nsis-slow-")
        self.addCleanup(temp.cleanup)
        folder = Path(temp.name)
        # Installed engines run until told to stop, with a cap if a test dies.
        running = self._compile(folder, "running", r"""
Section
  StrCpy $0 0
wait:
  IfFileExists "$EXEDIR\stop" done
  Sleep 100
  IntOp $0 $0 + 1
  IntCmp $0 900 done wait done
done:
SectionEnd
""")
        exiting = self._compile(folder, "exiting", "Section\n  Sleep 1500\n  SetErrorLevel 17\nSectionEnd\n")
        for name, engine in (("current", exiting if engine_exits else running), ("previous", running)):
            (folder / name / "engine").mkdir(parents=True)
            (folder / name / "engine/engine.exe").write_bytes(engine.read_bytes())
            (folder / name / "poc-manifest.json").write_text(name, encoding="ascii")
        (folder / "new-manifest.json").write_text("current", encoding="ascii")
        if engine_ready:
            (folder / "ready-current").touch()
        (folder / "ready-previous").touch()
        for number in range(helper_failures):
            (folder / f"helper-fails-{number}").touch()
        sentinel = folder / "synthetic-meeting.txt"
        sentinel.write_text("preserve this", encoding="ascii")
        # The stand-in helper is slow only to start. Its answer comes from
        # which engine the installer selected through the manifest argument.
        probe = self._compile(folder, "probe", rf"""
!include "FileFunc.nsh"
!include "LogicLib.nsh"
Section
  ; Each marker makes one start fail before the helper can look at the engine.
  FindFirst $8 $9 "{folder}\helper-fails-*"
  FindClose $8
  StrCmp $9 "" starting
  Delete "{folder}\$9"
  SetErrorLevel 41
  Quit
starting:
  Sleep {SLOW_HELPER_START_MS}
  ${{GetParameters}} $0
  ClearErrors
  ${{GetOptions}} $0 "--manifest " $1
  FileOpen $2 "$1" r
  IfErrors failed
  FileRead $2 $3
  FileClose $2
  FileOpen $2 "{folder}\probe-finished.txt" a
  FileSeek $2 0 END
  FileWrite $2 "$3$\r$\n"
  FileClose $2
  IfFileExists "{folder}\ready-$3" 0 not_ready
  SetErrorLevel 0
  Goto done
not_ready:
  SetErrorLevel 3
  Goto done
failed:
  SetErrorLevel 2
done:
SectionEnd
""")
        override = f"!define ENGINE_READY_TIMEOUT_MS {ready_timeout_ms}" if ready_timeout_ms else ""
        if retry_window_ms:
            override += f"\n!define HELPER_RETRY_WINDOW_MS {retry_window_ms}"
        fixture = self._compile(folder, "installer", rf"""
!include "LogicLib.nsh"
!define ENGINE_VERSION "slow-helper-fixture"
!define ENGINE_EXE_NAME "engine.exe"
!define START_MENU_DIR "LMO test only"
!define LEGACY_START_MENU_DIR "LMO test only legacy"
!define INSTALLER_STARTUP_TRACE
{override}
!include "{ROOT / "installer/startup-log.nsh"}"
!include "{ROOT / "installer/diagnostic-log.nsh"}"
!include "{ROOT / "installer/process-observer.nsh"}"
Var EngineExe
Var StageDir
Var RollbackDir
Var CleanupTarget
Var CleanupManifest
Var CleanupExit
Var HadPreviousInstall
Var StageActivated
Var PreviousMoved
Var PreviousStopped
Var PreviousEngineHint
Var EngineStopDeferred
Function StopInstalledEngine
  StrCpy $EngineStopDeferred 0
  FileOpen $0 "$INSTDIR\engine\stop" w
  FileClose $0
stopping:
  ; Windows refuses to delete a program file while it is running.
  Delete "$EngineExe"
  Sleep 50
  IfFileExists "$EngineExe" stopping
FunctionEnd
Function AbortDeferredEngineStop
  SetErrorLevel 31
  Quit
FunctionEnd
Function CleanupOwnedTree
  StrCpy $CleanupExit 0
  ClearErrors
  Rename "$CleanupTarget" "$EXEDIR\discarded"
  IfErrors 0 +2
  StrCpy $CleanupExit 2
FunctionEnd
Function ValidateOwnedTree
  StrCpy $CleanupExit 0
FunctionEnd
{set_aside}
{restore}
Section
  Call InitInstallerStartup
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=barorok-installer-preflight.exe "{probe}"
  File /oname=poc-manifest.json "{folder}\new-manifest.json"
  StrCpy $INSTDIR "$EXEDIR\current"
  StrCpy $StageDir "$EXEDIR\stage"
  StrCpy $RollbackDir "$EXEDIR\previous"
  StrCpy $EngineExe "$INSTDIR\engine\engine.exe"
  StrCpy $HadPreviousInstall 1
  StrCpy $StageActivated 1
  StrCpy $PreviousMoved 1
  StrCpy $PreviousStopped 1
{start}
  SetErrorLevel 0
  Quit
{rollback}
recovery_failed:
  SetErrorLevel 99
SectionEnd
""")
        env = {**os.environ, "TEMP": str(folder), "TMP": str(folder)}
        code = None
        try:
            code = subprocess.run([str(fixture)], cwd=folder, env=env, capture_output=True, timeout=50).returncode
        except subprocess.TimeoutExpired:
            pass  # The caller's exit-code assertion reports this with the trace.
        finally:
            engine = folder / "current/engine/engine.exe"
            if engine.parent.is_dir():
                (engine.parent / "stop").touch()
            deadline = time.monotonic() + 10
            while engine.exists() and time.monotonic() < deadline:
                try:
                    engine.unlink()
                except PermissionError:
                    time.sleep(0.1)
        trace, = folder.glob("LMO-engine-install-*.txt")
        self.assertEqual(sentinel.read_text(encoding="ascii"), "preserve this")
        finished = folder / "probe-finished.txt"
        return (code, trace.read_text(encoding="ascii"),
                (folder / "current/poc-manifest.json").read_text(encoding="ascii"),
                finished.read_text(encoding="ascii").split() if finished.exists() else [])

    def _assert_rolled_back(self, code, output, installed):
        self.assertEqual(code, 30, output)
        self.assertEqual(installed, "previous")
        self.assertNotIn("engine.start.ready", output)
        self.assertIn("rollback.files_restored", output)
        self.assertLess(output.index("rollback.unfinished.set_aside"), output.index("rollback.files_restored"))
        self.assertNotIn("set_aside_failed", output)
        # The restored engine is checked through the same slow helper.
        self.assertIn("rollback.previous_engine_ready", output)
        self.assertNotIn("ROLLBACK_PREVIOUS_ENGINE_NOT_READY", output)
        self.assertIn("installer.aborted exit=30 first_failure=", output)

    def test_healthy_engine_is_accepted_when_only_the_helper_is_slow(self):
        code, output, installed, finished = self._run(engine_ready=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(installed, "current")
        self.assertEqual(finished, ["current"])
        self.assertIn("engine.start.ready", output)
        self.assertEqual(output.count("process.begin stage=engine.start.probe"), 1)
        self.assertNotIn("result=timeout", output)
        self.assertNotIn("rollback.", output)

    def test_engine_that_never_answers_is_rolled_back(self):
        code, output, installed, finished = self._run(engine_ready=False)
        self._assert_rolled_back(code, output, installed)
        self.assertEqual(finished, ["current", "previous"])
        self.assertIn("engine.start.not_ready program=barorok-installer-preflight.exe result=3", output)
        self.assertEqual(output.count("process.begin stage=engine.start.probe"), 1)
        self.assertIn("first_failure=ENGINE_START_NOT_READY", output)

    def test_engine_exit_is_reported_without_waiting_for_the_slow_helper(self):
        code, output, installed, finished = self._run(engine_ready=True, engine_exits=True)
        self._assert_rolled_back(code, output, installed)
        # The first helper is stopped before it could report another engine.
        self.assertEqual(finished, ["previous"])
        self.assertRegex(output, r"engine.process.exit pid=\d+ exit=17")
        self.assertRegex(output, r"stage=engine.start.probe pid=\d+ result=engine_exited win32=0 tree=empty")
        self.assertIn("first_failure=ENGINE_PROCESS_EXITED", output)

    def test_helper_that_never_starts_in_time_is_not_treated_as_ready(self):
        # The previous engine shares this shortened limit, so it cannot be confirmed either.
        code, output, installed, finished = self._run(engine_ready=True, ready_timeout_ms=2000)
        self.assertEqual(code, 30, output)
        self.assertEqual(installed, "previous")
        self.assertEqual(finished, [])
        self.assertNotIn("engine.start.ready", output)
        self.assertRegex(output, r"stage=engine.start.probe pid=\d+ result=timeout win32=0 tree=empty")
        self.assertIn("first_failure=ENGINE_START_NOT_READY", output)
        self.assertIn("rollback.previous_engine_not_ready result=timeout", output)

    def test_helper_that_failed_to_run_is_started_again(self):
        code, output, installed, finished = self._run(engine_ready=True, helper_failures=2)
        self.assertEqual(code, 0, output)
        self.assertEqual(installed, "current")
        self.assertEqual(finished, ["current"])
        self.assertEqual(output.count("process.begin stage=engine.start.probe"), 3)
        self.assertNotIn("rollback.", output)

    def test_helper_that_keeps_failing_is_not_treated_as_ready(self):
        # The restored engine is checked with the same broken helper.
        code, output, installed, finished = self._run(
            engine_ready=True, helper_failures=50, retry_window_ms=2500)
        self.assertEqual(code, 30, output)
        self.assertEqual(installed, "previous")
        self.assertEqual(finished, [])
        self.assertNotIn("engine.start.ready", output)
        self.assertGreaterEqual(output.count("process.begin stage=engine.start.probe"), 2)
        self.assertIn("rollback.previous_engine_not_ready result=41", output)
        self.assertIn("engine.start.not_ready program=barorok-installer-preflight.exe result=41", output)


if __name__ == "__main__":
    if os.name != "nt" or not COMPILER.is_file():
        raise SystemExit("Windows NSIS compiler required for installer verification")
    unittest.main()
