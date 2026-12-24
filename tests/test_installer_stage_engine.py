"""Exercise isolated Windows installer branches with a harmless payload."""
import ctypes
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
COMPILER = Path(os.environ.get("LMO_MAKENSIS", str(
    Path(os.environ.get("LOCALAPPDATA", "")) / "tauri/NSIS/makensis.exe"
)))
SOURCE = (ROOT / "installer/web-local-engine.nsi").read_text(encoding="utf-8")


def compile_fixture(root, body):
    script = root / "test.nsi"
    script.write_text('''Unicode True
RequestExecutionLevel user
SilentInstall silent
OutFile "fixture.exe"
!include "LogicLib.nsh"
!macro InstallerDiagnosticError Code Text
  FileOpen $9 "$EXEDIR\\errors.txt" a
  FileSeek $9 0 END
  FileWrite $9 "${Code}$\\r$\\n"
  FileClose $9
!macroend
!macro InstallerDiagnosticAbort
  Quit
!macroend
''' + body, encoding="utf-8")
    subprocess.run([COMPILER, "/V2", "/INPUTCHARSET", "UTF8",
                    f'/X!addincludedir "{ROOT / "installer"}"', script],
                   cwd=root, check=True, timeout=30)
    return root / "fixture.exe"


@unittest.skipUnless(os.name == "nt" and COMPILER.is_file(), "Windows NSIS compiler required")
class StageEngineTest(unittest.TestCase):
    def test_upgrade_shutdown_requires_positive_stopped_probe(self):
        stop = SOURCE[SOURCE.index('!define ENGINE_STOP_CHILD_TIMEOUT_MS'):SOURCE.index('Function AbortDeferredEngineStop')]
        wait = SOURCE[SOURCE.index('Function WaitForEngineStopped'):SOURCE.index('Function CleanupOwnedTree')]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binary = compile_fixture(root, r'''
!define ENGINE_EXE_NAME "fixture.exe"
!define INSTALLER_DIAGNOSTIC_SUFFIX ""
Var EngineStopDeferred
Var EngineExe
Var InstallerStartupHint
Var PreviousStopped
Var ProgramStateHint
Function DescribeProgramState
FunctionEnd
!macro InstallerStartup Text
!macroend
!macro InstallerDiagnostic Text
!macroend
!macro InstallerDiagnosticEngineReport Stage Exe
!macroend
!macro RunInstallerChild Stage Exe Arguments Timeout Result
  FileOpen $7 "$EXEDIR\calls.txt" a
  FileSeek $7 0 END
  FileWrite $7 "${Stage}$\r$\n"
  FileClose $7
  ReadINIStr ${Result} "$EXEDIR\case.ini" "child" "${Stage}"
!macroend
''' + stop + wait + r'''
Section
  StrCpy $EngineExe "$EXEPATH"
  StrCpy $PreviousStopped 0
  Call StopInstalledEngine
  FileOpen $7 "$EXEDIR\restart.txt" w
  FileWrite $7 "$PreviousStopped"
  FileClose $7
  ${If} $EngineStopDeferred == 1
    SetErrorLevel 31
  ${Else}
    SetErrorLevel 0
  ${EndIf}
SectionEnd
''')
            scenarios = (
                ({"engine.stop.check": "0"}, 0, "0"),
                ({"engine.stop.check": "timeout", "engine.stop": "1", "engine.stop.recheck": "0"}, 0, "0"),
                ({"engine.stop.check": "timeout", "engine.stop": "1", "engine.stop.recheck": "timeout"}, 31, "0"),
                ({"engine.stop.check": "3", "engine.stop": "4", "engine.stop.recheck": "3"}, 31, "0"),
                ({"engine.stop.check": "3", "engine.stop": "0", "engine.stop.probe": "0"}, 0, "1"),
                ({"engine.stop.check": "3", "engine.stop": "0", "engine.stop.probe": "3"}, 30, None),
            )
            for result_by_stage, exit_code, restart_after_rollback in scenarios:
                with self.subTest(result_by_stage=result_by_stage):
                    (root / "case.ini").write_text("[child]\n" + "\n".join(
                        f"{stage}={result}" for stage, result in result_by_stage.items()
                    ), encoding="ascii")
                    trace = root / "calls.txt"
                    restart = root / "restart.txt"
                    restart.unlink(missing_ok=True)
                    trace.write_text("", encoding="ascii")
                    self.assertEqual(subprocess.run([binary], timeout=10).returncode, exit_code)
                    self.assertEqual(trace.read_text(encoding="ascii").splitlines(), list(result_by_stage))
                    if restart_after_rollback is None:
                        self.assertFalse(restart.exists())
                    else:
                        self.assertEqual(restart.read_text(encoding="ascii"), restart_after_rollback)

    def test_unattended_removal_dismisses_notices_and_releases_lock(self):
        removal = SOURCE[SOURCE.index("Function un.onInit"):]
        notices = [line.strip() for line in removal.splitlines() if line.strip().startswith("MessageBox ")]
        self.assertTrue(any("MB_ICONINFORMATION" in line for line in notices))
        for notice in notices:
            self.assertTrue(notice.endswith(" /SD IDOK"), notice)
        ci = (ROOT / "scripts/verify_web_local_engine_installer_ci.ps1").read_text(encoding="utf-8-sig")
        check = ci[ci.index("function Test-InstallerLock"):ci.index("function Assert-UpgradeSentinels")]
        self.assertIn("TryOpenExisting('Local\\BarorokLocalEngineInstaller'", check)
        self.assertIn("$mutex.Dispose()", check)
        self.assertIn("(Test-EngineListener) -or (Test-InstallerLock)", ci)

    def test_install_and_remove_reject_concurrent_owner(self):
        api = ctypes.WinDLL("kernel32", use_last_error=True)
        api.CreateMutexW.restype = ctypes.c_void_p
        key = "Local\\LMO-test-" + uuid.uuid4().hex
        # Hold the rejected process at the warning, without opening any UI.
        pause = r'''
    IfFileExists "$EXEDIR\pause" 0 warning
    CreateDirectory "$EXEDIR\waiting"
    StrCpy $8 200
wait_loop:
    IfFileExists "$EXEDIR\resume" warning
    Sleep 50
    IntOp $8 $8 - 1
    IntCmp $8 0 warning wait_loop wait_loop
warning:
    MessageBox MB_OK|MB_ICONSTOP'''
        instrumented = SOURCE.replace('    SetErrorLevel 20\n    MessageBox MB_OK|MB_ICONSTOP',
                                      '    SetErrorLevel 20\n' + pause)
        common = instrumented[instrumented.index("!macro OpenInstallerMutex"):instrumented.index("Function .onGUIEnd")]
        remove = instrumented.split("Function un.onInit\n")[1].split("FunctionEnd")[0]
        init = SOURCE.split("Function .onInit\n")[1].split("FunctionEnd")[0]
        self.assertLess(init.index("Call AcquireInstallerMutex"), init.index("Call ShowPreparation"))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binary = compile_fixture(root, f'!define INSTALLER_MUTEX "{key}"\n' + r'''
Var InstallerMutex
Var InstallerStartupHint
''' + common + '\nFunction CheckRemoval\n' + remove + r'''
FunctionEnd
Section
  IfFileExists "$EXEDIR\remove" 0 +3
  Call CheckRemoval
  Goto accepted
  Call AcquireInstallerMutex
accepted:
  SetErrorLevel 0
SectionEnd
''')
            for operation in ("install", "remove"):
                with self.subTest(operation=operation):
                    (root / operation).touch()
                    owner = api.CreateMutexW(None, 0, key)
                    self.assertTrue(owner)
                    try:
                        self.assertEqual(subprocess.run([binary], timeout=10).returncode, 20)
                        (root / "pause").touch()
                        with subprocess.Popen([binary]) as rejected:
                            try:
                                deadline = time.monotonic() + 8
                                while not (root / "waiting").exists() and time.monotonic() < deadline:
                                    time.sleep(0.05)
                                self.assertTrue((root / "waiting").exists())
                                api.CloseHandle(ctypes.c_void_p(owner))
                                owner = None
                                self.assertEqual(subprocess.run([binary], timeout=8).returncode, 0)
                                self.assertIsNone(rejected.poll())
                            finally:
                                (root / "resume").touch()
                            self.assertEqual(rejected.wait(timeout=5), 20)
                    finally:
                        if owner:
                            api.CloseHandle(ctypes.c_void_p(owner))
                    (root / "pause").unlink()
                    (root / "resume").unlink()
                    (root / "waiting").rmdir()
                    self.assertEqual(subprocess.run([binary], timeout=10).returncode, 0)

    def test_swap_and_recovery(self):
        # Run the real staging branches with isolated folders. Simulate only
        # helper decisions and process control, never touch the installed engine.
        start = SOURCE.index("  Call ValidateCompleteStage", SOURCE.index("WriteUninstaller"))
        swap = SOURCE[start:SOURCE.index("  StrCpy $StageActivated 1", start)]
        restore = SOURCE[SOURCE.index("\nswap_failed:"):SOURCE.index("\nrecovery_failed:", start)]
        move = SOURCE[SOURCE.index("Var MoveAttemptsLeft\n"):SOURCE.index("Function SetAsideUnfinishedProgram\n")]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binary = compile_fixture(root, r'''
!define INSTALL_MARKER "owned"
!define INSTALLER_DIAGNOSTIC_SUFFIX ""
!macro InstallerStartup Text
!macroend
!macro InstallerDiagnostic Text
!macroend
Var StageDir
Var RollbackDir
Var PreviousMoved
Var PreviousStopped
Var HadPreviousInstall
Var EngineStopDeferred
Var CleanupExit
Var CleanupTarget
Var CleanupManifest
Var StageFailureMessage
Var PreviousEngineHint
Var InstallerStartupHint
''' + move + r'''
Function ValidateCompleteStage
  StrCpy $CleanupExit 0
  IfFileExists "$EXEDIR\invalid-$PreviousMoved" 0 +2
  StrCpy $CleanupExit 2
FunctionEnd
Function ValidateOwnedTree
  StrCpy $CleanupExit 0
FunctionEnd
Function StopInstalledEngine
  StrCpy $PreviousStopped 1
FunctionEnd
Function StartRestoredInstallerEngine
  StrCpy $PreviousStopped 0
  CreateDirectory "$EXEDIR\restarted"
FunctionEnd
Function CleanupOwnedTree
  StrCpy $CleanupExit 0
  IfFileExists "$EXEDIR\blocked" 0 +2
  StrCpy $CleanupExit 2
FunctionEnd
Function AbortDeferredEngineStop
  SetErrorLevel 31
  Quit
FunctionEnd
Section
  InitPluginsDir
  StrCpy $INSTDIR "$EXEDIR\current"
  StrCpy $StageDir "$EXEDIR\stage"
  StrCpy $RollbackDir "$EXEDIR\previous"
  StrCpy $HadPreviousInstall 1
  StrCpy $PreviousMoved 0
  StrCpy $PreviousStopped 0
  StrCpy $EngineStopDeferred 0
''' + swap + '''
  SetErrorLevel 0
  Quit
''' + restore + '''
unsafe_existing_install:
recovery_failed:
  SetErrorLevel 99
SectionEnd
''')
            for case in ("success", "invalid-0", "invalid-1", "blocked", "previous"):
                with self.subTest(case=case):
                    d = root / case
                    d.mkdir()
                    exe = d / "fixture.exe"
                    exe.write_bytes(binary.read_bytes())
                    (d / "current").mkdir()
                    (d / "current/old").touch()
                    (d / "stage").mkdir()
                    (d / "stage/owned").touch()
                    (d / case).touch()
                    # A file opened without delete sharing prevents a Windows folder move.
                    with (d / "stage/owned").open("rb") if case == "blocked" else (d / case).open("rb"):
                        result = subprocess.run([exe], timeout=10)
                    if case == "success":
                        self.assertEqual(result.returncode, 0)
                        self.assertTrue((d / "current/owned").exists())
                        self.assertTrue((d / "previous/old").exists())
                        continue
                    self.assertEqual(result.returncode, 30)
                    self.assertTrue((d / "current/old").exists())
                    self.assertEqual((d / "restarted").exists(), case != "invalid-0")
                    errors = (d / "errors.txt").read_text().splitlines()
                    self.assertEqual(errors[0], "STAGE_VALIDATION_FAILED" if case.startswith("invalid")
                                     else "PROGRAM_SWAP_FAILED")
                    self.assertEqual("STAGE_CLEANUP_FAILED" in errors, case == "blocked")

    def test_previous_version_is_restored_before_a_slow_cleanup(self):
        # On a slow PC the helper can time out while it removes the unfinished
        # version. That used to leave the previous version unrestored.
        hint = SOURCE[SOURCE.index("Function DescribeProgramState\n"):SOURCE.index("; The frozen helpers must start")]
        restore = SOURCE[SOURCE.index("Var SetAsideFailed\n"):SOURCE.index("\nFunction .onInit\n")]
        rollback = SOURCE[SOURCE.index("\nengine_rollback:"):SOURCE.index("\nswap_failed:")]
        failed = SOURCE[SOURCE.index("\nrecovery_failed:", SOURCE.index('Section "Install"')):
                        SOURCE.index("\nunsafe_existing_install:")]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binary = compile_fixture(root, r'''
!define INSTALL_MARKER ".owned"
!define TRANSACTION_MARKER ".pending"
!define UNINSTALL_MARKER ".removing"
!define ENGINE_EXE_NAME "engine.exe"
!define INSTALLER_DIAGNOSTIC_SUFFIX ""
!macro InstallerStartup Text
  FileOpen $9 "$EXEDIR\trace.txt" a
  FileSeek $9 0 END
  FileWrite $9 "${Text}$\r$\n"
  FileClose $9
!macroend
!macro InstallerDiagnostic Text
!macroend
!macro RunInstallerChild Stage Exe Arguments Timeout Result
  StrCpy ${Result} 99
!macroend
Var StageDir
Var RollbackDir
Var PreviousMoved
Var StageActivated
Var EngineStopDeferred
Var CleanupExit
Var CleanupTarget
Var CleanupManifest
Var PreviousEngineHint
Var InstallerStartupHint
Var ProgramStateHint
Var FolderCheckMessage
Function ValidateOwnedTree
  ReadINIStr $CleanupExit "$EXEDIR\case.ini" "helper" "validate"
FunctionEnd
Function StopInstalledEngine
FunctionEnd
Function AbortDeferredEngineStop
  Quit
FunctionEnd
Function StartRestoredInstallerEngine
  !insertmacro InstallerStartup "engine.restarted"
FunctionEnd
Function CleanupOwnedTree
  !insertmacro InstallerStartup "cleanup"
  ReadINIStr $CleanupExit "$EXEDIR\case.ini" "helper" "cleanup"
  ${If} $CleanupExit == 0
    RMDir /r "$CleanupTarget"
  ${EndIf}
FunctionEnd
''' + hint + restore + r'''
Function .onInit
  StrCpy $INSTDIR "$EXEDIR\current"
  StrCpy $StageDir "$EXEDIR\stage"
  StrCpy $RollbackDir "$EXEDIR\previous"
  StrCpy $EngineStopDeferred 0
FunctionEnd
Section
  InitPluginsDir
  IfFileExists "$EXEDIR\next-setup" 0 rollback
  Call RecoverInterruptedTransaction
  SetErrorLevel 0
  Quit
rollback:
  StrCpy $StageActivated 1
  StrCpy $PreviousMoved 1
  Goto engine_rollback
''' + rollback + failed + "\nSectionEnd\n")

            def run(d, *, cleanup, validate="0", next_setup=False, hold=None):
                (d / "case.ini").write_text(f"[helper]\ncleanup={cleanup}\nvalidate={validate}\n", encoding="ascii")
                (d / "trace.txt").unlink(missing_ok=True)
                (d / "errors.txt").unlink(missing_ok=True)
                if next_setup:
                    (d / "next-setup").touch()
                # A file opened without delete sharing prevents a Windows folder move.
                with (hold or d / "case.ini").open("rb"):
                    code = subprocess.run([d / "fixture.exe"], timeout=20).returncode
                errors = (d / "errors.txt").read_text().splitlines() if (d / "errors.txt").exists() else []
                return code, (d / "trace.txt").read_text().splitlines(), errors

            def prepare(name):
                d = root / name
                for folder, version in (("current", "new"), ("previous", "old")):
                    (d / folder).mkdir(parents=True)
                    (d / folder / ".owned").touch()
                    (d / folder / "version").write_text(version)
                (d / "current/.pending").touch()
                (d / "fixture.exe").write_bytes(binary.read_bytes())
                return d

            def versions(d):
                return {folder: (d / folder / "version").read_text()
                        for folder in ("current", "stage", "previous") if (d / folder / "version").exists()}

            for next_setup in (False, True):
                for cleanup in ("0", "timeout"):
                    with self.subTest(next_setup=next_setup, cleanup=cleanup):
                        d = prepare(f"restored-{next_setup}-{cleanup}")
                        self.assertEqual(versions(d), {"current": "new", "previous": "old"})
                        code, trace, errors = run(d, cleanup=cleanup, next_setup=next_setup)
                        slow = cleanup == "timeout"
                        self.assertEqual(versions(d), {"current": "old", **({"stage": "new"} if slow else {})})
                        self.assertFalse((d / "current/.pending").exists())
                        restored = "recovery.previous_restored" if next_setup else "rollback.files_restored"
                        self.assertLess(trace.index(restored), trace.index("cleanup"))
                        self.assertEqual(trace.count("cleanup"), 1)
                        self.assertNotIn("program.state previous_not_restored", trace)
                        if next_setup:
                            # Setup needs the emptied folder, and says that the program is intact.
                            self.assertEqual(code, 30 if slow else 0)
                            self.assertEqual(errors, ["RECOVERY_FAILED"] if slow else [])
                            self.assertEqual("program.state installed" in trace, slow)
                        else:
                            self.assertEqual(code, 30)
                            self.assertIn("engine.restarted", trace)
                            self.assertEqual(errors, [])
                        if slow:
                            # The next setup clears what the slow PC could not remove.
                            code, trace, errors = run(d, cleanup="0", next_setup=True)
                            self.assertEqual((code, errors, versions(d)), (0, [], {"current": "old"}))

            # The setup stopped after moving the previous version away, or could not
            # move it back. Only the staged and the previous folders are left.
            for name, staged_marker, cleanup, code, error in (
                ("between-moves", True, "0", 0, []),
                ("between-moves-slow", True, "timeout", 30, ["RECOVERY_FAILED"]),
                ("between-moves-foreign-stage", False, "0", 30, ["RECOVERY_UNSAFE_STAGE"]),
            ):
                with self.subTest(case=name):
                    d = prepare(name)
                    (d / "current").rename(d / "stage")
                    if not staged_marker:
                        (d / "stage/.owned").unlink()
                    self.assertEqual(versions(d), {"stage": "new", "previous": "old"})
                    result, trace, errors = run(d, cleanup=cleanup, next_setup=True)
                    self.assertEqual((result, errors), (code, error))
                    self.assertEqual(versions(d), {"current": "old", **({} if code == 0 else {"stage": "new"})})
                    self.assertEqual(trace.count("recovery.previous_restored"), 1)
                    if staged_marker:
                        self.assertLess(trace.index("recovery.previous_restored"), trace.index("cleanup"))
                    else:
                        self.assertNotIn("cleanup", trace)
                    self.assertNotIn("program.state previous_not_restored", trace)

            with self.subTest(case="briefly-held"):
                # A folder that is released within the retries is moved, not deleted.
                d = prepare("briefly-held")
                handle = (d / "current/version").open("rb")
                release = threading.Timer(1.5, handle.close)
                release.start()
                try:
                    code, trace, errors = run(d, cleanup="timeout")
                finally:
                    release.join()
                self.assertEqual((code, errors), (30, []))
                self.assertEqual(versions(d), {"current": "old", "stage": "new"})
                self.assertIn("rollback.unfinished.set_aside", trace)
                self.assertNotIn("rollback.unfinished.set_aside_failed", trace)

            for name, options in (("held", {"cleanup": "timeout"}), ("unchecked", {"cleanup": "0", "validate": "timeout"})):
                with self.subTest(case=name):
                    d = prepare(name)
                    hold = d / "current/version" if name == "held" else None
                    code, trace, errors = run(d, hold=hold, **options)
                    # Nothing was restored, so the message must not say that nothing changed.
                    self.assertEqual((code, errors), (30, ["INSTALL_ROLLBACK_FAILED"]))
                    self.assertEqual(versions(d), {"current": "new", "previous": "old"})
                    self.assertIn("program.state previous_not_restored", trace)
                    self.assertNotIn("program.state installed", trace)
                    code, trace, errors = run(d, cleanup="0", next_setup=True)
                    self.assertEqual((code, errors, versions(d)), (0, [], {"current": "old"}))

    def test_write_retry_and_stop(self):
        stage = SOURCE.split("create_stage:\n", 1)[1].split("WriteUninstaller", 1)[0]
        self.assertEqual(stage.count("!insertmacro StageEngine"), 1)
        files = [line.strip() for line in stage.splitlines() if line.strip().startswith("File /r ")]
        self.assertEqual(len(files), 1)
        self.assertIn('/x "${ENGINE_EXE_NAME}"', files[0])
        self.assertLess(stage.index("!insertmacro StageEngine"), stage.index(files[0]))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "engine").mkdir()
            (root / "engine/test.exe").write_bytes(b"fixture")
            binary = compile_fixture(root, r'''
!define ARTIFACT_DIR "."
!define ENGINE_EXE_NAME "test.exe"
!include "stage-engine.nsh"
Var StageDir
!macro InstallerStartup Text
  StrCmp $EngineWriteAttempt 2 0 +3
  IfFileExists "$EXEDIR\temporary" 0 +2
  RMDir "$StageDir\engine\test.exe"
!macroend
Section
  StrCpy $StageDir "$EXEDIR\stage"
  !insertmacro StageEngine
  SetErrorLevel $EngineWriteAttempt
  Quit
engine_write_failed:
  IntOp $0 $EngineWriteAttempt + 10
  SetErrorLevel $0
  Quit
stage_failed:
  SetErrorLevel 99
SectionEnd
''')
            target = root / "stage/engine/test.exe"
            target.mkdir(parents=True)
            for expected in (13, 2, 1):
                if expected == 2:
                    (root / "temporary").touch()
                run = subprocess.run([binary], cwd=root, timeout=15)
                self.assertEqual(run.returncode, expected)
                if expected == 13:
                    self.assertTrue(target.is_dir())
                else:
                    self.assertEqual(target.read_bytes(), b"fixture")
                    target.unlink()


if __name__ == "__main__":
    if os.name != "nt" or not COMPILER.is_file():
        raise SystemExit("Windows NSIS compiler required for installer verification")
    unittest.main()
