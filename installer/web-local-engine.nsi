Unicode True
RequestExecutionLevel user
SetCompressor zlib

!include "MUI2.nsh"
!include "LogicLib.nsh"

!ifndef ARTIFACT_DIR
  !error "ARTIFACT_DIR is required"
!endif
!ifndef HELPER_PATH
  !error "HELPER_PATH is required"
!endif
!ifndef HELPER_DIR
  !error "HELPER_DIR is required"
!endif
!ifndef OUTPUT_FILE
  !error "OUTPUT_FILE is required"
!endif
!ifndef ENGINE_EXE_NAME
  !error "ENGINE_EXE_NAME is required"
!endif
!ifndef ENGINE_VERSION
  !error "ENGINE_VERSION is required"
!endif
!ifndef ICON_PATH
  !error "ICON_PATH is required"
!endif
; Brand from configs\brand.json, passed by scripts\build_web_local_engine_installer_poc.ps1.
; It appears only in the connect shortcut and the publisher; the program name stays unbranded.
!ifndef BRAND_NAME
  !error "BRAND_NAME is required"
!endif

; The program name carries no brand. Brand text comes only from BRAND_NAME,
; which the build script passes, so a brand change needs no edit here.
!define PRODUCT_NAME "음성 분석"
; PRODUCT_KEY, install folders and the engine exe keep their original names so
; upgrades still find and replace earlier installs.
!define PRODUCT_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\BarorokLocalEngine"
!define START_MENU_DIR "음성 분석"
; Start menu folder and shortcut names used by releases up to
; 0.1.8-beta-20261020. They are historical file names, not the current brand.
!define LEGACY_START_MENU_DIR "바로록 로컬 엔진"
!define INSTALL_MARKER ".barorok-install-owned"
!define TRANSACTION_MARKER ".barorok-transaction-pending"
!define UNINSTALL_MARKER ".barorok-uninstall-pending"
!define INSTALLER_MUTEX "Local\BarorokLocalEngineInstaller"
!define WEB_PROTOCOL_SCHEME "lmo-meeting"
!define WEB_PROTOCOL_KEY "Software\Classes\${WEB_PROTOCOL_SCHEME}"
!define WEB_PROTOCOL_OWNER "BarorokLocalEngine"
!define WEB_PROTOCOL_NAME "URL:음성 분석 연결"

Name "${PRODUCT_NAME}"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\Barorok\LocalEngine"
Icon "${ICON_PATH}"
UninstallIcon "${ICON_PATH}"
ShowInstDetails show
ShowUninstDetails show

!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!ifdef INSTALLER_DIAGNOSTICS
!define MUI_CUSTOMFUNCTION_ABORT InstallerDiagnosticCancelled
!endif
!insertmacro MUI_LANGUAGE "Korean"

Var StageDir
!include "stage-engine.nsh"
Var StageFailureMessage
Var RollbackDir
Var EngineExe
Var PreflightResult
Var PreflightDecision
Var PreflightExit
Var PreflightAction
Var PreflightFreeSpaceGb
Var PreflightFreeSpaceDrive
Var RequestGeneration
Var HadPreviousInstall
Var PreviousStopped
Var EngineStopDeferred
Var PreviousEngineHint
Var PreflightStopOption
Var PreviousMoved
Var StageActivated
Var InstallerMutex
Var InstalledHelper
Var CleanupTarget
Var CleanupExit
Var CleanupManifest
Var ProgramStateHint
Var FolderCheckMessage

!define INSTALLER_STARTUP_TRACE
!define INSTALLER_PREPARATION
!include "startup-log.nsh"
!include "preparation.nsh"
!include "diagnostic-log.nsh"
!include "process-observer.nsh"

!macro RemoveLegacyStartMenuEntries
  Delete "$SMPROGRAMS\${LEGACY_START_MENU_DIR}\로컬 엔진 시작.lnk"
  Delete "$SMPROGRAMS\${LEGACY_START_MENU_DIR}\바로록 연결.lnk"
  Delete "$SMPROGRAMS\${LEGACY_START_MENU_DIR}\로컬 엔진 종료.lnk"
  Delete "$SMPROGRAMS\${LEGACY_START_MENU_DIR}\제거.lnk"
  RMDir "$SMPROGRAMS\${LEGACY_START_MENU_DIR}"
!macroend

; The connect shortcut carries the brand, which can change between releases,
; so each install records the exact name and later runs remove only that file
; ("음성 분석" is a common folder name another program might also use).
!macro RemoveRecordedConnectShortcut
  ReadRegStr $2 HKCU "${PRODUCT_KEY}" "ConnectShortcut"
  StrCpy $3 $2 "" -7
  ${If} $3 == " 연결.lnk"
    Delete "$SMPROGRAMS\${START_MENU_DIR}\$2"
  ${EndIf}
!macroend

Function RegisterWebProtocol
  ; The handler belongs to this user. Never replace an unrelated registration
  ; (including one supplied by the machine) with the same scheme name.
  ReadRegStr $0 HKCU "${WEB_PROTOCOL_KEY}" "LMOInstallerOwner"
  ${If} $0 == "${WEB_PROTOCOL_OWNER}"
    ReadRegStr $1 HKCU "${WEB_PROTOCOL_KEY}\shell\open\command" ""
    ${If} $1 != '"$EngineExe" --web-start "%1"'
    ${AndIf} $1 != ""
      Goto protocol_conflict
    ${EndIf}
  ${Else}
    ClearErrors
    EnumRegValue $0 HKCR "${WEB_PROTOCOL_SCHEME}" 0
    IfErrors 0 protocol_conflict
    ClearErrors
    EnumRegKey $0 HKCR "${WEB_PROTOCOL_SCHEME}" 0
    IfErrors 0 protocol_conflict
  ${EndIf}
  ClearErrors
  WriteRegStr HKCU "${WEB_PROTOCOL_KEY}" "LMOInstallerOwner" "${WEB_PROTOCOL_OWNER}"
  WriteRegStr HKCU "${WEB_PROTOCOL_KEY}" "" "${WEB_PROTOCOL_NAME}"
  IfErrors protocol_registration_failed
  WriteRegStr HKCU "${WEB_PROTOCOL_KEY}\shell\open\command" "" '"$EngineExe" --web-start "%1"'
  IfErrors protocol_registration_failed
  ; Publish the protocol flag only after its command was written successfully.
  WriteRegStr HKCU "${WEB_PROTOCOL_KEY}" "URL Protocol" ""
  IfErrors protocol_registration_failed
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  Return
protocol_conflict:
  DetailPrint "웹 연결 주소가 이미 다른 프로그램에 등록되어 있어 시작 메뉴에서 연결할 수 있습니다."
  Return
protocol_registration_failed:
  DetailPrint "웹 연결 주소를 등록하지 못했습니다. 시작 메뉴에서 연결할 수 있습니다."
FunctionEnd

Function un.RemoveWebProtocol
  ReadRegStr $0 HKCU "${WEB_PROTOCOL_KEY}" "LMOInstallerOwner"
  ReadRegStr $1 HKCU "${WEB_PROTOCOL_KEY}\shell\open\command" ""
  ${If} $0 == "${WEB_PROTOCOL_OWNER}"
    ; An interrupted registration can leave our owner marker before its
    ; command exists. A different nonempty command belongs to its new owner.
    ${If} $1 != '"$EngineExe" --web-start "%1"'
    ${AndIf} $1 != ""
      Return
    ${EndIf}
    DeleteRegValue HKCU "${WEB_PROTOCOL_KEY}\shell\open\command" ""
    DeleteRegKey /ifempty HKCU "${WEB_PROTOCOL_KEY}\shell\open\command"
    DeleteRegKey /ifempty HKCU "${WEB_PROTOCOL_KEY}\shell\open"
    DeleteRegKey /ifempty HKCU "${WEB_PROTOCOL_KEY}\shell"
    DeleteRegValue HKCU "${WEB_PROTOCOL_KEY}" "URL Protocol"
    DeleteRegValue HKCU "${WEB_PROTOCOL_KEY}" "LMOInstallerOwner"
    ReadRegStr $0 HKCU "${WEB_PROTOCOL_KEY}" ""
    ${If} $0 == "${WEB_PROTOCOL_NAME}"
      DeleteRegValue HKCU "${WEB_PROTOCOL_KEY}" ""
    ${EndIf}
    DeleteRegKey /ifempty HKCU "${WEB_PROTOCOL_KEY}"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${EndIf}
