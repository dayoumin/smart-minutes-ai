# 완료 이력 2026-10-05 ~ 2026-10-20

[최근 이력](todo_history.md) · [현재 과제](todo.md)

아래 항목은 당시의 작업과 검증 범위를 보존한 기록이다. 현재 설치·배포 절차는 [릴리스 체크리스트](docs/release-checklist.md)를 따른다.

## 2026-10-20

- [x] 2026-10-20 새 설치 파일0.1.9·운영 웹 배포 및 실물 검증
  - `ad7cb53`의 엔진·helper·NSIS를 새로 빌드하고 같은 커밋의 깨끗한 웹을 만들었다. 별도 미커밋 화면 변경은 제외했다. 이 PC의 실행 중0.1.8 위 업데이트45.36초/exit0, 설치4957파일 해시, 기존 데이터 보존, 재시작 복원/해제·Origin 제한을 통과했다.
  - EXE442838807bytes 전체 R2 read-back SHA·공개 웹6파일 SHA·이전 다운로드 링크3개의307·HEAD/Range를 확인했다. 실제 운영 HTTPS와 새 설치 엔진에서 첫 자동 연결/reload·보호 health/models200·`연결됨`/활성 분석 버튼을 확인했다. 시험 브라우저의 LNA 허용을 제어했으므로 사람 Edge/조직 정책 관문은 유지한다. 임시 업로드 Worker/로컬 인증 삭제, 새 설치 엔진은 실행 상태다.
  - 다운로드 정보 `c5f0cc6`, 운영 version `09a485ac-a9a0-45d7-9335-22d0fa7fd62c`. 증거 `.tmp/release-019-20261020/final-audit.json`과 followup-plan의 같은 날짜0.1.9 절. 기존 UI 회귀/새 설치·재설치·설치 경로의 fault 재시험 등 미완료 관문은 기존 QA 목록에 유지한다. 최종 배포 기록 커밋 뒤 main을 push한다.

