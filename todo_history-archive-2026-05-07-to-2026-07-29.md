# 완료 이력 2026-05-07 ~ 2026-07-29

[최근 이력](todo_history.md) · [현재 과제](todo.md)

아래 항목은 당시의 작업과 검증 범위를 보존한 기록이다. 현재 설치·배포 절차는 [릴리스 체크리스트](docs/release-checklist.md)를 따른다.

## 2026-07-29

- [x] 2026-07-29 회사 PC 첫 작업: 균형형 landing-inspired 기능 작업면 적용
  - 2026-10-20 점검: 아래 07-30 정리의 `ui-structure.json`은 archive로 옮겨졌고 구현 근거로 쓰지 않는다. 현재 근거는 `docs/design.md` 방향 A다.
  - 2026-07-30 정리: 이 항목의 위계·메타 스트립·열린 대화록·command bar 원칙은 새 프로덕션 디자인 명세에 흡수했다. 후속 구현은 별도 중복 작업으로 진행하지 않고 `ui-structure.json`을 따른다.
  - 홍보용 랜딩 페이지나 설명 문구를 추가하는 작업이 아니다. 랜딩 페이지의 여백, 비례, 초점, 레이어링만 기능 중심 회의 작업면에 적용한다.
  - 현재 상세 화면은 메타, 상태, 탭, 명령, 본문이 비슷한 간격과 테두리 강도로 연속되어 시각적 대·중·소 계층이 약하다. 단순히 모든 간격을 넓히지 말고 큰 덩어리 사이 여백과 내부 밀도를 분리한다.
  - 기본 방향은 `균형형`이다. 제목과 핵심 상태에 초점 영역을 주고, 일시·목적·원본 파일은 가벼운 메타 행으로 낮추며, 처리 상태와 음성 재생기는 하나의 집중 영역으로 묶는다.
  - 탭과 검색은 작업 전환 경계로 유지하고, 탭별 command bar에서는 현재 핵심 동작 하나만 primary로 강조한다. 대화록 본문은 카드 중첩보다 열린 scan-list 작업면을 유지한다.
  - 현재 웹 제품과 후속 데스크톱 앱이 `desktop-app`의 공통 React UI를 공유하도록 구현한다. 웹 중심형의 과도한 여백, 모바일 내비게이션, 마케팅 hero·소개 문구·기능 홍보 블록은 범위에서 제외한다.
  - 먼저 회의 상세 화면 한 곳에 적용해 현재형과 비교한 뒤, 승인된 리듬을 새 회의록 작성·기록 정리·보고서 화면으로 확장한다.
  - 검증은 1024/1280/1440/1920px 실제 콘텐츠 폭, 긴 제목·긴 목적·원본 파일 없음, 상태 실행 중·완료·오류, 검색과 command bar 줄바꿈, 키보드 포커스, 가로 overflow 0을 포함한다.
  - 2026-07-29 진행: 회의 상세 제목 계층, 가벼운 메타 스트립, 상태·음성 집중 표면을 1차 적용했다. 1024/1280/1440/1920px 캡처와 가로 overflow 0, 전체 회의 상세 Playwright 시뮬레이션, 타입 검사, 변경 파일 lint, 웹 빌드로 확인했다.
  - 이 작업이 끝나면 기존 다음 순위인 기록 정리·보고서 탭의 command bar, 결과 카드, 빈 상태, 생성/재생성 상태 통일을 이어서 진행한다.

## 2026-07-27

