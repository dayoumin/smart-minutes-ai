# LMO 회의록 완료 이력

[현재 할 일](todo.md) · [작업 일지](worklog.md) · [장기 계획](roadmap.md) · [분리 기준](AGENTS.md#작업-기록-관리)

## 이전 이력

날짜는 각 파일에 담긴 기록의 범위다. 기존 기록은 주제별로 묶여 있어 기간이 겹친다.

- [2026-12-17](todo_history-archive-2026-12-17-to-2026-12-17.md)
- [2026-12-16](todo_history-archive-2026-12-16-to-2026-12-16.md)
- [2026-12-15](todo_history-archive-2026-12-15-to-2026-12-15.md)
- [2026-11-19 ~ 2026-12-14](todo_history-archive-2026-11-19-to-2026-12-14.md) · 설정·삭제 보호·설치와 복구
- [2026-10-18 ~ 2026-12-12](todo_history-archive-2026-10-18-to-2026-12-12.md) · 진행 과제에서 마친 하위 작업
- [2026-12-09 ~ 2026-12-10](todo_history-archive-2026-12-09-to-2026-12-10.md) · 회의록 상세와 릴리스 검사
- [2026-12-04 ~ 2026-12-08](todo_history-archive-2026-12-04-to-2026-12-08.md) · 설치 안내와 UI 점검
- [2026-05-12 ~ 2026-12-04](todo_history-archive-2026-05-12-to-2026-12-04.md) · 화면 구성, 분석 복구, 모델 경로와 디자인 결정
- [2026-10-21 ~ 2026-10-28](todo_history-archive-2026-10-21-to-2026-10-28.md) · 설치·업데이트·모델 호환과 화면 점검
- [2026-04-26 ~ 2026-10-20](todo_history-archive-2026-04-26-to-2026-10-20.md) · 초기 개발, 전처리 비교, 저장소와 패키징
- [2026-10-05 ~ 2026-10-20](todo_history-archive-2026-10-05-to-2026-10-20.md) · 엔진·저장 복구와 장시간 분석
- [2026-05-07 ~ 2026-07-29](todo_history-archive-2026-05-07-to-2026-07-29.md) · 초기 모델 비교·포터블과 화면 구성

## 2026-12-29 구조 점검 후속

- 주기 점검은 새 조치나 판단이 필요한 변화가 있을 때 담당·다음 행동·완료 기준을 보여 준다. 수동 점검에서 변화가 없을 때 보고 항목 0건을 저장했고, 가상 실행에서는 새 조치 1건만 출력했다. 정본과 활성 예약 문구를 대조했다. [예약 지시문](docs/structure-review-schedule.md) · [검증 기록](worklog.md#2026-12-29-구조-점검-후속)

## 2026-12-27

- 말풍선 규칙을 `useTooltip`으로 모으고, 204를 오류로 읽어 연결 확인을 반복하던 `bufferJsonResponse`를 고쳤다. `분석 시작`이 클릭 절반을 무시하던 원인이다. [검사](docs/frontend-simulation-testing.md#tooltip-presence-20261227)
- 화면에 나온 버튼을 배포 검사가 모두 누르는지 스스로 비교한다. [방법](docs/frontend-simulation-testing.md#button-coverage)
- 새 웹 화면을 두 운영 주소에 두 번 공개했다. [첫 번째](docs/release-checklist.md#web-20261227), [두 번째](docs/release-checklist.md#web-20261227-2)
- 배포 전 필수 검사에 빠졌던 화면의 클릭 시뮬레이션 6개와 닫기·취소·스위치를 누르는 `test:screen-buttons`를 넣었다. [검사 범위](docs/frontend-simulation-testing.md#배포-전-필수-버튼-검사--2026-12-27)
- 설정의 음성 인식 모델에 용량과 짧은 설명을 넣고, 화면의 이름·설명·용량·순서를 `writerSpeechChoices.ts`에 모았다. `test_speech_models_on_screen_match_the_engine`이 엔진의 모델 키·용량과 대조한다. 모델을 바꿀 때의 절차는 [음성 인식 모델 변경](docs/speech-model-change.md)에 정리했다. [판단 근거](worklog.md#음성-인식-모델-설명)
- 첫 방문 팝업을 없애고 새 회의록·왼쪽 메뉴·회의록 검색을 고쳤다. 날짜 표시, 날짜 검색, 여러 개 폴더 이동, 폴더 `더 보기`·`접기`를 넣었다. 빈칸 안내와 업데이트 아이콘 때문에 `분석 시작`이 밀리던 문제와 CSS 중복 규칙도 해결했다. [검사 범위](docs/frontend-simulation-testing.md#첫-화면왼쪽-메뉴회의록-검색-개선--2026-12-27)
- 설치 관련 변경은 푸시 전에 GitHub와 같은 설치 모의 검사를 실행한다(`scripts/check_pre_push.ps1`의 `Get-PrePushCheckPlan`). 릴리스 검사에도 추가하고 GitHub 엔진 빌드 안의 중복 실행은 뺐다. 훅 테스트 25개, 설치 검사 41개, 포장·릴리스 계약 58개가 통과했다. [배포 순서](docs/release-checklist.md#release-order)와 미확정 원인 기록 기준을 추가했다.
- **재발 수정.** 설치 모의 검사가 가끔 `0xC000004B`로 실패하던 문제를 고쳤다. 가짜 프로그램이 쓰는 종료 코드 259를 Windows가 드물게 바꿔 읽는 것이 원인이다. `test_exit_launch_failure_timeout_tree_and_async_engine`은 두 값을 모두 “끝남”으로 인정하고 다른 값은 실패로 본다. `test_every_exit_code_used_by_the_helper_is_returned`는 점검 도구가 실제로 쓰는 코드만 검사한다. 정상 두 값과 잘못된 값 17로 확인했다.
- 원격 0.1.26 변경 병합 뒤 연결 화면의 네 문제를 고쳤다. 권한 창이 열려 있는데 실행 안내로 바뀜, 실행 중 허용 안내 누락, 설치 파일을 받아도 실행만 권함, 늦게 켜진 엔진에 자동 연결되지 않음이다. 원인은 `useLocalEngineLaunch`의 15초 제한과 `getLocalEngineConnectionView`의 우선순위, 세션이 남은 탭의 재확인 중단이다. 재발 방지: `launch-recovery` 시뮬레이션과 `test-runtime-boundary`.
- 개발 백엔드에 항상 뜨던 업데이트 표시, 첫 설정 확인 실패 뒤 연결 단계에 머무는 문제, 모의 분석 개발 모드가 막히는 문제를 고쳤다.

## 2026-12-24

- `AGENTS.md`·`.agents`·`.claude`만 바꾼 푸시에서 훅 자체 회귀 23건과 추가 계약 검사를 제외했다. 이 파일들은 훅의 동작을 바꾸지 않는데 `scripts/check_pre_push.ps1`의 `Get-PrePushCheckPlan`이 훅 변경과 같게 취급했다. 프론트·백엔드 기본 검사는 유지하고, 훅·검사 스크립트 변경과 범위 판정 실패는 이전처럼 모두 검사한다. `test_check_plan_uses_owned_paths_and_unions_all_groups`와 `test_regression_contracts_follow_changes_and_combine_once`로 확인한다.
- 웹 설정에 `연결 프로그램 제거 방법`을 추가했다. 지워지는 것과 남는 것, 제거 방법, 자료 폴더, 모델만 지우는 방법과 복구 불가를 안내하며 제거 프로그램은 바꾸지 않았다. 디자인·사용자 관점의 독립 점검에서 나온 앱 이름 연결, 폴더 통째 삭제 유도, 회의록 보존 문구, 아이콘 색을 고쳤다. 엔진이 꺼졌을 때 연결 경고가 카드를 덮던 문제는 `index.css`의 `.settings-engine-removal` 여백으로 해결했다. `check-storybook`의 `engine-removal-guide`·`engine-removal-above-warning`과 `test_settings_removal_guide_matches_installer_names_and_data_folder`로 확인한다. 실제 엔진 제거는 실행하지 않았다. [화면 기준](docs/design.md#설정-화면-기준).
- **재발 수정.** 0.1.26 설치가 `ENGINE_START_NOT_READY`와 `ROLLBACK_PREVIOUS_ENGINE_NOT_READY`로 되돌려졌다. 원인은 0.1.25의 `ENGINE_STOP_DEFERRED`와 같다. 기동에만 약 41초 걸리는 점검 도구를 5초마다 끝내는 규칙이 `installer/process-observer.nsh`의 `WaitForInstallerEngine`에 남아 있었고, 새 엔진 시작과 이전 엔진 복원이 모두 이 함수를 쓴다. 도구 한 번이 `--wait-for-ready`로 최대 90초 기다리게 하고 기동 시간 120초를 따로 두었다. 확인 중 엔진이 꺼지면 바로 실패한다. 41.6초가 걸려 여유가 적던 사전점검의 60초도 120초로 늘렸다. 재발 방지: `SlowHelperEngineStartTest`(실제 시작·롤백 분기), `test_every_installer_helper_call_allows_for_a_slow_helper_start`(도구 호출 전체의 제한). 앞의 검사가 든 파일은 빌드 필수 검사에서 빠져 있어 추가했다. 파일 검증의 제한도 120초에서 180초로 늘렸다. [집에서 진행할 실제 PC 확인](todo.md).
- **재발 방지(소스 반영, 빌드·배포 전).** 설치 중 점검 도구를 한 번만 풀고(`build_web_local_engine_installer_helper.ps1`의 onedir), 각 단계의 제한을 `limit_ms`로 남겨 절반을 넘으면 불합격시킨다(`installer_trace_timing.ps1`). GitHub 업데이트 검사는 도구를 45초 늦게 켜고(`installer_helper_delay.cs`), 모의 설치 검사와 이전 설치 파일 확인은 엔진 빌드 앞에서 실행한다(`check_engine_installer.ps1`, `engine_baseline_installer.ps1`). 엔진 후보의 `activate-production`은 느린 PC의 성공한 설치 기록 없이는 중단한다(`requireSlowPcUpgrade`). 새 버전이 실패하면 정리보다 이전 버전 복원을 먼저 한다(`SetAsideUnfinishedProgram`). `test_installer_release_gate.py`, `test_previous_version_is_restored_before_a_slow_cleanup`, `promotion.test.mjs`로 확인한다. [남은 실제 확인](todo.md).
- 엔진이 꺼지지 않을 때 제거 프로그램이 느린 점검 도구를 최대 20번 새로 띄우던 것을, 도구 안에서 5초씩 기다리며 최대 6번으로 줄였다. 확인 버튼만 있는 설치 오류창 18곳에 무인 실행 기본 응답을 넣어 `/S` 설치가 창에서 멈추지 않게 했다. `test_removal_waits_in_a_few_helpers_and_never_removes_a_running_engine`, `test_unattended_setup_never_waits_on_a_message` 통과.
- 설치 실패 제보를 받았을 때 읽을 순서와 사용자 안내를 [엔진 설치 실패 제보 대응](docs/release-checklist.md#engine-install-failure)으로 정리하고 `AGENTS.md`·`todo.md`·배포 후보 확인 절차에서 연결했다.
- LMO 심사지원 PC앱의 고정된 저장 이름 `LMO_Review_Test_x64.exe`를 `grant.json`의 `version`으로 만드는 `LMO_Review_<version>_x64-setup.exe`로 바꿨다. Worker 응답 헤더와 화면 저장 이름이 같은 값을 쓴다. `version`이 없는 기존 권한 파일은 `LMO_Review_x64-setup.exe`로 계속 받는다. `test-download.mjs`, `test-desktop-release.mjs`, `simulate-review-trial.mjs` 통과. [운영 반영 대기](todo.md#lmo-심사지원-pc앱-다운로드-파일명).
- 연결 프로그램 0.1.26과 새 저장 이름을 운영에 반영했다. GitHub Windows에서 신규 설치와 0.1.25 업데이트, 자료 보존을 확인한 설치 파일을 R2에서 그대로 재사용했다. 두 공개 주소에서 기존 웹·데스크톱 정보와 이전 링크 16개, 새 저장 이름을 검증했다. [배포 확인](docs/release-checklist.md).
- 0.1.25 설치 중 `ENGINE_STOP_DEFERRED`를 일으킨 5초짜리 `StopInstalledEngine` 종료 확인을 보완했다. 도우미 시작과 엔진 상태 확인의 시간 한도를 분리하고, 종료 응답이 없어도 뮤텍스·포트가 모두 해제된 경우에만 교체를 허용한다. `test_upgrade_shutdown_requires_positive_stopped_probe`의 6개 NSIS 모의 경로를 포함해 107건 통과. [다음 Windows 후보 실측 조건](docs/release-checklist.md#설치-화면-전-python-기동-오류-조사--2026-10-28).
- 웹 연결 프로그램의 브라우저 저장 이름을 `LMO-Audio-Connection-Setup-<engineVersion>.exe`로 지정했다. Worker의 엔진 다운로드 `Content-Disposition`에서만 바꿨고, 기존 피드·URL·R2 키와 데스크톱 업데이트 계약을 모의 응답으로 확인했다. 격리 Chromium에서 직접 링크와 Pages의 이전 링크 모두 같은 이름을 제안했다. [다음 배포 확인](todo.md) · [다운로드 계약](deploy/cloudflare/DESKTOP-UPDATES.md).
- GitHub Actions 사전 검사와 전송 복구를 구현했다. Windows 프로토콜 인자와 설치·브라우저 계약을 패키징 전에 확인하고, 전송 중 일시 오류는 같은 파일과 R2 객체를 재사용해 부분 전송 또는 읽기 검증만 재시도한다. 두 독립 검토와 집중 검사 통과. 실제 호스팅 러너 검증은 대기 중이다. [검사와 재시도 범위](docs/release-checklist.md#github-actions-후보-사전-검사와-전송-복구).

- 웹·엔진 0.1.25와 추가 Pages 주소를 운영에 공개했다. 실제 Windows 설치·URI 실행·업데이트·자료 보존, 두 주소의 HTML·다운로드 HEAD·합성 백업 복원, 미리보기 차단을 확인했다. [릴리스 검사 결과](docs/release-checklist.md). 실제 브라우저 권한창과 유휴 시간 실측은 후속 과제로 둔다.

- PC앱 명칭·완료 표시. [검사](docs/frontend-simulation-testing.md).

- NIFS 생명공학과 표식과 배포 UI 점검 기준을 반영했다. [디자인](docs/design.md)·[릴리스 체크리스트](docs/release-checklist.md).

## 2026-12-23

- 개발 서버의 기본 화면을 실제 웹의 연결 안내와 같게 바꿨다(`MeetingWriter`의 `DEVELOPMENT_WEB_PREVIEW`). 연결 프로그램이 꺼져 있으면 설치 안내를, 개발 백엔드가 켜져 있으면 바로 분석 화면을 표시하는 것을 앱 내부 브라우저에서 확인했다. [사용 방법](docs/frontend-simulation-testing.md)

- 웹 로컬 엔진 `0.1.24`에 참석자 구분 모델을 기본 포함했다. GitHub 실제 모델 검사·설치·업데이트·보존 검사와 100% 운영 전환을 완료했다. [배포 기록](docs/release-checklist.md).

- 두 PC 앱의 다운로드 행과 진행·중지 동작을 통일했다. 최초 조회·실패·준비·미공개에서도 팝업 크기를 유지하고 좁은 화면의 버튼을 오른쪽으로 맞췄다. 사용자 결정으로 회의록 ZIP도 `publicDesktopArchive`와 공통 `readDownloadFile`을 통해 실제 수신률과 개별 중지를 표시한다. `serveDesktopDownload`의 공개 설치 ZIP CORS 헤더를 추가하고 두 전송의 독립 취소·초점 보존을 확인했다. 공통 `DownloadStopButton`의 기본·호버 스타일을 맞추고 Worker의 심사판 용량 메타데이터로 다운로드 전에 두 파일 용량을 같은 위치에 표시한다. 64비트 표기를 제거했다. [팝업 회귀 검사](docs/frontend-simulation-testing.md#팝업-회귀-검사), 작성 화면 진입 검사, Worker 계약·Node 20건·타입 검사·독립 재검토 통과. 실제 설치 파일과 모델 다운로드는 하지 않았다.

- PC 버전 받기의 비밀번호 입력과 다운로드 진행을 안정된 영역으로 바꿨다. 기존 `ReviewTrialDownload`의 가변 줄바꿈이 기본과 입력 화면의 팝업 높이를 바꾸는 원인이었다. 인증 후 입력을 없애고 `readTrialFile`의 실제 바이트 진행률과 중지로 전환한다. `simulate-review-trial.mjs`로 1280·600·390·360px 배치, 인증 오류·네트워크 오류·길이 불일치·중지·닫기·재시도와 모의 저장을 검사했다. 타입·Node 계약 19건과 독립 리뷰를 통과했다. [팝업 회귀 검사](docs/frontend-simulation-testing.md#팝업-회귀-검사). 운영 설치 파일 수신은 아직 확인하지 않았다.

- 병합 뒤 발견한 네 가지 회귀와 후속 초점·스크롤 문제를 해결했다. `updateLocalEngineTransport`에서 권한 대기만 해제하고 기존 응답 차단 사유는 유지한다. `WriterActionRow`의 설치 도움말은 권한 창을 닫아도 파일 위치·다시 받기를 제공하며 내부 스크롤은 팝업을 닫지 않는다. 필수 첫 설치 검사는 명시 시나리오를 우선하고 오타를 차단한다. `writerStatusRow`의 모델 설명을 기존 요구인 `음성을 텍스트로 바꿉니다.`로 복원했다. [모의 시나리오 5종, 세부 흐름 10건](docs/frontend-simulation-testing.md#첫-연결-회귀-수정-후-재검증--2026-12-23), 타입·계약 검사 및 독립 리뷰 통과. 실제 모델·설치 파일은 받지 않았다. 데스크톱 피드 P1과 실설치 검증은 [이어할 작업](todo.md#2026-12-22--웹-첫-방문과-연결-프로그램-설치-확인-이어할-작업)에 유지한다.

## 2026-12-22

- 첫 방문 준비 카드에서 막히던 상태를 고쳤다. Mac 등에는 받기 대신 안내만 표시한다(`canRunWindowsPrograms`). 받기 요청은 `firstInstallRequest`에 하루 저장해 새로고침 뒤에도 잇는다. 권한 미응답·거부, 설치 정보 실패, 꺼진 프로그램의 안내와 모델 받기 카드도 정리했다. `test-local-engine-browser-access.mjs`, `test:local-engine-first-install`, Storybook `writer`에서 확인하며 앞의 두 검사를 배포 검사에 넣었다. `vite.config.js`에서 빌드 산출물 감시를 빼 새 개발 서버가 1분 넘게 멈추던 문제도 고쳤다. [검증 기록](docs/frontend-simulation-testing.md#첫-방문의-연결-프로그램-준비--2026-12-22)
- 닫은 권한 창이 10초마다 다시 뜨던 문제를 고쳤다. 실제 Chrome은 꺼진 프로그램에도 창을 띄우는데 모의 검사는 그렇지 않다고 가정했다. `LocalEngineConnectionCoordinator.probe`에서 사용자가 누를 때만 묻는다. 설치 정보 실패가 ‘응답하지 않습니다’로 바뀌던 문제는 `promptClosed`로 구분했다. `test:local-engine-first-install`과 `connection-flow`에서 확인한다. [검증 기록](docs/frontend-simulation-testing.md#첫-방문의-연결-프로그램-준비--2026-12-22)
- 첫 설치 파일을 받은 뒤 ‘다시 받기’가 계속 강조되고, ‘연결 허용’을 눌러도 응답이 없으면 화면 문구가 그대로인 문제를 고쳤다. 권한 재시도 안내는 `getLocalEngineConnectionView`에 있었지만 나중에 추가한 받기 후 안내가 `WriterActionRow`에서 이를 덮었다. `permissionTried`로 재시도를 구분한다. Storybook `PermissionStillUnanswered`에서 확인한다. [검증 기록](docs/frontend-simulation-testing.md#첫-방문의-연결-프로그램-준비--2026-12-22)

- 연결 프로그램과 음성 인식 모델 준비 카드를 흰 바탕과 얇은 테두리로 바꾸고, 첫 설치 안내를 단계별 제목과 설명 한 줄로 줄였다. 높이는 빈 파일 선택 영역에 맞췄다. `permission-prompt`와 Storybook `writer`에서 확인한다. [화면 기준](docs/design.md)
- 첫 화면의 연결 준비를 `연결 프로그램 받기` 하나로 줄이고 설치 안내 창을 없앴다. `checkBeforeInstall`이 먼저 연결을 시도하고 응답이 없을 때만 받는다. `simulate-local-engine-update.mjs`의 `engine-off`와 아래의 `permission-prompt`에서 확인한다.
- 연결 프로그램을 받으면 연결 버튼 없이 자동으로 연결하도록 바꿨다. (배경 확인의 권한 요청은 실제 Chrome 확인 뒤 없앴다. 지금은 허용된 뒤에만 자동 연결한다. 위의 권한 창 항목 참고.) 당시에는 `LocalEngineConnectionCoordinator.allowAutomaticPrompt`가 받기 요청 뒤의 배경 확인에만 권한 요청을 허용하고, 권한 창이 한 번 닫히면 멈춘다. `test-local-engine-browser-access.mjs`와 `simulate-local-engine-connection-ui.mjs`의 `permission-prompt`에서 확인한다. 실제 Chrome 확인은 [이어할 작업](todo.md#2026-12-22--웹-첫-방문과-연결-프로그램-설치-확인-이어할-작업)에 남겼다.
- 첫 방문 연결 프로그램 준비에서 받기 버튼 하나를 표시하고 브라우저 권한을 기다릴 때만 연결 허용을 추가하도록 정리했다. 요청 후 다운로드 목록에서 설치 파일 실행과 다시 받기를 안내하며 연결하면 사라진다. 준비 카드 배경·버튼 정렬, 좁은 화면 순서와 연결 복구 설정을 통일했다. 미응답·기존 연결·권한·설치 정보 실패 및 실제 파일 없이 모의 모델 준비로 이어지는 [시나리오 점검](docs/frontend-simulation-testing.md#첫-방문의-연결-프로그램-준비--2026-12-22)을 마쳤다.

- [GitHub 빌드와 Wrangler 웹 배포](docs/web-local-engine-followup-plan.md#github-빌드와-wrangler-웹-배포) 최초 실행 완료. Worker 해시, 후보 화면, 운영 HTML과 기존 다운로드 유지, 태그는 [릴리스 검증 기록](docs/release-checklist.md)에 남겼다.

- PC 버전 받기에서 심사 지원 시스템의 배지와 웹 회의록 이전 안내를 삭제하고 비밀번호 제출 버튼을 다운로드로 줄였다. [팝업 회귀 검사](docs/frontend-simulation-testing.md#팝업-회귀-검사)에서 입력 전후·오류 위치와 크기, 재시도·취소·닫기를 확인했다.

- 음성 인식 모델명을 한 줄로 유지하고 요약 모델과 같은 하단 진행 줄을 쓴다. 새 회의록은 정지 아이콘과 중지 지점을 표시한다. `_model_download_snapshot`이 이어받기를 지원하지 않아도 중지 지점이 남도록 [모의 검사](docs/frontend-simulation-testing.md#새-분석과-모델-조작--2026-12-22)에서 두 상태를 구분했다.

- `Settings`에서 모델별 중복 입력, 늦은 중지 응답, 요약 이어받기 복원과 완료 초점을 고쳤다. `MeetingWriter.handleStartFreshFromResume`은 제목에 초점을 돌린다. [모의 화면 검사](docs/frontend-simulation-testing.md#새-분석과-모델-조작--2026-12-22)의 `downloads`와 `writer-layout`을 현재 구조에 맞추고 지연 응답·재진입·키보드 회귀 검사를 추가했다. 독립 검토 후 설정 저장 대기·검색·모델 미설치까지 재검사했다.

- 설정 모델 받기·중지·이어받기를 테두리 없는 아이콘으로, 설정·작성 화면의 준비 완료를 선택 모델명 옆 체크로 통일했다. 새 회의록을 760px로 맞추고 방패 안내·음성 인식 모델 버튼을 적용했다. Storybook 87건·CSS 검사·독립 리뷰 통과.

- 병합 후 독립 검토에서 찾은 저장 알림 시간 제한·회의록 간 이름 저장 잠금·ASR 비교 안내를 수정했다. `MeetingHistory`에서 폴더 열기 알림 유지와 회의록 ID별 저장 상태를 적용하고 `simulate-meeting-detail-flow.mjs review-regressions`로 겹친 저장과 7초 후 Tab·Enter·Escape를 확인했다. [ASR 안내](docs/asr-model-benchmark.md), [작업 일지](worklog.md#2026-12-22). 실제 설치본은 미검증이다.

## 2026-12-21

- [기록 기준](AGENTS.md#작업-기록-관리)에 따라 작업 일지를 도입했다. 기존 할 일에서 완료된 묶음을 이력으로 옮기고 미결 과제와 검증 근거의 연결을 확인했다.

- 모델이 없는 환경에서도 실행 오류를 확인하도록 `test_diarization_runtime_error_is_persisted_with_detail`의 모의 대상을 `resolve_diarization_model_path`로 바꾸고 호출 횟수를 검사했다.

- 앱의 개발용 ASR 비교 화면과 메뉴, 샘플 회의 자동 등록·재시도, 웹·데스크톱 플래그와 엔진의 결과 목록·상세 API 및 권한 매핑을 제거했다. 일반 음성 인식, 독립 평가 도구와 기존 저장 자료는 유지한다. 재도입은 [로드맵](roadmap.md)에서 보류한다. `test-api-auth-boundary.mjs`와 `test_comparison_routes_are_absent_from_engine`에서 앱 참조와 엔진 경로가 없는지 검사한다. 기존 배포 파일은 교체하지 않았다.

- [디자인 시스템](docs/design.md) 검토 후 폴더 생성 지연 중 초안 교체와 참석자 이름의 조합 중 저장을 막았다. `Sidebar.handleCreateFolder`에서 중복 제출을 막고 `addMeetingFolder`는 실패 시 이미 취소된 트랜잭션을 다시 취소하지 않는다. `MeetingHistory.handleSaveSpeakerLabels`의 중복 저장을 막고, 독립 리뷰에서 발견한 응답 지연에 대비해 `requestMeetingOutputMutation`의 동기화만 15초로 제한했다. `simulate-meeting-detail-flow.mjs`에서 실패·재시도, 입력·저장값, 본문 시간 초과와 재편집, 저장 알림의 수동·자동 닫기와 초점을 확인했다.
- 저장 알림은 AppToast, 파일 제거는 TooltipIconButton, 시험판 암호는 공통 입력을 사용한다. 설정 모델 삭제와 용어 삭제 후 초점, 연결·업데이트의 중복 닫기, 작성 화면의 높이와 어두운 토큰 대비를 보완했다. [시뮬레이션](docs/frontend-simulation-testing.md)에서 중단됐던 작성·폴더 복구·연결·응답 지연·음성 재생·사이드바·보관함 7종 통과. 저장 알림과 음성 모델 삭제 예제를 추가한 Storybook 검사 153건 통과, 외부 요청 0건. Vite와 Chromium의 합성 자료 기준이며 실기 한글 입력·설치 엔진·운영 검증은 포함하지 않았다.

- [Windows 배포 후보 검증](docs/release-checklist.md#release-20261221) — 실제 공개 엔진 기준 복원, 동시 설치 차단과 요약 이력 검사 보강, 신규 설치·업데이트 후 기록과 음성 재생 확인.

## 2026-12-19

- [요약 이력](docs/frontend-simulation-testing.md#summary-versions) — 작성본 탭을 오른쪽 이력 버튼으로 바꿨다. 이전 내용을 미리 보고 새 버전으로 저장할 수 있다. 독립 리뷰 후 장기 오프라인 편집과 복원 시 최신 AI 상태 보존을 보완했다. 실모델 두 흐름에서 복원 직전 버전 재열기와 파일 18개를 확인했다.
- [AI·사용자 작성본 분리](docs/frontend-simulation-testing.md#summary-versions) — AI 없이 직접 작성, 사용자 우선 표시, AI 재생성과 작성본 선택 저장·복구. 독립 리뷰에서 확인한 오래된 초안 복사와 원문 재수정 시점 표시를 보완했다.

## 2026-12-18

- [재생성 전 편집본 복원](docs/frontend-simulation-testing.md#summary-edit-20261218) — 회의별 한 개 보관, 미리보기와 저장, 오래된 요청의 덮어쓰기 방지.

- [전체 요약·결정·할 일 편집](docs/frontend-simulation-testing.md#summary-edit-20261218) — 제목만 바꾸면 정리 상태를 유지한다. 편집본 저장·복구·파일 3종·재생성 교체 보호와 독립 재검토 완료. Python 259건, 화면 검사 2종 통과.

- [제목과 결정 확인 보조](docs/prompt-evaluation.md#assisted-check-20261218) — 식별자 파일명 대체를 제한하고 마지막 결론 발언을 확인 항목에 최대 한 건 표시한다. 독립 검토 후 원문 수정 시 동기화도 보완했다. `ClosingDecisionCheckTest`, `test_sync_identifier_filename_keeps_generic_heading_until_manual_edit` 포함 249건 통과, 기존 응답 69건 재생.

- [공개 업무회의 2건 단계별 검증](docs/prompt-evaluation.md#work-meetings-20261218) — 방송문화진흥회 속기록과 OpenStack Nova 개발팀 채팅을 로컬 모델로 처음부터 실행했다. 425·146개 발언과 102·25개 메모의 전달을 확인했다. 제목이 모두 파일명으로 남은 이유와 원응답의 수치·결의 누락을 기록했다.

- [요약 제목 복구](docs/prompt-evaluation.md#opening-title-20261218) — 통합 근거가 부족해 ‘회의록’으로 남은 경우 `summary_title.resolve_title`에서 시작 발언을 최대 한 번 대조한다. 독립 리뷰 후 연속 도입어 오인과 자동 파일명 동기화 시 제목 덮어쓰기를 보완했다. `MeetingTitleTest`와 `test_sync_preserves_announced_heading_until_manual_rename_or_source_edit` 포함 245건 통과. 공개 회의 3건은 본문 변경 없이 제목 복구, 합성 업무 대화 38건은 명칭 11건과 파일명 27건을 확인했다.

- [다단계 요약 통합과 근거 대조](docs/prompt-evaluation.md#merge-evidence-20261218) — 거절된 제목·개요를 재사용하던 `_separate_plan`과 중간 모델 문구를 전달하던 경로를 수정했다. `_batch_preview`는 추출 논점과 원문 발췌를 전달한다. 독립 리뷰 후 통합 응답의 확인 사항 유입을 차단하고 `_evidence_title`의 부정·미정 반례를 보완해 재검토했다. `test_later_merge_uses_extraction_anchors_not_intermediate_prose`, `test_matching_model_labels_cannot_remove_qualifications_from_title` 포함 확대 231건과 합성 모의 16회 통과. 별도 본회의를 포함한 2건에서 부분 노트 96·81건 보존과 최종 번호 검증 통과를 확인했다.

- [장문 출력 중단 복구](docs/prompt-evaluation.md#length-recovery-20261218) — `generation_gateway`가 길이 초과를 구분하고 `summary_evidence.summarize_with_evidence`가 중단된 구간만 한 번 재분할한다. `tests.run_model_review`도 같은 경로를 사용한다. 독립 리뷰 후 여러 줄 발언 보호를 추가하고 재검토했다. `test_structured_length_retries_only_the_truncated_unit_in_order`, `test_output_limit_never_recurses_or_splits_protected_input`, `test_output_limit_recovery_obeys_global_budget` 포함 229건과 합성 모의 16회 통과. Windows 환경 복구 시 빈 Git 설정이 사라지는 현상을 재현해 확대 검사 프로세스에서만 설정 주입을 분리했다. 실제 모델 2종 입력에서 횟수 예시의 중단 복구를 확인했다.

- 집 PC에서 `422411b`의 요약 회귀 검사 140건 통과 후 로컬 `qwen3.5:4b`로 [합성 회의 8종을 두 방식으로 평가](docs/prompt-evaluation.md#home-eight-20261218)했다. 전환 경계가 11에서 9로 이동했으나 조건 반전과 출력 중단 등이 남아 기본값을 유지했다. 결과 폴더는 집 PC에만 있다. Python 3.12.16에서 `pip check`와 런타임 검사 7건은 통과했다.

- 인계 전 합성 8종을 기본·경계 조정 방식으로 각각 모의 실행했다. 16회 모두 생성 오류 없이 끝났고 전환 표본에서만 후보 경계가 11에서 9로 이동했다. 독립 리뷰에 따라 `test_numbered_short_and_long_meetings`에서 사업 100건의 화자 배정까지 확인한 뒤 요약 검사 140건이 통과했다. [집 PC 시작 순서](todo.md#home-summary-start)에서 완료한 동등성 대조와 남은 실모델 평가를 구분했다.

- [요약 변경 검증](docs/prompt-evaluation.md#요약-변경-검증)을 개발 지침과 푸시·릴리스 검사에 연결했다. 합성 109조합을 회귀 검사로 옮기고 `tests.run_model_review --sample`에 입력 8종을 추가했다. 독립 리뷰에서 빠진 기본 설정·기준 파일 경로와 안건 전환 표본을 보완하고 재검토했다. 요약 140건 포함 확대 검사 254건, 훅 검사 23건 통과 후 경로 선택·릴리스 포함 검사 2건을 재확인했다. 실모델 품질 평가는 집 PC에서 진행한다.

- 장문 요약에서 ‘2번 했습니다’ 같은 횟수가 번호 표제로 인식돼 개요가 교체되거나 원문이 중복됐다. `summary_evidence.preserve_numbered_items`의 표제를 제한하고 `test_counts_do_not_replace_or_supplement_summary`로 단독·반복·혼합 발언을 확인했다. 균등 분할 후에도 12·8을 전제한 `test_adaptive_split_preserves_order_and_limits`는 10·10 기준으로 이동·유지, 호출 생략, 잘못된 응답 거부를 구분해 검사한다. 관련 자동 검사 251건 통과, 독립 검토 2건에서 추가 결함 없음.

- [엔진 0.1.24 베타와 데스크톱 1452431 로컬 검증](docs/release-checklist.md#local-1452431) — 12개 커밋을 main에 푸시하고 설치 파일과 신규·업데이트 ZIP을 빌드했다. 엔진의 첫 구간 재사용, 데스크톱 재시작 후 음성 재생, 기존 공개본 업데이트 후 시험 파일 26개의 해시 보존을 확인했다. 설치 마법사와 운영 HTTPS 검증은 체크리스트에 남겼다.

- [푸시·릴리스 검사 범위](docs/release-checklist.md#6-배포-전-자동-점검)에 요약 표시와 내보내기 검사를 연결했다. `Get-PrePushCheckPlan`의 중복 방지·경로 선택과 릴리스 포함 관계를 검증했다. Windows PowerShell 하위 프로세스가 비어 있는 Git 인증 도우미 설정값을 누락해 패키지 검사 6건이 실패했다. 로컬 검사 프로세스에서만 주입된 Git 설정을 분리해 기본 252건과 API 443건이 통과했다. 실제 원격 작업의 인증 설정은 유지한다.

- A4에서 내용 없는 항목을 생략한 뒤 고정 제목과 순번을 기대하던 `backend.test_summary_display`에서 오류 10건이 발생했다. 실제 제목 경계와 주제 목록·본문을 대조하도록 수정했다. `export_layout.display_time`은 시각 뒤의 분만 붙이고 옛 비문자열 항목을 처리한다. `test_print_preserves_transcript_evidence_and_participant_names`에서 대화록·근거·이름 원문을 HWPX 본문·미리보기·Word에서 대조했다. 내보내기 집중 검사 23건 통과.

- [인사와 실제 업무 실모델 비교](docs/prompt-evaluation.md#2026-12-18-인사와-실제-업무의-구분). `summary_prompts.direct`의 어미만으로 원문 인용을 요구하던 경로를 분리하고 `test_polite_endings_require_task_judgment_before_quoting`으로 보호했다. 독립 검토에서 지적된 미정 사항 누락을 교정하고 재검토했다.
- `summary_evidence.evidence_units`는 12줄씩 자른 끝에 짧은 응답만 남지 않도록 같은 호출 수로 균등 분할한다. `preserve_numbered_items`는 조사가 붙은 번호 표제를 인식한다. `test_dense_turns_fit_note_limit_without_reordering`과 `test_numbered_topics_match_particles_without_losing_similar_labels` 등 45건을 통과했다.