- [x] 2026-10-20 원격 병합 후 agent 검토: 확인된 P2 3건 수정·검증·재검토
  - 검토 범위: `f13a2c7..262ddd8`의 변경과 복원한 미커밋 폴더/글꼴 UI. 화면 흐름, 기록·생성 계약, 설치·연결을 세 agent가 나눠 검토해 세 문제를 재현했고, 사용자 요청으로 수정 후 같은 세 관점에서 독립 재검토했다. 새 차단 지적 없음. 수정 커밋: `20e328f`.
  - PC 파일 삭제: 작업 폴더 삭제 오류를 `output_delete_failed`로 반환하고 결과 JSON을 마지막에 지운다. 부분 실패 뒤 정리 목록에 남아 재시도할 수 있다. checkpoint/export/result 삭제 실패 3분기와 실제 Windows 파일 잠금→실패/목록 유지→잠금 해제/재시도 성공을 격리 TestClient에서 확인했다. 기존 충돌 ID 파일과 실행 중 작업 보호도 유지한다.
  - 연결 대기: probe/pair/session의 유한 JSON 본문을 요청 제한 안에서 끝까지 읽고 취소 시 읽기를 정리한다. 권한창 때문에 기다리는 probe도 헤더를 받은 뒤에는 15초 제한을 적용한다. probe/restore/start/complete의 열린 본문과 짧은 승인 기한, 호출자 취소, 권한창 대기, 기존 승인/재연결을 검사했다. 일반 SSE·Range 응답은 본문 버퍼링 대상에서 제외한다.
  - 폴더 조회 실패: 마지막 성공 목록을 유지하고, 최초 실패에는 오류·재시도 버튼을 표시한다. focus에서 폴더도 다시 읽으며 요청 번호로 오래된 응답을 무시한다. 최초 실패→명시 재시도, 후속 실패→회의록 표시 유지/focus 복구, 저장 folderId/본문 보존을 Chromium에서 확인했다. 이 변경은 기존 미커밋 펼침/메뉴/글꼴 UI와 분리하고 원격 HEAD에 수정만 적용한 버전도 검사했다.
  - 통과: 프로젝트 Python `-B -X utf8 -m unittest test_api.AnalyzeApiTest.<삭제·목록 관련 7개 메서드>` 7개, `corepack pnpm --dir desktop-app test:browser-approval` 21개·`test:auth-recovery` 22개·`test:api-auth-boundary` 10개·`test:local-engine-browser-access`, `test:folder-recovery` 3장면, `test:meeting-cleanup-flow` 3장면, typecheck·변경 파일 ESLint·diff check. 폴더 검사는 현재 UI와 커밋용 최소 변경본에서 각각 통과했다. 삭제 화면의 앞선 최초 진입 실패도 현재 PC에서 재검증해 통과했다.
  - 증거: 수정 전 `.tmp/systematic-review-20261020/`, 수정/집중 검증 `.tmp/fix-three-20261020/`. 해당 단계는 빌드·배포 없이 마쳤고 검토용 Vite(루트의 `corepack pnpm --dir desktop-app exec vite --host 127.0.0.1 --port 64924 --strictPort --configLoader runner`, PID40668)는 종료했다.
  - 후속 실물 검증 완료(2026-10-20 사용자 요청): `e4ad57d`의 깨끗한 웹 소스와 새 Windows frozen 엔진 `0.1.9-qa-e4ad57d`를 빌드했다. 별도 HTTPS 시험 웹+실제 엔진에서 15초 영상의 실제 STT→대화록 2구간 저장/재열기, 폴더 이동/재조회 실패에도 기록 보존/재시도, 실제 TCP 헤더 뒤 JSON 정지→15.191초 뒤 요청 취소/정상 엔진 재시작 재연결, 실제 source.wav 잠금→웹 DELETE500/안내/기록·결과 보존→해제 후 웹 재시도200/파일·기록 삭제까지 통과했다. API 응답 모의·가상 시계 없이 검사했으며 폴더 오류만 실제 IndexedDB 트랜잭션 중단을 주입했다.
  - 실물 증거/범위: `.tmp/actual-recovery-20261020/{actual-result.json,actual.log,asset-readback.json,payload-verify.log}`와 화면. 시험 웹 6파일 SHA가 커밋 빌드와 일치하고 운영 0.1.8 웹 6파일은 불변이다. 시험용 Chromium147의 LNA 허용 상태를 제어했으므로 사람 권한창·지원 Chrome/Edge·회사 정책 증거는 아니다. NSIS 설치/업데이트는 실행하지 않았고 요약/참석자 구분도 사용하지 않았다. 모델은 기존 폴더를 참조하고 기록/설정/DB 99파일 SHA 불변, 시험 엔진은 정상 종료해 시작 전의 꺼진 상태로 복원했다. 임시 HTTPS 시험 Worker도 자산 검증 뒤 삭제했다. 초기 시험 절차·격리 설정 오류와 hover/CSS 대조는 원본 로그로 보존했다. CSS 추가 변경 없이 원래 웹 버전에서 최종 통과했으며 설치·브라우저 정책/구형 frozen 검증 절차 관문은 release QA에 유지한다.

