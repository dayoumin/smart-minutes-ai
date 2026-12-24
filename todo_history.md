# LMO 회의록 완료 이력

[현재 할 일](todo.md) · [작업 일지](worklog.md) · [장기 계획](roadmap.md) · [분리 기준](AGENTS.md#작업-기록-관리)

## 이전 이력

날짜는 각 파일에 담긴 기록의 범위다. 기존 기록은 주제별로 묶여 있어 기간이 겹친다.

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

## 2026-12-24

- PC앱 명칭·완료 표시. [검사](docs/frontend-simulation-testing.md).

- NIFS 생명공학과 표식과 배포 UI 점검 기준을 반영했다. [디자인](docs/design.md)·[릴리스 체크리스트](docs/release-checklist.md).

## 2026-12-23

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

- [푸시·릴리스 검사 범위](docs/release-checklist.md#6-배포-전-자동-점검)에 요약 표시와 내보내기 검사를 연결했다. `Get-PrePushCheckPlan`의 중복 방지·경로 선택과 릴리스 포함 관계를 검증했다. Windows PowerShell 하위 프로세스가 비어 있는 Git 인증 도우미 설정값을 누락해 패키지 검사 6건이 실패했다. 로컬 검사 프로세스에서만 주입된 Git 설정을 분리해 기본 252건과 API 443건이 통과했다. 실제 원격 작업의 인증 설정은 유지한다.

- A4에서 내용 없는 항목을 생략한 뒤 고정 제목과 순번을 기대하던 `backend.test_summary_display`에서 오류 10건이 발생했다. 실제 제목 경계와 주제 목록·본문을 대조하도록 수정했다. `export_layout.display_time`은 시각 뒤의 분만 붙이고 옛 비문자열 항목을 처리한다. `test_print_preserves_transcript_evidence_and_participant_names`에서 대화록·근거·이름 원문을 HWPX 본문·미리보기·Word에서 대조했다. 내보내기 집중 검사 23건 통과.

- [인사와 실제 업무 실모델 비교](docs/prompt-evaluation.md#2026-12-18-인사와-실제-업무의-구분). `summary_prompts.direct`의 어미만으로 원문 인용을 요구하던 경로를 분리하고 `test_polite_endings_require_task_judgment_before_quoting`으로 보호했다. 독립 검토에서 지적된 미정 사항 누락을 교정하고 재검토했다.
- `summary_evidence.evidence_units`는 12줄씩 자른 끝에 짧은 응답만 남지 않도록 같은 호출 수로 균등 분할한다. `preserve_numbered_items`는 조사가 붙은 번호 표제를 인식한다. `test_dense_turns_fit_note_limit_without_reordering`과 `test_numbered_topics_match_particles_without_losing_similar_labels` 등 45건을 통과했다.

## 2026-12-17

- HWPX의 문서 정보 제목을 생략하고 목록 내어쓰기와 요약·보고서 날짜 및 시각 표시를 정리했다. <code>export_layout.display_time</code>은 원본 대화록에 적용하지 않는다. Word에서 숫자와 한글 사이가 다시 벌어져 <code>_configure_document</code>에 자동 간격 해제를 명시했다. HOP 전체 화면과 긴 목록, Word 인쇄본을 전후 대조하고 <code>test_print_layout_across_scopes</code> 및 <code>test_print_date_spacing_preserves_other_words</code>로 보호한다.

- 회의 요약 등 큰 항목이 앞 문단에 붙어 보여 <code>export_layout.py</code>에서 앞뒤 간격을 16pt·5pt로 통일했다. HOP과 Word 인쇄본에서 개관 준비 예시 한 쪽을 확인하고 <code>test_print_layout_across_scopes</code>에 간격과 다음 문단 유지 설정을 추가했다.

- HWPX에 구역 설정이 없어 본문이 용지 가장자리에 붙었다. <code>export_layout.py</code>와 양쪽 생성기에 [A4 인쇄 기준](docs/report-export-manual-qa.html)을 적용하고 빈 선택 항목, Word 보고 양식 중복과 빈 줄을 정리했다. <code>_hwpx_needs_regeneration</code>은 여백 누락도 검사한다. <code>test_print_layout_across_scopes</code>로 네 범위·160개 발화·여백 누락을 점검했다. HOP에서는 본문 상대 크기를 명시해 글자가 사라지던 현상을 해결했고, 개관 준비 예시를 HOP과 Word에서 각각 한 쪽으로 확인했다. 한컴 한글 직접 검증은 기존 A4 항목에 남겼다.

- [소형 모델 부분 요약 실험](docs/prompt-evaluation.md#2026-12-17-소형-모델-부분-요약-실험-종료)에서 10구간의 기존·간결한 목록·근거 우선 방식을 비교했다. 일부 누락 복구와 함께 근거 없는 확정 및 연도 추가가 발생해 기존 제품 방식을 유지했다.

- [모델 교체 검사와 비교 이력](docs/prompt-evaluation.md#요약-모델을-변경할-때)을 추가했다. Qwen 4B와 LFM3 1.7B의 직접 요약과 장문 분할을 대조했다. 독립 검토 후 불완전한 응답과 잘못된 경계값을 거부하도록 보완했다. 집중 검사 220건과 53개 입력의 요청 115건 동등성 검사를 통과했다. 제품 기본값은 유지했다.

- 아래 두 표현별 보정 실험은 특정 말투에 의존해 제품 적용을 철회했다. `82b7afd`의 요약 동작으로 복귀하고 [안건 분할과 원문 검증 실험](docs/prompt-evaluation.md#안건-분할과-원문-검증-실험-계획)으로 전환했다.

- 의회 원문에서 개관 월 정정, 착수 예정 답변, 짧은 맞장구 다음의 명시적 수락을 요약 주제·할 일에 반영했다. 동일 요청 42건의 로컬 응답 재생과 4개 사례의 Chromium 저장·재열기 및 Markdown·HWPX 출력을 확인했다. 집중 검사 216건. 독립 검토에서 지적한 다른 시설의 개관 월과 연속 질문은 `test_followup_timing_and_explicit_acceptance`에 반영했다.

- `82b7afd` 이후 `retain_source_followups`에서 발언자가 있는 명시적 자료 요청과 월 단위 기한을 포함한 계획을 원문으로 보완했다. 의회 두 구간, 방송, 발췌의 실제 Qwen 응답 42건을 동일 요청으로 재생했다. 의회 앞 구간의 할 일은 0→1건, 후반은 1→3건, 방송은 0건 유지, 발췌는 요청자 이름을 복구했다. 10월 전 개편 계획도 주제에 남았다. 집중 검사 215건, Chromium 재열기와 Markdown·HWPX 4쌍을 확인했다. 독립 검토에서 지적한 무관한 완료 발언과 화자가 다른 동일 요청은 `test_source_followups_preserve_role_deadline_and_withdrawal`에 추가하고 재검토했다.

- [실제 회의와 방송 대담의 세 버전 대조](docs/prompt-evaluation.md#실제-회의와-방송-대담의-세-버전-대조)에서 병합 전·모듈화 직후·수정본의 실생성과 고정 응답 재생을 분리했다. 의회 후반부의 주말 운영 검토 조건과 규제 완화 결과 공유 요청은 복구됐고 정정·업무 누락은 할 일에 남겼다.

- [개요와 장문 누락 대조](docs/prompt-evaluation.md#개요와-장문-누락-대조)에서 병합 전과 모듈화 직후의 동일 누락을 확인했다. `_generate_summary_once`에서 문자열 배열 개요를 복구하고 `evidence_units`와 `preserve_numbered_items`로 근거 추출 한도와 유사 발언 병합에 따른 번호 누락을 보완했다. 합성 사업 번호 37개에서 100개로 개선됐다. 집중 검사 214개와 Chromium 재열기·Markdown·HWPX 본문 대조를 통과했다. 독립 검토가 지적한 호출 한도 문제는 `test_many_short_turns_leave_capacity_for_merging`에서 발언 1,536건으로 확인하고 재검토했다.

- [원문 인용 적용](docs/prompt-evaluation.md#원문-인용-적용-결과). 요약을 압축하며 담당자·기한이 누락되는 문제를 줄이기 위해 summary_prompts.direct에서 업무가 있는 직접 요약의 원문 인용과 출력 위치를 변경했다. 제품 요청 해시와 재시도 원문 보존을 포함한 210개 검사, 기존 문구 115쌍 대조, 단문·장문 모의 교차 재생, 실모델 4개 사례와 저장·내보내기 2개 사례를 확인했다.

- 개관 준비 시험 회의의 동일 대화록으로 [직접 요약 수정안 3종](docs/prompt-evaluation.md#2026-12-17-개관-준비-회의-문구-비교)을 실모델에서 비교했다. 기존·수정 요청과 원응답, 재시도, 앱 후처리를 담은 로컬 비교 화면 12개 조합을 Chromium에서 확인했다.

- [집 PC 프롬프트 실험](todo.md#집-pc-프롬프트-실험) 1~4번을 병합본 `e3c4308`에서 실행했다. [실모델 대조](docs/prompt-evaluation.md#2026-12-17-집-pc-실모델-대조)에서 단문·장문 모두 양방향 재생과 독립 생성 결과가 일치했다. 격리 저장·재열기 5건과 파일 10개를 확인했다. 원본 pairs.json은 로컬에 보관했다.

- 설정의 Ollama 안내가 모델 사이에서 줄바꿈되던 문제를 수정했다. Settings.tsx에서 연결 문제와 준비 상태만 분석 제목 오른쪽에 표시한다. SettingsHint의 keepInDialog로 실행 안내를 설정창 안에 배치했다. 정상 연결 시 별도 행이 없다.
- Vite 격리 검사 simulate-settings-model-management.mjs에서 실행 실패·재시도·연결 복구·도움말 경계·업데이트 중 다운로드 잠금을 확인했다. 설정 Storybook 46개, 타입 검사, ESLint와 독립 리뷰를 통과했다. 운영 웹과 데스크톱 배포본 검증은 별도다.

- [소수 사용자 시연 준비](todo.md#소수-사용자-시연-준비)를 우선하도록 정리했다. 기본 문구를 유지한 실물 검증과 시연 이후의 문구 실험을 구분하고 [비교기 구현](roadmap.md#프롬프트-실험-비교기-구현-보류)을 로드맵으로 옮겼다. 시연과 설치본 검증은 미완료다.

- [실험 비교기 계획 0.2](docs/prompt-comparison-viewer-plan.html#comparison)에 독립 검토 5건을 반영했다. 첫 차이는 호출 순서와 병합 근거를 함께 대조하며, 형식 버전·합성 검사표·익명 채점 분리 기준을 정했다. 비교 엔진을 먼저 검증하도록 개발 순서를 변경했다. 파일 형식과 실행기 자체는 변경하지 않았다.

- [프롬프트 실험 비교기 계획과 시안](docs/prompt-comparison-viewer-plan.html)을 문서 허브와 실험 설계서에 연결했다. MLflow·Promptfoo 공식 화면과 Langfuse·Phoenix 문서를 참고했다. 독립 검토 후 공유 원문과 두 입력 일치를 구분하고 재생 기록이 없을 때의 판정 한계를 명시했다. 오프라인 Chromium에서 고정 사례 4개와 단계 5개, 문서 탐색과 키보드 조작을 확인했다. 실제 파일 연결은 후속 작업이다.

- [집 PC 실행 순서](todo.md#집-pc-프롬프트-실험)와 [양방향 응답 재생](tests/run_prompt_pairs.py)을 추가했다. 합성 단문·장문 모의 재생, 요청 불일치·잘림·모델 편차·원격 별칭·실행 환경 변경 감지를 확인했다. 독립 검토 후 버전 누락도 거부한다. 프로젝트 Python 3.12.16에서 프롬프트 검사 21건과 이를 포함한 관련 검사 208건이 통과했다. 실모델과 앱 저장 검증은 집 PC에서 진행한다.

- [설계 1.3](docs/prompt-experiment-design.html#quality)에 프롬프트 내용 품질 검토를 분리했다. [수정안 5종](tests/prompt_quality.py)을 합성 요청 115건에 적용해 의도한 42건의 차이와 73건 유지를 확인했다. 독립 검토에서 확인한 장문 발췌 예산 변동과 맥락 누락 검사 문제를 [회귀 검사](tests/test_prompt_quality.py)로 보완했다. 관련 unittest 202건 통과. 오프라인 Chromium에서 설계서와 보고서 두 개의 전문 각 115쌍·탐색·화면 폭을 확인했다. 제품 기본 문구는 유지했다.

- [설계 1.2](docs/prompt-experiment-design.html)에서 구조 동등성, 문구 개선, 공용화 검토를 분리했다. [최종 입력 대조 도구](tests/compare_prompt_inputs.py)로 합성 상황 53개, 전송 직전 요청 115건을 확인했다. 네 가지 의도적 변경을 모두 감지했고, 오프라인 Chromium에서 양쪽 전문 115쌍이 표시 데이터와 일치하는지 확인했다. 실모델로 양쪽 경로를 비교하는 과제는 남겨 두었다.

- [프롬프트 실험 설계 1.1](docs/prompt-experiment-design.html#judge)에 독립 검토 결과를 반영했다. 오류 합계가 같아도 새 중대 오류가 생긴 경우, 모호한 사실 삭제, 최종 생성 실패를 대입해 판정 기준을 확인했다. 비용 비교는 최종 16쌍과 해당 재시도 전체로 고정했다. 설계 검토 단계로 실제 모델은 실행하지 않았다.

- [회의록 프롬프트 실험 설계서](docs/prompt-experiment-design.html)를 문서 허브의 평가/품질에 연결했다. 이전 한국어 축약안과 후속 영어 축약안을 구분하고, 사례 분리·실행 순서·오류 판정·기록 양식을 정리했다. 오프라인 Chromium에서 360·768·1366px 가로 넘침, 목차 6개와 허브 왕복을 확인했다. 새 후보의 실험 결과는 아직 없다.

- [Qwen 3.5 4B 단문 예비 비교](docs/prompt-evaluation.md#2026-12-17-qwen-35-4b-단문-예비-비교)를 설치된 모델로 진행했다. 합성 사례 2개 × 문구 2개 × 시드 3개를 실행하고 원시 응답과 메모리 여유를 확인했다. 기존 문구를 유지하고 시험 서버 종료를 확인했다.

- [조립식 프롬프트](backend/pipeline/summary_prompts.py)로 분리하고 진단 기록에 해당 파일의 해시를 포함했다. 분리 전과 후에 `test_exact_baseline_requests`로 45개 시나리오의 요청 99건을 대조했다. 독립 검토 후 `test_only_final_merge_receives_decision_history`를 추가했다. [관련 unittest 193건](docs/prompt-evaluation.md)이 통과했다. 공용 playbook에는 검토 과제만 등록했다.

- [프롬프트 비교 계획](docs/prompt-evaluation.md)과 [오프라인 검사](tests/test_prompt_comparison.py)를 추가했다. 생성 7경로의 요청·재시도와 표준 보고서 무호출을 확인했다. Windows Python 3.12.16에서 관련 unittest 183건이 통과했다. 모델을 실행하지 않았으며 제품 프롬프트와 공용 playbook은 유지했다.