- [x] 0-0-0-3-1순위: Ollama 기반 정리 기능 상태·오류 계약 통합
  - 2026-10-20 점검: 닫음. 본문은 이 항목 아래 기록에서 완료로 적혀 있다. 남은 모델 상태 TTL 캐시 P2는 「속도 개선 후보」에서 다룬다.
  - 상태 조회, 서버 기동, 모델 준비, 실제 추론을 별도 단계로 구분하고 설정/기록 정리/보고서가 같은 상태 계약을 사용하게 한다.
  - 실패한 정리가 완료로 보이지 않게 하고, 기존 대화록과 정상 정리 결과는 보존한다.
  - 단계별 구현과 검증 기준은 `docs/ollama-reliability-review-plan.md`를 따른다.
  - 2026-07-27 completed: `/api/models/status` is now a probe only. It never starts the Ollama runtime; an explicit model action may start a managed runtime.
  - 2026-07-27 completed: transcript-first is the default. Deferred diarization can use preserved audio later without invalidating the STT resume checkpoint.
  - 2026-07-27 completed: summary, topic, participant, and report generation now share one Ollama gateway and the same structured recovery contract for missing runtime/model, connection failure, timeout, invalid response, cancellation, and internal failure.
  - 2026-07-27 completed: explicit generation failures no longer return as successful summaries, completed results stay available after a failed regeneration, and model/storage errors no longer expose raw paths or CLI output in the UI.
  - 2026-07-29 completed: new installs and missing-field recovery now keep transcript-first analysis and `gemma4:e2b` aligned; update packages continue to preserve explicit existing settings. Missing local model paths use `model_missing` instead of the Ollama runtime recovery path.
  - Remaining P2: define TTL/invalidation for status checks and separate automated versus manual scenarios for pull, stop, restart, and offline PCs.
  - 2026-07-27 completed: repaired primary/detail tab Playwright selectors and added runtime-error retry plus persisted audio-missing regression coverage.
  - 2026-07-27 completed: audited backend progress events so user-facing messages stay safe while raw exception details remain in logs.
  - 2026-07-27 completed: the STT model smoke now uses a real speech fixture from LMO_REAL_AUDIO_FIXTURE or video\portable_video_15s.mp4, and skips clearly when no speech fixture is available.

## 2026-06-15