- [x] 2026-10-20 오늘 변경 전체 agent 점검·소스 수정 (남은 검증은 집에서 이어하기)
  - 소스 수정 커밋: `cf12de62` (`Bound engine connection and record cleanup waits`). 오늘 기존 커밋과 함께 main에 올리며, 아래 남은 검증부터 이어간다.
  - 기준: 전날 마지막 main `70652c5a`부터 `cb86cb39`까지 112개 파일. 연결 보안, 작성·중지·이어하기/삭제, 생성·내보내기 계약을 세 agent가 중복 없이 검토했고 설치·운영 변경은 main agent가 점검했다. 새 P1 없음.
  - 고친 P2 두 건: 자동 연결의 restore/start/complete와 회의록 정리의 목록/DELETE/대기열 요청이 무응답일 때 계속 기다리던 문제. 15초 제한(complete는 승인 남은 시간 이내)과 회귀 검사를 추가했다. 기존 승인·회의록·삭제 대기열·임시 자격 철회는 유지하며 별도 agent가 수정 후 재검토했다.
  - 통과한 검증: 프로젝트 Python `backend\.venv-desktop\Scripts\python.exe` 3.12.14, `-B -X utf8`로 계약 168개·API 207개·설치 사전 점검 35개·패키징 8개(합계 418개). 연결 회귀 14개와 기존 Node 계약 검사(`runtime-boundary`, `local-engine-browser-access`, `auth-recovery`, `api-auth-boundary`, `api-error`, `export-consistency`) 통과. 프론트엔드 typecheck, 오늘 변경 파일 ESLint(0 errors; 설정상 제외된 `vite.config.js` 경고 1개), 변경 PowerShell 4개 구문 검사, Cloudflare 다운로드/Range/이전 링크 계약, `git diff --check` 통과.
  - 미완료 검증: `test:meeting-cleanup-flow`는 최초 `page.goto`에서 시간 초과해 새 DELETE 무응답 장면까지 도달하지 못했다. 성공으로 처리하지 않는다. 나머지 대표 화면 검증도 아래에 남긴다. ESLint는 최초 `cross-spawn/index.js` 누락 실패 후 파일 복원·재실행했고, 종료 정리 전에 완료된 결과를 회수해 통과를 확인했다.
  - 환경: 프로필 임시 경로 권한, 누락된 `.bin`/React 타입, manifest만 있고 entrypoint가 없는 `cross-spawn` 손상을 확인했다. 잠금 파일을 고정한 의존성 복구로 대부분을 복원했지만 마지막 `lightningcss-win32-x64-msvc@1.32.0/.../lightningcss.win32-x64-msvc.node` 교체에서 `ERR_PNPM_EPERM unlink`로 끝났다. 프로세스 21412는 종료됐고, 이 세션의 임시 Vite(`corepack pnpm --dir desktop-app exec vite --host 127.0.0.1 --port 5199 --strictPort --configLoader runner`, 작업 폴더 저장소 루트)만 종료했다. ESLint는 이미 완료됐고 사용자 설치 엔진은 종료하지 않았다. 설치 검사 정션 생성은 권한 경계로 집중 재실행해 통과했다.
  - 실제 배포 후보의 무응답 복구는 `docs/web-runtime-separation-implementation-plan.md` 릴리스 QA 표에 기록했다. 실제 HTTPS/설치 엔진/요약 모델·Edge/회사 정책·Word/한컴 확인은 기존 미완료 관문을 유지하며 이번 작업에서 빌드·배포하지 않는다.
  - 시작 시 미추적이던 `.claude/launch.json`, 미사용 `ocean-sunlight/{coral,whale}.webp`는 이번 커밋 범위에서 제외하고 보존한다.

