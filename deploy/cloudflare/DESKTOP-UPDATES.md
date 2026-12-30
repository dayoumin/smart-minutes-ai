# 데스크톱 업데이트 공개 절차

데스크톱 업데이트는 `release-manifest.json`의 `commit`과 `generatedAt`으로 빌드를 구분한다. 새 빌드는 기존 빌드보다 생성 시각이 늦고 커밋이 다를 때만 안내한다. 같은 커밋 재빌드는 업데이트로 안내하지 않는다. 개발 실행·dirty 빌드·빌드 정보가 없는 설치본은 자동 비교 대상에서 제외한다.

다운로드 화면에 보여 줄 정식 제품 버전은 [portable-release.json](../../desktop-app/portable-release.json)에서 관리한다. Windows 빌드는 Tauri 버전과의 일치 여부를 확인하고 새로 빌드한 앱의 `release-manifest.json`에 버전을 기록한다. Actions에서 두 ZIP의 매니페스트와 실제 빌드 시각을 확인한 후, 신규 설치 정보에 제품 버전과 빌드 시각을 함께 공개한다. 제품 버전 기록이 없는 기존 ZIP은 당시 확인한 정보만 표시한다.

공개 전에는 `desktop-release.json`의 `release`를 `null`로 둔다. 이는 **데스크톱 업데이트 패키지를 아직 공개하지 않았다**는 뜻이며 `/downloads/desktop-beta.json`은 404를 반환한다. 설치 엔진 EXE나 신규 설치 패키지로 대신 연결하지 않는다. 아래 준비와 공개 승인을 마치기 전에는 값을 채우지 않는다. 날짜별 공개 상태와 증거는 릴리스 체크리스트가 소유한다.

1. [릴리스 체크리스트](../../docs/release-checklist.md) 6-1절에 따라 소스 검사·독립 검토·커밋 후 깨끗한 portable 빌드를 만든다. 기존 사용자의 모델·설정·기록을 보존한다.
2. `corepack pnpm package:update`로 검증된 빌드 목록에 있는 프로그램 파일만 업데이트 패키지로 만든다. 실제 실행 검사에 쓴 폴더나 `releases/lmo_audio` 전체를 압축하지 않는다.
3. 검증된 업데이트 패키지의 루트에 `update_lmo_audio.ps1`, `verify_update.ps1`, `portable_data_safety.ps1`, `update-manifest.json`, `payload/`가 오도록 ZIP을 만든다. 압축 전후 항목·크기·해시가 업데이트 목록과 일치하는지 확인한다. 사용자 설정·회의 기록·로그·모델·비밀값이 추가로 들어가면 공개하지 않는다.
4. 파일명을 `lmo_audio_update_<40자리 전체 commit>.zip`으로 정하고 ZIP 전체의 바이트 크기와 SHA-256을 기록한다. `commit`·`generatedAt`은 ZIP 안 `payload/release-manifest.json`의 빌드 값을 쓴다. 패키지를 만든 시각으로 바꾸면 안 된다. 공개 전 이전 공개 커밋의 후속 소스인지 확인한다. 클라이언트의 빌드 시각 비교는 Git 이력을 증명하지 않으므로, 과거 소스를 다시 빌드해 새 업데이트로 게시하지 않는다.
5. 사용자 승인 범위에서 기존 R2 배포 절차로 ZIP을 올리고 객체의 `customMetadata.sha256`에 ZIP SHA-256을 설정한다. 원격 파일을 다시 읽어 전체 해시와 크기를 확인한다. 이 문서는 업로드·배포 승인을 대신하지 않는다.
6. 검증한 값으로 `desktop-release.json`을 아래 형태로 작성하고 검토·배포한다. Worker는 JSON을 내주기 전에도 R2 객체의 크기와 SHA-256 메타데이터 일치를 확인한다. 누락·불일치는 503으로 닫힌다. 임의 경로는 다운로드할 수 없다.