FunctionEnd

; Capture ERROR_ALREADY_EXISTS inside the same System call. A separate
; GetLastError call observes errors from the plugin loader instead.
!macro OpenInstallerMutex
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "${INSTALLER_MUTEX}") p.r0 ?e'
  Pop $1
  StrCpy $InstallerMutex $0
!macroend

!macro ReleaseDuplicateHandle
  ; An already-open object still returned a handle. Do not let a warning
  ; dialog keep that object alive after the original owner exits.
  System::Call 'kernel32::CloseHandle(p $InstallerMutex)'
  StrCpy $InstallerMutex 0
!macroend

Function AcquireInstallerMutex
  !insertmacro OpenInstallerMutex
  ${If} $InstallerMutex == 0
    !insertmacro InstallerDiagnosticError "INSTALL_LOCK_FAILED" "설치 잠금 생성 실패"
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "설치 잠금을 만들지 못했습니다. 잠시 후 다시 시도해 주세요.$InstallerStartupHint" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${EndIf}
  ${If} $1 == 183
    !insertmacro ReleaseDuplicateHandle
    !insertmacro InstallerDiagnosticError "INSTALL_ALREADY_RUNNING" "다른 설치 또는 제거가 진행 중"
    SetErrorLevel 20
    MessageBox MB_OK|MB_ICONSTOP "이미 설치 또는 제거 중입니다. 먼저 열린 창에서 작업을 마쳐 주세요.$InstallerStartupHint" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${EndIf}
FunctionEnd

Function .onGUIEnd
  Call CloseInstallerEngineHandle
  GetErrorLevel $InstallerStartupExit
  !insertmacro InstallerStartup "installer.gui.end exit=$InstallerStartupExit first_failure=$InstallerStartupFirstFailure"
!ifdef INSTALLER_DIAGNOSTICS
  GetErrorLevel $InstallerDiagnosticExitCode
  !insertmacro InstallerDiagnostic "installer.gui.end exit=$InstallerDiagnosticExitCode errors=$InstallerDiagnosticErrorCount first-error=$InstallerDiagnosticFirstError"
!endif
  ${If} $InstallerMutex != 0
    System::Call 'kernel32::CloseHandle(p $InstallerMutex)'
  ${EndIf}
FunctionEnd

Function RunInstallerPreflight
  !insertmacro InstallerDiagnostic "preflight.begin generation=$RequestGeneration"
  Delete "$PreflightResult"
  Delete "$PreflightDecision"
  StrCpy $PreflightStopOption ""
  ${If} ${FileExists} "$INSTDIR\${INSTALL_MARKER}"
  ${AndIf} ${FileExists} "$EngineExe"
    StrCpy $PreflightStopOption "--defer-own-engine-stop"
  ${EndIf}
  !insertmacro InstallerStartup "preflight.begin program=barorok-installer-preflight.exe"
  !insertmacro RunInstallerChild "preflight" "$PLUGINSDIR\barorok-installer-preflight.exe" '--manifest "$PLUGINSDIR\poc-manifest.json" --result-json "$PreflightResult" --decision-ini "$PreflightDecision" --request-generation $RequestGeneration $PreflightStopOption' ${INSTALLER_HELPER_START_MS} $PreflightExit
  StrCpy $PreflightAction "none"
  StrCpy $PreflightFreeSpaceGb ""
  StrCpy $PreflightFreeSpaceDrive ""
  IfFileExists "$PreflightDecision" decision_ready
  !insertmacro InstallerStartup "preflight.decision.missing"
  Goto done
decision_ready:
  ReadINIStr $PreflightAction "$PreflightDecision" "preflight" "primary_action"
  ReadINIStr $PreflightFreeSpaceGb "$PreflightDecision" "preflight" "free_space_gb"
  ReadINIStr $PreflightFreeSpaceDrive "$PreflightDecision" "preflight" "free_space_drive"
  ; Optional keys are absent on most runs; do not leave their error flag behind.
  ClearErrors
done:
  !insertmacro InstallerStartup "preflight.end exit=$PreflightExit"
  !insertmacro InstallerDiagnostic "preflight.end exit=$PreflightExit action=$PreflightAction"
FunctionEnd

; Say what is on disk now. A failed rollback can leave the new version in
; place, so "nothing was changed" is not always true.
Function DescribeProgramState
  ${If} ${FileExists} "$INSTDIR\${INSTALL_MARKER}"
  ${AndIfNot} ${FileExists} "$INSTDIR\${TRANSACTION_MARKER}"
  ${AndIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_MARKER}"
    StrCpy $ProgramStateHint "기존 프로그램 파일은 그대로 있습니다."
    !insertmacro InstallerStartup "program.state installed"
  ${ElseIf} ${FileExists} "$RollbackDir\${INSTALL_MARKER}"
    StrCpy $ProgramStateHint "이전 버전을 아직 되돌리지 못했습니다. 이전 버전 파일은 따로 보관되어 있고, 설치 파일을 다시 실행하면 먼저 되돌립니다. 그 전에는 음성 분석 프로그램이 열리지 않을 수 있습니다."
    !insertmacro InstallerStartup "program.state previous_not_restored"
  ${Else}
    StrCpy $ProgramStateHint "설치하다 만 파일이 남아 있을 수 있습니다. 설치 파일을 다시 실행하면 먼저 정리합니다."
    !insertmacro InstallerStartup "program.state unfinished"
  ${EndIf}
  StrCpy $ProgramStateHint "$ProgramStateHint$\r$\n회의 기록과 설정은 보존했습니다."
FunctionEnd

; The helper refuses a folder with 2. Any other failure means that the check
; itself did not finish, which says nothing about the files in the folder.
!macro DescribeFolderCheck RefusedText
  ${If} $CleanupExit == ""
  ${OrIf} $CleanupExit == 0
  ${OrIf} $CleanupExit == 2
    StrCpy $FolderCheckMessage "${RefusedText}"
  ${Else}
    StrCpy $FolderCheckMessage "설치 폴더를 끝까지 확인하지 못해 설치를 중단했습니다. 잠시 후 설치 파일을 다시 실행하고, 계속되면 설치 기록과 함께 관리자에게 문의해 주세요."
  ${EndIf}
!macroend

; The frozen helpers must start on slower PCs before their probes can run.
!define ENGINE_STOP_CHILD_TIMEOUT_MS 120000

Function StopInstalledEngine
  StrCpy $EngineStopDeferred 0
  !insertmacro RunInstallerChild "engine.stop.check" "$PLUGINSDIR\barorok-installer-preflight.exe" '--probe-stopped-engine' ${ENGINE_STOP_CHILD_TIMEOUT_MS} $0
  ${If} $0 == 0
    Return
  ${EndIf}
  IfFileExists "$EngineExe" 0 defer_stop
  !insertmacro InstallerDiagnostic "engine.stop.begin exe=$EngineExe"
  !insertmacro InstallerStartup "engine.stop.begin program=${ENGINE_EXE_NAME}"
  !insertmacro RunInstallerChild "engine.stop" "$EngineExe" '--stop-if-idle' ${ENGINE_STOP_CHILD_TIMEOUT_MS} $0
  !insertmacro InstallerStartup "engine.stop.end exit=$0"
  !insertmacro InstallerDiagnostic "engine.stop.end exit=$0"
  ${If} $0 == 0
    StrCpy $PreviousStopped 1
    Call WaitForEngineStopped
    Return
  ${EndIf}
  ; Without an acknowledgement the old engine may already have exited. Confirm
  ; its idle port and absent mutex before changing any installed files.
  !insertmacro RunInstallerChild "engine.stop.recheck" "$PLUGINSDIR\barorok-installer-preflight.exe" '--probe-stopped-engine --wait-for-stop' ${ENGINE_STOP_CHILD_TIMEOUT_MS} $0
  ${If} $0 == 0
    ; Leave PreviousStopped unchanged for cleanup with the old files in place.
    ; The old engine may have been off before this installation started.
    Return
  ${EndIf}
defer_stop:
  StrCpy $EngineStopDeferred 1
  !insertmacro InstallerStartup "engine.stop.deferred exit=$0"
FunctionEnd