- [x] 2026-10-20 공개 설치 점검 오류 수정본 반영·실제 연결 재확인
  - 2026-10-20 점검: 아래 「추가 설치 오류」·「연결 원인 확인」 줄의 후속(직접 재설치·시작 메뉴 확인, 권한 허용 뒤 실제 연결·분석)은 맨 위 「사용자 확인 대기」로 옮겼다. 그 줄의 `바로록 연결`은 지금 `LMO 회의록 연결`이고, 설치 오류 문구는 `web-local-engine.nsi`의 "실행 중인 음성 분석 프로그램을 종료하지 못했습니다"로 바뀌었다.
  - 자동 연결 완료(2026-10-20): 소스861e586·0.1.8 실제 업데이트exit0·숫자/승인 창 없는 연결·재시작 복원/해제·타Origin 반려·기존196경로 SHA/146모델경로 크기 보존 통과. 새 EXE442815954B/SHA c9415057…e2e62의 전체 R2 read-back·격리 웹6파일 운영 SHA·이전 링크2개307 검증 후 배포했다(version00311f46-d6de-4d4c-a3e1-2661672f8f11). 임시 Worker/로컬 인증 삭제. 현재 Chrome에서 코드 없이 첫 자동 연결·reload 복원·분석 준비 완료를 확인했다. 음성 실분석/Network 본문·Edge/회사 PC 관문은 별도 유지한다. 근거 `.tmp/browser-connection-20261020` 및 followup-plan의 설치 후 자동 연결 절.
  - 원본 오류 이미지는 설치 전 점검 결과 실패 안내다. 기존 frozen helper의 `TMP≠TEMP` exit2/결과 미생성, 수정 helper의 동일/상이 경로 모두 exit10을 재현했다. 관련 backend39·packaging5 검사와 독립 검토 통과. 공식 NSIS3.13 기존 사본으로 컴파일(미사용 label 경고3개)했고 같은 공개0.1.5 엔진을 재사용한 installer revision `0.1.5-beta-20261020-installerfix`를 만들었다.
  - 현재 사용자 실제 업데이트 설치는 `TMP≠TEMP`에서 exit0/40.89초·helper SHA 일치·등록0.1.5·미완료 marker 없음·probe200·정상stop/포트 해제다. 기존 기록/설정/DB 경로196개 SHA·모델 경로146개 크기 불변(논리/physical 중복 관측 포함, 모델 전체 SHA 검사는 아님). 원래 실패 실행의 env/exit 로그가 없어 당시 단독 원인은 확정하지 않는다.
  - 공개 반영 완료: 새 파일 한 개의 비공개 R2 업로드·전체 read-back SHA 검증 후, 기존 공개6개 화면 자산을 그대로 지정한 다운로드 전용 Worker를 배포했다(version `8d89a594-bc7a-45a8-8c2a-c49c2fadb307`). 이전 받기 URL의GET/HEAD307/no-store·새 metadata/HEAD/Range/416/405/404·기존6개 자산SHA 불변을 실제 공개 주소에서 확인했다. 임시 업로드 Worker는 삭제했고 기존 설치 파일은 보존했다. HTTP/Range 검사·Worker 타입 검사·독립 검토 통과. 새 Chrome 파일 저장/재설치를 반복한 증거는 아니며 실제 로컬 설치 후보와 서버 전체read-back SHA 일치로 확인했다. 근거는 `.tmp/installer-fix-20261020`과 `docs/web-local-engine-followup-plan.md`의 해당 날짜 절이다.
  - 실제 Chrome 확장 연결은 공개 URL/화면을 식별했으나, 사용자의 재연결도 같은 실패다. 검사 엔진PID29876의 probe200·pairing_available=true와 public origin GET의 CORS 허용을 확인했다. Chrome 사이트 설정의 자동 열기는 브라우저 URL 보안 정책으로 거절돼 중단했다. 사용자가 직접 로컬 네트워크를 허용한 뒤에도 실패한다고 보고했다. 같은 Chrome에서 엔진 HTTP probe를 직접 열면 JSON 정상 응답이며, 운영 HTML의 CSP/Permissions-Policy 차단 헤더도 없다. 공개 웹의 재연결 요청은 엔진 로그에 도착하지 않아 Console의 실제 오류 문장을 요청했다. Chrome145 이후 local-network/loopback-network 권한 분리는 공식 문서로 확인했으나 현재 실패의 원인으로 단정하지 않는다. 권한/실제 요청 오류·분석/Network 증거 확보 전에는 위 설치 통과를 실사용 완료로 표시하지 않는다.
  - 추가 설치 오류(2026-10-20, 현재 PC): 사용자가 새 installerfix로 `실행 중인 로컬 엔진을 정리하지 못했습니다`를 제보했다. 당시17863의 유일한 엔진은 이 검사에서 시작한PID29876이며 설치 프로그램은 이미 종료돼 있었다. 이 문구는 NSIS의 preflight stop/retry 10회 한도다. 현재 실행의 installer helper exit/경로 자료는 없어 실행 컨텍스트·data root 차이를 확정 원인으로 단정하지 않는다. own PID/설치 EXE 경로를 대조한 뒤 같은 환경의 `--stop`으로 exit0·PID 소멸·포트 해제를 확인했고 사용자에게 새 파일 재실행→시작 메뉴 `바로록 연결`을 안내했다. 실제 Downloads의 새 EXE442773726B/전체SHA4003d59a…2266e도 공개/후보와 일치했다. free-port 업데이트 성공을 실행 중 엔진 자동 종료 업데이트 성공으로 확대하지 않는다. 후속: 사용자 직접 재설치·시작 메뉴 연결 확인, 같은 사용자 다른 실행 컨텍스트의 stop 이벤트/data root 대조와 자동 종료 실패 복구 안내 검증. 근거 `stop-before-user-install.json`·`user-download-verification.json`. 회사 PC의 동일 여부는 별도다.
  - 연결 원인 확인(2026-10-20): 사용자가 보낸 Console에서 공개 origin→`/api/probe`의 `Permission was denied for this request to access the loopback address space`와 models/status ERR_FAILED를 확인했다. 서버 CORS 허용 누락이 아니라 Chrome의 loopback 권한 거부가 현재 직접 차단 지점이다. Chrome145 이후 권한 분리와 공식 Chromium 한국어 번역을 대조해 `기기에 있는 앱` 항목을 확인했다. 기존 `로컬 네트워크`만 허용하라는 안내를 정정하고 바로록 사이트의 `기기에 있는 앱` 허용→새로고침→다시 연결을 사용자에게 넘겼다. 브라우저 권한 자동 변경/우회는 하지 않았고, 기존 엔진29876 소유를 확인한 뒤 `--pair`26132로 준비를 갱신했다. 실제 연결·분석/Network·저장재열기는 사용자 허용 뒤 확인 전까지 미완료다.