- [x] 2026-06-15 2026 제품형 UI/UX 현대화
  - 2026-10-17 닫음: 방향 A「조용한 문서」로 대체. 계획 원본은 `docs/archive/design-2026-06-to-10/ui-ux-2026-modernization-plan.md`에 보관.
  - 1차 범위는 상세 화면 작업면 재구성, 기록 정리/보고서 command bar 통합, 새 회의록 작성 화면 분석 준비 플로우 개선으로 잡는다.
  - 2차 범위는 대화록 리스트 가독성, skeleton/전환 상태, 모달/메뉴/버튼 미세 스타일 정리다.
  - 기존 디자인 원칙은 `docs/design.md`에 반영했다.
  - 2026-06-16 진행: 새 회의록 작성 화면을 넓은 분석 준비 작업면으로 조정하고, 회의 정보/파일/실행 흐름을 분리했다.
  - 2026-06-16 진행: 정리 맥락/보고 양식 모달에 Escape 닫기, Tab 순환, 포커스 복귀를 추가했다.
  - 2026-06-16 진행: 회의 기록 로딩 상태를 상세 화면과 같은 폭의 skeleton 구조로 바꾸고, 빈 상태도 같은 shell 안에서 보이게 했다.
  - 2026-06-16 진행: 정리 맥락/보고 양식 메뉴에 바깥 클릭/Escape 닫기를 추가하고, 사용자 템플릿 삭제는 확인 모달을 거치게 했다.
  - 2026-06-16 진행: 정리 맥락 수정 시 기존 정리 결과를 stale 처리하고, 보고 양식 삭제 시 기존 보고서 산출물을 보존하도록 계약을 정리했다.
  - 2026-06-16 진행: 기록 정리/보고서 command bar의 2열 전환을 1280px 이상으로 늦추고 1024/768/640px에서 겹침과 가로 스크롤이 없음을 확인했다.
  - 2026-06-16 진행: 정리 맥락/보고 양식 메뉴에 `role=menu`/`menuitem` 의미와 화살표/Home/End/Escape 키보드 네비게이션을 추가했다.
  - 2026-06-16 진행: 정리 맥락/보고 양식 삭제 후 토스트에서 되돌리기할 수 있게 하고, 삭제 직후 기본값 전환과 복원 시 선택값/보고서 보존을 시뮬레이션으로 확인했다.
  - 2026-06-16 진행: agent 큰/작은 관점 검토 결과, 삭제 되돌리기가 다른 회의에 적용될 수 있는 문제와 정리 맥락 freshness 복원 누락을 수정하고 회귀 시뮬레이션을 보강했다.
  - 2026-06-16 진행: 보고서 탭에서 이전 기준 보고서도 보관용으로 계속 표시하고, 생성 전 준비 조건을 체크리스트로 안내하도록 조정했다.
  - 2026-06-16 진행: 보고서 탭의 모델 미준비, jobId 누락, 생성 실패, 재생성 실패, 보고 양식 변경, 긴 본문 줄바꿈 상태를 좁은 시뮬레이션과 브라우저 smoke로 확인했다.
  - 2026-06-16 진행: 보고서 탭에 `보고서 저장`을 추가하고, 다운로드 scope를 대화록/기록 정리/보고서로 분리했다. MD/DOCX/HWPX report scope는 생성된 보고서 본문만 내보내도록 확인했다.
  - 2026-06-16 진행: report/full export와 save-copy의 파일명 suffix, HWPX preview, DOCX 문서 XML, MD 본문을 자동 테스트로 보강했다.
  - 2026-06-16 진행: `D:\Projects\LMO_audio\.tmp\report_export_qa`에 report/full export QA 샘플 파일을 생성하고, HWPX preview와 DOCX XML에 보고서 본문만 들어가는지 확인했다.
  - 2026-06-16 확인: 이 PC의 현재 Codex 실행 환경에서는 LibreOffice/Word/HWP 렌더러를 찾지 못해 자동 시각 렌더 QA는 완료하지 못했다. `D:\Projects\LMO_audio\.tmp\report_export_qa` 폴더를 열어 수동 뷰어 확인 대상으로 남겼다.
  - 2026-06-16 진행: agent 검토 후 보고서 export에서 상위 보고서 본문, 빈 섹션 fallback, 문단/불릿 구조, DOCX 한글 eastAsia 폰트 지정을 보강하고 QA 샘플을 재생성했다.
  - 2026-06-16 진행: 보고 양식 선택값이 보고서 생성 프롬프트, 백엔드 저장, 보관용 상태, 보고서 저장/export까지 이어지는지 agent 큰/작은 관점으로 재검토하고, 섹션 순서 보정과 stale 보고서 보존 계약을 테스트로 고정했다.
  - 2026-06-16 진행: 보관용 보고서에 생성 당시 보고 양식명과 template snapshot을 저장하고, UI 출처 표시와 MD/DOCX/HWPX export 메타가 현재 선택 양식으로 섞이지 않게 했다.
  - 2026-06-16 진행: 모델이 보고 양식과 무관한 섹션을 반환하면 단순 재라벨링하지 않고, 전체 불일치 시 1회 재시도한 뒤 남은 불일치 섹션은 `참고`로 분리하도록 품질 규칙을 고정했다.
  - 2026-06-16 진행: 실제 Word/한글 뷰어 수동 QA를 위한 문서 허브와 보고서 저장 체크리스트를 추가하고, `.tmp\report_export_qa` 샘플 재생성 스크립트를 만들었다. 실제 뷰어 열기 증거는 `docs/report-export-manual-qa.html`의 증거 기록에서 대기 상태로 추적한다.
  - 2026-07-28 진행: 회의 전환 guard를 App 한 곳으로 통합하고, 같은 회의 background refresh·캐시 미스 skeleton·최신 요청 우선·로드 오류 복구·선택 삭제 fallback을 agent 큰/작은 관점과 Playwright 시뮬레이션으로 고정했다.
  - 2026-07-28 진행: 대화록의 카드/본문 버블 중첩을 hairline 기반 scan-list로 바꾸고 1280/800/640px에서 가로 overflow 0, 반응형 열 전환, 본문 줄바꿈을 실제 렌더링으로 확인했다.
  - 2026-07-29 진행: 작성 화면 1152px·회의 상세 1320px 콘텐츠 레일, 실제 콘텐츠 폭 기준 열 전환, 설정 화면의 파일/분석/보관/문제 해결 그룹, 회의 상세 메타 스트립·상태/재생 행·주 동작 계층을 적용했다.
  - 2026-07-29 진행: 기록 정리와 보고서 탭의 command bar를 콘텐츠 폭 64rem 기준으로 전환하고, 결과/빈 상태와 생성·재생성 동작 계층을 통일했다. 1280×720 실제 화면, 보고서 경계 흐름, 템플릿 선택 흐름, 타입·lint로 검증했다.
  - 2026-07-29 진행: 설정 화면의 폭과 정보 레일을 넓히고 지속 오류를 본문 안으로 이동했다. 표시명과 다운로드 설명을 사용자 용어로 정리하고 설정 재시작·모델 관리 시뮬레이션, 타입·lint, 실제 1280×720 화면으로 확인했다.
  - 2026-07-29 완료: 공유 React UI 통합 게이트와 화면 간격·용어·포커스·낮은 창 overflow 마감을 완료했다.
  - 2026-08-14 우선순위 갱신: portable 데스크톱 런타임 게이트는 웹 MVP 이후 별도 제품 단계로 보류한다. 현재 다음 1순위는 `docs/web-runtime-separation-implementation-plan.md`의 2단계 probe·pairing·세션 PoC다.