```json
{
  "release": {
    "schemaVersion": 1,
    "type": "portable-update",
    "origin": "https://barorok.ecomarin.workers.dev",
    "commit": "빌드의 전체 40자리 소문자 커밋",
    "generatedAt": "빌드 manifest의 시간대가 있는 ISO 시각",
    "downloadPath": "/downloads/lmo_audio_update_<전체 commit>.zip",
    "bytes": 123,
    "sha256": "ZIP 전체의 64자리 소문자 SHA-256"
  }
}
```

위 예시는 형식 설명용이며 유효한 배포 값이 아니다. 공개 후에는 실제 HTTPS에서 메타데이터·HEAD·부분 다운로드·전체 해시, 이전 빌드의 안내, 같은/더 최신 빌드에서 안내하지 않는 동작, 분석 중 다운로드 보류를 확인한다. 업데이트 안내는 사용자가 클릭해야 다운로드한다. 자동 종료·설치·재시작을 하지 않는다. ZIP을 받은 사용자는 작업 저장·앱 종료 후 별도 폴더에 풀고 포함된 업데이트 스크립트로 기존 설치 폴더를 갱신한다. 신규 PC는 신규 설치 패키지를 사용한다.

회수할 때는 `release: null`로 안내를 닫고 승인된 웹 배포 절차를 따른다. 이미 받은 파일이나 PC의 사용자 자료를 삭제하지 않는다. 공개 확인 항목은 `docs/release-checklist.md`의 기존 QA 표에서 관리한다.

계약 검사: `corepack pnpm --dir deploy/cloudflare test`, `node --experimental-strip-types --test desktop-app/scripts/test-desktop-release.mjs`.

## 신규 설치 ZIP과 함께 배포하기

신규 PC에는 `corepack pnpm package:handoff`로 만든 **신규 설치 패키지(ZIP)**를 제공한다. 기존 설치를 갱신하는 업데이트 패키지와 목적·메타데이터·주소를 구분한다. 현재 신규 설치 ZIP에는 기본 설정과 화자 구분 모델이 들어가며 Whisper·Ollama 실행 파일·요약 모델은 따로 준비한다. 사용자 자료가 들어 있는 `releases/lmo_audio` 전체를 압축하지 않는다.

웹 사이드바의 `PC 버전 받기`를 열면 신규 설치 feed를 조회한다. `회의록 PC앱`의 `다운로드`를 누르면 ZIP을 요청한다. 두 앱은 정상 수신 뒤 완료 상태와 다시 받기 버튼을 표시한다. 지원하지 않는 운영체제로 확인되면 두 앱의 다운로드 버튼이 비활성화된다.

### GitHub Actions에서 데스크톱 신규 설치 후보 만들기

1. 여러 세션의 변경이 끝나면 이번에 내보낼 파일과 커밋을 먼저 합의한다. 필요한 검사와 정상 `pre-push`를 거쳐 `main`에 올린다. 빌드에는 작업 파일이 남지 않은 worktree에서 검토한 전체 SHA를 사용한다.
2. `corepack pnpm --dir deploy/cloudflare run candidate:start <대상> <검토한-전체-SHA> [엔진-버전]`을 실행한다. `web`은 웹만, `desktop`은 웹과 신규 설치·업데이트 ZIP, `engine`은 연결용 엔진, `both`는 웹과 연결용 엔진을 만든다. `engine`과 `both`에만 엔진 버전을 넘긴다. 명령은 작업 트리와 GitHub `main`을 대조하고 같은 SHA·대상·엔진 버전의 성공 또는 진행 중 실행을 재사용한다. Actions 화면에서 직접 요청할 때도 `expected_sha`에 같은 전체 SHA를 넣는다. 워크플로가 실제 선택한 커밋이 다르면 빌드 전에 실패한다.
3. 운영 전환 전에 비공개 R2에서 해당 실행 시도(attempt)의 산출물과 해시를 확인한다. 웹과 ZIP은 같은 시도에 있어야 한다. 일부 작업만 재실행해 시도가 갈렸거나 전송 완료 후 7일이 지났으면 시작 명령이 완전한 후보를 다시 요청한다. 전송 내역이 성공인데 R2 실물이 없으면 해당 커밋의 작업 전체를 다시 실행한다. `production-candidate`의 `webIndexHash`를 사용해 `corepack pnpm --dir deploy/cloudflare run check:public <Worker-버전-ID> <webIndexHash>`로 트래픽 0% 후보를 확인한다. 승인된 버전을 100%로 전환한 뒤에도 `corepack pnpm --dir deploy/cloudflare run check:public live <webIndexHash>`로 같은 HTML을 대조한다. 웹 해시를 생략하면 운영 상태를 조회할 수 있으며 웹 동일성 판정은 `identityVerified: false`로 남는다. 결과 JSON에 웹 자산 이름, 신규 설치 ZIP·업데이트 ZIP 커밋, 연결용 엔진 버전과 파일 해시가 나온다. ZIP 목록은 부분 다운로드로 확인하며, 전체 해시 근거는 Actions와 Cloudflare의 재검증 결과를 사용한다.