- [x] 사용자 설정 UI에 전처리 옵션 추가
  - 2026-10-20 점검: 모드 선택 UI는 `5511e4ca`에서 빠졌고 지금은 `음성 정리` 켜기/끄기만 있다.
  - 자동
  - 끔
  - 표준 정규화(`loudnorm`)
  - 동적 정규화(`dynaudnorm`)
  - 고급 옵션은 기본 숨김 처리 검토

- [x] Cohere 장문 STT 품질 후속 개선
  - 2026-10-20 점검: 닫음. Cohere는 기록만 보존한다.
  - 현재 일부 구간에서 로마자/영어식 오인식이 남는다.
  - 공식 문서, 모델 옵션, 언어 프롬프트, 후처리 전략을 추가 검토한다.
  - 필요하면 faster-whisper/Whisper 계열과 품질 비교 테스트 세트를 만든다.

## 2026-10-19

- [x] 1시간/2시간 설치형·HTTPS 실전 기능 검사와 처리 시간·자원 관측 기록(2026-10-19): 실제 STT120/240청크·구분·요약·UI 중지/재개·저장/재열기·4종 내보내기를 확인했다. 120분 초기 빈 요약 정상 완료 결함은 수정/실물 재검증했으나 후반 주제 누락의 의미 품질 P2는 별도 열린 항목이다. `.tmp/two-hour-audit-20261018` 및 `docs/web-local-engine-followup-plan.md`에 단계 시간·5초 간격 메모리·디스크 고정 시점 용량을 기록했다. 디스크 최고치/OS spool·다른 사양의 보장은 아니며 입력 상한2시간·2시간30분/3/5시간 제외를 유지한다.

## 2026-10-18