Function AbortDeferredEngineStop
  !insertmacro InstallerDiagnosticError "ENGINE_STOP_DEFERRED" "기존 엔진의 안전한 종료를 확인하지 못해 설치를 보류했습니다."
  Call DescribeProgramState
  SetErrorLevel 31
  MessageBox MB_OK|MB_ICONINFORMATION "진행 중인 분석이나 모델 받기를 마친 뒤 설치 파일을 다시 실행해 주세요. 이전 버전에서 설치가 계속 보류되면 시작 메뉴에서 ‘음성 분석 종료’를 선택한 뒤 다시 실행해 주세요.$\r$\n$\r$\n$ProgramStateHint$InstallerStartupHint${INSTALLER_DIAGNOSTIC_SUFFIX}" /SD IDOK
  !insertmacro InstallerDiagnosticAbort
FunctionEnd

Function WaitForEngineStopped
  !insertmacro RunInstallerChild "engine.stop.probe" "$PLUGINSDIR\barorok-installer-preflight.exe" '--probe-stopped-engine --wait-for-stop' ${ENGINE_STOP_CHILD_TIMEOUT_MS} $1
  !insertmacro InstallerDiagnostic "engine.stop.probe exit=$1"
  ${If} $1 == 0
    Return
  ${EndIf}
  !insertmacro InstallerStartup "engine.stop.probe.failed program=barorok-installer-preflight.exe exit=$1"
  !insertmacro InstallerDiagnosticError "ENGINE_STOP_TIMEOUT" "종료 확인 실패 probe-exit=$1"
  !insertmacro InstallerDiagnosticEngineReport "engine.stop.timeout" "$EngineExe"
  Call DescribeProgramState
  SetErrorLevel 30
  MessageBox MB_OK|MB_ICONSTOP "음성 분석 프로그램 종료가 완료되지 않았습니다. 잠시 후 다시 실행하고, 계속되면 컴퓨터를 다시 시작한 뒤 설치 파일을 다시 실행해 주세요.$\r$\n$\r$\n$ProgramStateHint$InstallerStartupHint${INSTALLER_DIAGNOSTIC_SUFFIX}" /SD IDOK
  !insertmacro InstallerDiagnosticAbort
FunctionEnd

Function CleanupOwnedTree
  !insertmacro InstallerDiagnostic "cleanup.begin target=$CleanupTarget"
  !insertmacro InstallerStartup "program.cleanup.begin program=barorok-installer-preflight.exe"
  ClearErrors
  !insertmacro RunInstallerChild "program.cleanup" "$PLUGINSDIR\barorok-installer-preflight.exe" '--cleanup-owned-tree "$CleanupTarget" --manifest "$CleanupManifest"' 180000 $CleanupExit
  !insertmacro InstallerStartup "program.cleanup.end exit=$CleanupExit"
  !insertmacro InstallerDiagnostic "cleanup.end exit=$CleanupExit"
FunctionEnd

Function ValidateOwnedTree
  !insertmacro InstallerDiagnostic "validate.begin target=$CleanupTarget"
  !insertmacro InstallerStartup "program.validate.begin program=barorok-installer-preflight.exe"
  ClearErrors
  !insertmacro RunInstallerChild "program.validate" "$PLUGINSDIR\barorok-installer-preflight.exe" '--validate-owned-tree "$CleanupTarget" --manifest "$CleanupManifest"' 180000 $CleanupExit
  !insertmacro InstallerStartup "program.validate.end exit=$CleanupExit"
  !insertmacro InstallerDiagnostic "validate.end exit=$CleanupExit"
FunctionEnd

Function ValidateCompleteStage
  !insertmacro InstallerDiagnostic "stage.validate.begin target=$CleanupTarget"
  !insertmacro InstallerStartup "stage.validate.begin program=barorok-installer-preflight.exe"
  ClearErrors
  !insertmacro RunInstallerChild "stage.validate" "$PLUGINSDIR\barorok-installer-preflight.exe" '--validate-owned-tree "$CleanupTarget" --manifest "$CleanupManifest" --require-complete-tree --require-transaction-marker' 180000 $CleanupExit
  !insertmacro InstallerStartup "stage.validate.end exit=$CleanupExit"
  !insertmacro InstallerDiagnostic "stage.validate.end exit=$CleanupExit"
FunctionEnd

; Restore first and remove afterwards. Removal runs the helper and deletes
; hundreds of megabytes, so a slow PC could time out there and never get the
; previous version back. These renames need neither.
Var SetAsideFailed
Var MoveAttemptsLeft
; A scan or an engine that has just stopped can hold a folder for a moment.
; The error flag is set only when every attempt failed.
!macro MoveProgramFolder From To
  StrCpy $MoveAttemptsLeft 5
  ${Do}
    ClearErrors
    Rename "${From}" "${To}"
    ${IfNot} ${Errors}
      ${ExitDo}
    ${EndIf}
    IntOp $MoveAttemptsLeft $MoveAttemptsLeft - 1
    ${If} $MoveAttemptsLeft > 0
      Sleep 1000
    ${EndIf}
  ${LoopUntil} $MoveAttemptsLeft == 0
  ClearErrors
  ${If} $MoveAttemptsLeft == 0
    SetErrors
  ${EndIf}
!macroend

Function SetAsideUnfinishedProgram
  StrCpy $SetAsideFailed 0
  !insertmacro MoveProgramFolder "$INSTDIR" "$StageDir"
  ${IfNot} ${Errors}
    !insertmacro InstallerStartup "rollback.unfinished.set_aside"
    Return
  ${EndIf}
  ; The folder can be held open, for example by a scan. Remove the files instead.
  !insertmacro InstallerStartup "rollback.unfinished.set_aside_failed"
  StrCpy $CleanupTarget "$INSTDIR"
  StrCpy $CleanupManifest "$INSTDIR\poc-manifest.json"
  Call CleanupOwnedTree
  ${If} $CleanupExit != 0
    StrCpy $SetAsideFailed 1
  ${EndIf}
FunctionEnd

Function RemoveSetAsideProgram
  StrCpy $SetAsideFailed 0
  ${IfNot} ${FileExists} "$StageDir\*.*"
    Return
  ${EndIf}
  StrCpy $CleanupTarget "$StageDir"
  StrCpy $CleanupManifest "$StageDir\poc-manifest.json"
  Call CleanupOwnedTree
  ${If} $CleanupExit != 0
    StrCpy $SetAsideFailed 1
    !insertmacro InstallerStartup "rollback.unfinished.cleanup_failed exit=$CleanupExit"
  ${EndIf}
FunctionEnd

Function RecoverInterruptedTransaction
  !insertmacro InstallerStartup "recovery.begin"
  !insertmacro InstallerDiagnostic "recovery.begin"
  IfFileExists "$INSTDIR\${UNINSTALL_MARKER}" 0 recovery_check_stage
  ClearErrors
  !insertmacro InstallerStartup "recovery.uninstall.begin program=barorok-installer-preflight.exe"
  !insertmacro RunInstallerChild "recovery.uninstall" "$PLUGINSDIR\barorok-installer-preflight.exe" '--cleanup-uninstall-tombstone "$INSTDIR"' 180000 $CleanupExit
  !insertmacro InstallerStartup "recovery.uninstall.end exit=$CleanupExit"
  ${If} $CleanupExit != 0
    Goto recovery_failed
  ${EndIf}

recovery_check_stage:
  ClearErrors
  RMDir "$StageDir"
  RMDir "$RollbackDir"
  RMDir "$INSTDIR"
  ClearErrors
  ; A setup that stopped between its two moves left no program folder. Bring the
  ; previous version back before the staged files, whose removal can be slow.
  ${IfNot} ${FileExists} "$INSTDIR\*.*"
  ${AndIf} ${FileExists} "$RollbackDir\${INSTALL_MARKER}"
    StrCpy $CleanupTarget "$RollbackDir"
    StrCpy $CleanupManifest "$RollbackDir\poc-manifest.json"
    Call ValidateOwnedTree
    ${If} $CleanupExit != 0
      Goto recovery_unsafe_rollback
    ${EndIf}
    !insertmacro MoveProgramFolder "$RollbackDir" "$INSTDIR"
    IfErrors recovery_failed
    !insertmacro InstallerStartup "recovery.previous_restored"
  ${EndIf}
  IfFileExists "$StageDir\*.*" 0 recovery_check_current
  IfFileExists "$StageDir\${INSTALL_MARKER}" 0 recovery_unsafe_stage
  StrCpy $CleanupTarget "$StageDir"
  StrCpy $CleanupManifest "$PLUGINSDIR\poc-manifest.json"
  IfFileExists "$StageDir\poc-manifest.json" 0 +2
  StrCpy $CleanupManifest "$StageDir\poc-manifest.json"
  Call ValidateOwnedTree
  ${If} $CleanupExit != 0
    Goto recovery_unsafe_stage
  ${EndIf}
  Call CleanupOwnedTree
  ${If} $CleanupExit != 0
    Goto recovery_failed
  ${EndIf}