- 웹의 위치·문구만 바뀌면 웹 후보만 새로 빌드한다. 기존 데스크톱 ZIP과 조합할 때는 승격 도구에 `--desktop-run <run-id> [attempt]`를 넘긴다. 두 실행의 성공 여부, 각 소스 커밋, ZIP 파일명과 SHA-256을 따로 확인하고 이미 전송된 ZIP을 Cloudflare 안에서 복사한다.
  - GitHub에서만 배포용 자산을 빌드하는 PC에서는 데스크톱 실행의 `inspect` 결과로 신규 설치·업데이트 정보 JSON을 등록한 뒤 그 커밋에서 웹 전용 후보를 만든다. `production-candidate <웹-실행> <웹-시도> --desktop-run <데스크톱-실행> <데스크톱-시도>`는 웹 전용 실행의 Worker를 사용한다. ZIP 원본과 전체 해시는 GitHub와 Cloudflare에서 확인하고 이 PC에서는 다운로드 정보와 HEAD 응답을 검사한다.
- 모든 운영 후보는 준비할 때의 운영 버전을 `previousWorkerVersion`에 기록한다. Windows PowerShell에서는 후보 준비 명령 끝에 `| Out-File -Encoding utf8 (Join-Path $env:TEMP 'barorok-candidate.json')`을 붙여 출력 JSON을 보관할 수 있다. 후보 검증과 운영 전환 승인 뒤 `node deploy/cloudflare/handoff/promote.mjs activate-production <후보-결과.json>`으로 전환한다. 엔진 후보의 [느린 PC 설치 TXT](../../docs/release-checklist.md#slow-helper-check)는 개발 중 선택 사항이며 제출할 때는 `--slow-pc-trace <TXT>`로 지정한다. 그사이 운영 버전이 바뀌었으면 도구가 전환을 중단한다. 운영 전환은 한 번에 하나씩 실행한다.
- 전환 명령은 같은 Windows 사용자 프로필의 `.barorok-release/production-activation.lock`을 사용해 다른 터미널과 작업 트리의 전환을 막는다. 다른 PC·사용자·관리 도구를 통한 전환도 운영 승인자가 한 번에 하나씩 진행한다. 전환 요청 결과를 확인하지 못하면 잠금 파일에 실행 시각·PID·대상과 이전 버전이 남는다. 파일이 비어 있으면 전환 명령을 실행한 터미널에서 종료를 확인한다. 시간 초과 직후에는 요청이 남아 있을 수 있으므로 Cloudflare 배포 이력과 실제 운영 버전으로 전환 결과가 확정된 뒤에만 잠금 파일을 제거한다. 현재 운영 버전이 달라졌으면 새 기준에서 후보를 준비한다.
- 연결용 엔진만 바꿀 때는 현재 운영 웹의 실행·시도와 새 엔진 전용 실행을 지정한다. `node deploy/cloudflare/handoff/promote.mjs production-candidate <웹-실행> <웹-시도> --engine-run <엔진-실행> <엔진-시도> <엔진-버전>`으로 준비한다. 도구는 트래픽 100%를 받는 Worker 버전에서 보관된 웹 ZIP을 찾고 해당 실행·시도, 실제 웹 HTML과 데스크톱 설치·업데이트 공개 정보를 대조한다. 이 경로는 기존 웹과 데스크톱 산출물을 재사용한다.
  - GitHub에서 Worker까지 빌드하는 PC에서는 새 엔진의 검증된 `release.json`을 커밋한 뒤 그 커밋으로 웹 전용 Actions 후보를 만든다. 위 명령 뒤 `--worker-run <Worker-빌드-실행> <시도>`를 추가하면 동일 실행의 검증된 Worker 모듈을 메모리에서 사용하고 기존 운영 웹 ZIP은 재사용한다. 운영 Worker 코드 및 설정과 기존 웹의 대응, GitHub main 및 모듈 해시를 대조한다.

#### 운영 웹 ZIP의 보관

운영 후보를 만들 때 승격 Worker `barorok-release-promotion`이 검증된 웹 ZIP을 비공개 `barorok-releases`의 `approved-web/`에 보관하고, 만들어진 Worker 버전 ID에 연결한 해시·크기 기록을 `approved-web-versions/`에 남긴다. 두 경로는 `barorok-release-staging`의 7일 만료와 별개다. 운영 전환 전에 두 객체의 존재와 해시를 확인하고, 이 경로에 만료 규칙을 추가할 때는 현재 운영과 롤백에 쓸 버전이 참조하는 객체를 보존한다.

이 기능을 처음 쓰려면 보관 경로를 지원하는 승격 Worker가 먼저 적용되어 있어야 한다. 기존 운영 버전에 보관 기록이 없지만 같은 실행의 웹 ZIP이 임시 저장소에 남아 있으면, 엔진 전용 준비 과정에서 Cloudflare가 공개 자산의 내용을 대조하고 기존 ZIP을 보관한다. 두 곳 모두에 ZIP이 없으면 승인된 웹 후보를 먼저 운영에 반영해야 한다. 준비 단계의 기록은 버전 ID에 연결되며, 실제 운영 중인 ID만 다음 엔진 후보의 기준이 된다.

`Cloudflare release candidate handoff`의 `desktop` 대상은 검증된 `main`에서 수동 실행한다. Windows 러너가 포터블과 `lmo_audio_install_<전체 commit>.zip`을 만들고, 새 폴더에 풀어 매니페스트·프로그램 파일·로컬 백엔드 기동을 확인한다. 같은 신규 설치 사본에서 `lmo_audio_update_<전체 commit>.zip`을 만든다. 현재 공개 신규 설치의 전체 해시를 확인하고 격리한 폴더에 풀어, 시험용 설정·회의 결과·음성·음성 인식 모델을 만든 뒤 실제 업데이트 ZIP을 적용해 파일 해시를 대조한다. 웹 자산과 두 ZIP은 같은 커밋·실행 시도에서 비공개 R2 저장소로 보내고 다시 읽어 각각 SHA-256을 대조한다. `Web, Windows engine and desktop build`의 `desktop` 대상은 전송 없이 같은 포터블·업데이트 검사를 수행한다.

- 전환 전에는 현재 Worker 버전 ID와 공개 중인 두 ZIP의 객체 키·크기·SHA-256을 후보 기록의 `desktopRollback`에 보관한다. 기존 ZIP은 롤백용으로 유지한다. 정확한 배포 순서와 별도 Windows 프로필의 회의 목록 재열기 조건은 [릴리스 체크리스트](../../docs/release-checklist.md#6-1-배포업데이트전달-스크립트를-바꿀-때-데이터-안전-체크)를 따른다.

- 러너는 공개 모델 저장소의 고정 리비전과 파일별 SHA-256을 사용한다. Faster Whisper는 포터블 원본 검사에만 쓰고 신규 설치 ZIP에는 포함하지 않는다. ZIP에는 공개 `pyannote-community` 원본의 참석자 구분 모델과 출처·라이선스 고지가 들어간다. 로컬 PC의 모델 폴더나 개인 설정을 옮기지 않는다.
- `desktop-install.zip`과 `desktop-update.zip`을 받는 Handoff Worker와 두 복사 경로를 쓰는 승격 Worker는 이 계약을 지원하는 버전이어야 한다. 새 버전에서 첫 모의 전송·시험 복사를 확인한 뒤 실제 후보를 사용한다.
- 성공한 실행의 커밋·R2 키·ZIP 이름·크기·SHA-256·생성 시간을 확인한다. 운영 전환을 준비할 때 같은 실행의 웹 ZIP과 데스크톱 ZIP을 사용하고 ZIP 실물 확인 후 `desktop-install-release.json`을 갱신한다. ZIP 이름은 내장 매니페스트의 소스 SHA를 따르며, 동일 키에 다른 내용은 덮어쓰지 않는다.
- 새 데스크톱 실행의 두 ZIP 중 하나라도 누락되면 승격을 중단한다. 신규 설치 ZIP만 있는 경우 해당 실행의 커밋에서 `.github/workflows/cloud-build-jobs.yml`을 읽어 업데이트 전송을 도입하기 전의 설치 전용 실행인지 확인한다. 커밋을 확인할 수 없으면 진행하지 않는다.
- `trial`에서는 후보의 설치·업데이트 피드와 비공개 `trial-downloads/` 키를 사용한다. 시험 승격 Worker가 다운로드 응답 전체를 다시 읽어 크기와 SHA-256을 대조한다. 기존 복사본도 동일하게 확인하며 결과의 `verifiedDownload`가 없거나 다르면 승격 준비를 중단한다. 시험 버전은 운영 트래픽을 받지 않는다.
- 앱 실물 시험에는 승인된 계정으로 비공개 R2에서 실행 요약에 적힌 ZIP을 받아 SHA-256을 대조한다. 별도 Windows 계정 또는 VM에서 ZIP을 풀어 `lmo_audio.exe` 실행, 모델 준비, 짧은 음성 분석과 재실행 뒤 회의록 열기를 확인한다. 운영에서는 상단 버튼, 공개 feed, ZIP 다운로드·해시, 기존 웹 엔진 설치 주소와 데스크톱 업데이트 feed를 확인한다.

| 용도 | 공개 정보 | R2 객체 키·파일 주소 |
| --- | --- | --- |
| 데스크톱 신규 설치 | `desktop-install-release.json`, `/downloads/desktop-install-beta.json`, `type: portable-install` | `lmo_audio_install_<전체 commit>.zip`, `/downloads/` 아래 같은 이름 |
| 기존 데스크톱 업데이트 | `desktop-release.json`, `/downloads/desktop-beta.json`, `type: portable-update` | `lmo_audio_update_<전체 commit>.zip`, `/downloads/` 아래 같은 이름 |
| 웹 연결용 엔진 | `release.json`, `/downloads/engine-beta.json` | `Barorok-Local-Engine-Setup-<engineVersion>.exe`, `/downloads/` 아래 같은 이름 |

Worker는 `Content-Disposition`으로 데스크톱 신규 설치 ZIP의 저장 이름을 `LMO_PC_<commit 앞 8자리>.zip`, 웹 연결 프로그램의 저장 이름을 `LMO-Audio-Connection-Setup-<engineVersion>.exe`로 지정한다. 위 다운로드 경로와 R2 키를 그대로 사용하며 기존 엔진 설치 주소의 리다이렉트도 유지한다. 데스크톱 업데이트 ZIP은 경로의 파일명으로 저장한다. 검증에는 해당 배포 정보의 버전 또는 전체 commit과 SHA-256을 사용한다.

신규 설치 descriptor는 위 업데이트 예시에서 `type`을 `portable-install`, `downloadPath`를 `/downloads/lmo_audio_install_<전체 commit>.zip`으로 바꾼다. 확인한 제품 버전은 이 descriptor의 선택 필드인 `version`에 기록한다. 로컬 신규 설치 ZIP 이름은 `lmo_audio_no_ollama_no_whisper_<7자리 commit>.zip`이며, 업로드할 때만 전체 commit 기반 객체 키를 사용한다. 두 desktop descriptor의 `release:null`은 각각 404다. 엔진 설치 EXE·신규 설치 ZIP을 업데이트 feed로 제공하면 안 된다. 이 경로 추가는 다운로드 페이지의 버튼 추가나 실제 공개를 뜻하지 않는다.

## 2026-10-27 로컬 공개 준비

사용자 요청 범위는 신규 설치 ZIP 생성과 **R2 업로드·웹 배포 준비**다. 실제 업로드·배포·commit·push는 수행하지 않았다. 기존 엔진 공개 정보는 `0.1.12-beta-20261026`, 데스크톱 두 공개 정보는 `release:null`로 보존했다.

후보 묶음은 저장소 루트 기준 `.tmp/publication-20261027`에 있다. `r2-upload-manifest.json`은 실제 파일의 절대 경로·객체 키·바이트 수·SHA-256·콘텐츠 종류·`customMetadata.sha256`을 기록한다. `candidate-manifest.json`은 Worker 소스와 실제 웹 자산 10개의 해시, 데스크톱 빌드 commit `282d5d20c686b742c3ed12f29588efa494d7b687`과 생성 시각, 엔진 `0.1.13-beta-20261027`, 미업로드·미배포·Worker 소스 미커밋·NSIS 실측 대기 상태를 구분한다. 이 후보는 로컬 절대 경로와 원본 공유 모듈을 참조하므로 독립 전달용 배포 아카이브가 아니다. 변경 후에는 후보를 다시 생성·검증한다.

승인된 실제 공개 작업의 순서는 다음과 같다. 이 문서는 실행 승인이 아니다.

1. `r2-upload-manifest.json`의 세 파일을 다시 해시하고 후보 목록과 대조한다. 웹 자산·공유 모듈·Worker 소스도 `candidate-manifest.json`과 대조한다. 기존 검증의 적용 범위와 6-1절 자료 보존 조건을 확인한다. 현재 PC에서 NSIS 설치 EXE를 실행하지 않기로 한 선택을 유지하며, 별도 계정/VM의 설치·등록·복원 QA는 `docs/release-checklist.md`의 기존 미완료 항목을 따른다.
2. `barorok-releases`의 정확한 세 키에 한정해 업로드한다. 기존 키가 있으면 전체 원격 파일의 크기·SHA가 동일한 경우만 재사용하며 다른 내용은 덮어쓰지 않는다. 400MB 이상 파일은 기존 8MiB 분할 업로드(multipart upload) 경로를 대상 세 파일에 맞춰 검토한 뒤 사용한다. 이전 버전 하나만 허용하는 임시 uploader를 그대로 실행하지 않는다. 단기 업로드 도구·자격 증명·전송 코드는 아직 생성하거나 실행하지 않았다. 일반 공개 다운로드 Worker에는 업로드 권한을 추가하지 않는다.
3. 원격 세 객체를 끝까지 다시 읽어 SHA·크기를 확인하고 `customMetadata.sha256`도 대조한다. 통과 전에는 descriptor를 공개하지 않는다. 실패하면 미완료 분할 전송만 정리하고 기존 객체·공개 버전은 유지한다. 기존 엔진·ZIP 객체는 삭제하지 않는다.
4. 기존 공개 버전과 자산·소스의 복원점을 확보하고, 후보 JSON을 정본에 반영한 변경을 검토·커밋한다. push는 별도 승인 범위를 따른다. 웹 자산이 후보와 같은 소스인지 확인한다. 데스크톱 빌드 commit은 실제 내장값을 유지하며 새 Worker 커밋으로 바꾸지 않는다.
5. 저장소가 정한 기존 배포 경로 `corepack pnpm --dir deploy/cloudflare run deploy`를 승인 범위에서 실행한다. 공개 중인 엔진을 바꾸는 배포에는 쓸 수 없으며, 다르면 명령이 중단된다. 운영 릴리스 태그와 엔진 버전 태그는 릴리스 체크리스트 7절을 따른다. 배포 전 후보만 확인하는 명령은 아래와 같다. `check`는 `deploy --dry-run`이며 실제 배포하지 않는다.

   ```powershell
   corepack pnpm --dir deploy/cloudflare run check --config D:\Projects\LMO_audio\.tmp\publication-20261027\wrangler.jsonc --outdir D:\Projects\LMO_audio\.tmp\publication-20261027\worker-build
   ```

6. 실제 HTTPS의 세 feed·HEAD·부분 다운로드·전체 해시, 이전 엔진 링크, 현재 웹과 엔진의 연결, 데스크톱 업데이트 안내·기록 보존을 확인한다. 오류 시 승인된 복원점으로 웹을 롤백한다. 안내만 회수할 때는 해당 desktop descriptor를 `release:null`로 바꿔 승인된 경로로 배포하며 사용자 PC의 파일·자료는 건드리지 않는다. 단기 업로드 Worker를 썼다면 작업 후 제거·자격 증명 폐기를 확인한다.

검증 명령: `corepack pnpm --dir deploy/cloudflare test`, `corepack pnpm --dir deploy/cloudflare exec node wrangler.mjs types`, `corepack pnpm --dir desktop-app exec tsc --noEmit -p ../deploy/cloudflare/tsconfig.json`. Worker 타입 설정은 Node strip-types용 `.ts` import와 공유 브라우저 helper의 fetch 타입을 포함한다.

### 같은 날의 실제 공개 요청과 웹 다운로드 진입점

후속 요청으로 실제 R2 업로드·웹 배포·공개 후 시험이 승인됐다. 초기 준비 후보는 이력으로 보존하고, 웹 전용 다운로드 버튼을 포함한 새 후보는 `.tmp/publication-ui-20261027`로 구분한다. 패키지 세 파일의 내용·키·SHA는 초기 후보와 같고, 웹 자산과 관련 UI 소스의 해시만 새 후보에 반영한다. 데스크톱·엔진 바이너리는 검증한 clean `282d5d20` 빌드이며, 새 웹/Worker의 소스 commit과 구분한다.

2026-10-27 공개에서는 웹 새 회의록의 `데스크톱 앱 받기` 안내창에서 신규 설치 ZIP을 받을 수 있었다. 당시 화면·1032px 좁은 창·초점 복귀·클릭 전 파일 요청 없음의 근거는 `.tmp/publication-run-20261027/download-ui-preview.json`과 PNG에 있다. 2026-12-08 작성 화면 변경으로 이 버튼을 제거했다. 신규 설치와 기존 설치 업데이트는 위 표의 별도 공개 경로를 사용한다.

이번 업로드의 임시 도구는 `.tmp/publication-run-20261027/transfer`에 한정한다. 고정된 세 키·크기·SHA·4시간 만료·인증·자체 서명 세션을 검증하고, 8MiB 조각을 직렬 전송한 뒤 원격 전체 읽기 해시를 확인한다. 실패한 엔진 전송 복구 도구의 서명 키 불일치는 실제 handler.begin→cleanup 통합 모의 검사로 수정·독립 재검토했고 11검사를 통과했다. 동일 조각과 안전한 GET만 제한적으로 재시도하며 완료 요청의 불명확한 결과는 자동 재시도·삭제하지 않는다. 공개 웹 Worker에는 업로드 경로를 추가하지 않는다. 실제 업로드·배포 결과와 임시 도구 제거 여부는 릴리스 체크리스트의 실제 공개 절을 따른다.