- [x] 2026-10-18 [P2] 요약 주제의 인물 귀속 근거 확인
  - 실제 WAV 요약 주제 `민준의 외모와 성격`에서 외모는 직접 근거가 있으나 성격 언급은 불명확한 대상을 가리켜 귀속 근거가 부족하다. 결정·할 일 임의 추가는 없고 실제 LLM 생성/저장/export는 성공했다. QA 입력 맥락이 생성 제목에 반영된 점도 품질 해석 시 분리하며 사용자 제목 보존 자체를 결함으로 보지 않는다.
  - 후속/종료: 대화록에서 대상이 확정되지 않으면 다른 인물/성격으로 합치지 않도록 검토하고 모호한 대상을 분리한다. 현재 표본과 구체적인 대조 표본으로 인물 귀속·맥락/본문 구분·무근거 결정/할 일 없음 확인 후 닫는다. 사람 원음 정답은 별도 필요하며 이번 환경 복구에서 프롬프트/모델은 수정하지 않았다. 마지막 확인 2026-10-18.
  - 완료: 짧은 요약·부분 요약·병합·GGUF 공통 지시에 귀속 근거 규칙을 추가하고 부분 요약의 확인 사항은 최종 병합에도 보존한다. 집중 검사 16개와 독립 agent 검토 통과. 같은 gemma4:e2b 실제 WAV 요약은 `혜원의 그림 실력`, `민준의 외모`를 유지하며 불명확한 성격 평가는 채택하지 않았다. 두 표본 모두 없는 결정/할 일을 추가하지 않았다. 특정 이름 치환·추가 모델 호출은 없으며 모든 입력의 요약 정확도를 보장하는 판정은 아니다.

- [x] 2026-10-18 [P2] 설치 엔진의 요약 모델 목록 오판 복구
  - 최종 확인(2026-10-18): 0.1.5 실제 설치 상태·binary SHA·origin/auth·기존 데이터 보존 확인. 준비 완료 뒤 같은 영상 기록의 요약 재시도 성공, 음성 기록은 기존 요약/검토표시3개 보존, 두 기록 reload 및 내보내기8개·독립 데이터/다운로드 검토 통과. 실모델 종료와 재시작 뒤 두 기록 재열기도 통과했다. 0.1.5에서 STT/화자 구분을 다시 수행한 것은 아니며, 같은 0.1.4 결과와 동일 native473개/FFmpeg·관련 소스 증거를 재사용했다. 0.1.4의 409 발생 경로를 사후 확정하지는 않지만 새 lookup 경로와 해당 영상 재시도는 통과했다. 아래 내용은 진행 이력이며 첫 기동503/긴 대기는 다음 별도 P2다.
  - 실제 0.1.4·공개 HTTPS에서 WAV는 요약·저장·재열기·내보내기 4개까지 통과했으나 MP4는 STT/참석자 구분 뒤 요약 `model_missing` 409. 같은 자체 Ollama의 tags API는 약 0.05초, list CLI는 12.876초였고 제품은 CLI를 5초에 중단해 빈 목록으로 처리한다. 직접 HTTP 목록 조회 수정·집중 7개 검사·실제 API 0.07초 통과, 독립 검토와 새 frozen 설치본 재검증 진행 중. 종료 조건: 실제 공개 사이트에서 두 표본의 요약·저장/재열기·8개 내보내기, 모델 보존, 종료/재시작 증거 확인. 영상 오류의 정확한 원인은 재검증까지 보류. 상세는 `docs/web-local-engine-followup-plan.md` 11절.
  - 2026-10-18 후속: 독립 backend 검토·0.1.5 새 frozen/closed manifest/전체 Stage3B·NSIS·R2 전체 read-back SHA·공개 배포·실제 Chrome 받기·독립 다운로드 증거 검토까지 통과했다. 새 파일의 Windows `파일 열기 - 보안 경고`가 남아 있어 사용자에게 직접 실행 승인을 요청했다. 실제 NSIS/0.1.5 설치·영상 요약 복구·실모델 전체 종료/재시작은 미검증이며 완료 표시하지 않는다. 현재 engine은 업데이트용 정상 종료 상태, foreign Ollama36096은 보존했다. 재개 상태는 `.tmp/public-engine-audit-20261018/checkpoint.json`.

