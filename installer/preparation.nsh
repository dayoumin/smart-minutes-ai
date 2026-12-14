; Banner uses its own message loop while .onInit waits for child processes.
Var PreparationWindow
Var PreparationLabel

Function ShowPreparation
  IfSilent done
  Banner::show /set 76 "음성 분석 설치를 준비하고 있습니다." /set 1030 "설치 파일 준비 중…" "음성 분석 설치"
  Banner::getWindow
  Pop $PreparationWindow
  GetDlgItem $PreparationLabel $PreparationWindow 1030
done:
FunctionEnd

!macro PreparationStatus Text
  ${If} $PreparationLabel != 0
  ${AndIf} $PreparationLabel != ""
    SendMessage $PreparationLabel ${WM_SETTEXT} 0 "STR:${Text}" /TIMEOUT=1000
  ${EndIf}
!macroend

Function ClosePreparation
  ${If} $PreparationWindow != ""
    Banner::destroy
    StrCpy $PreparationWindow ""
    StrCpy $PreparationLabel ""
  ${EndIf}
FunctionEnd
