# 완료 이력 2026-12-16

[최근 이력](todo_history.md) · [현재 과제](todo.md)

아래 항목은 당시의 작업과 검증 범위를 보존한 기록이다. 현재 설치·배포 절차는 [릴리스 체크리스트](docs/release-checklist.md)를 따른다.

## 2026-12-16

- Transcribe 2 전체 모델의 중단 기록이 설정 불일치 뒤 계속 숨겨지던 문제를 수정했다. `AnalysisRecoveryCoordinator`가 설정 저장과 모델 상태 변경에서 다시 조회하고, `/api/analyze/draft-statuses`가 전체 모델과 Nano의 저장 설정을 각각 비교한다. `test_full_stt_draft_recheck_requires_its_own_installed_model_and_config`와 Windows Chrome의 이어하기 시뮬레이션에서 호환되는 기록만 다시 열리는 것을 확인했다.
  - 실제 로컬 웹과 개발 엔진으로 37초 한국어 합성 음성을 두 번 분석했다. 같은 브라우저에서 재개하는 경우와 브라우저를 다시 열어 재개하는 경우 모두 4구간 중 처리된 첫 구간을 재사용했다. 같은 작업 ID, `reused_stt`, 첫 구간 파일의 SHA-256 및 수정 시각 보존, 대화록 저장을 확인했다. 로컬 근거는 `.tmp/fqa1216/evidence.json` 및 `reopened-browser-evidence.json`에 있다. 공개 HTTPS와 설치 엔진 조합은 todo.md에서 추적한다.
  - 허용된 개발 주소 `127.0.0.1:5173`에서 같은 작업의 저장 결과를 격리 Chrome 159 프로필에 복구해 회의록을 열었다. 음성 확인 요청은 `200`, 범위 요청은 `206`을 반환했다. 재생 버튼을 누른 뒤 36.665초 음성의 재생 시각이 2.255초까지 진행했고, 0이 아닌 오디오 샘플과 정상 일시정지를 확인했다. 로컬 근거는 `.tmp/fqa1216/playback-evidence.json` 및 `playback.png`에 있다.
  - 커밋 전 격리 Chrome에서 `simulate-resume-draft-flow.mjs`의 Nano·전체 모델 호환 검사, Nano 미지원·미설치 검사, 같은 파일의 진행 중 작업 보존, 다른 탭에서 재개한 뒤 도착한 취소·완료 응답까지 7개를 확인했다. 타입 검사·변경 파일 ESLint와 독립 재검토에서 차단 사항이 없었다.

- `tests.test_source_python_runtime`을 Python 시작·빌드 관련 푸시 검사와 `check:release`·`check:portable`에 연결했다. `Get-PrePushCheckPlan`은 관련 경로가 여럿이어도 한 번만 선택하고, 개발 서버 재사용 검사는 임시 환경에서 실행한다. Windows Python 3.12.16의 집중 unittest 32개에서 버전 기준 미달 차단, 압축 해제 전 SHA-256 불일치 거부, 실행 환경 격리, 푸시 경로 선택·실패 전달과 릴리스 목록 일치를 확인했다. 독립 재검토에서 차단 사항이 없었고, 실제 Windows 후보 빌드 검증은 릴리스 체크리스트에서 추적한다.

- 모델 선택과 PC별 Python 점검 안내, 시험용 다운로드 오류·비밀번호 재발급 안내를 갱신했다. 팝업은 하위 경로를 직접 확인한 뒤 회귀 검사에 반영하도록 정리했다. 검사 스크립트와 링크를 대조하고 Windows ZIP 모의 검사와 비지원 운영체제 Storybook 예제를 구분했다. 실제 다운로드나 배포는 수행하지 않았다.

- Windows 개발 서버·검사·빌드의 Python 3.12 정식판 기준을 `scripts/python_security.py`로 통합했다. Windows 빌드 두 경로는 검증한 3.12.16을 사용하도록 지정했다. 개발 서버 재사용과 구버전 차단, 평가 환경 복구, 설치 파일 검증값 불일치 거부를 `tests/test_source_python_runtime.py`에서 확인했다. 실제 후보 검증은 [릴리스 체크리스트](docs/release-checklist.md)에 남겼다.

- 작성 화면에서 연결 안내를 파일 옆에 합치고 모델 선택을 분석 시작 옆에 배치했다. `MeetingWriter.tsx`에서 Transcribe 2의 받기·준비 확인 키를 통일하고 미설치 시 이어하기 기록을 보호했다. `UpdateProvider.tsx`에서 업데이트 버튼이 사라지면 시작 버튼에 초점을 돌리고, 좁은 폭에서 모델 이름만 남겨 위치를 유지했다. 모의 Vite의 `simulate-local-engine-update`(760·1280px), `simulate-analysis-stop-flow`의 nano-diarization, 이어하기 3경로, Python 18개 검사와 독립 재검토를 마쳤다. 실제 모델 검증은 todo.md에 남겼다.

- LMO 심사 지원 시스템의 시험용 다운로드 폼이 새 탭으로 오류를 열던 동작을 `DesktopInstallDownload.tsx`에서 팝업 내 안내로 변경했다. `simulate-review-trial.mjs`에서 잘못된 비밀번호, 미공개, 잘못된 응답, 연결 실패, 길이 정보 유무에 따른 모의 저장, 취소·닫기와 새 창 미생성을 확인했다. 실제 파일과 운영 서버는 사용하지 않았다.

- [x] **첫 설치와 연결 확인 분리** — `UpdateProvider`의 설치창에는 보안 정보와 파일 받기만 남겼다. 연결·재시도와 음성 인식 모델 준비는 `MeetingWriter`에서 진행한다. `simulate-update-guide`는 360px·860px 창, 보안 안내와 다운로드 후 복귀, 재설치 보호를 확인한다. `simulate-local-engine-update`는 설치 파일 요청과 작성 화면에서 시작하는 연결 요청을 구분한다.
- [x] **용어집 편집과 삭제 확인** — `TermGlossaryDialog`의 이름·용어 입력칸과 추가 버튼을 정렬하고, 삭제 확인은 같은 크기에서 돌아가기·삭제만 표시한다. 고정 높이는 편집창에만 적용해 주요 용어의 긴 항목도 지울 수 있다. Windows Vite·Chromium에서 `simulate-meeting-detail-flow`로 40자 용어 삭제와 초안 복귀·삭제 확정을 확인했다. `assertNoDialogScroll`로 짧은 단계의 내부 스크롤을 검사한다.