recovery_check_current:
  IfFileExists "$INSTDIR\*.*" 0 recovery_check_rollback
  IfFileExists "$INSTDIR\${INSTALL_MARKER}" 0 recovery_unsafe_current
  StrCpy $CleanupTarget "$INSTDIR"
  StrCpy $CleanupManifest "$INSTDIR\poc-manifest.json"
  Call ValidateOwnedTree
  ${If} $CleanupExit != 0
    Goto recovery_unsafe_current
  ${EndIf}

recovery_check_rollback:
  IfFileExists "$RollbackDir\*.*" 0 recovery_pending_without_rollback
  IfFileExists "$RollbackDir\${INSTALL_MARKER}" 0 recovery_unsafe_rollback
  StrCpy $CleanupTarget "$RollbackDir"
  StrCpy $CleanupManifest "$RollbackDir\poc-manifest.json"
  Call ValidateOwnedTree
  ${If} $CleanupExit != 0
    Goto recovery_unsafe_rollback
  ${EndIf}
  IfFileExists "$INSTDIR\*.*" recovery_current_and_rollback recovery_restore_only

recovery_restore_only:
  !insertmacro MoveProgramFolder "$RollbackDir" "$INSTDIR"
  IfErrors recovery_failed
  Goto recovery_done

recovery_current_and_rollback:
  IfFileExists "$INSTDIR\${TRANSACTION_MARKER}" recovery_restore_interrupted recovery_cleanup_committed_rollback

recovery_restore_interrupted:
  Call StopInstalledEngine
  ${If} $EngineStopDeferred == 1
    Call AbortDeferredEngineStop
  ${EndIf}
  ; The previous version was validated just above and has not been touched.
  Call SetAsideUnfinishedProgram
  ${If} $SetAsideFailed == 1
    Goto recovery_failed
  ${EndIf}
  !insertmacro MoveProgramFolder "$RollbackDir" "$INSTDIR"
  IfErrors recovery_failed
  !insertmacro InstallerStartup "recovery.previous_restored"
  ; The new files are staged in this folder next, so it must be empty.
  Call RemoveSetAsideProgram
  ${If} $SetAsideFailed == 1
    Goto recovery_failed
  ${EndIf}
  Goto recovery_done

recovery_cleanup_committed_rollback:
  StrCpy $CleanupTarget "$RollbackDir"
  StrCpy $CleanupManifest "$RollbackDir\poc-manifest.json"
  Call CleanupOwnedTree
  ${If} $CleanupExit != 0
    Goto recovery_failed
  ${EndIf}
  Goto recovery_done

recovery_pending_without_rollback:
  IfFileExists "$INSTDIR\${TRANSACTION_MARKER}" 0 recovery_done
  Call StopInstalledEngine
  ${If} $EngineStopDeferred == 1
    Call AbortDeferredEngineStop
  ${EndIf}
  StrCpy $CleanupTarget "$INSTDIR"
  StrCpy $CleanupManifest "$INSTDIR\poc-manifest.json"
  Call CleanupOwnedTree
  ${If} $CleanupExit != 0
    Goto recovery_failed
  ${EndIf}
  Goto recovery_done

recovery_unsafe_stage:
  !insertmacro InstallerDiagnosticError "RECOVERY_UNSAFE_STAGE" "임시 설치 폴더 소유권/검증 실패 exit=$CleanupExit"
  !insertmacro DescribeFolderCheck "이전 임시 설치 폴더의 소유권을 확인할 수 없어 설치를 중단했습니다."
  MessageBox MB_OK|MB_ICONSTOP "$FolderCheckMessage$InstallerStartupHint" /SD IDOK
  Goto recovery_abort
recovery_unsafe_current:
  !insertmacro InstallerDiagnosticError "RECOVERY_UNSAFE_CURRENT" "현재 프로그램 폴더 소유권/검증 실패 exit=$CleanupExit"
  !insertmacro DescribeFolderCheck "설치 위치에 이 설치 프로그램이 만들지 않은 파일이 있어 덮어쓰지 않았습니다."
  MessageBox MB_OK|MB_ICONSTOP "$FolderCheckMessage$InstallerStartupHint" /SD IDOK
  Goto recovery_abort
recovery_unsafe_rollback:
  !insertmacro InstallerDiagnosticError "RECOVERY_UNSAFE_ROLLBACK" "복원 폴더 소유권/검증 실패 exit=$CleanupExit"
  !insertmacro DescribeFolderCheck "이전 복구 폴더의 소유권을 확인할 수 없어 설치를 중단했습니다."
  MessageBox MB_OK|MB_ICONSTOP "$FolderCheckMessage$InstallerStartupHint" /SD IDOK
  Goto recovery_abort
recovery_failed:
  !insertmacro InstallerDiagnosticError "RECOVERY_FAILED" "설치 전 복구 실패 exit=$CleanupExit"
  Call DescribeProgramState
  MessageBox MB_OK|MB_ICONSTOP "중단됐던 이전 설치를 정리하지 못해 새 설치를 시작하지 않았습니다.$\r$\n$\r$\n$ProgramStateHint$\r$\n계속되면 설치 기록과 함께 관리자에게 문의해 주세요.$InstallerStartupHint" /SD IDOK
recovery_abort:
  SetErrorLevel 30
  !insertmacro InstallerDiagnosticAbort
recovery_done:
  !insertmacro InstallerStartup "recovery.ready"
  !insertmacro InstallerDiagnostic "recovery.end"
FunctionEnd

Function .onInit
  SetShellVarContext current
  Call InitInstallerStartup
!ifdef INSTALLER_DIAGNOSTICS
  Call InitInstallerDiagnostic
!endif
  Call AcquireInstallerMutex
  Call ShowPreparation
  !insertmacro InstallerStartup "extract.begin"
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Barorok\LocalEngine"
  StrCpy $StageDir "$LOCALAPPDATA\Programs\Barorok\.LocalEngine-stage"
  StrCpy $RollbackDir "$LOCALAPPDATA\Programs\Barorok\.LocalEngine-rollback"
  StrCpy $EngineExe "$INSTDIR\engine\${ENGINE_EXE_NAME}"
  StrCpy $RequestGeneration 1
  StrCpy $HadPreviousInstall 0
  StrCpy $PreviousStopped 0
  StrCpy $PreviousEngineHint ""
  StrCpy $PreviousMoved 0
  StrCpy $StageActivated 0
  !insertmacro InstallerDiagnostic "init.paths install=$INSTDIR stage=$StageDir rollback=$RollbackDir"
!ifdef INSTALLER_DIAGNOSTICS
  ${If} ${FileExists} "$EngineExe"
    !insertmacro InstallerDiagnostic "init.existing-engine-file=true"
  ${Else}
    !insertmacro InstallerDiagnostic "init.existing-engine-file=false (이 실행의 설치 시작 전)"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\${TRANSACTION_MARKER}"
    !insertmacro InstallerDiagnostic "init.pending-transaction=true"
  ${Else}
    !insertmacro InstallerDiagnostic "init.pending-transaction=false"
  ${EndIf}
!endif

  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  ; Setup calls this helper about ten times. The one-file build unpacks itself
  ; on every start, so unpack the folder build once here. The installed copy
  ; stays one file because the uninstaller removes it by name.
  ClearErrors
  File /r "${HELPER_DIR}\*.*"
  File /oname=poc-manifest.json "${ARTIFACT_DIR}\poc-manifest.json"
  ; A helper with a missing file would only fail much later, as a timeout.
  ${If} ${Errors}
    !insertmacro InstallerDiagnosticError "SETUP_EXTRACT_FAILED" "설치 점검 도구 압축 해제 실패"
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "설치 준비 파일을 모두 풀지 못해 설치를 중단했습니다. 기존 프로그램과 회의 기록은 바꾸지 않았습니다. C 드라이브의 남은 공간을 확인한 뒤 설치 파일을 다시 실행해 주세요.$InstallerStartupHint" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${EndIf}
!ifdef INSTALLER_DIAGNOSTICS
  File /oname=barorok-installer-diagnostic-report.exe "${DIAGNOSTIC_REPORT_PATH}"
