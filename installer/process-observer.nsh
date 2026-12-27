; Native observation runs before either embedded Python interpreter can start.
!if ${NSIS_PTR_SIZE} == 8
  !define LMO_STARTUPINFO_SIZE 104
  !define LMO_PROCESSINFO_SIZE 24
  !define LMO_JOB_LIMIT_SIZE 144
!else
  !define LMO_STARTUPINFO_SIZE 68
  !define LMO_PROCESSINFO_SIZE 16
  !define LMO_JOB_LIMIT_SIZE 112
!endif
!define /math LMO_COMMAND_BYTES ${NSIS_MAX_STRLEN} * 2

; Starting the helper took over 40 s on a reported PC, when it still unpacked
; itself on every start. Setup now unpacks it once, but a virus scan can still
; delay each start. No helper call may allow less, and calls that read or
; remove the program folder add time for that work.
!define INSTALLER_HELPER_START_MS 120000
; Helper start plus ENGINE_READY_WAIT_SECONDS (90) in
; backend/web_local_engine_installer_preflight.py.
!ifndef ENGINE_READY_TIMEOUT_MS
  !define ENGINE_READY_TIMEOUT_MS 210000
!endif
; Keep restarting a helper that could not run, for example while it is blocked
; by a virus scan, for this long.
!ifndef HELPER_RETRY_WINDOW_MS
  !define HELPER_RETRY_WINDOW_MS 90000
!endif

Var ChildExe
Var ChildStage
Var ChildCommand
Var ChildFlags
Var ChildTimeout
Var ChildProcess
Var ChildThread
Var ChildPid
Var ChildStatus
Var ChildError
Var ChildTree
Var ChildWatch
Var ObservedEngine
Var ObservedEnginePid
Var ObservedEngineStage
Var ObservedEngineExit
Var ReadinessAttempts
Var ReadinessStart
Var ReadinessBudget
Var ReadinessStage
Var ReadinessManifest
Var ReadinessResult

!macro RunInstallerChild Stage Exe Arguments Timeout Result
  StrCpy $ChildStage "${Stage}"
  StrCpy $ChildExe "${Exe}"
  StrCpy $ChildCommand '"${Exe}" ${Arguments}'
  StrCpy $ChildTimeout ${Timeout}
  Call WaitForInstallerChild
  !insertmacro InstallerStartup "process.end stage=${Stage} pid=$ChildPid result=$ChildStatus win32=$ChildError tree=$ChildTree"
  ${If} $ChildStatus == "child_tree_pending"
    !insertmacro InstallerDiagnosticError "INSTALLER_CHILD_CLEANUP_UNCONFIRMED" "점검 프로세스 종료 확인 실패"
    SetErrorLevel 30
    MessageBox MB_OK|MB_ICONSTOP "설치 작업이 종료됐는지 확인하지 못해 설치를 중단했습니다.$InstallerStartupHint" /SD IDOK
    !insertmacro InstallerDiagnosticAbort
  ${EndIf}
  StrCpy ${Result} $ChildStatus
!macroend

; The caller owns both handles on success; keep a writable command buffer.
Function CreateInstallerChild
  System::Store S
  StrCpy $ChildProcess 0
  StrCpy $ChildThread 0
  StrCpy $ChildPid 0
  StrCpy $ChildStatus "launch_failed"
  StrCpy $ChildError 8
  System::Call 'kernel32::LocalAlloc(i 0x40, p ${LMO_STARTUPINFO_SIZE}) p.r0'
  System::Call 'kernel32::LocalAlloc(i 0x40, p ${LMO_PROCESSINFO_SIZE}) p.r1'
  System::Call 'kernel32::LocalAlloc(i 0x40, p ${LMO_COMMAND_BYTES}) p.r2'
  ${If} $0 != 0
  ${AndIf} $1 != 0
  ${AndIf} $2 != 0
    System::Call '*$0(i ${LMO_STARTUPINFO_SIZE})'
    ; Pass these as data. Expanding quoted arguments inside System's call
    ; specification lets its parser interpret the command line's own quotes.
    StrCpy $8 $ChildCommand
    StrCpy $9 $ChildExe
    System::Call 'kernel32::lstrcpyW(p r2, w r8) p'
    System::Call 'kernel32::CreateProcessW(w r9, p r2, p 0, p 0, i 0, i $ChildFlags, p 0, p 0, p r0, p r1) i.r3 ?e'
    Pop $4
    ${If} $3 != 0
      System::Call '*$1(p .r5, p .r6, i .r7)'
      StrCpy $ChildProcess $5
      StrCpy $ChildThread $6
      StrCpy $ChildPid $7
      StrCpy $ChildStatus "started"
      StrCpy $ChildError 0
    ${Else}
      StrCpy $ChildError $4
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::LocalFree(p r2) p'
  System::Call 'kernel32::LocalFree(p r1) p'
  System::Call 'kernel32::LocalFree(p r0) p'
  System::Store L
FunctionEnd

