; Small, local installer trace. Runs inside NSIS even if Python cannot launch.
!include "FileFunc.nsh"
Var InstallerStartupPath
Var InstallerStartupHint
Var InstallerStartupFirstFailure
Var InstallerStartupExit

!macro InstallerStartup Text
  Push "${Text}"
  Call AppendInstallerStartup
!macroend

!macro InstallerStartupFailure Code
  ${If} $InstallerStartupFirstFailure == "none"
    StrCpy $InstallerStartupFirstFailure "${Code}"
  ${EndIf}
  !insertmacro InstallerStartup "failure code=${Code}"
!macroend

Function InitInstallerStartup
  Push $0
  Push $1
  StrCpy $InstallerStartupPath ""
  StrCpy $InstallerStartupHint ""
  StrCpy $InstallerStartupFirstFailure "none"
  ClearErrors
  GetTempFileName $0 "$TEMP"
  IfErrors startup_init_done
  ${GetBaseName} "$0" $1
  StrCpy $1 "$TEMP\LMO-engine-install-$1.txt"
  Rename "$0" "$1"
  IfErrors startup_init_failed
  StrCpy $InstallerStartupPath "$1"
  StrCpy $InstallerStartupHint "$\r$\n$\r$\n설치 기록: $InstallerStartupPath"
  !insertmacro InstallerStartup "installer.begin version=${ENGINE_VERSION}"
  Goto startup_init_done
startup_init_failed:
  Delete "$0"
startup_init_done:
  Pop $1
  Pop $0
  ClearErrors
FunctionEnd

Function AppendInstallerStartup
  Exch $0
  Push $1
  Push $2
  StrCpy $2 0
  IfErrors 0 +2
  StrCpy $2 1
  StrCmp $InstallerStartupPath "" startup_append_done
  ClearErrors
  FileOpen $1 "$InstallerStartupPath" a
  IfErrors startup_append_done
  FileSeek $1 0 END
  FileWrite $1 "$0$\r$\n"
  FileClose $1
startup_append_done:
  ${If} $2 == 1
    SetErrors
  ${Else}
    ClearErrors
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
FunctionEnd
