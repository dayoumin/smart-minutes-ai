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