; A child can create a second process. Enroll it before resume so
; a timeout never has to search for a process by name, PID, or port.
Function WaitForInstallerChild
  System::Store S
  StrCpy $ChildTree "none"
  StrCpy $ChildFlags 4
  Call CreateInstallerChild
  StrCmp $ChildStatus "started" 0 child_done
  System::Call 'kernel32::CreateJobObjectW(p 0, p 0) p.r0 ?e'
  Pop $ChildError
  StrCmp $0 0 child_job_failed
  ; JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE at the LimitFlags offset. The helper
  ; tree is also contained if the installer is terminated mid-step.
  System::Call 'kernel32::LocalAlloc(i 0x40, p ${LMO_JOB_LIMIT_SIZE}) p.r3'
  StrCpy $ChildError 8
  StrCmp $3 0 child_job_failed
  System::Int64Op $3 + 16
  Pop $4
  System::Call '*$4(i 0x2000)'
  System::Call 'kernel32::SetInformationJobObject(p r0, i 9, p r3, i ${LMO_JOB_LIMIT_SIZE}) i.r1 ?e'
  Pop $ChildError
  System::Call 'kernel32::LocalFree(p r3) p'
  StrCmp $1 0 child_job_failed
  System::Call 'kernel32::AssignProcessToJobObject(p r0, p $ChildProcess) i.r1 ?e'
  Pop $ChildError
  StrCmp $1 0 child_job_failed
  !insertmacro InstallerStartup "process.begin stage=$ChildStage pid=$ChildPid limit_ms=$ChildTimeout"
  System::Call 'kernel32::ResumeThread(p $ChildThread) i.r1 ?e'
  Pop $ChildError
  StrCmp $1 -1 child_resume_failed
  ${If} $ChildWatch == ""
    System::Call 'kernel32::WaitForSingleObject(p $ChildProcess, i $ChildTimeout) i.r1 ?e'
    Pop $ChildError
  ${Else}
    ; Also stop waiting when the watched engine exits. The child is listed
    ; first, so its own result is read when both have already finished.
    System::Call '*(p $ChildProcess, p $ChildWatch) p.r4'
    System::Call 'kernel32::WaitForMultipleObjects(i 2, p r4, i 0, i $ChildTimeout) i.r1 ?e'
    Pop $ChildError
    System::Free $4
  ${EndIf}
  ${If} $1 == 0
    System::Call 'kernel32::GetExitCodeProcess(p $ChildProcess, *i .r2) i.r1 ?e'
    Pop $ChildError
    ${If} $1 != 0
      StrCpy $ChildStatus $2
      StrCpy $ChildError 0
      Call ConfirmInstallerJobEmpty
      ${If} $ChildTree != "empty"
        StrCpy $ChildStatus "unexpected_descendants"
        Goto child_terminate_job
      ${EndIf}
      Goto child_close
    ${EndIf}
  ${ElseIf} $1 == 258
    StrCpy $ChildStatus "timeout"
    StrCpy $ChildError 0
    Goto child_terminate_job
  ${ElseIf} $1 == 1
  ${AndIf} $ChildWatch != ""
    StrCpy $ChildStatus "engine_exited"
    StrCpy $ChildError 0
    Goto child_terminate_job
  ${EndIf}
  StrCpy $ChildStatus "wait_failed"
  Goto child_terminate_job
child_resume_failed:
  StrCpy $ChildStatus "resume_failed"
child_terminate_job:
  System::Call 'kernel32::TerminateJobObject(p r0, i 258) i.r1 ?e'
  Pop $2
  ${If} $1 == 0
    StrCpy $ChildError $2
  ${EndIf}
  Call ConfirmInstallerJobEmpty
  ${If} $ChildTree != "empty"
    StrCpy $ChildStatus "child_tree_pending"
  ${EndIf}
  Goto child_close
child_job_failed:
  ; The child has never run when enrollment fails, so it has no descendants.
  StrCpy $ChildStatus "job_setup_failed"
  System::Call 'kernel32::TerminateProcess(p $ChildProcess, i 258) i'
  System::Call 'kernel32::WaitForSingleObject(p $ChildProcess, i 3000) i.r1'
  ${If} $1 == 0
    StrCpy $ChildTree "empty"
  ${Else}
    StrCpy $ChildTree "unconfirmed"
    StrCpy $ChildStatus "child_tree_pending"
  ${EndIf}
child_close:
  System::Call 'kernel32::CloseHandle(p $ChildThread) i'
  System::Call 'kernel32::CloseHandle(p $ChildProcess) i'
  ${If} $0 != 0
    System::Call 'kernel32::CloseHandle(p r0) i'
  ${EndIf}
child_done:
  System::Store L
FunctionEnd

; JobObjectBasicAccountingInformation has ActiveProcesses at byte 40
; in a 48-byte record on both supported pointer widths.
Function ConfirmInstallerJobEmpty
  System::Store S
  StrCpy $ChildTree "unconfirmed"
  System::Call 'kernel32::LocalAlloc(i 0x40, p 48) p.r3'
  StrCmp $3 0 job_checked
  System::Int64Op $3 + 40
  Pop $4
  StrCpy $5 0
