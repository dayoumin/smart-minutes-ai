; A missing engine must never be offered as a skippable file.
Var EngineWriteAttempt
!macro StageEngine
  ClearErrors
  SetOutPath "$StageDir\engine"
  IfErrors engine_write_failed
  StrCpy $EngineWriteAttempt 0
engine_write_retry:
  IntOp $EngineWriteAttempt $EngineWriteAttempt + 1
  !insertmacro InstallerStartup "stage.engine.write attempt=$EngineWriteAttempt"
  ClearErrors
  SetOverwrite try
  File "${ARTIFACT_DIR}\engine\${ENGINE_EXE_NAME}"
  SetOverwrite on
  IfErrors 0 engine_write_done
  IntCmp $EngineWriteAttempt 3 engine_write_failed 0 engine_write_failed
  Sleep 1000
  Goto engine_write_retry
engine_write_done:
  IfFileExists "$StageDir\engine\${ENGINE_EXE_NAME}" 0 engine_write_failed
  SetOutPath "$StageDir"
  IfErrors stage_failed
!macroend
