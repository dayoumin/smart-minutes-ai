# 음성 인식 모델 변경

모델을 추가·교체·삭제하거나 화면의 설명과 용량을 고칠 때 이 순서를 따른다. 화면 문구만 고치면 1·4단계만 한다.

## 1. 결정

- 같은 음성으로 기존 모델과 비교해 [성능 기록](audio-performance-improvement-log.md)에 남긴다. 화면 설명은 여기서 확인한 차이만 쓴다.
- 사용자가 정할 것: 기본 모델로 쓸지, 기존 모델을 남길지, 내려받을 용량이 괜찮은지.
- 모델 라이선스와 받을 버전(리비전)을 확인한다.

## 2. 연결 프로그램

아래 항목은 표시가 없으면 빠뜨려도 자동 검사가 알려 주지 않는다.

- `backend/config_normalization.py`: `COHERE_MODELS`, `SUPPORTED_STT_MODELS`. 빠지면 선택이 Whisper로 되돌아간다.
- `backend/model_manager.py`: `COHERE_KEYS`, `COHERE_REVISIONS`, `MODEL_MARKER_MIN_BYTES`, `MODEL_SPECS`(이름 포함).
- `backend/main.py`: `MODEL_DOWNLOAD_EXPECTED_BYTES`(검사 있음), `DOWNLOADABLE_MODEL_KEYS`, `_speech_weight`, `models_status`의 준비 여부, `_validate_analysis_stt_model`, `_prepare_nano_analysis_config`, `analyze_draft_statuses`, `use_nano`.
- Cohere 계열이 아니면 전사 코드를 새로 만들고, 필요한 모듈을 `scripts/package_backend_sidecar.ps1`에 넣는다.
- 포터블에 포함하면 `scripts/portable_model_layout.json`과 `prepare_portable_ci_models.ps1`도 고친다(검사 있음).
- Whisper를 교체하면 `web_local_engine_download_sizes.py`, 설치 전 용량 확인, `web_local_engine_runtime.py`, `config.json`, `verify_portable.ps1`, `create_handoff_package.ps1`도 확인한다.

## 3. 화면

- `desktop-app/src/analysisResumeDrafts.ts`의 `sttModel`과 `writerSpeechChoices.ts`의 `speechChoices`에 넣는다. 선택란의 빠진 처리는 타입 검사가, 연결 프로그램과 다른 모델·용량은 `test_speech_models_on_screen_match_the_engine`이 알려 준다.
- 다음은 빠뜨려도 자동으로 드러나지 않는다.
  - `writerSpeechChoices.ts`의 `getDefaultSpeechModel`과 호출부: 새 모델이 기본으로 선택되지 않는다.
  - `MeetingWriter.tsx`의 `isFull`, `selectedSpeechModelInstalled`, `nanoReady`, `resumeModelLabel`, `ensureModelsReady`, `usesCohere`: 새 모델을 Whisper처럼 다룬다.
  - `MeetingWriter.tsx`의 연결 프로그램 오류 문장 비교: 모델 이름이 바뀌면 안내가 어긋난다.
  - `AnalysisRecoveryCoordinator.tsx`: 중단된 분석을 이어서 할 수 있는지 다시 확인하지 않는다.
  - `index.css`에서 모델 ID로 정한 선택란 너비.
- 모델을 삭제하면 그 모델로 중단된 분석은 이어할 수 없다. 현재는 `잠시 뒤 다시 시도해 주세요`만 반복되므로, 새로 분석하도록 안내하는 처리를 함께 만든다.

## 4. 확인

- 타입 검사, `backend.test_model_manager`, `backend.test_api`
- Storybook `settings`, `writer`
- 시뮬레이션: `test:settings-model-management`, `test:writer-model-readiness`, `test:resume-draft-flow`, `test:analysis-stop-flow`. 모델 ID가 적혀 있는 모의 응답도 고친다.
- 실제 연결 프로그램에서 받기, 중지, 이어받기, 짧은 음성 분석, 참석자 구분, 삭제를 한 번씩 확인한다. 모의 검사로 대신하지 않는다.
- 문구를 바꾸면 설정 화면의 전후 이미지를 비교한다. README와 회사 PC 안내의 모델 이름·용량도 고친다.

## 5. 배포

연결 프로그램이 새 모델을 지원해야 화면에서 받을 수 있다. [배포 순서](release-checklist.md#release-order)를 따르고, 이전 버전 연결 프로그램에서는 새 모델이 목록에 나오지 않는지 확인한다.