job_check:
  System::Call 'kernel32::QueryInformationJobObject(p r0, i 1, p r3, i 48, p 0) i.r1'
  StrCmp $1 0 job_free
  System::Call '*$4(i .r2)'
  ${If} $2 == 0
    StrCpy $ChildTree "empty"
    Goto job_free
  ${EndIf}
  IntOp $5 $5 + 1
  IntCmp $5 30 job_free 0 job_free
  Sleep 100
  Goto job_check
job_free:
  System::Call 'kernel32::LocalFree(p r3) p'
job_checked:
  System::Store L
FunctionEnd

!macro StartObservedInstallerEngine Stage Exe
  StrCpy $ChildExe "${Exe}"
  StrCpy $ChildCommand '"${Exe}"'
  StrCpy $ChildFlags 0
  Call CreateInstallerChild
  StrCpy $ObservedEngineExit "none"
  StrCpy $ObservedEngineStage "${Stage}"
  ${If} $ChildStatus == "started"
    StrCpy $ObservedEngine $ChildProcess
    StrCpy $ObservedEnginePid $ChildPid
    System::Call 'kernel32::CloseHandle(p $ChildThread) i'
    !insertmacro InstallerStartup "${Stage}.start.requested pid=$ObservedEnginePid"
  ${Else}
    StrCpy $ObservedEngineExit "launch_failed"
    !insertmacro InstallerStartup "${Stage}.start.launch_failed win32=$ChildError"
    !insertmacro InstallerStartupFailure "ENGINE_LAUNCH_FAILED"
  ${EndIf}
!macroend

Function ObserveInstallerEngineExit
  StrCmp $ObservedEngine "" observation_done
  System::Store S
  System::Call 'kernel32::WaitForSingleObject(p $ObservedEngine, i 0) i.r0'
  ${If} $0 == 0
    System::Call 'kernel32::GetExitCodeProcess(p $ObservedEngine, *i .r1) i.r0 ?e'
    Pop $2
    ${If} $0 != 0
      StrCpy $ObservedEngineExit $1
      !insertmacro InstallerStartup "$ObservedEngineStage.process.exit pid=$ObservedEnginePid exit=$ObservedEngineExit"
    ${Else}
      !insertmacro InstallerStartup "$ObservedEngineStage.process.exit_unavailable pid=$ObservedEnginePid win32=$2"
    ${EndIf}
    Call CloseInstallerEngineHandle
  ${EndIf}
  System::Store L
observation_done:
FunctionEnd

Function CloseInstallerEngineHandle
  StrCmp $ObservedEngine "" handle_closed
  System::Call 'kernel32::CloseHandle(p $ObservedEngine) i'
  StrCpy $ObservedEngine ""
handle_closed:
FunctionEnd

; Reuse the same probe for a new engine and one restored by rollback. The
; expected version comes from the selected engine's own verified manifest.
; One helper waits for the engine. Restarting it for every check would never
; answer on a PC where starting the helper alone outlasts a single check.
Function WaitForInstallerEngine
  StrCpy $ReadinessAttempts 0
  StrCpy $ReadinessResult "timeout"
  System::Call 'kernel32::GetTickCount() i.s'
  Pop $ReadinessStart
readiness_retry:
  Call ObserveInstallerEngineExit
  ${If} $ObservedEngineExit != "none"
    StrCpy $ReadinessResult "engine_exited"
    Goto readiness_finish
  ${EndIf}
  System::Call 'kernel32::GetTickCount() i.s'
  Pop $ReadinessBudget
  IntOp $ReadinessBudget $ReadinessBudget - $ReadinessStart
  IntOp $ReadinessBudget ${ENGINE_READY_TIMEOUT_MS} - $ReadinessBudget
  ${If} $ReadinessBudget <= 0
    Goto readiness_finish
  ${EndIf}
  IntOp $ReadinessAttempts $ReadinessAttempts + 1
  StrCpy $ChildWatch $ObservedEngine
  !insertmacro RunInstallerChild "$ReadinessStage" "$PLUGINSDIR\barorok-installer-preflight.exe" '--probe-running-engine --wait-for-ready --manifest "$ReadinessManifest"' $ReadinessBudget $ReadinessResult
  StrCpy $ChildWatch ""
  Call ObserveInstallerEngineExit
  ${If} $ObservedEngineExit != "none"
    StrCpy $ReadinessResult "engine_exited"
  ${EndIf}
  ; The helper answered, or used up its time. Only a helper that failed to
  ; run is worth starting again.
  ${If} $ReadinessResult == 0
  ${OrIf} $ReadinessResult == 3
  ${OrIf} $ReadinessResult == "timeout"
  ${OrIf} $ReadinessResult == "engine_exited"
    Goto readiness_finish
  ${EndIf}
  ; The budget still holds the time that was left when this attempt began.
  IntOp $ReadinessBudget ${ENGINE_READY_TIMEOUT_MS} - $ReadinessBudget
  ${If} $ReadinessBudget >= ${HELPER_RETRY_WINDOW_MS}
    Goto readiness_finish
  ${EndIf}
  Sleep 1000
  Goto readiness_retry
readiness_finish:
  Call CloseInstallerEngineHandle
FunctionEnd
