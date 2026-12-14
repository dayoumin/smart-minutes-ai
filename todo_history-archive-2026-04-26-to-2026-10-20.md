# 완료 이력 2026-04-26 ~ 2026-10-20

[최근 이력](todo_history.md) · [현재 할 일](todo.md)

아래 지침과 검사 결과는 작업 당시의 기록이다. 현재 배포 기준은 [릴리스 체크리스트](docs/release-checklist.md)를 따른다.

## 0-1. 회사 PC에서 가장 먼저 할 일

- [x] 회사 전달용 portable 기본 묶음에서는 Qwen ASR와 Qwen ForcedAligner 모델을 제외한다. Qwen 비교/벤치 기록은 남기되 회사 PC 이동 패키지에는 `faster-whisper-large-v3`와 참석자 구분 모델만 포함한다.
- [x] 2026-05-12 결정: 앱 기본 흐름과 설정 UI에서는 `faster-whisper-large-v3`만 사용한다. Qwen/Cohere는 기록과 벤치마크 코드만 보존하고 사용자 설정 후보로 다루지 않는다.

- [x] 참석자 구분 모델은 사용자용 자동 다운로드 흐름을 제거하고, zip 포함 또는 관리자가 지정한 모델 파일을 `models`에 넣는 방식으로 정리한다.

## 1. 프론트엔드 연동 및 메타데이터 지원

- [x] 파일 업로드 시 회의록 메타데이터(회의 제목, 날짜, 참석자 등) 입력 폼 추가
- [x] 입력받은 메타데이터를 백엔드 API로 전달하고 최종 결과에 반영 (API Fetch/FormData 연동 완료)
- [x] 백엔드의 진행률(progress) 데이터를 실시간으로 UI의 프로그레스 바에 연동 (SSE 스트리밍 적용 완료)
- [x] 분석 모드 선택 추가: 빠른 테스트(Mock)와 실제 로컬 분석(mode=real) API 계약 분리

## 2. 모델 및 환경 자동화 (오프라인 배포 준비)

- [x] 사용자용 자동 모델 다운로드 흐름 제거
  - 2026-10-20 점검: 낡음. `8003f25a`에서 음성 인식·요약 모델 받기가 다시 들어왔다(설정 > 모델).
- [x] 관리자가 준비한 모델 묶음을 `releases\lmo_audio\models\faster-whisper-large-v3`에 복사하는 배포 절차 확정
  - 2026-10-20 점검: 닫음. 웹 엔진은 필요할 때 모델을 받는다(followup-plan). portable은 MVP 이후다.

## 3. 회의록 DB화 및 이력 관리

- [x] 회의 단위 DB 스키마 설계 (IndexedDB 임시 적용 완료): 제목, 날짜, 참석자, 요약 데이터 저장
- [x] 발화 세그먼트 스키마 추가 및 상세 모달 스크립트 탭 UI 구현 완료
- [x] 발화 세그먼트 DB 저장(백엔드 연동 확정 시): 원문 텍스트 연계 로직 추가 완료
- [x] 대화록 화면 표시 1차 개선: 같은 화자라도 문장 완료로 보이는 지점에서 나누고, 조사/연결어로 끝난 조각은 다음 조각과 이어서 보여준다.
- [x] 백엔드 출력용 `sentence_segments` 또는 `display_segments` 생성 검토: 화면뿐 아니라 TXT/MD/DOCX/HWPX 내보내기도 문장 단위 대화록으로 맞춘다.
  - 2026-10-20 점검: 닫음. `transcript_display.py`가 표시 구간을 만들고 TXT·MD·DOCX·HWPX가 모두 쓴다(`d515fe23`).
- [x] 요약 결과 DB 저장: 핵심 요약, 주요 토픽, 결정 사항, 할 일, 후속 액션을 구조화해서 보관 (현재는 단일 요약 텍스트로 보관 중)
  - 2026-10-20 점검: 닫음. `meetingRepository.ts`에 topicSections·actions·decisions·needsCheck가 있다(`2630de58`).
- [x] 회의록 목록/상세 UI 추가: 최근 회의록 조회, 검색, 삭제, MD 결과 다운로드 기능 구현
- [x] IndexedDB 저장소 로직을 `meetingRepository.ts`로 분리해 SQLite 마이그레이션 준비