## 2026-10-17

- [x] 2026-10-17 [P2] 모델 준비 완료 후 설정 닫기의 키보드 초점 복귀
  - 기존 opener가 표시·활성 상태면 우선 복귀하고, 준비 완료로 사라지면 열었던 작성 영역 안의 파일 선택/분석 시작으로 복귀한다. 숨긴 Writer·파일 input·비활성 대상은 제외한다. 상태: 수정·mock 브라우저 회귀·독립 agent 검토 완료, 마지막 확인 2026-10-17.
  - 확인: 미준비/준비 완료/파일 없음, Escape 닫기와 제목·목적·File 보존, 준비 후 시작 활성화 통과. 원본 home 4장면도 격리 환경에서 통과해 이전 환경 차단을 해소했다. 실제 보조기술 출시는 기존 위험 표의 별도 관문이다.

- [x] 2026-10-17 [P2] 화면·내보내기의 주요 주제 중복 판정 통일
  - 재현: 유효한 제목 `Maße`, `Masse`는 frontend `getDisplayTopics`에서 2개, backend `get_display_topics`와 MD/전체 TXT 주요 주제에서 1개다. `toLocaleLowerCase()`와 `casefold()` 차이이며 본문·원본 데이터는 유지된다. 근거는 위 6.6의 최근 변경 재검증 실행 결과다. 마지막 확인: 2026-10-17.
  - 후속 범위: 제품의 중복 기준을 양쪽에서 일치시키고 한국어·ASCII·Unicode·빈 제목 fallback의 동일 fixture로 화면/로컬 TXT/backend 주요 주제 목록을 비교한다. 종료 조건은 목록 일치, section 본문·원본 보존, 기존 범위별 내보내기 회귀 통과다. 현재 한국어 대표 흐름을 막지는 않으며 점검 단계에서 제품 코드는 수정하지 않았다.
  - 완료(2026-10-20, 소스 기준): frontend는 지역 설정에 의존하지 않는 `toLowerCase()`, backend는 `lower()`와 JavaScript와 같은 앞뒤 공백 기준으로 통일했다. `Maße`/`Masse`·합자/일반 철자는 별개로 유지하고, 비문자 제목은 화면과 동일하게 제외한다. 첫 제목 표기·순서·원본 및 모든 주제 본문은 보존한다. `tests/fixtures/display-topics.json`의 공통 8개 사례로 화면 helper·로컬 organized/full TXT·backend organized/full MD/TXT/DOCX/HWPX 목록과 본문·입력 불변을 검사했다. `corepack pnpm --dir desktop-app test:export-consistency` 18개, `backend\.venv-desktop\Scripts\python.exe -X utf8 -m unittest backend.test_summary_display` 8개, `corepack pnpm --dir desktop-app typecheck`, 변경 frontend 2개 ESLint, `git diff --check` 통과. 독립 agent의 계약/회귀 검토에서 잔여 finding 없음. 설치본 제작·공개 웹 반영·실제 Word/한컴 렌더 검사는 수행하지 않았으며 다른 세션의 설치/네트워크 검증과 분리한다.

## 2026-10-05