!endif
  !insertmacro InstallerDiagnostic "init.helper.extracted dir=$PLUGINSDIR"
  !insertmacro InstallerDiagnosticFile "$PLUGINSDIR\barorok-installer-preflight.exe"
  StrCpy $PreflightResult "$PLUGINSDIR\preflight-result.json"
  StrCpy $PreflightDecision "$PLUGINSDIR\preflight-decision.ini"
  !insertmacro InstallerStartup "extract.end"
  !insertmacro PreparationStatus "기존 설치 확인 중…"
  Call RecoverInterruptedTransaction

  !insertmacro PreparationStatus "설치 환경 점검 중…"
  Call RunInstallerPreflight
  Call ClosePreparation
  ${If} $PreflightExit == 0
    Goto preflight_ready
  ${ElseIf} $PreflightExit == 10
    ${If} $PreflightAction == "stop_local_engine_and_retry"
      Goto running_engine_missing
    ${EndIf}
    IfSilent preflight_ready
    ${If} $PreflightAction == "free_space_and_retry"
      ${If} $PreflightFreeSpaceDrive == ""
        StrCpy $PreflightFreeSpaceDrive "사용자 폴더가 있는"
      ${EndIf}
      ${If} $PreflightFreeSpaceGb != ""
        MessageBox MB_YESNO|MB_ICONEXCLAMATION "음성 분석에 필요한 모델과 회의 작업 파일을 저장할 공간이 부족합니다.$\r$\n$\r$\n$PreflightFreeSpaceDrive 드라이브에서 약 $PreflightFreeSpaceGb GB를 비워 주세요. 설치는 지금 계속하고, 모델을 받거나 회의를 분석하기 전에 비워도 됩니다.$\r$\n$\r$\n설치를 계속할까요? ‘아니요’를 누르면 설치를 멈춥니다." IDYES preflight_ready
      ${Else}
        MessageBox MB_YESNO|MB_ICONEXCLAMATION "음성 분석에 필요한 모델과 회의 작업 파일을 저장할 공간이 부족합니다.$\r$\n$\r$\n$PreflightFreeSpaceDrive 드라이브에서 쓰지 않는 파일을 정리해 주세요. 설치는 지금 계속하고, 모델을 받거나 회의를 분석하기 전에 비워도 됩니다.$\r$\n$\r$\n설치를 계속할까요? ‘아니요’를 누르면 설치를 멈춥니다." IDYES preflight_ready
      ${EndIf}
    ${Else}
      MessageBox MB_YESNO|MB_ICONEXCLAMATION "설치 전 점검 중 일부를 마치지 못했습니다. 설치는 계속할 수 있고, 저장 공간은 모델을 받거나 회의를 분석할 때 다시 확인합니다.$\r$\n$\r$\n설치를 계속할까요?" IDYES preflight_ready
    ${EndIf}
    SetErrorLevel 10
    !insertmacro InstallerStartup "preflight.cancelled"
    !insertmacro InstallerDiagnosticAbort
  ${ElseIf} $PreflightExit == 20
    !insertmacro InstallerDiagnosticError "PREFLIGHT_BLOCKED" "설치 전 점검 차단 exit=$PreflightExit action=$PreflightAction"
    SetErrorLevel 20
    ${If} $PreflightAction == "close_conflicting_app_and_retry"
      MessageBox MB_OK|MB_ICONSTOP "다른 프로그램이 음성 분석 프로그램의 연결(포트 17863)을 쓰고 있습니다. ${BRAND_NAME} 데스크톱 앱 등 열린 프로그램을 닫거나 컴퓨터를 다시 시작한 뒤 다시 실행해 주세요.$InstallerStartupHint" /SD IDOK
    ${ElseIf} $PreflightAction == "free_space_and_retry"
      ${If} $PreflightFreeSpaceDrive == ""
        StrCpy $PreflightFreeSpaceDrive "사용자 폴더가 있는"
      ${EndIf}
      ${If} $PreflightFreeSpaceGb != ""
        MessageBox MB_OK|MB_ICONSTOP "설치와 복구에 필요한 저장 공간이 부족합니다. $PreflightFreeSpaceDrive 드라이브에서 약 $PreflightFreeSpaceGb GB를 비운 뒤 설치 파일을 다시 실행해 주세요.$InstallerStartupHint" /SD IDOK
      ${Else}
        MessageBox MB_OK|MB_ICONSTOP "설치와 복구에 필요한 저장 공간이 부족합니다. 공간을 확보한 뒤 설치 파일을 다시 실행해 주세요.$InstallerStartupHint" /SD IDOK
      ${EndIf}
    ${Else}
      MessageBox MB_OK|MB_ICONSTOP "설치 폴더에 안전하게 쓰고 정리할 수 없습니다. 폴더 권한을 확인한 뒤 다시 실행해 주세요.$InstallerStartupHint" /SD IDOK
    ${EndIf}
    !insertmacro InstallerDiagnosticAbort
  ${ElseIf} $PreflightExit == 30
    !insertmacro InstallerDiagnosticError "PREFLIGHT_RETRY" "설치 전 환경 확인 실패 exit=$PreflightExit action=$PreflightAction"
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "설치 환경을 확인하지 못했습니다. 잠시 후 다시 시도하고, 계속되면 관리자에게 문의해 주세요.$InstallerStartupHint" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${ElseIf} $PreflightExit == "launch_failed"
    !insertmacro InstallerDiagnosticError "PREFLIGHT_LAUNCH_FAILED" "설치 점검 프로그램 실행 실패"
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "설치 점검 도구를 실행하지 못했습니다. 잠시 후 다시 시도해 주세요.$InstallerStartupHint${INSTALLER_DIAGNOSTIC_SUFFIX}" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${ElseIf} $PreflightExit == "timeout"
    !insertmacro InstallerDiagnosticError "PREFLIGHT_TIMEOUT" "설치 전 점검 시간 초과"
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "설치 점검 도구의 응답을 기다리다 설치를 중단했습니다.$InstallerStartupHint" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${ElseIf} $PreflightExit == "job_setup_failed"
  ${OrIf} $PreflightExit == "resume_failed"
  ${OrIf} $PreflightExit == "wait_failed"
  ${OrIf} $PreflightExit == "unexpected_descendants"
    !insertmacro InstallerDiagnosticError "PREFLIGHT_PROCESS_CONTROL_FAILED" "설치 점검 프로세스 제어 실패 status=$PreflightExit"
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "Windows에서 설치 점검 도구의 실행 상태를 안전하게 확인하지 못했습니다.$InstallerStartupHint" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${Else}
    !insertmacro InstallerDiagnosticError "PREFLIGHT_RESULT_INVALID" "설치 점검 결과 확인 실패 exit=$PreflightExit action=$PreflightAction"
    SetErrorLevel 2
    MessageBox MB_OK|MB_ICONSTOP "설치 전 점검 결과를 확인하지 못했습니다. 설치 파일을 다시 받아 실행해 주세요.$InstallerStartupHint${INSTALLER_DIAGNOSTIC_SUFFIX}" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${EndIf}

running_engine_missing:
  !insertmacro InstallerDiagnosticError "ENGINE_FILE_MISSING" "종료 대상 프로그램 파일을 찾을 수 없음"
  SetErrorLevel 30
  MessageBox MB_OK|MB_ICONSTOP "실행 중인 음성 분석 프로그램의 설치 파일을 찾지 못했습니다. 프로그램을 정상 종료한 뒤 다시 실행해 주세요.$InstallerStartupHint" /SD IDOK
  !insertmacro InstallerDiagnosticAbort

preflight_ready:
  !insertmacro InstallerStartup "preflight.ready"
  !insertmacro InstallerDiagnostic "preflight.ready"
FunctionEnd