## 2026-06-05

- [x] 0-0-0-3순위: 데스크탑앱 Ollama 정리 모델 설치 UX 1차 구현
  - 2026-06-05 원격 병합 기준: 설정 화면에서 추천 정리 모델, 직접 입력 모델, 설치된 Ollama 모델, 사용 중 모델 표시가 추가됐다.
  - Ollama 모델 받기/상태 확인/삭제는 사용자 입력 모델명 검증, 받는 중 표시, 완료/실패 안내, 사용 중 모델 삭제 차단, 받는 중 모델 삭제 차단을 포함한다.
  - 자동 검증 기준은 `backend/test_api.py`와 `desktop-app/scripts/simulate-settings-model-management.mjs`다.
  - 남은 일은 회사 PC에서 외부망/내부망 조건별 실제 확인이다. 외부망 PC에서는 설정 화면으로 모델 받기/선택이 되는지 보고, 내부망/오프라인 PC에서는 이미 설치된 Ollama 모델만 감지해서 선택되는지 확인한다.
  - STT 모델은 외부망 PC에서 앱 설정 화면의 `받기`로 다운로드를 시작할 수 있게 한다. 내부망/실패 시에는 관리자가 `models\faster-whisper-large-v3`에 준비한다.
  - 2026-06-06 보완: 참석자 구분 모델은 전달본에 포함하고 설정 화면의 별도 받기 대상으로 노출하지 않는다. Ollama가 없는 PC에서 정리 모델 받기를 누르면 설치 페이지를 열고, 진행 중 메시지를 남기지 않는다. 회의 요약 모델 영역에는 Ollama 설치 링크를 별도로 제공한다.
  - 2026-06-06 보완: 신규 설치 패키지(ZIP)는 `no_models`가 아니라 `no_whisper` 기준으로 만든다. `speaker-diarization-community-1`은 포함하고, 큰 `faster-whisper-large-v3`만 제외한다. 외부망 PC에서는 앱에서 STT 모델 다운로드를 시도할 수 있고, 실패하면 관리자 준비 절차를 따른다.
  - 2026-06-07 보완: STT/Ollama 모델 받기 화면은 진행률, 남은 시간, 중지 버튼을 제공하고, 완료 후 `/api/models/status`로 실제 준비 상태를 다시 확인한 뒤 체크 아이콘으로 표시한다. 자동 반복 확인, `최근 확인`, 긴 완료 배너, 중복 진행 문구는 다시 넣지 않는다.
  - 2026-06-07 추가 안정화: Ollama 모델 받기 시작 직후 중지 요청이 유실되지 않게 하고, 장시간 다운로드 상태 추적과 설정 모델 탭 재진입 시 진행 상태 복구를 추가했다.
  - 다음 회사 PC 실검증에서는 STT 모델 받기/중지/재받기/완료 후 체크 표시, Ollama 모델 받기/중지/사용 전환, Ollama 미설치 링크 이동, 모델 탭 레이아웃 흔들림 여부를 함께 확인한다.