- [x] 2026-10-05 기능 점검: 저장 수명 두 건을 먼저 고친다
  - 2026-10-20 점검: 아래 "원본 JSON이 없으면 생성 실패"는 `main.py`의 `_load_or_rebuild_job_result`로 해결됐고, "웹 연결은 preview"는 공개 빌드에서 연결 UI가 켜져 낡았다.
  - 기준 점검 원본: `docs/web-runtime-separation-implementation-plan.md`의 `2026-10-05 기준 점검`. 커밋 `c20be64`. 통과한 명령은 그 행의 파일이 바뀌기 전에는 다시 실행하지 않는다.
  - 2026-10-05 실행 결과: typecheck 통과, lint 실패 6건, runtime-boundary 통과, backend quick 115 tests 통과, 화면 시뮬레이션 13 통과·5 실패. 실패는 `test:resume-flow`, `test:audio-extract-ui`, `test:meeting-detail-flow`, `test:local-engine-connection-ui`, `test:template-selection-flow`.
  - 저장 수명 두 건은 위 최소 배포 항목의 2026-10-05 완료 기록으로 닫았다.
  - 판정(2026-10-18 갱신): 지금 쓰는 회의록 흐름(시작, 새 기록, 분석·중지·이어하기, 대화록·기록 정리·보고서, 기록 찾기, 설정, 내보내기, 폴더)은 화면에 있다. 5단계 웹 인증 코드·격리 회귀는 통과했고 7단계 브라우저 파일 동작은 부분 구현이다. 6단계 SQLite와 8단계 실제 HTTPS 통합은 미완료이며 설치·서명·다른 PC 검증도 배포 전 관문으로 유지한다. 단계 완료 여부는 원본 계획 6.1과 최신 증거를 따른다.
  - 저장 결함 수정 결과: 취소는 진행 중 초안만 지운다. 완료·중지·실패 기록, 작업 번호와 다른 저장 기록, 대화록이 있는 예전 기록은 남긴다. 예전 완료 기록은 중간 저장본으로 바뀌지 않는다.
  - 같은 흐름의 후속: 부분 결과(`partial`)인데 원격 상태가 `completed`면 복구가 완료로 가져오고, 기록 정리 버튼은 `jobId`와 대화록만 있으면 켜진다. 원본 JSON이 없으면 생성이 실패한다.
  - 웹 연결은 preview다. `VITE_LOCAL_ENGINE_CONNECTION_UI` 또는 개발용 `?localEngineConnection=1`일 때만 보인다. 분석·상세·설정·내보내기 호출은 연결 클라이언트를 탄다. 데스크톱 사이드카는 인증 기본값이 꺼져 있다.
  - 참석자 구분 토글은 새 기록 화면에서 빠지고 설정이 값을 소유한다. 기능 삭제가 아니라 위치 이동이다.
  - 2026-10-05 완료: `scripts/start_dev_backend.ps1`가 `ANALYSIS_MODE`를 비워 두면 `real`로 띄운다. 데스크톱 실행과 웹 로컬 엔진과 같다. 설치 받기 버튼은 공개 HTTPS 주소 전에는 켜지 않는다.
  - 2026-10-12 완료: 취소 안내는 진행 중 기록을 끝내고 이미 끝난 회의록은 둔다고 말한다. 저장 번호가 다른 진행 중 기록은 취소 때 지우지 않고 `구분 중지`로 바꾼다. 중지·실패 기록의 요약·주제·참석자·발언 정리는 빈 중간 결과가 덮지 않고, 대화록은 갱신된다. typecheck, `test:resume-draft-flow` 전체, `test:analysis-stop-flow` 통과.
  - 2026-10-12 완료: 이어하기 중 취소는 정리 결과가 있으면 회의록을 지우지 않고 `구분 중지`로 남긴다. 대화록만 바뀌면 요약·주제·참석자 정리는 이전 기준이라고 표시한다. 완료 결과가 오면 그 안내는 꺼진다. 할 일·결정·확인도 빈 중간 결과가 지우지 않는다. 실패 회의와 이어하기 중 진행 상태 전환을 시뮬레이션에 넣었다. typecheck, `test:resume-draft-flow` 전체 통과.
  - 2026-10-12 완료: 사용자가 고친 대화록이 화면에 남아 있으면 원본 대화록이 바뀌어도 이전 기준 안내를 켜지 않는다. `edited-transcript-skips-outdated-note`가 고친 문장 표시와 안내 없음을 확인했다.