Function StartRestoredInstallerEngine
  StrCpy $PreviousStopped 0
  StrCpy $ReadinessManifest "$INSTDIR\poc-manifest.json"
  StrCpy $ReadinessStage "rollback.engine.probe"
  !insertmacro StartObservedInstallerEngine "rollback.engine" "$EngineExe"
  Call WaitForInstallerEngine
  ${If} $ReadinessResult == 0
    !insertmacro InstallerStartup "rollback.previous_engine_ready"
  ${Else}
    !insertmacro InstallerStartup "rollback.previous_engine_not_ready result=$ReadinessResult"
    !insertmacro InstallerDiagnosticError "ROLLBACK_PREVIOUS_ENGINE_NOT_READY" "이전 프로그램 파일 복원 후 엔진 응답을 확인하지 못했습니다"
    ; Rollback preserves the old shortcut names, which may use another brand.
    ${If} ${FileExists} "$SMPROGRAMS\${START_MENU_DIR}\음성 분석 시작.lnk"
      StrCpy $PreviousEngineHint "$\r$\n이전 엔진이 다시 연결되지 않으면 Windows 시작 메뉴에서 ‘음성 분석 시작’을 실행해 주세요."
    ${ElseIf} ${FileExists} "$SMPROGRAMS\${LEGACY_START_MENU_DIR}\로컬 엔진 시작.lnk"
      StrCpy $PreviousEngineHint "$\r$\n이전 엔진이 다시 연결되지 않으면 Windows 시작 메뉴에서 ‘로컬 엔진 시작’을 실행해 주세요."
    ${Else}
      StrCpy $PreviousEngineHint "$\r$\n이전 엔진이 다시 연결되지 않으면 Windows 시작 메뉴에서 기존 연결 프로그램을 실행해 주세요."
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "Install"
  SetShellVarContext current
  !insertmacro InstallerStartup "install.begin"
  !insertmacro InstallerDiagnostic "install.begin"

detect_previous:
  IfFileExists "$INSTDIR\*.*" 0 create_stage
  IfFileExists "$INSTDIR\${INSTALL_MARKER}" 0 unsafe_existing_install
  StrCpy $CleanupTarget "$INSTDIR"
  StrCpy $CleanupManifest "$INSTDIR\poc-manifest.json"
  Call ValidateOwnedTree
  ${If} $CleanupExit != 0
    Goto unsafe_existing_install
  ${EndIf}
  StrCpy $HadPreviousInstall 1

create_stage:
  !insertmacro InstallerStartup "stage.copy.begin"
  CreateDirectory "$LOCALAPPDATA\Programs\Barorok"
  CreateDirectory "$StageDir"
  SetOutPath "$StageDir"
  ClearErrors
  FileOpen $0 "$StageDir\${INSTALL_MARKER}" w
  IfErrors stage_failed
  FileWrite $0 "barorok-local-engine-v1"
  IfErrors stage_failed
  FileClose $0
  IfErrors stage_failed
  ClearErrors
  FileOpen $0 "$StageDir\${TRANSACTION_MARKER}" w
  IfErrors stage_failed
  FileWrite $0 "pending"
  IfErrors stage_failed
  FileClose $0
  IfErrors stage_failed
  !insertmacro StageEngine
  File /r /x "poc-manifest.json" /x "${ENGINE_EXE_NAME}" "${ARTIFACT_DIR}\*.*"
  IfErrors stage_failed
  File /oname=poc-manifest.json "${ARTIFACT_DIR}\poc-manifest.json"
  IfErrors stage_failed
  SetOutPath "$StageDir\installer"
  File /oname=barorok-installer-preflight.exe "${HELPER_PATH}"
  IfErrors stage_failed
  SetOutPath "$StageDir"
  WriteUninstaller "$StageDir\Uninstall.exe"
  IfErrors stage_failed
  IfFileExists "$StageDir\engine\${ENGINE_EXE_NAME}" 0 stage_failed
  !insertmacro InstallerStartup "stage.copy.complete"
  SetOutPath "$PLUGINSDIR"
  StrCpy $CleanupTarget "$StageDir"
  StrCpy $CleanupManifest "$StageDir\poc-manifest.json"
  Call ValidateCompleteStage
  ${If} $CleanupExit != 0
    !insertmacro InstallerDiagnosticError "STAGE_VALIDATION_FAILED" "배치 전 프로그램 파일 검증 실패 exit=$CleanupExit"
    StrCpy $StageFailureMessage "압축을 푼 설치 파일을 확인하지 못했습니다. 다른 설치 창을 모두 닫고 다시 시도하세요."
    Goto stage_cleanup
  ${EndIf}

  ${If} $HadPreviousInstall == 1
    StrCpy $CleanupTarget "$INSTDIR"
    StrCpy $CleanupManifest "$INSTDIR\poc-manifest.json"
    Call ValidateOwnedTree
    ${If} $CleanupExit != 0
      Goto unsafe_existing_install
    ${EndIf}
    ; Keep the existing service available while the replacement is staged.
    Call StopInstalledEngine
    ${If} $EngineStopDeferred == 1
      StrCpy $CleanupTarget "$StageDir"
      StrCpy $CleanupManifest "$StageDir\poc-manifest.json"
      Call CleanupOwnedTree
      ${If} $CleanupExit != 0
        Goto recovery_failed
      ${EndIf}
      Call AbortDeferredEngineStop
    ${EndIf}
    !insertmacro InstallerStartup "swap.previous.begin"
    ClearErrors
    Rename "$INSTDIR" "$RollbackDir"
    IfErrors swap_failed
    StrCpy $PreviousMoved 1
  ${EndIf}
  StrCpy $CleanupTarget "$StageDir"
  StrCpy $CleanupManifest "$StageDir\poc-manifest.json"
  Call ValidateCompleteStage
  ${If} $CleanupExit != 0
    !insertmacro InstallerDiagnosticError "STAGE_VALIDATION_FAILED" "활성화 전 프로그램 파일 검증 실패 exit=$CleanupExit"
    StrCpy $StageFailureMessage "교체 직전 설치 파일을 확인하지 못했습니다. 설치 파일을 다시 받아 실행하세요."
    Goto restore_previous
  ${EndIf}
  !insertmacro InstallerStartup "swap.activate.begin"
  ClearErrors
  Rename "$StageDir" "$INSTDIR"
  IfErrors swap_failed
  StrCpy $StageActivated 1
  !insertmacro InstallerStartup "stage.activated"

  !insertmacro InstallerDiagnostic "engine.start.begin exe=$EngineExe previous-install=$HadPreviousInstall"
  !insertmacro InstallerDiagnosticFile "$EngineExe"
  !insertmacro InstallerDiagnosticFile "$INSTDIR\engine\_internal\python312.dll"
  !insertmacro InstallerDiagnosticFile "$INSTDIR\engine\_internal\base_library.zip"
  !insertmacro InstallerStartup "engine.start.begin program=${ENGINE_EXE_NAME}"
  StrCpy $ObservedEngineExit "none"
!ifdef INSTALLER_DIAGNOSTICS
  ClearErrors
  !insertmacro InstallerEngineStart "$EngineExe"
!else
  !insertmacro StartObservedInstallerEngine "engine" "$EngineExe"
!endif
  !insertmacro InstallerDiagnostic "engine.start.requested"
  StrCpy $ReadinessManifest "$PLUGINSDIR\poc-manifest.json"
  StrCpy $ReadinessStage "engine.start.probe"
  !insertmacro InstallerStartup "engine.start.probe.begin program=barorok-installer-preflight.exe"
  Call WaitForInstallerEngine
  ${If} $ReadinessResult != 0
    Goto readiness_failed
  ${EndIf}

  !insertmacro InstallerStartup "engine.start.ready"
  !insertmacro InstallerDiagnostic "engine.start.ready"
  ClearErrors
  Delete "$INSTDIR\${TRANSACTION_MARKER}"
  IfErrors finalize_failed
  IfFileExists "$RollbackDir\${INSTALL_MARKER}" 0 shortcuts
  StrCpy $CleanupTarget "$RollbackDir"
  StrCpy $CleanupManifest "$RollbackDir\poc-manifest.json"
  Call CleanupOwnedTree
  ${If} $CleanupExit != 0
    Goto rollback_cleanup_warning
  ${EndIf}
  Goto shortcuts

rollback_cleanup_warning:
  MessageBox MB_OK|MB_ICONEXCLAMATION "새 버전을 설치했지만 이전 버전 백업 파일을 정리하지 못했습니다. 다음 설치 때 다시 정리합니다." /SD IDOK
  Goto shortcuts

