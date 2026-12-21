# LMO 회의록 완료 이력

[현재 할 일](todo.md) · [장기 계획](roadmap.md) · [분리 기준](AGENTS.md#작업-기록-관리)

## 이전 이력

날짜는 각 파일에 담긴 기록의 범위다. 기존 기록은 주제별로 묶여 있어 기간이 겹친다.

- [2026-05-12 ~ 2026-12-04](todo_history-archive-2026-05-12-to-2026-12-04.md) · 화면 구성, 분석 복구, 모델 경로와 디자인 결정
- [2026-04-26 ~ 2026-10-20](todo_history-archive-2026-04-26-to-2026-10-20.md) · 초기 개발, 전처리 비교, 저장소와 패키징

- [2026-12-04 ~ 2026-12-08](todo_history-archive-2026-12-04-to-2026-12-08.md) · 설치 안내와 UI 점검
- [2026-12-09 ~ 2026-12-10](todo_history-archive-2026-12-09-to-2026-12-10.md) · 회의록 상세와 릴리스 검사

## 2026-12-21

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

- 집 PC에서 `422411b`의 요약 회귀 검사 140건 통과 후 로컬 `qwen3.5:4b`로 [합성 회의 8종을 두 방식으로 평가](docs/prompt-evaluation.md#home-eight-20261218)했다. 전환 경계가 11에서 9로 이동했으나 조건 반전과 출력 중단 등이 남아 기본값을 유지했다.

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

## 2026-12-15

- [x] **전체 요약 실패 뒤 주제별·참석자별 정리 실행** — `getMeetingGenerationAvailability`와 엔진의 생성 요청에서 전체 요약을 선행 조건에서 뺐다. 저장된 대화록으로 두 정리를 각각 실행할 수 있고, 첫 주제 생성은 이미 만든 참석자별 결과를 보존한다. 같은 회의록의 두 정리가 겹치거나 오래된 화면이 기존 결과를 덮으려 할 때는 저장을 보호한다. `test_topic_and_speaker_generation_can_start_without_whole_summary`와 `test:organize-ui`에서 실패·건너뜀·저장 보호를 확인했다. [실제 후보 확인](docs/release-checklist.md#최신-웹설치-엔진-조합-검증--2026-10-26)은 대기 중이다.

- [x] **개발 PC별 설정 이전과 저장 격리** — `load_config`에서 일반 UTF-8과 Windows 저장 도구가 BOM을 붙인 UTF-8을 읽는다. `ConfigStorageTest`에서 집·회사 설정을 각각 저장하고 다시 읽었으며, 반대쪽 개인 파일과 두 공통 파일이 보존됐다. 손상된 JSON은 덮어쓰지 않고 설치본은 기존 설정 파일을 사용한다. [실제 회사 PC의 이전·재시작 확인](todo.md#회사-pc에서-이어서-할-일--2026-12-14)은 대기 중이다.
- [x] **병합 직후 발견한 요약 시간 제한과 포터블 업데이트 회귀 수정** — `get_analysis_stall_timeout_seconds`가 자동 요약 준비 단계의 대기 시간을 반영한다. 복구와 새 내보내기는 구형 결과의 합성 안내 문구만 제외한다. 일반판 업데이트의 설치 정보 처리를 바꾸면서 체험판 차단까지 빠져 기록 접근이 끊길 수 있었다. 12월 16일 `update_lmo_audio.ps1`에서 배포된 체험판의 실행 파일과 설치 정보 검사를 복원했다. `test_trial_executable_is_rejected_without_valid_manifest`로 설치 정보가 없거나 손상돼도 파일을 변경하지 않는지 확인한다. 일반판 업데이트는 설치 정보가 없거나 손상돼도 `Get-PortablePackageEntries`로 파일 소유권을 보수적으로 판정한다. 모델 준비·취소·복구, 구형 결과, 손상된 설치 정보와 사용자 파일 보존을 격리 검사로 확인했다. [실제 후보 검증과 이전 배포 이력](docs/release-checklist.md#2026-12-15-windows-데스크톱-일반판-복귀).
- [x] **설치 확인과 실패 안내 정리** — 첫 설치 화면에서 이미 설치한 사용자가 `연결 확인`을 누를 수 있게 안내하고, 필요한 브라우저 권한 설명을 함께 표시한다. 설치 프로그램은 임시 폴더 정리에 실패한 경우 설치 기록을 안내한다. Windows NSIS 3.13의 잠금·교체 복구·진단·패키징 격리 검사 20건이 통과했다. 모의 브라우저에서 설치·연결 12개 시나리오, 공개 주소 역할의 권한 요청·닫기·허용, 설정 재시작과 회의록 복구 5개 시나리오를 확인했다. [설치 후보 검증](docs/release-checklist.md#6-1-배포업데이트전달-스크립트를-바꿀-때-데이터-안전-체크)은 대기 중이다.

## 2026-12-14

- [x] **같은 분석 파일을 쓰는 회의록의 삭제·복구 규칙 통합과 검사 보강** — `47358a4f`에서 공유 기록 보호를 다뤘다. 수정 전 `152c3728`의 삭제·복구 경로도 유효한 `id`와 `jobId`를 모두 보호했다. 이 사례는 재발 증거가 없어 예방 개선으로 분류했다. `meetingRepository.ts`의 `analysisIdsForRecord`와 `hasAnalysisReference`로 참조 판단을 통일했다. `test:meeting-cleanup-flow`의 기본·복구 시나리오와 `test:meeting-archive-flow`에서 [파일 보호와 삭제 대기열](docs/frontend-simulation-testing.md)을 확인했다.

- [x] **2026-12-14 회의록 모델 상태와 변경별 회귀 검사** — 새 회의록을 열거나 인증 상태가 달라지면 이전 조회 결과를 사용하지 않는다. 조회 실패 후 실행 차단과 설정 진입, 모델 준비 후 복구를 [모의 브라우저](docs/frontend-simulation-testing.md)에서 확인했다. 삭제·시작 시 재시도·모델 구성·요약 변경을 [자동 검사](docs/release-checklist.md#6-배포-전-자동-점검)에 연결하고 임시 저장소에서 검사 선택과 실행을 확인했다.

- [x] **2026-12-14 Whisper 파일 크기 검사 일치 여부 확인** — 포터블 패키징·기존 설치·수동 업데이트 전후 검사에서 앱과 같은 최소 크기를 사용한다. 작업 폴더와 설치 폴더의 실제 모델은 모두 통과했고, 필수 파일이 1바이트인 모의 모델은 앱과 포터블 검사 모두 거부했다. 업데이트 적용 전 거부 시 기존 파일 보존과 적용 후 잘린 가중치 탐지도 확인했다. [검사 기준](docs/release-checklist.md#6-1-배포업데이트전달-스크립트를-바꿀-때-데이터-안전-체크)