## 4. 요약 프롬프트 및 문서 내보내기 고도화

- [x] 요약 입력에 표시용 문장 세그먼트를 사용할지 검토한다. 너무 잘게 쪼개진 원 STT 세그먼트 대신 문장 단위 대화록을 주면 쟁점/결정사항 추출이 안정될 수 있다.
  - 2026-10-20 점검: 닫음. 기본 경로는 display_segments를 먼저 쓴다. 분석 중 요약 옵션(기본 꺼짐)만 정렬 세그먼트를 쓴다.

## 4-1. 오디오 전처리 품질 개선

- [x] 0순위: STT 품질 회귀 재현 및 원인 분리
  - 2026-10-20 점검: 닫음. Cohere 시절 항목이다. 05-12에 faster-whisper로 고정했고 실제 샘플 비교는 아래 테스트셋 항목이 맡는다.
  - 사용자가 품질 저하를 느낀 실제 파일 1개를 기준 샘플에 추가한다.
  - 현재 기본값, 전처리 off, `noise_gate=false`, 청크 60초/90초를 같은 파일로 비교한다.
  - STT 원문 문제와 화자 정렬 문제를 분리해서 본다.
  - 2026-05-07 1차 확인: `noise_gate=false`, 긴 파일 STT 청크 90초가 같은 샘플에서 더 안정적이었다.
  - 2026-05-07 추가 확인: Cohere 전처리 제거 90초 비교에서 raw/off 한글 비율 47.4%, `auto_no_gate` 54.3%, `noise_gate_on` 45.8%. 전처리 제거만으로 Cohere 품질 문제는 해결되지 않음.
- [x] 0순위: `noise_gate` 기본 적용 여부 재검토
  - 2026-10-20 점검: 닫음. 기본값이 꺼짐이다(`audio_preprocess.py`, config.json).
  - 방송 오프닝 샘플에는 효과가 있었지만 실제 회의/작은 목소리에서 회귀 가능성이 있다.
  - 비교가 끝날 때까지 기본 회의 인식에서는 끄는 방향을 우선 검토한다. 2026-05-07 설정 기본값은 `false`로 변경했다.
- [x] 현재 전처리 현황 문서화 (`docs/audio-preprocessing-notes.md`)
- [x] 오디오 전처리 테스트 계획 문서화 (`docs/audio-preprocessing-test-plan.md`)
- [x] 성능 개선 작업 로그와 시행착오 기록 문서화 (`docs/audio-performance-improvement-log.md`)
- [x] `backend/pipeline/audio_preprocess.py`에 선택형 볼륨 정규화(normalize) 1차 적용
- [x] 입력 음량 측정 기반 `auto normalization` 1차 적용
- [x] 테스트셋 1차 manifest 구성 (`docs/audio-testset-manifest.csv`, 현재 4개 영상)
  - 2026-10-20 점검: 지금 manifest는 10행이다.

- [x] `speechnorm` 선택형 모드 추가
- [x] `speechnorm` 60초 샘플 1차 비교
- [x] `video` 폴더 4개 영상 60초 비교
- [x] 성능 비교 자동화 스크립트 추가 (`scripts/run_audio_performance_eval.py`)
- [x] 성능 비교 스크립트에 `off` 기준, portable 모델 경로 탐색, 긴 파일 전체 후보 선택, `--clean` 옵션 반영
- [x] 성능 비교 스크립트에 manifest 기반 테스트셋 실행 옵션 추가 (`--manifest docs\audio-testset-manifest.csv`)
- [x] `speechnorm` 작은 목소리/잡음 변형 샘플 1차 비교

- [x] 2026-05-12 결정: 회사 PC/사용자 실행 흐름에서는 대체 STT 후보를 더 진행하지 않는다. 비교 기록과 benchmark 코드는 보존한다.
- [x] 포터블 앱 모델 폴더 구조 정리
  - 사용자 실행 폴더 기준: `releases\lmo_audio\models\faster-whisper-large-v3`
  - 참석자 구분 모델: `releases\lmo_audio\models\speaker-diarization-community-1`
  - Qwen/Cohere 모델 폴더는 사용자 실행 경로에서 안내하지 않는다.

- [x] 무음 제거는 ffmpeg `silenceremove` 후보로 60초 샘플 1차 비교