## 2026-06-03

- [x] 2026-06-03 다른/회사 PC 데스크탑앱 실제 검증
  - 2026-10-20 점검: 닫음. 2026-08-13 이후 portable은 웹 MVP의 선행 조건이 아니다(roadmap.md 42-46줄). 다른 PC 확인은 설치 엔진 기준으로 「기능 agent 점검」 A5/A6가 맡는다.
  - 이번 집 PC 검증은 백엔드 단위 테스트, 프론트 typecheck/lint, 웹 기반 Playwright 시뮬레이션까지이며, `releases\lmo_audio\lmo_audio.exe`를 직접 실행한 데스크탑앱 검증은 아니다.
  - 단순 사용 테스트는 집 PC에서 clean portable 빌드를 만든 뒤 `releases\lmo_audio` 폴더 전체를 다른 PC로 옮겨 확인해도 된다.
  - 회사 PC에서 직접 재빌드할 경우에만 최신 `origin/main`을 pull한 뒤, 기존 회사 PC 모델 폴더를 유지하고 코드/설정만 최신화한다.
  - 회사 PC에서 재빌드할 때는 루트에서 `corepack pnpm build`를 실행한다. 이 명령은 웹 빌드가 아니라 사용자용 portable 배포 빌드다.
  - 빌드 후 최종 실행 기준은 `releases\lmo_audio` 폴더 전체다. `lmo_audio.exe`만 따로 빼서 실행하지 않는다.
  - 빌드 후 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify_portable.ps1 -PortableDir releases\lmo_audio`로 manifest, sidecar, 모델, health, export smoke를 확인한다.
  - 실제 앱 검증은 `releases\lmo_audio\lmo_audio.exe` 실행 기준으로 한다. 개발 서버나 웹 브라우저 테스트 결과만으로 완료 처리하지 않는다.
  - 데스크탑앱 한계 체크는 `docs\release-checklist.md`의 `0-1. 데스크탑앱 한계 체크`를 기준으로 본다.
  - 최소 수동 시나리오: 앱 실행 시 콘솔 창 없음, 필수 모델 준비 상태, 짧은 MP4/WAV 대화록 작성, 참석자 구분 실행 가능/불가 상태, 저장공간 부족 안내, HWPX/TXT/DOCX 다운로드, 다운로드 위치와 내부 결과 폴더 구분.
  - Ollama 정리 모델이 없으면 대화록 작성은 완료되어야 하고, 전체 요약/주제별 정리/참석자별 정리는 준비 필요 또는 별도 실행 상태로 남아야 한다.
  - 실패 시 `releases\lmo_audio\logs\analysis.log`, `releases\lmo_audio\backend\logs`, `releases\lmo_audio\backend\outputs`, `releases\lmo_audio\backend\temp`를 확인하고 원인을 기록한다.

## 2026-05-13

- [x] 2026-05-13 clean manifest 재생성
  - 2026-10-20 점검: 지금 `releases\lmo_audio\release-manifest.json`은 2026-06-18 `5e57c2b`를 가리켜 HEAD보다 132커밋 뒤다(portable은 웹 MVP 이후).
  - 2026-06-05 확인: `releases\lmo_audio\release-manifest.json`은 현재 배포 커밋을 가리키고 `dirty=false`다.
  - 이번 PC에는 `backend\.venv-desktop`이 없어 검증된 `backend\.venv\Scripts\python.exe`를 명시해 빌드했다.
  - 다음 반복 배포 기준을 더 깔끔하게 맞추려면 `backend\.venv-desktop`를 복구한 뒤 `corepack pnpm check:portable`까지 통과시킨다.

## 2026-05-12

- [x] 6순위: 최종 배포 zip 재생성
  - 2026-10-20 점검: 닫음. portable은 웹 MVP 이후다. 마지막 신규 설치 패키지(ZIP)는 06-18 `5e57c2b`, 스크립트는 `08825903`이다.
  - 모델 미포함/포함 기준을 명확히 하고, 회사 PC용 설명 md와 함께 다시 묶는다.
  - 2026-05-12 빌드 기록: sidecar/Tauri 빌드는 성공했고, 최상단 안내 파일 한글 파일명/PowerShell 인코딩 문제로 packaging 단계에서 실패했다. 안내 파일은 `START_HERE.txt`로 고정한다.
  - 2026-05-12 검증 기록: `/api/health`, `/api/settings`는 통과했으나 `/api/models/status` 첫 호출이 5초를 넘겨 runtime smoke timeout이 났다. 검증 스크립트 모델 상태 요청 timeout은 최소 60초로 조정했다.
  - 2026-05-12 경로 기록: 이 PC는 기본 `python`/`py`가 유효하지 않고, `backend\.venv-desktop\Scripts\python.exe`도 삭제된 Python 3.11 경로를 가리킬 수 있다. sidecar 재빌드 시에는 실제 실행 가능한 Python을 runtime probe로 확인한 뒤 사용한다.
  - 2026-05-12 검증 기록: 포트 listen 조회는 권한/환경 영향을 받을 수 있으므로, portable smoke 기준은 `/api/health` 응답으로 둔다.

## 2026-05-11

- [x] 0-0순위: `faster-whisper` CPU 비정상 지연 원인 복구
  - 현재 15초 샘플이 600초대까지 늘어나는 현상은 정상 동작이 아니므로, 더 작은 모델로 우회하지 말고 원인을 먼저 복구한다.
  - 빌드 전 게이트는 `로컬 웹 /api/analyze`가 `faster-whisper-large-v3 + cpu + diarization on` 기준으로 다시 실용 속도로 끝나는지로 잡는다.
  - 2026-05-11 확인: 기존 `diarization off` 회귀 기준에서 ASR 벤치 15초 샘플은 `cpu_threads=4`, `num_workers=1` 조건으로 9.88초, 로컬 `/api/analyze` real SSE는 17.73초, portable sidecar real SSE는 35.41초에 완료됐다.
  - 2026-05-11 추가 확인: `diarization on` 기준 portable 90초 샘플은 참석자 3명, 주제별 정리 3개, 참석자별 정리 3개가 생성됐고 133.66초에 완료됐다.
  - 결론: 600초대 지연의 현재 차단점은 해소됐다. 남은 검증은 회사 PC 이동 테스트와 긴 파일 실전 테스트로 분리한다.
  - 우선 확인 범위:
    - 현재 `backend\.venv`와 `backend\.venv-asr-faster-whisper`가 삭제된 로컬 Python 경로를 가리키는 문제 복구
    - `ctranslate2` / `faster_whisper` import 지연
    - Python 3.11 앱 런타임과 별도 ASR 런타임 차이
    - Windows OpenMP / DLL 충돌 가능성
    - 손상된 venv 또는 패키지 설치 상태
  - 전체 앱을 새로 만들기 전에, ASR 런타임(venv/패키지)만 분리 재구성해서 재현 여부를 먼저 확인한다.

- [x] 0-0-2순위: Cohere 보존 기준 유지
  - Cohere 관련 코드와 비교 기록은 삭제하지 않는다.
  - 다만 현재 기본 STT/회사 PC 배포 경로에서는 제외하고, `legacy/benchmark` 후보로 명시한다.
  - 2026-05-11 확인: Cohere 벤치 항목은 보존하되 기본 벤치 대상에서는 제외했다. 필요할 때 명시적으로 id를 지정해 실행한다.
  - 이유: Cohere 품질 문제가 재현됐으므로 기본 후보로 쓰지 않되, 과거 결과 비교와 회귀 원인 추적에는 필요하다.

- [x] 0순위: 배포 혼돈 방지 기준 유지
  - 새 portable 배포는 `scripts\release_portable.ps1`로만 갱신한다.
  - 실제 배포 기준은 `releases\lmo_audio` 폴더 하나로 고정한다.
  - `desktop-app\src-tauri\target\release\portable\lmo_audio`는 중간 산출물로만 본다.
  - 이상 상태가 보이면 `scripts\diagnose_portable.ps1` 결과와 `release-manifest.json` 해시를 먼저 확인한다.
  - `release-manifest.json`은 배포본의 신분증이다. verify/diagnose에서 해시 불일치를 확인한다.
  - WebView 캐시는 필요할 때 렌더 캐시만 지우고 IndexedDB 회의 기록은 보존한다.
  - 2026-05-11 확인: 기존 `lmo_audio` deploy 폴더 재구성, manifest/모델/sidecar/export smoke, deploy sidecar 15초 실제 분석을 통과했다. 이후 배포 위치는 `releases\lmo_audio`로 정리한다.

- [x] 1순위: 회사 PC 기준 portable 폴더 테스트
  - 2026-10-20 점검: 닫음. portable은 웹 MVP 이후다(roadmap.md 42-46줄). 다시 쓸 때 이 절차를 참고한다.
  - `releases\lmo_audio` 폴더 전체를 옮긴 뒤 실행한다. `lmo_audio.exe`만 따로 빼서 실행하지 않는다.
  - 기본 음성 인식 모델은 `releases\lmo_audio\models\faster-whisper-large-v3` 아래에 복사한다.
  - 복사 후 `models\faster-whisper-large-v3\model.bin`, `models\faster-whisper-large-v3\tokenizer.json`, `models\faster-whisper-large-v3\config.json`가 보여야 한다.
  - 참석자 구분 모델은 `models\speaker-diarization-community-1\config.yaml`, `models\speaker-diarization-community-1\embedding`, `models\speaker-diarization-community-1\segmentation`, `models\speaker-diarization-community-1\plda`가 있으면 된다.
  - 2026-05-11 프로젝트 내부 company-smoke 복사본(`.codex-work\company-smoke\lmo_audio`) 기준으로 verify/export smoke와 15초 실제 분석은 통과했다. 실제 회사 PC 또는 회사 PC와 같은 별도 드라이브 이동 검증은 아직 남아 있다.

## 2026-05-07

- [x] 대체 STT 모델 비교 종료: 기본 STT는 `faster-whisper-large-v3`로 고정
  - faster-whisper-large-v3
  - Qwen3-ASR 계열
  - WhisperX 계열
  - 비교 기준: timestamp 구조, diarization 정합성, 한국어 회의 정확도, 처리시간, 로컬 배포 난이도
  - 2026-05-07 확인: 현재 로컬에는 faster-whisper 라이브러리만 있고 `large-v3` 모델 파일은 없음. Cohere는 90초 샘플 후반부에서 로마자식 한국어 전사가 남음.
  - 2026-05-07 추가 확인: `faster-whisper-large-v3` 모델 파일을 받았고 CPU int8/beam1 30초 테스트는 15.45초, 한글 비율 98.8%로 성공.
  - 2026-05-07 추가 확인: 같은 조건의 90초 테스트는 213.86초, 한글 비율 99.7%로 품질은 좋지만 처리 속도가 느림.
  - 2026-05-07 추가 확인: `Qwen3-ASR-1.7B` CPU 90초 테스트는 123.64초, 한글 비율 99.6%로 성공. 기본 결과는 1개 텍스트 세그먼트라 화자 정렬에는 ForcedAligner/문장 병합 검토가 필요.
  - 2026-05-07 추가 확인: `Qwen3-ASR-1.7B + Qwen3-ForcedAligner-0.6B` CPU 30초 테스트는 58.07초, 75개 timestamp segment 생성.

- [x] Qwen3-ASR vs faster-whisper 최종 후보 테스트 종료
  - 테스트 계획: `docs/qwen-vs-faster-whisper-test-plan.md`
  - 먼저 Qwen ForcedAligner 결과를 문장/발화 단위로 병합하는 최소 구현이 필요하다.
  - 2026-05-07 준비: `merge_aligner_segments_to_utterances()` 초안과 단위 테스트 추가. Qwen aligner 30초 결과는 75개 raw segment에서 6개 발화 segment로 병합됨.
  - 남은 확인: Qwen aligner 텍스트가 단어/형태소처럼 쪼개지는 문제를 회의록 UI에서 허용할지, 원문 텍스트 기반으로 문장 복원할지 결정한다.
  - 2026-05-07 90초 구조 검증: Qwen 병합은 213개 raw segment를 19개 발화 segment로 병합. faster-whisper는 38개 segment로 자연스럽지만 후반 반복 문장이 보임. Qwen은 반복은 적지만 띄어쓰기/형태소 분리 텍스트가 UI 리스크.
  - 2026-05-07 원문 복원 병합 확인: Qwen timestamp 그룹에 전체 전사 원문을 분배해 `마쳤 습니다` 같은 형태소 분리 표시는 해소. 90초 결과는 19개 segment, 한글 비율 99.6%, 처리 시간 209.38초.
  - 남은 확인: Qwen 내부 정렬용 segment와 사용자 표시용 문장 segment를 분리할지 검토한다.
  - 2026-05-07 표시용 segment 준비: Qwen 벤치마크 결과에 `display_segments` 추가. 90초 결과는 내부 19개, 표시 15개 segment. 표시용 시간은 근사값이므로 화자 정렬에는 쓰지 않는다.
  - 2026-05-07 참석자 정렬 확인: Qwen 내부 19개 segment를 pyannote 22개 speaker segment와 정렬. 진행자/참석자 구간은 대체로 분리됐지만 짧은 끼어들기 구간에서는 한 segment 안에 참석자가 섞일 수 있음.
  - 2026-05-07 speaker overlap 재분할 플래그 추가. 이번 90초 샘플은 내부 segment가 이미 짧아 추가 분할은 거의 없었고, 남은 문제는 원문 텍스트를 시간 그룹에 배분할 때 speaker boundary를 고려해야 하는 쪽으로 확인됨.
  - 2026-05-07 `test (4).mp4` 90초 비교: Qwen은 224.76초/한글 100%/내부 17개/표시 36개, faster-whisper는 62.56초/한글 99.2%/segment 38개. 이 샘플에서는 faster-whisper가 더 빠르고 발화 경계가 자연스러움.
  - 2026-05-07 `test (1).mp4` 90초 비교: Qwen은 약 276초/내부 23개/표시 47개, faster-whisper는 약 71초/segment 41개. 두 번째 실제 대화 샘플에서도 faster-whisper가 더 실용적.
  - 2026-05-12 결정: 앱은 `faster-whisper-large-v3` 단일 기본값으로 간다. Qwen은 제품 후보가 아니라 기록/벤치마크 보존 대상으로 둔다.