shortcuts:
  ; CreateShortcut inherits OUTDIR. The installer plug-in directory disappears on exit.
  SetOutPath "$INSTDIR"
  CreateDirectory "$SMPROGRAMS\${START_MENU_DIR}"
  ; The web app tells users to run "<brand> 연결" from the Start menu.
  !insertmacro RemoveRecordedConnectShortcut
  ; Every fixed name carries the product name, because "음성 분석" is a common
  ; folder name another program might also use.
  CreateShortcut "$SMPROGRAMS\${START_MENU_DIR}\음성 분석 시작.lnk" "$EngineExe"
  CreateShortcut "$SMPROGRAMS\${START_MENU_DIR}\${BRAND_NAME} 연결.lnk" "$EngineExe" "--pair"
  CreateShortcut "$SMPROGRAMS\${START_MENU_DIR}\음성 분석 종료.lnk" "$EngineExe" "--stop"
  CreateShortcut "$SMPROGRAMS\${START_MENU_DIR}\음성 분석 제거.lnk" "$INSTDIR\Uninstall.exe"
  ; Remove the old folder only after the new shortcuts exist.
  !insertmacro RemoveLegacyStartMenuEntries
  WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayVersion" "${ENGINE_VERSION}"
  WriteRegStr HKCU "${PRODUCT_KEY}" "Publisher" "${BRAND_NAME}"
  WriteRegStr HKCU "${PRODUCT_KEY}" "ConnectShortcut" "${BRAND_NAME} 연결.lnk"
  WriteRegStr HKCU "${PRODUCT_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${PRODUCT_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${PRODUCT_KEY}" "NoRepair" 1
  Call RegisterWebProtocol
  Goto install_done

finalize_failed:
  !insertmacro InstallerDiagnosticError "INSTALL_FINALIZE_FAILED" "엔진 기동 확인 후 설치 완료 표시 처리 실패"
  Goto engine_rollback

readiness_failed:
  ${If} $ObservedEngineExit != "none"
  ${AndIf} $ObservedEngineExit != "launch_failed"
    !insertmacro InstallerStartupFailure "ENGINE_PROCESS_EXITED"
  ${EndIf}
  !insertmacro InstallerStartup "engine.start.not_ready program=barorok-installer-preflight.exe result=$ReadinessResult"
  !insertmacro InstallerDiagnosticError "ENGINE_START_NOT_READY" "배치한 프로그램 시작 확인 실패 attempts=$ReadinessAttempts result=$ReadinessResult"
  ; Read the first engine's state (and any open error dialog) before the rollback stop command runs.
  !insertmacro InstallerDiagnosticEngineReport "engine.start.not-ready" "$EngineExe"

engine_rollback:
  !insertmacro InstallerDiagnostic "rollback.begin activated=$StageActivated previous-moved=$PreviousMoved"
  !insertmacro InstallerStartup "rollback.engine.stop.begin program=${ENGINE_EXE_NAME}"
  Call StopInstalledEngine
  ${If} $EngineStopDeferred == 1
    !insertmacro InstallerStartup "rollback.engine.stop.deferred"
    Call AbortDeferredEngineStop
  ${EndIf}
  !insertmacro InstallerStartup "rollback.engine.stop.complete"
  ${If} $PreviousMoved == 1
    StrCpy $CleanupTarget "$RollbackDir"
    StrCpy $CleanupManifest "$RollbackDir\poc-manifest.json"
    Call ValidateOwnedTree
    ${If} $CleanupExit != 0
      Goto recovery_failed
    ${EndIf}
  ${EndIf}
  ${If} $StageActivated == 1
    Call SetAsideUnfinishedProgram
    ${If} $SetAsideFailed == 1
      Goto recovery_failed
    ${EndIf}
  ${EndIf}
  ${If} $PreviousMoved == 1
    !insertmacro MoveProgramFolder "$RollbackDir" "$INSTDIR"
    IfErrors recovery_failed
    !insertmacro InstallerStartup "rollback.files_restored"
    Call StartRestoredInstallerEngine
  ${EndIf}
  ; The previous version is back. Files left here are removed by the next setup.
  Call RemoveSetAsideProgram
  !insertmacro InstallerStartup "rollback.files_complete"
  SetErrorLevel 30
  MessageBox MB_OK|MB_ICONSTOP "설치를 마무리하지 못해 변경을 되돌렸습니다. 기존 데이터는 보존했습니다.$PreviousEngineHint$InstallerStartupHint${INSTALLER_DIAGNOSTIC_SUFFIX}" /SD IDOK
  !insertmacro InstallerDiagnosticAbort

swap_failed:
  StrCpy $StageFailureMessage "프로그램 폴더를 교체하지 못했습니다. 설치 창을 모두 닫고 다시 시도하세요."
  !insertmacro InstallerDiagnosticError "PROGRAM_SWAP_FAILED" "프로그램 폴더 교체 실패"
  !insertmacro InstallerDiagnostic "install.swap.failed"
restore_previous:
  ; Only pre-activation failures reach this label. Leave any unexpected
  ; destination intact, and never remove it to force a restore.
  ${If} $PreviousMoved == 1
    StrCpy $CleanupTarget "$RollbackDir"
    StrCpy $CleanupManifest "$RollbackDir\poc-manifest.json"
    Call ValidateOwnedTree
    ${If} $CleanupExit != 0
      Goto recovery_failed
    ${EndIf}
    !insertmacro MoveProgramFolder "$RollbackDir" "$INSTDIR"
    IfErrors recovery_failed
    !insertmacro InstallerStartup "rollback.files_restored"
    Call StartRestoredInstallerEngine
  ${EndIf}
  Goto stage_cleanup
engine_write_failed:
  !insertmacro InstallerDiagnosticError "ENGINE_WRITE_FAILED" "엔진 실행 파일 쓰기 실패"
  StrCpy $StageFailureMessage "엔진 실행 파일을 저장할 수 없습니다. 설치 창을 닫고 다시 시도하세요. 계속 실패하면 설치 기록과 함께 관리자에게 문의하세요."
  Goto stage_cleanup
stage_failed:
  !insertmacro InstallerDiagnosticError "PROGRAM_STAGE_FAILED" "설치 파일 준비/배치 실패"
  StrCpy $StageFailureMessage "설치 파일을 안전하게 배치하지 못했습니다."
stage_cleanup:
  SetOutPath "$PLUGINSDIR"
  !insertmacro InstallerDiagnostic "install.stage.failed"
  ${If} $PreviousStopped == 1
  ${AndIf} $HadPreviousInstall == 1
    StrCpy $CleanupTarget "$INSTDIR"
    StrCpy $CleanupManifest "$INSTDIR\poc-manifest.json"
    Call ValidateOwnedTree
    ${If} $CleanupExit != 0
      Goto recovery_failed
    ${EndIf}
    !insertmacro InstallerStartup "rollback.previous_files_retained"
    Call StartRestoredInstallerEngine
  ${EndIf}
  IfFileExists "$StageDir\${INSTALL_MARKER}" 0 install_failed_message
  StrCpy $CleanupTarget "$StageDir"
  StrCpy $CleanupManifest "$PLUGINSDIR\poc-manifest.json"
  IfFileExists "$StageDir\poc-manifest.json" 0 +2
  StrCpy $CleanupManifest "$StageDir\poc-manifest.json"
  Call CleanupOwnedTree
  ${If} $CleanupExit != 0
    !insertmacro InstallerDiagnosticError "STAGE_CLEANUP_FAILED" "임시 설치 폴더 정리 실패 exit=$CleanupExit"
    StrCpy $StageFailureMessage "$StageFailureMessage$\r$\n임시 설치 폴더를 정리하지 못했습니다. 같은 오류가 반복되면 설치 기록과 함께 관리자에게 문의하세요."
  ${EndIf}
install_failed_message:
  SetErrorLevel 30
  ${If} $HadPreviousInstall == 1
    StrCpy $StageFailureMessage "$StageFailureMessage$\r$\n이전 설치는 보존되었습니다."
  ${EndIf}
  MessageBox MB_OK|MB_ICONSTOP "$StageFailureMessage$PreviousEngineHint$InstallerStartupHint${INSTALLER_DIAGNOSTIC_SUFFIX}" /SD IDOK
  !insertmacro InstallerDiagnosticAbort

recovery_failed:
  !insertmacro InstallerDiagnosticError "INSTALL_ROLLBACK_FAILED" "설치 실패 후 복구/정리 실패 exit=$CleanupExit"
  Call DescribeProgramState
  SetErrorLevel 30
  MessageBox MB_OK|MB_ICONSTOP "설치를 마치지 못했습니다.$\r$\n$\r$\n$ProgramStateHint$\r$\n계속되면 설치 기록과 함께 관리자에게 문의해 주세요.$InstallerStartupHint${INSTALLER_DIAGNOSTIC_SUFFIX}" /SD IDOK
  !insertmacro InstallerDiagnosticAbort

