# LMO 회의 인사이트

음성/영상 회의 자료를 각 사용자 PC에서 로컬로 분석해 회의록을 만드는 웹 제품입니다.

현재 우선 제공 방향은 `HTTPS 웹 UI + Windows 로컬 엔진`입니다. 사용자는
웹사이트에 접속하고, 최초 1회 `LMO Local Engine Setup.exe`를 내려받습니다.
음성 인식·참석자 구분·요약 모델은 필요한 시점에 각 PC로 내려받으며,
음성·영상과 회의 내용은 기본적으로 원격 분석 서버로 전송하지 않습니다.
Tauri 데스크톱 앱은 웹 MVP 이후 별도 제품 범위로 둡니다.

## 전체 요약을 직접 작성하거나 편집하려면

회의록에서 **기록 정리 → 전체 요약**을 엽니다.

- 요약이 없으면 **직접 작성**을 누릅니다. AI를 사용하지 않거나 생성에 실패해도 대화록이 있으면 전체 요약을 입력하고 결정사항과 할 일을 추가할 수 있습니다.
- AI 작성본에서 **편집**을 누르면 AI 내용을 초안으로 가져옵니다. 로컬 AI가 내용을 빠뜨리거나 잘못 요약할 수 있으니 대화록과 대조한 뒤 저장하세요.
- 오른쪽 **요약 이력**에서 AI 작성본이나 이전 사용자 작성본을 미리 볼 수 있습니다. **현재로 돌아가기**를 누르면 변경 없이 돌아갑니다. **이 버전으로 편집 → 새 버전 저장**을 선택하면 복원 직전 내용도 이력에 남습니다. AI와 사용자별로 최신본 외에 이전 10개까지 보관합니다.
- 두 작성본이 있으면 **사용자 작성본**이 먼저 보입니다. **다시 정리**는 AI 작성본만 갱신합니다. 직접 고친 세 항목은 유지됩니다. 주요 주제와 확인 필요 사항은 공통이며 주제별·참석자별 정리는 다시 생성해야 합니다.
- 전체 요약에서 내보낼 작성본을 선택한 뒤 **정리 저장**을 누릅니다. 새 보고서는 사용자 작성본을 우선 사용합니다. 이전 보고서는 보관용으로 남습니다. 제목은 **회의 정보 수정**에서 바꿉니다.

각 작성본은 최신 한 개씩 유지됩니다. 예전 버전에서 덮어쓴 AI 원문은 복구할 수 없습니다. 과거 편집본이 보관돼 있으면 편집 창에서 불러올 수 있습니다.

## 폴더 구조

```text
<프로젝트 루트>\
  backend\                         # FastAPI 분석 서버 소스
  desktop-app\                     # 공통 React UI 소스(기존 폴더명, 웹/Tauri 공유)
  docs\                            # 설계/테스트/배포 문서
  scripts\                         # 빌드, 패키징, 검증 스크립트
  releases\lmo_audio\              # 실행용 portable 배포 폴더, 커밋 제외
  video\                           # 성능/품질 평가용 샘플, 커밋 제외
  .hf_modules\                     # 모델 실행 코드 캐시, 커밋 제외
  todo.md
  roadmap.md
```

## 현재 웹 제품 구조

```text
HTTPS React UI
      |
      v
127.0.0.1:17863 LMO Local Engine
      +-- ffmpeg / Cohere Transcribe 2 또는 faster-whisper / 선택형 pyannote / Ollama
      +-- 로컬 모델 / SQLite / 결과 파일
```

현재 `desktop-app`의 `build:web`은 React 웹 자산을 만들지만, 아직 그 자체로
완성된 웹 제품은 아닙니다. 실제 분석은 `apiBase.ts`를 통해 로컬 FastAPI
backend를 호출합니다. 웹 MVP에서는 엔진 설치·연결·인증·모델 다운로드
화면을 이 경로에 추가합니다.

## 후속 데스크톱 실행 폴더

기존 Tauri/portable 실행 경로는 후속 데스크톱 제품 검증에 사용합니다.

```text
<프로젝트 루트>\releases\lmo_audio\lmo_audio.exe
```

`lmo_audio.exe`만 따로 옮기면 안 됩니다. 아래 폴더들이 같은 위치에 있어야 합니다.

```text
releases\lmo_audio\
  lmo_audio.exe
  backend\
  binaries\
  models\
```

새 회의록에서는 설정에서 선택한 음성 인식 모델이 설치되어 있으면 우선 사용합니다. 그 외에는 설치된 모델 중 **Transcribe 2 Nano → Transcribe 2 → Whisper large-v3** 순으로 기본값을 정합니다. 파일을 선택한 뒤 `분석 시작` 옆 `음성 인식`에서 바꿀 수 있습니다. 이어서 분석할 때는 원래 모델을 사용합니다.

설치된 모델이 없으면 `모델 받기`로 Whisper large-v3(약 3.1GB)를 받습니다. 연결 프로그램에서 Whisper를 받을 수 없고 Nano를 받을 수 있으면 Nano를 제안합니다. 다른 모델은 `모델 추가…`에서 설정을 열어 받습니다. 지원 목록과 다운로드 출처는 현재 앱과 백엔드 코드에서 관리합니다.