- [x] denoise는 ffmpeg `afftdn` 후보로 60초 샘플 1차 비교

- [x] legacy 필요 시 전처리 on/off에 따른 Cohere STT / diarization / summary 품질 비교 샘플셋 정리
  - 2026-10-20 점검: 닫음. Cohere는 기록만 보존하고 앱은 faster-whisper로 고정했다.

- [x] 사용자에게 현재 적용된 전처리 모드와 자동 선택 결과를 분석 화면/결과 메타데이터에 표시
  - 2026-10-20 점검: 닫음. 결과 메타데이터에 기록되고(resolved_mode), 화면에 보이는 것은 구현 용어 노출 금지(AGENTS.md)와 맞지 않는다.

## 5. 대용량 음성/영상 처리

- [x] 영상 파일 업로드 시 ffmpeg로 음성 트랙만 추출하고 원본 영상은 설정에 따라 보관/삭제
- [x] 긴 음성 파일을 시간 기준 청크(예: 10~15분)로 분할해 STT 메모리 사용량을 제한하는 백엔드 뼈대 추가
- [x] 청크별 STT 결과를 타임스탬프 오프셋으로 병합하는 기본 유틸 추가
- [x] 청크별 진행률을 SSE로 전송해 사용자가 긴 파일 처리 상태를 확인할 수 있게 개선
- [x] 30분 파일 전처리/청크 생성 시간과 임시 용량 기록

- [x] 실패한 청크만 재시도할 수 있도록 임시 작업 상태와 partial result 저장
  - 2026-10-20 점검: 닫음. 청크별 checkpoint와 재사용(`reused_stt`)이 있다(`job_checkpoints.py`, main.py).

## 6. 2026-04-26 Agent Review Notes

- [x] Cohere Transcribe, Pyannote Community-1, Ollama Gemma 준비 상태 확인 및 Cohere 데모 음성 STT 검증
- [x] Ollama 실행 파일을 PATH 없이도 찾도록 백엔드 자동 탐색 추가
- [x] 모델 폴더가 일부만 다운로드된 상태를 설치 완료로 오판하지 않도록 모델 payload 검사 강화
- [x] 1순위: Cohere STT 결과를 참석자 구분과 맞게 더 작은 시간 조각으로 만들기
  - 공식 `model.transcribe()` long-form 경로로 장문 한국어 품질을 개선
  - Cohere가 정확한 단어 타임스탬프를 제공하지 않으므로 텍스트 길이 기반 추정 세그먼트를 생성
  - 추정 세그먼트가 여러 참석자 구간과 겹치면 overlap 비중에 따라 텍스트를 나눠 참석자 정렬
  - API/UI에 `timingApproximate`를 전달해 시간표가 추정값임을 표시

- [x] 데스크탑 패키징 설계 1차 정리
  - 내부 분석 기능은 빈 로컬 포트를 자동 할당하고 Tauri command로 UI에 전달
  - sidecar 터미널 노출 방지, 로그 파일 저장, ffmpeg/model 경로 기준 정리

## 7. Immediate Priority: Real E2E Smoke Test

- [x] 짧은 실제 음성 파일로 전체 파이프라인 검증
  - 입력 파일 저장
  - ffmpeg WAV 변환
  - Cohere STT 30초 청크 분석
  - Pyannote 참석자 구분
  - Ollama Gemma 요약
  - JSON/TXT/MD/DOCX 결과 파일 생성 확인
- [x] E2E 실패 지점이 있으면 원인을 `환경/모델/파이프라인/UI` 중 하나로 분류해서 다음 수정 항목으로 올리기
  - 환경: 기존 `.venv`가 Python 3.11 네이티브 패키지와 섞여 있어 Python 3.12 런타임에서 여러 import 실패 발생
  - 파이프라인: Pyannote가 torchcodec으로 파일을 직접 읽지 않도록 waveform 메모리 입력 방식으로 수정
  - 파이프라인: Ollama CLI 출력 제어문자 문제를 피하기 위해 요약은 Ollama HTTP API JSON 모드 우선 사용
- [x] E2E 성공 후 같은 흐름을 프론트엔드 업로드 화면에서 재검증
  - Playwright smoke test로 파일 선택, real `/api/analyze` SSE 완료, IndexedDB 기록 저장 확인
