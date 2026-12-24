# LMO 회의록 완료 이력 보관 (2026-12-17)

[최근 완료 이력](todo_history.md) · [현재 할 일](todo.md) · [작업 일지](worklog.md)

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