## 소스 폴더

`desktop-app`은 이름과 달리 데스크톱 전용 실행본이 아니라 공통 React UI
소스입니다. 현재 웹 빌드와 후속 Tauri 빌드가 이 코드를 공유하므로 폴더명을
근거로 제품 범위를 판단하거나 별도 `web-app` 복제본을 만들지 않습니다.

`backend`는 분석 서버 소스입니다. FastAPI, STT, 참석자 구분, 요약, 내보내기 로직이 들어 있습니다.

문서 시작점은 `docs\index.html`입니다. 새 QA/운영 문서는 이 허브에서 찾아볼 수 있게 연결합니다.

개발 서버는 Python 3.12 계열 정식판 중 3.12.16 이상이 필요합니다. [PC별 Python 점검 방법](docs/two-pc-guide.html#python)을 참고하세요.

개발 중에는 프론트와 백엔드를 각각 띄웁니다.

```powershell
.\scripts\start_dev_backend.ps1
cd desktop-app
corepack pnpm run dev
```

백엔드 스크립트는 `backend\.venv`를 우선 사용하며 이 폴더가 없을 때만 `backend\.venv-desktop`을 사용합니다. `scripts/python_security.py`에서 정한 Python 3.12 정식판 기준을 충족하지 않거나 기존 환경이 손상되면 중단합니다. `http://127.0.0.1:17863`에 같은 프로젝트와 Python으로 시작한 서버가 있고 분석 모드(`ANALYSIS_MODE`, 기본값 `real`)도 일치하면 재사용합니다. 그 밖의 서버는 종료하지 않으며 비어 있는 포트를 `-Port`로 지정할 수 있습니다. 새로 실행할 때는 `fastapi`, `uvicorn`, `faster_whisper`를 먼저 확인합니다. `npm run dev` 또는 `pnpm run dev`만 실행하면 프론트만 뜨고 실제 분석 백엔드는 시작되지 않습니다.

요약 기본 경로는 Ollama입니다. `llama-cpp-python`은 GGUF 파일을 Python에서 직접 실행할 때만 필요한 선택 의존성이라 기본 `backend\.venv`에는 넣지 않습니다. 필요하면 Windows 긴 경로 문제를 피하기 위해 짧은 경로에 별도 환경을 만듭니다.
현재 PC에서 `llama-cpp-python`을 소스 설치하려면 Windows 긴 경로 설정(`LongPathsEnabled=1`)이 필요합니다. 이 값이 꺼져 있으면 아래 스크립트는 시작 전에 실패 이유를 알려줍니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup_llama_cpp_env.ps1 -Python <python.exe 경로>
```

## 캐시와 생성물

아래 항목은 커밋하지 않습니다.

```text
lmo_audio\
video\
.hf_modules\
.codex-work\
outputs\
models\
backend\models\
backend\build\
backend\dist-sidecar\
desktop-app\dist\
desktop-app\src-tauri\target\
lmo_audio*.zip
*.mp4
```

`.hf_modules`는 음성 인식 모델처럼 추가 실행 코드가 필요한 모델의 코드 캐시입니다. 지워도 필요하면 다시 생성됩니다.

## 회사 PC 이관

기존 설치를 갱신할 때는 **업데이트 패키지**, 새 PC나 새 폴더에서 시작할 때는 **신규 설치 패키지**를 사용합니다. ZIP은 압축 형식이며 패키지 용도와 구분합니다. 두 패키지에는 대부분 같은 앱·백엔드 프로그램이 들어갑니다. 업데이트 패키지는 기존 설정·모델·회의 기록을 유지하고, 신규 설치 패키지는 기본 설정과 참석자 구분 모델을 포함하며 개인 기록은 제외합니다.

깨끗한 portable 빌드 후 `corepack pnpm package:update`로 업데이트 패키지를, `corepack pnpm package:handoff`로 신규 설치 패키지(ZIP)를 만듭니다. 신규 설치 시에는 `releases\handoff\lmo_audio_no_ollama_no_whisper_<commit>.zip`을 새 폴더에 압축 해제합니다. `releases`는 커밋 제외 폴더이므로 `git push`로 실행 파일이 전달되지는 않습니다. 전체 `releases\lmo_audio` 폴더는 로컬 빌드·검증 원본이며, 모든 모델을 포함해 전달할 필요가 있을 때 별도로 사용합니다.

신규 설치 패키지는 Whisper 모델·Ollama 실행 파일·Ollama 요약 모델 데이터를 제외합니다. Whisper는 설정에서 받거나 내부망에서는 관리자가 준비한 모델 파일을 `lmo_audio\models\faster-whisper-large-v3` 아래에 복사합니다. 요약 프로그램과 요약 모델은 대상 PC의 앱 설정 화면에서 받거나 별도로 준비합니다. 자세한 생성·검증 절차는 [릴리스 체크리스트](docs/release-checklist.md)를 따릅니다.

자세한 내용은 [LMO 회의 인사이트 portable 회사 PC 사용법](docs/lmo-meeting-insight-company-pc-guide.md)을 봅니다.

회사 PC에서 실행 파일을 다시 만들 때는 먼저 빌드 도구와 모델 원본 위치를 확인합니다.

- 프로젝트 폴더명: 집 PC와 회사 PC의 폴더명이 달라도 됩니다. 빌드/검증 스크립트는 스크립트 위치 기준으로 프로젝트 루트를 계산합니다.
- Python/venv: `backend\.venv-desktop\Scripts\python.exe` 또는 `scripts\release_portable.ps1 -Python <python.exe 경로>`로 지정할 수 있는 Python
- Python 패키지: `backend\requirements-desktop.txt` 기준 설치, `PyInstaller` 사용 가능
- Node/Tauri: `corepack`, `pnpm`, Rust/Cargo, Tauri 빌드 도구 사용 가능
- 모델 원본 위치: `models\faster-whisper-large-v3`, `models\speaker-diarization-community-1`
- 최종 실행 위치: `releases\lmo_audio\models\faster-whisper-large-v3`, `releases\lmo_audio\models\speaker-diarization-community-1`

`backend\.venv-desktop`는 PC 간에 복사해서 쓰는 폴더가 아닙니다. 집 PC와 회사 PC의 Python 설치 위치가 다르면 venv 내부 경로가 깨질 수 있으므로, 회사 PC에서 직접 재빌드할 때는 그 PC의 Python으로 빌드 venv를 새로 만듭니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\ensure_backend_build_env.ps1 -Python <python.exe 경로> -RecreateBroken
```

전체 빌드용 Nano 경로는 `models\cohere-transcribe-2.0-nano`입니다. 필수 파일은 [포터블 모델 구성](scripts/portable_model_layout.json)에서 확인합니다.

## 배포 정리 기준

헷갈리지 않도록 새 배포본은 루트에서 한 명령으로 만들고 검증합니다. 이 프로젝트에서 `빌드`라고 하면 일반 사용자 PC에 옮겨 실행할 수 있는 `releases\lmo_audio` 포터블 배포본을 뜻합니다.

```powershell
corepack pnpm build
```

동일한 작업을 스크립트로 직접 실행할 수도 있습니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_user_release.ps1
```

`desktop-app` 안의 `pnpm build`는 Tauri가 사용하는 Vite 웹 자산만 생성합니다. 사용자에게 전달할 실행본을 만들 때는 루트의 `corepack pnpm build` 또는 `scripts\build_user_release.ps1`를 사용합니다.

이미 Tauri exe와 sidecar를 새로 빌드한 직후라면 빠른 동기화/검증만 할 수 있습니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_user_release.ps1 -SkipSidecarBuild -SkipTauriBuild
```

이미 사용자 PC에 `lmo_audio\models`가 준비되어 있으면 모델을 제외한 업데이트 패키지만 만들 수 있습니다.

```powershell
corepack pnpm package:update
```

업데이트 패키지는 커밋 후 깨끗한 portable 빌드가 끝난 상태에서 만듭니다. 기존 빌드가 현재 `HEAD`와 다르면 기본적으로 실패합니다.

기본 산출물은 `releases\updates\lmo_audio_update_<commit>`입니다. 이 절차는 자동 업데이트가 아니라 관리자/운영자가 앱을 닫은 유지보수 시간에 실행하는 수동 업데이트입니다. 사용자 PC에서는 그 폴더 안에서 기존 `lmo_audio` 폴더를 대상으로 적용합니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File update_lmo_audio.ps1 -TargetDir D:\Apps\lmo_audio
```

이 업데이트는 기존 `models`, `backend\config.json`, `backend\outputs`, `backend\temp`를 보존합니다. 새 PC나 모델이 없는 PC에는 업데이트 패키지가 아니라 전체 `releases\lmo_audio` 폴더를 전달합니다.

프로젝트 안의 배포 기준 실행 폴더는 항상 `releases\lmo_audio`입니다. `desktop-app\src-tauri\target\release\portable\lmo_audio`는 빌드 중간 산출물로 보고 직접 실행 기준으로 삼지 않습니다.

`release-manifest.json`은 배포본의 신분증입니다. 어떤 커밋에서 만들었는지, 앱 exe/분석 실행 파일/backend 설정 파일의 해시가 무엇인지 기록합니다. `verify_portable.ps1`과 `diagnose_portable.ps1`은 이 값을 다시 계산해 구버전 파일이나 손으로 바뀐 파일이 섞였는지 확인합니다.

분석 결과는 portable 실행 폴더 하위에 저장됩니다.

```text
lmo_audio\backend\outputs\
lmo_audio\backend\temp\
```

따라서 회사 PC에서는 `lmo_audio` 폴더를 쓰기 가능한 위치에 둡니다. 예: `D:\lmo_audio`, `D:\Apps\lmo_audio`.

상태가 이상하면 먼저 아래 진단 스크립트를 실행합니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\diagnose_portable.ps1
```