unsafe_existing_install:
  !insertmacro InstallerDiagnosticError "INSTALL_UNSAFE_CURRENT" "프로그램 폴더 소유권/검증 실패 exit=$CleanupExit"
  !insertmacro DescribeFolderCheck "설치 위치에 이 설치 프로그램이 만들지 않은 파일이 있어 덮어쓰지 않았습니다."
  SetErrorLevel 20
  MessageBox MB_OK|MB_ICONSTOP "$FolderCheckMessage$InstallerStartupHint" /SD IDOK
  !insertmacro InstallerDiagnosticAbort
unsafe_rollback:
  !insertmacro InstallerDiagnosticError "INSTALL_UNSAFE_ROLLBACK" "복원 폴더 소유권/검증 실패 exit=$CleanupExit"
  SetErrorLevel 20
  MessageBox MB_OK|MB_ICONSTOP "이전 복구 폴더의 소유권을 확인할 수 없어 설치를 중단했습니다.$InstallerStartupHint" /SD IDOK
  !insertmacro InstallerDiagnosticAbort
unsafe_stage:
  !insertmacro InstallerDiagnosticError "INSTALL_UNSAFE_STAGE" "임시 폴더 소유권/검증 실패 exit=$CleanupExit"
  SetErrorLevel 20
  MessageBox MB_OK|MB_ICONSTOP "이전 임시 설치 폴더의 소유권을 확인할 수 없어 설치를 중단했습니다.$InstallerStartupHint" /SD IDOK
  !insertmacro InstallerDiagnosticAbort

install_done:
  !insertmacro InstallerStartup "installer.success"
SectionEnd

Function un.onInit
  SetShellVarContext current
  !insertmacro OpenInstallerMutex
  ${If} $InstallerMutex == 0
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "제거 잠금을 만들지 못했습니다. 잠시 후 다시 시도해 주세요." /SD IDOK
    Abort
  ${EndIf}
  ${If} $1 == 183
    !insertmacro ReleaseDuplicateHandle
    SetErrorLevel 20
    MessageBox MB_OK|MB_ICONSTOP "이미 설치 또는 제거 중입니다. 먼저 열린 창에서 작업을 마쳐 주세요." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Function un.onGUIEnd
  ${If} $InstallerMutex != 0
    System::Call 'kernel32::CloseHandle(p $InstallerMutex)'
  ${EndIf}
FunctionEnd

Function un.WaitForEngineStopped
  ; Each helper waits up to 5 s itself. Starting one can take over 40 s, so
  ; repeat only a few times. Six cover the 30 s a busy engine may need to close.
  StrCpy $0 0
un_wait_retry:
  IntOp $0 $0 + 1
  ClearErrors
  ExecWait '"$InstalledHelper" --probe-stopped-engine --wait-for-stop' $1
  IfErrors 0 +2
  StrCpy $1 "launch_failed"
  ${If} $1 == 0
    Return
  ${EndIf}
  ${If} $0 >= 6
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "음성 분석 프로그램 종료가 완료되지 않아 제거를 중단했습니다." /SD IDOK
    Abort
  ${EndIf}
  Sleep 250
  Goto un_wait_retry
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  StrCpy $EngineExe "$INSTDIR\engine\${ENGINE_EXE_NAME}"
  StrCpy $InstalledHelper "$INSTDIR\installer\barorok-installer-preflight.exe"
  IfFileExists "$INSTDIR\${INSTALL_MARKER}" 0 unsafe_uninstall
  IfFileExists "$InstalledHelper" 0 unsafe_uninstall
  IfFileExists "$EngineExe" 0 remove_program
  ExecWait '"$EngineExe" --stop' $0
  ${If} $0 != 0
  ${AndIf} $0 != 3
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "음성 분석 프로그램을 안전하게 종료하지 못해 제거를 중단했습니다." /SD IDOK
    Abort
  ${EndIf}
  Call un.WaitForEngineStopped

remove_program:
  ClearErrors
  ExecWait '"$InstalledHelper" --cleanup-owned-tree "$INSTDIR" --manifest "$INSTDIR\poc-manifest.json" --preserve-self-removal-files' $0
  IfErrors 0 +2
  StrCpy $0 "launch_failed"
  ${If} $0 != 0
    SetErrorLevel 20
    MessageBox MB_OK|MB_ICONSTOP "설치 폴더에 이 설치 프로그램이 만들지 않은 파일이 있어 제거를 멈췄습니다. 그 파일을 옮긴 뒤 다시 시도해 주세요." /SD IDOK
    Abort
  ${EndIf}
  ClearErrors
  FileOpen $0 "$INSTDIR\${UNINSTALL_MARKER}" w
  IfErrors uninstall_cleanup_failed
  FileWrite $0 "barorok-local-engine-uninstall-v1"
  IfErrors uninstall_cleanup_failed
  FileClose $0
  IfErrors uninstall_cleanup_failed
  ClearErrors
  Delete "$SMPROGRAMS\${START_MENU_DIR}\음성 분석 시작.lnk"
  !insertmacro RemoveRecordedConnectShortcut
  Delete "$SMPROGRAMS\${START_MENU_DIR}\${BRAND_NAME} 연결.lnk"
  Delete "$SMPROGRAMS\${START_MENU_DIR}\음성 분석 종료.lnk"
  Delete "$SMPROGRAMS\${START_MENU_DIR}\음성 분석 제거.lnk"
  RMDir "$SMPROGRAMS\${START_MENU_DIR}"
  !insertmacro RemoveLegacyStartMenuEntries
  ClearErrors
  IfFileExists "$INSTDIR\${TRANSACTION_MARKER}" 0 +2
  Delete "$INSTDIR\${TRANSACTION_MARKER}"
  IfErrors uninstall_cleanup_failed
  Delete "$INSTDIR\poc-manifest.json"
  IfErrors uninstall_cleanup_failed
  Delete "$INSTDIR\${INSTALL_MARKER}"
  IfErrors uninstall_cleanup_failed
  Delete "$INSTDIR\installer\barorok-installer-preflight.exe"
  IfErrors uninstall_cleanup_failed
  RMDir "$INSTDIR\installer"
  IfErrors uninstall_cleanup_failed
  Delete "$INSTDIR\Uninstall.exe"
  IfErrors uninstall_cleanup_failed
  Delete "$INSTDIR\${UNINSTALL_MARKER}"
  IfErrors uninstall_cleanup_failed
  RMDir "$INSTDIR"
  IfErrors restore_uninstall_tombstone
  Call un.RemoveWebProtocol
  DeleteRegKey HKCU "${PRODUCT_KEY}"
  RMDir "$LOCALAPPDATA\Programs\Barorok"
  MessageBox MB_OK|MB_ICONINFORMATION "프로그램을 제거했습니다. 모델과 회의 기록 등 사용자 데이터는 보존했습니다." /SD IDOK
  Goto uninstall_done

uninstall_cleanup_failed:
  SetErrorLevel 30
  MessageBox MB_OK|MB_ICONSTOP "프로그램 파일 정리를 완료하지 못했습니다. 사용자 데이터는 삭제하지 않았습니다." /SD IDOK
  Abort

restore_uninstall_tombstone:
  ClearErrors
  FileOpen $0 "$INSTDIR\${UNINSTALL_MARKER}" w
  IfErrors uninstall_tombstone_restore_failed
  FileWrite $0 "barorok-local-engine-uninstall-v1"
  IfErrors uninstall_tombstone_restore_failed
  FileClose $0
  IfErrors uninstall_tombstone_restore_failed
  Goto uninstall_cleanup_failed

uninstall_tombstone_restore_failed:
  SetErrorLevel 30
  MessageBox MB_OK|MB_ICONSTOP "제거 재시도 표시를 복구하지 못했습니다. 사용자 데이터는 삭제하지 않았습니다. 설치 프로그램을 다시 실행해 복구해 주세요." /SD IDOK
  Abort

unsafe_uninstall:
  SetErrorLevel 20
  MessageBox MB_OK|MB_ICONSTOP "설치 폴더의 소유권을 확인할 수 없어 사용자 파일 보호를 위해 제거를 중단했습니다." /SD IDOK
  Abort
uninstall_done:
SectionEnd
