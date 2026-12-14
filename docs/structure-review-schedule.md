LMO 회의록 저장소에서 전역 $structure-history-review 스킬(~/.codex/skills/structure-history-review/SKILL.md)과 docs/structure-history-review.md를 읽는다. 한국 시간 매주, 매월 첫 회차에는 월간, 3·6·9·12월 첫 회차에는 분기도 함께 점검한다. todo.md·todo_history.md부터 보고 공유 원본과 이 대화의 성공 기준·이월을 대조한다. 완료한 같은 회차는 중복 실행하지 않고 누락·부분 완료는 원래 기준일로 보충한다. 구현 또는 누락 확인에만 관련 Git 근거를 사용한다.

점검 자체는 읽기 전용이다. 점검 후 프로젝트의 ‘예약 결과 자동 저장’ 절차를 반드시 수행한다. 이번에 수행한 주기·예정일별로 발견 0건, 부분 완료와 실패도 포함해 민감 정보를 제거한 JSON 한 건씩을 UTF-8 표준 입력으로 node scripts/structure-review.mjs scheduled 에 전달하고 node scripts/structure-review.mjs check 로 검증한다. 저장된 docs/structure-reviews/ 원본과 .tmp/structure-review/ 로컬 보고서 외에는 쓰지 않는다. 저장이나 검증 실패 시 해당 성공 기준을 갱신하지 말고 미확인으로 보고해 재시도한다. 스킬·안내 접근 실패도 완료로 처리하지 않는다.

이 대화에 한국어로 결과, 원본별 경로와 검증 여부, 주기별 성공 기준, 남은 대상 월, 흐름별 점검일과 이월 목록을 남긴다. 코드·TODO·기존 원본·예약 설정 변경, 테스트, 커밋, 푸시, 원격 전송, 배포는 하지 않는다. 로컬 저장과 다른 PC 전달을 구분한다.
