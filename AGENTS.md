# LMO 회의록 작업 지침

<a name="agent-coordination"></a>

## 검증과 리뷰

- 일반 변경과 설명 문서는 영향 경로의 집중 검사와 자체 검토로 마친다. 사용자가 독립 리뷰를 요청했거나 기록 저장·복구, 회의 자료 외부 전송, 인증·권한, 설치·업데이트·배포, 필수 검사·승인 조건에 영향을 주는 변경이면 파일 형식에 관계없이 집중 검사 후 `engineering-reviewer`에 따라 독립 에이전트 리뷰를 한다. 문제를 수정한 뒤에는 영향 경로를 다시 확인한다.
- 수정 중 집중 검사는 바뀐 동작의 정상·실패 사례를 관련 단위 테스트나 계약 검사처럼 좁은 자동 검사로 확인한다. 필요한 에이전트 리뷰와 화면 시뮬레이션은 구현 과정에서 수행한다. 실제 푸시 훅은 전송할 커밋과 의존 영향에 따라 [릴리스 체크리스트 6절](docs/release-checklist.md#6-배포-전-자동-점검)의 필수 자동 검사를 실행한다.
- 에이전트 리뷰는 확인한 변경 범위와 결과를, 화면 시뮬레이션은 확인한 사용자 흐름·실행 환경과 결과를 근거로 삼는다. 기록이 있고 관련 코드·의존성·설정·실행 경로가 여전히 적용되면 푸시 직전에도 기존 결과를 재사용한다. 후속 수정이나 환경 변경이 확인한 범위에 영향을 주면 해당 부분만 다시 검토하거나 시뮬레이션한다. 기록이 없거나 적용 여부를 판단할 수 없으면 필요한 범위를 다시 확인한다.
- 탐색적 구현과 사용자가 요청한 반복 개발에는 [프로젝트 반복 개발 스킬](.agents/skills/lmo-audio-iterative-dev-loop/SKILL.md)을 적용한다. 이때는 일반 코드 변경도 집중 검사 후 독립 리뷰를 받는다. 설명 문서만 바꾸면 자체 검토하되 위의 위험 조건에 해당하면 파일 형식과 관계없이 독립 리뷰를 받는다. 리뷰가 필요하면 영향받는 관점만 나눈다. 변경 범위의 사용자 흐름·실행 안정성·저장 데이터·테스트 신뢰도에 영향을 주는 P2와 필수 검사 실패는 이번에 해결한다. 푸시를 막을 이유가 없는 기존 문제나 추가 검증은 재현 조건과 완료 기준을 `todo.md` 또는 `roadmap.md`에 기록한다. 운영 후보에서 확인할 사항은 [릴리스 체크리스트](docs/release-checklist.md)의 관련 항목에 남긴다.

<!-- BEGIN:release-rules v5 · 정본: playbook/stack/release-flow.md -->
## 브랜치·배포 공통 규칙
1. 장기 브랜치는 `main` 하나다. 작업 브랜치·worktree는 짧게 쓰고 병합 후 지운다.
2. 검증(9번의 변경 영향 기준과 저장소 지침이 정한 검사)을 마친 변경은 사용자가 요청할 때 커밋한다. 커밋은 독립적으로 설명·검증·되돌릴 수 있는 기능·버그 수정·리팩토링 단위로 묶는다. 작업 종료나 다른 작업으로 전환하기 전에는 미커밋 작업 묶음과 미푸시 커밋 수를 요약한다. `main` push는 사용자가 요청할 때만 하고, AI가 먼저 push를 묻거나 권하지 않는다(보고에는 push하지 않았다는 것과 앞선 커밋 수만 적는다). push할 때는 push 전 hook이 실제로 도는 환경(`git config core.hooksPath`가 저장소 hook 폴더를 가리키고 pre-push가 있음)이어야 하고, `git revert`로 다 되돌아가지 않는 변경(DB·데이터 스크립트, 인증·권한·비밀값, 사용자 기록, 배포·빌드·CI, AI 지침·hook)은 요청을 받았어도 위험과 검증 결과를 알리고 확인 후 push한다. 조건이 안 되면 push하지 않고 알린다. `--no-verify`·force-push는 쓰지 않는다.
3. push는 운영 트래픽·데이터를 바꾸지 않는다. 미리 빌드해 트래픽 없는 버전으로 올리는 것까지만 된다.
4. 배포·롤백·DB 구조 변경·비밀값 변경은 사용자가 요청할 때만 `pnpm release`로 한다. `pnpm release`가 없으면 그 저장소 배포 문서의 기존 경로를 쓰고, 그것도 없으면 묻는다. 맨 `wrangler deploy`·`wrangler secret put`과 대시보드 직접 변경은 하지 않는다.
5. 클라우드 세션은 4의 작업을 실행하지 않고, PC에서 실행할 명령과 대상 SHA만 안내한다. Cloudflare 토큰을 저장소·`.env*`·`.dev.vars`·클라우드 작업 공간에 두거나 요청하지 않는다.
6. DB migration은 추가만 하고 새 버전 승격 전에 적용한다. 삭제·이름 변경은 다음 릴리스에서, Durable Object 생성·삭제·이름 변경은 단독 릴리스로 한다. 원격 데이터 쓰기는 승인된 예약 작업이나 사용자가 요청한 스크립트로, 복원 지점을 남긴 뒤에만 한다.
7. 운영 릴리스와 롤백마다 annotated 태그 `prod-YYYY-MM-DD.N`(UTC 날짜)을 남긴다. 데스크톱 앱은 `vX.Y.Z`(설치 파일 버전)를 쓴다.
8. GitHub Actions는 승인된 데이터 작업과 프로젝트에서 정한 월 1회 전체 회귀 검사 예약, 수동 검사에 사용한다. `push`·`pull_request` 트리거는 두지 않는다.
9. push는 실제 전송 범위의 변경과 의존 영향에 관련된 검사만 한다. 일반 문서 전용이면 diff·링크·형식 등 문서 검증만 하고 앱 테스트·빌드는 생략한다. AI 지침·프롬프트·설정·검사·자동화는 일반 문서로 보지 않는다. 영향 판정이 불명확하면 안전한 기본·공통 계약 검사를 유지하고 범위를 확인한다. push 단계의 필수 검사가 실패·미확인이면 검증이 완료될 때까지 push를 보류한다.
10. 배포 전에는 대상 커밋·산출물과 실행 환경의 필수 전체 검사(적용되는 모든 push 검사 그룹, 빌드·통합·필요한 실행/설치·데이터 보존 검사)를 통과한다. 전체 목록·명령·증거는 프로젝트가 관리한다. 생략 옵션을 쓴 결과는 부분 검증이며, 선택 기능·다른 배포 대상·무제한 성능 실험을 새 필수 조건으로 늘리지 않는다. push 통과만으로 배포 검증을 대신하지 않는다.
<!-- END:release-rules -->

## 이 저장소의 릴리스와 검증

- 배포·롤백의 첫 실행 명령 전에 해당 PC의 공용 `playbook/stack/release-flow.md`의 **공용 릴리스 지침 차이 점검**을 따른다. 요청과 대화에서 배포 대상을 특정할 수 없으면 실행 전에 확인한다.
- Windows에서는 `core.hooksPath=.githooks`를 확인하고 변경에 필요한 전용 검증을 한다. 일반 푸시는 실제 `git push`에서 `pre-push`를 한 번 실행한다. PowerShell이 없는 클라우드 세션에서는 커밋까지만 진행한다.
- 공통 규칙 2번의 별도 확인 대상은 [승인 전 검사 절차](docs/release-checklist.md#approval-before-push)를 따른다. 작업본의 집중 검사와 필요한 독립 리뷰를 마치고, 커밋이 승인되면 전송할 커밋에서 필수 훅 검사를 원격 전송 없이 실행한다. 대상 커밋·위험·검사 결과를 공유해 사용자 확인을 받은 뒤에만 실제 푸시를 진행한다.
- 웹 Worker `barorok`의 기존 배포 경로는 `corepack pnpm --dir deploy/cloudflare run deploy`다. [웹·로컬 엔진 배포 문서](docs/web-local-engine-followup-plan.md)를 따른다. 웹 연결용 설치 엔진의 릴리스 태그에는 설치 파일의 `engineVersion`을 쓴다. 포터블 데스크톱은 `release-manifest.json`의 커밋으로 식별한다.
- 포터블 제작·검증은 릴리스 체크리스트 7절과 [릴리스 빌드 스킬](.agents/skills/lmo-audio-release-build/SKILL.md)을 따른다. 패키징·업데이트·설치 엔진·웹 배포·저장 위치나 형식·웹/엔진 계약 버전 변경 전에는 체크리스트 6-1절의 데이터 안전 기준을 확인한다.
- 별도 웹 빌드 지정 없이 “빌드”를 요청받으면 루트에서 `corepack pnpm build`를 실행한다. 공유나 다른 PC 실행 목적이면 깨끗한 포터블 빌드 후 `corepack pnpm package:handoff`로 신규 설치 패키지(ZIP)를 만든다. 기존 설치에 적용하는 것은 업데이트 패키지라고 부른다. 패키지별 모델 포함 범위는 체크리스트 7절을 따른다.
- 포터블 런타임 문제는 실제 실행한 EXE와 `/api/health`의 백엔드 경로를 확인해 개발·sidecar·포터블 실행을 구분한다. `releases\lmo_audio`의 구조·백엔드 설정·관련 API·화면 순서로 범위를 좁힌다. 기존 설치는 `corepack pnpm verify:portable`로 읽기 전용 확인하며, 검사를 위해 기록·로그·설정을 지우지 않는다. 릴리스 PowerShell 수정 시 영향받는 unittest부터 실행한다.

## UI와 브라우저 검사

- UI·문구 변경 전 [공통 규칙과 해당 화면 기준](docs/design.md), [공통 컴포넌트](desktop-app/src/components/common/index.ts)와 기존 동작을 확인한다. 같은 일을 하는 목록·단계·설명을 줄이되 삭제 범위와 복구 한계는 남긴다.
- 변경 후 [UI 변경 완료 점검](docs/design.md#ui-변경-완료-점검)을 따른다. 공통 UI·상태 변경은 실제 컴포넌트의 Storybook 예제를 갱신한다. 사용자 흐름이 바뀌면 충돌하는 화면 기준도 함께 고친다.
- 목록 밀도·배치·가시성에 영향이 있으면 같은 데이터와 창 크기로 수정 전후를 캡처해 보이는 항목 수, 반복 정보, 잘림과 조작 위치를 비교한다. Vite, 운영 HTTPS, 설치형 로컬 엔진, Tauri 데스크톱 EXE의 검증 결과는 구분해 기록한다.
- `desktop-app/scripts/simulate-*.mjs`는 프로젝트 Playwright 검사다. 실행 환경과 검증 범위는 [프론트엔드 시뮬레이션 문서](docs/frontend-simulation-testing.md)를 따른다. 최초 `page.goto`에서 멈추면 Vite 포트·HTTP 응답·이 세션의 검사 프로세스부터 확인한다.

## 오디오 성능과 분석 멈춤

- 전처리·음성 인식(STT)·참석자 구분(diarization)·긴 파일 성능을 바꾸기 전에 [오디오 성능 개선 기록](docs/audio-performance-improvement-log.md)을 읽고, 시행착오와 비교 결과를 같은 문서에 남긴다.
- 반복 전처리 비교에는 `scripts/run_audio_performance_eval.py`를 우선 사용한다. 표본이 바뀌면 [테스트 표본 목록](docs/audio-testset-manifest.csv)을 먼저 갱신한다. 비교군에 `off`를 포함한다. 평가마다 별도 출력 폴더를 쓰고, `--clean`은 [전용 실행 폴더](docs/audio-performance-improvement-log.md#eval-clean) 전체를 폐기해도 될 때만 사용한다. STT 품질·참석자 구분·처리 시간·실패 위험을 함께 비교하며 단일 표본으로 기본값을 정하지 않는다. 잡음 제거와 무음 잘라내기는 조용한 발화 손실을 확인하는 후반 실험으로 다룬다.
- 분석이 멈춘 것처럼 보이면 백엔드 로그와 진행 이벤트(SSE)를 먼저 확인해 STT 처리·이벤트 전달·화면 상태 중 어디에서 멈췄는지 좁힌다. 긴 파일 문제는 짧은 클립으로 먼저 재현하고, 백엔드 CPU·임시 청크·청크 번호 변화로 실제 진행 여부를 확인한다.

## 회의록 저장과 결과 파일

- 브라우저의 `MeetingRecord`와 백엔드 결과 JSON은 별개다. `/api/outputs/{job_id}/...`를 다룰 때 `MeetingRecord.jobId`, 있으면 `MeetingRecord.outputFiles.job_id`, 활성 `output_dir`, `{job_id}_result.json`을 확인한다. 결과 파일이 없으면 요청 본문으로 생성하거나 해당 경로를 사용할 수 없는 상태로 처리한다. 주제·참석자 생성 가능 여부에는 대화록 구간과 생성 상태도 반영한다.
- 요약·주제·참석자 문맥·화자 이름을 바꿀 때 결과 JSON, `MeetingRecord`, `/sync-record`, `/export-record`, 다운로드 파일을 함께 확인한다. 주제 재생성은 참석자 문맥·참석자별 요약을 무효화한다. 주제 한 개는 제목이 구체적이면 완료 결과로 인정하고, ‘핵심 주제’ 같은 포괄적인 제목만 있으면 다시 생성할 수 있게 한다.
- 명시적으로 빈 `speakerLabels` / `speaker_labels`는 사용자가 이름을 지운 상태다. 저장·내보내기에서 이전 이름을 되살리지 않는다. 결과 파일 누락처럼 사용자가 복구할 수 있는 문제는 UI에서 다음 행동을 안내한다.

## Windows 프로젝트 환경

- 저장소 안의 파일은 저장소 기준 경로로 표기한다. 외부 공용 지침은 해당 PC에 설치된 playbook 위치를 확인한다.
- 사용자 폴더의 캐시·임시 파일 쓰기가 막히면 `.tmp\<task>\temp`를 만든 뒤 현재 작업 프로세스에 `COREPACK_HOME`은 `.cache\corepack`, `TEMP`와 `TMP`는 만든 임시 폴더의 저장소 기준 절대 경로로 지정한다. 의존성 복구는 lockfile을 유지하는 `corepack pnpm install --frozen-lockfile`로 하고 store는 PC 기본값을 쓴다. 설치가 중간에 끊겨 `desktop-app\node_modules`에 `.modules.yaml`이나 `.bin`이 없으면 일반 설치는 깨진 패키지를 건너뛰므로 `--force`를 붙인다.
- Playwright 브라우저는 저장소의 `.cache\ms-playwright`에 둔다. Storybook 검사와 브라우저 시뮬레이션은 `desktop-app/scripts/playwrightBrowsers.mjs`로 이 경로를 기본값으로 쓰므로 `PLAYWRIGHT_BROWSERS_PATH`를 따로 지정하지 않아도 된다. 포터블 빌드의 기본 Python은 `backend\.venv-desktop\Scripts\python.exe`다.
- 전역 기준에 따른 Windows/Codex 지침 정기 검토 결과는 `todo.md` 또는 관련 작업 기록에 남긴다. 포터블 빌드·프로세스 조회·해시 관련 문제는 릴리스 체크리스트에 기록한다.
