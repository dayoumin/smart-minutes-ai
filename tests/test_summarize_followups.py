import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

PROJECT_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = PROJECT_ROOT / "backend"
sys.path.insert(0, str(BACKEND_DIR))

from pipeline.summarize import (  # noqa: E402
    _generate_json_once,
    _ground_topics,
    _split_text_for_summary,
    generate_meeting_report,
    generate_speaker_context_summaries,
    generate_topic_sections,
    generate_topic_section_for_title,
    summarize_meeting,
)
from generation_gateway import GenerationFailure  # noqa: E402
from pipeline.summary_context import agenda_excerpts, select_excerpts  # noqa: E402
from pipeline.summary_decisions import DecisionHistory  # noqa: E402
from pipeline.meeting_facts import MeetingFacts  # noqa: E402
from pipeline.summary_status import align_work_status  # noqa: E402


class AssignmentTest(unittest.TestCase):
    def test_polite_endings_require_task_judgment_before_quoting(self):
        from pipeline import summary_prompts

        for compact in (False, True):
            for text in ("회의를 시작하겠습니다.", "잘 부탁드립니다.", "보고서를 제출하겠습니다.",
                         "회의를 시작하겠습니다. 안내문 담당자는 아직 정하지 않았습니다."):
                prompt = summary_prompts.direct(text, "", partial=False, merging_partials=False,
                                                compact=compact, schedule_prompt="", has_requests=False)
                self.assertNotIn(summary_prompts.QUOTE_GUIDANCE, prompt)
                self.assertIn("기한이 없어도", prompt)
                self.assertIn("미정이라고 밝힌 항목은 반드시 needs_check", prompt)
                self.assertTrue(prompt.endswith("Transcript:\n" + text + "\n"))
                self.assertEqual("개요를 한 문장으로 반드시" in prompt, compact)

    def test_pending_outcomes_do_not_remove_assigned_or_accepted_work(self):
        request = "김민수님 금요일까지 자료를 공유해 주세요."
        accepted = "팀장: 자료 공유를 부탁드립니다.\n김민수: 네, 그렇게 하겠습니다."
        for statement in ("자료 공유는 완료 예정입니다.", "자료 공유는 취소할 수도 있습니다.",
                          "자료 공유는 미완료입니다.", "자료 공유는 취소하지 않습니다.",
                          "자료 공유를 보류할까요?", "자료 공유는 변경을 검토 중입니다.", "자료 공유는 취소하지 마세요."):
            with self.subTest(statement=statement):
                facts = MeetingFacts(request + "\n" + statement, {"actions": [request]})
                self.assertEqual(facts.notes["actions"], [request])
                self.assertEqual(DecisionHistory(accepted + "\n팀장: " + statement).accepted,
                                 DecisionHistory(accepted).accepted)
        for done in ("자료 공유는 완료했습니다.", "자료 공유를 취소합니다. 감사합니다.", "자료 공유는 취소했어요."):
            self.assertEqual(MeetingFacts(request + "\n" + done, {"actions": [request]}).notes["actions"], [])
            saved = DecisionHistory(accepted).reconcile({})
            self.assertEqual(MeetingFacts(accepted + "\n팀장: " + done, saved).notes["actions"], [])
        for other in ("일정 공유는 완료했습니다.", "김민수님 출장 보고는 완료했습니다.", "자료 검토는 완료했습니다."):
            self.assertEqual(DecisionHistory(accepted + "\n팀장: " + other).accepted, DecisionHistory(accepted).accepted)

    def test_final_amount_supersedes_only_earlier_amounts_for_same_scope(self):
        old = "예산은 100만 원으로 확정합니다."
        final = "예산은 200만 원으로 최종 확정합니다."
        other = "부산 예산은 100만 원으로 확정합니다."
        text = "\n".join([old, other, "예산은 150만 원으로 승인합니다.", final])
        facts = MeetingFacts(text, {"decisions": [old, other]})
        self.assertEqual(facts.notes["decisions"], [other, final])
        self.assertTrue(facts.history.conflicts(old))
        self.assertFalse(facts.history.conflicts(other))
        self.assertTrue(facts.history.conflicts("예산 150만 원 확정"))
        self.assertEqual(facts.history.reconcile(facts.notes)["decisions"], [other, final])
        restored = DecisionHistory(text + "\n최종 예산은 100만 원으로 확정합니다.")
        self.assertFalse(restored.conflicts(old))
        self.assertTrue(restored.conflicts(final))
        self.assertFalse(DecisionHistory(old + "\n예산은 200만 원으로 최종 확정할까요?").conflicts(old))

    first = "김하늘 씨는 화요일까지 서울 조사 자료를 정리해 주세요."
    parallel = "이도윤 씨는 목요일까지 부산 조사 자료를 정리해 주세요."
    change = "서울 조사 자료 정리는 담당자를 변경합니다."
    updated = "박서윤 씨는 금요일까지 서울 조사 자료를 정리해 주세요."

    def test_same_parent_different_objects_and_operations(self):
        other = "김하늘 씨는 목요일까지 서울 조사 결과를 정리해 주세요."
        check = "박서윤 씨는 월요일까지 서울 조사 자료를 검토해 주세요."
        turns = [self.first, other, check, self.change, self.updated]
        actions = DecisionHistory("\n".join(turns)).reconcile({"actions": [self.first]})["actions"]
        self.assertCountEqual(actions, [check, other, self.updated])

    def test_reassignment_is_consistent_in_summary_topics_and_report(self):
        turns = [self.first, self.parallel, self.change, self.updated]
        section = {"topic": "지역별 조사 자료 정리", "summary": "일정은 따로 관리합니다. 김하늘 씨의 서울 조사 자료 정리 업무가 이도윤 씨에게 이전되었습니다.",
                   "evidence": turns, "actions": ["이도윤: 금요일까지 서울 조사 자료 정리"]}
        facts = MeetingFacts("\n".join(turns), {"actions": [self.first], "decisions": [], "overview": "조사 일정"},
                             topics=[section])
        self.assertCountEqual(facts.notes["actions"], [self.parallel, self.updated])
        self.assertCountEqual(facts.topics[0]["actions"], [self.parallel, self.updated])
        self.assertEqual(facts.topics[0]["summary"], "일정은 따로 관리합니다. " + self.updated)
        report = facts.report_sections(MeetingFactsTest.template)
        self.assertCountEqual(next(x for x in report if x["title"] == "후속 조치")["content"].splitlines(),
                              [self.parallel, self.updated])
        self.assertIn("이도윤 씨에게", section["summary"])
        other = "김하늘 씨의 부산 출장 일정이 변경되었습니다."
        self.assertEqual(facts.align_topics([{**section, "summary": other}])[0]["summary"], other)

    def test_other_activity_and_qualified_task_are_preserved(self):
        for change in ("서울 조사 자료 작성은 완료했습니다.", "앞서 부산 행사 준비를 취소합니다."):
            self.assertEqual(DecisionHistory(self.first + "\n" + change).reconcile({})["actions"], [self.first])
        reviewed = self.first.replace("정리해", "검토해") + "\n서울 조사 자료 검토를 취소합니다."
        self.assertEqual(DecisionHistory(reviewed).reconcile({})["actions"], [])
        unrelated = "김하늘 씨의 서울 조사 자료 검토 기한은 미정입니다."
        facts = MeetingFacts(self.first, {}, topics=[{"topic": "검토", "summary": unrelated}])
        self.assertEqual(facts.topics[0]["summary"], unrelated)
        original = "김하늘 씨는 화요일까지 안내문을 작성해 주세요."
        existing = "이도윤: 금요일까지 부산 안내문 작성"
        actions = DecisionHistory(original).reconcile({"actions": [existing]})["actions"]
        self.assertEqual(actions, [existing, original])

    def test_parallel_owners_are_preserved_and_tentative_change_is_not_a_reassignment(self):
        turns = [self.first, self.updated, "서울 조사 자료 정리 담당자 변경을 검토합시다."]
        self.assertEqual(DecisionHistory("\n".join(turns)).reconcile({})["actions"], turns[:2])
        self.assertEqual(DecisionHistory("\n".join(turns + ["김하늘 씨의 서울 조사 자료 정리는 취소합니다."]))
                         .reconcile({})["actions"], [self.updated])

    def test_child_task_start_keeps_parent_project_and_later_correction(self):
        text = "지역 조사 사업은 진행 중이며, 현재 진행 중인 전화 면접에 대해 논의했습니다."
        transcript = "진행: 지역 조사 사업은 진행 중입니다.\n진행: 전화 면접 조사는 지금 진행 중인가요?\n팀장: 곧 시작할 예정입니다."
        self.assertEqual(align_work_status(text, transcript), text.replace("현재 진행 중인", "착수 예정인"))
        connected = text.replace(", 현재", ", 그리고 현재")
        self.assertEqual(align_work_status(connected, transcript), connected.replace("현재 진행 중인", "착수 예정인"))
        self.assertEqual(align_work_status(text, transcript + "\n팀장: 전화 면접은 이미 시작했습니다."), text)
        for other in ("부산 전화 면접 조사는 진행 중입니다.", "지난달 당시 전화 면접 조사는 진행 중이며 현재 마쳤습니다."):
            self.assertEqual(align_work_status(other, transcript), other)


class TopicStatusTest(unittest.TestCase):
    title = "시민 설문 조사"
    start = [("위원", "시민 설문 조사는 지금 진행 중인가요?"), ("팀장", "곧 시작할 예정입니다.")]
    followup = [("위원", "결과물은 언제쯤 받나요?"), ("팀장", "연말까지요."),
                ("위원", "연말 예정이신가요?"), ("팀장", "네, 맞습니다."),
                ("위원", "결과물이 나오면 공유를 부탁드립니다."), ("팀장", "네, 그렇게 하겠습니다.")]

    def generate(self, turns, summary, *, title=None, evidence=(), actions=(), focused=False):
        segments = [{"speaker": speaker, "text": text} for speaker, text in turns]
        item = {"topic": title or self.title, "summary": summary, "evidence": list(evidence), "actions": list(actions)}
        with patch("pipeline.summarize._generate_json_once", return_value=[item]) as model:
            if focused:
                result = generate_topic_section_for_title(segments, {}, item["topic"])
            else:
                result = generate_topic_sections(segments, {})[0]
        self.assertEqual(model.call_count, 1)
        return result

    def test_pending_start_and_conditional_delivery_are_linked_without_another_call(self):
        turns = self.start + self.followup
        for focused in (False, True):
            result = self.generate(turns, "설문 조사는 진행 중이며, 대상은 시민입니다.", focused=focused)
            self.assertIn("조사는 진행 예정이며, 대상은 시민입니다.", result["summary"])
            self.assertIn("연말로 예상", result["summary"])
            self.assertIn("팀장 수락", result["actions"][0])
            self.assertIn("나오면", result["actions"][0])
            self.assertIn(self.start[1][1], result["evidence"])
            self.assertTrue(all(quote in [line for _, line in turns] for quote in result["evidence"]))
        completed = self.generate(turns, "설문 조사가 완료됐습니다. 연말이 예상 시점입니다.")
        self.assertIn("조사가 착수 예정입니다", completed["summary"])
        self.assertEqual(completed["summary"].count("연말"), 1)

    def test_no_inference_for_later_start_or_ambiguous_speakers(self):
        claim = "설문 조사는 진행 중입니다."
        for turns in (self.start + [("팀장", "정정합니다. 이미 시작했습니다.")],
                      self.start + [("팀장", "설문 조사는 오늘 시작했습니다.")],
                      self.start * 2, [("위원", line) for _, line in self.start],
                      [("위원", self.start[0][1]), ("팀장", "시작할 예정이었지만 취소됐습니다.")]):
            self.assertEqual(self.generate(turns, claim)["summary"], claim)
        for text in ("설문 조사는 진행 중인지 확인했습니다.", "설문 조사는 진행 중이 아닙니다.",
                     "설문 조사는 진행 중입니다?", "통계 분석은 진행 중입니다."):
            self.assertEqual(self.generate(self.start, text)["summary"], text)
        result = self.generate(self.start + self.followup, claim, title="시민 보건 행사")
        self.assertEqual(result["summary"], claim)
        self.assertEqual(result["actions"], [])

    def test_similar_names_and_confirmations_followed_by_plans_do_not_cross(self):
        claim = "청소년 설문 조사는 진행 중입니다."
        turns = [("팀장", claim)] + self.start + self.followup
        result = self.generate(turns, claim, title="청소년 설문 조사")
        self.assertEqual(result["summary"], claim)
        self.assertEqual(result["actions"], [])
        started = self.start + [("팀장", "설문 조사는 이미 시작했습니다. 내일 마칠 예정입니다.")]
        self.assertEqual(self.generate(started, "설문 조사는 진행 중입니다.")["summary"], "설문 조사는 진행 중입니다.")
        pending = "배치는 아직 검토 단계입니다."
        for confirmed in ("배치는 최종 확정입니다.", "배치는 확정했습니다. 월요일에 적용할 예정입니다."):
            result = self.generate([("가", pending), ("나", confirmed)], "배치는 확정됐습니다.", evidence=[pending])
            self.assertEqual(result["summary"], "배치는 확정됐습니다.")

    def test_separate_agenda_and_cancelled_request_do_not_supply_actions(self):
        for question in ("다음 안건입니다. 결과는 언제쯤 받나요?", "주차장 안전진단 결과는 언제쯤 나오나요?"):
            turns = self.start + [("위원", question)] + self.followup[1:]
            result = self.generate(turns, "설문 조사 일정 질의")
            self.assertNotIn("연말", result["summary"])
            self.assertEqual(result["actions"], [])
        turns = self.start + self.followup[:-2] + [("위원", "주차장 검사 결과 공유를 부탁드립니다."), self.followup[-1]]
        result = self.generate(turns, "설문 조사 일정 질의")
        self.assertIn("연말", result["summary"])
        self.assertEqual(result["actions"], [])
        cancelled = self.start + self.followup + [("위원", "앞서 결과물 공유 요청은 취소합니다.")]
        self.assertEqual(self.generate(cancelled, "조사 일정 질의")["actions"], [])

    def test_consideration_is_not_a_decision_and_an_actual_choice_survives(self):
        option = "화분을 옮기는 방법과 그대로 두는 방법을 논의해 봅시다."
        pending = "배치는 아직 검토 단계입니다."
        turns = [("위원", option), ("담당자", pending)]
        chosen = "옮기는 방식이 선택되었음."
        result = self.generate(turns, f"정원 논의. {chosen}", title="정원 화분", evidence=[option, pending],
                               actions=["배치는 확정됐습니다.", "후보지 확인"])
        self.assertEqual(result["summary"], "정원 논의.")
        self.assertEqual(result["actions"], ["후보지 확인"])
        for actual in ("그 방식으로 결정했습니다.", "옮기는 방법을 선택했습니다.", "화분을 옮기기로 했습니다."):
            result = self.generate(turns + [("위원", actual)], chosen, title="정원 화분", evidence=[option])
            self.assertEqual(result["summary"], chosen)
        for text in ("옮기는 방식이 선택되지 않았습니다.", "기존 예산이 확정됐습니다.", "배치는 확정됐나요?"):
            self.assertEqual(self.generate(turns, text, evidence=[option, pending])["summary"], text)
        self.assertEqual(self.generate(turns, chosen, evidence=["옮기는 방법을 검토해 봅시다."])["summary"], chosen)
        self.assertEqual(self.generate(turns, chosen, evidence=[pending, option])["summary"], option)


class AgendaExcerptsTest(unittest.TestCase):
    def test_keeps_short_exchange_before_long_new_subject_and_handoff(self):
        opening = "위원: 시민 설문은 언제 끝납니까?\n담당: 연말로 예상합니다.\n위원: 결과를 공유해 주세요.\n담당: 네."
        switch = "위원: 그리고 또 한 가지는 체육관 예약 시간입니다."
        context = "\n".join(f"담당: {i}번 창구의 방문 현황을 살펴봅시다." for i in range(80))
        text = (f"{opening}\n{switch}\n{context}\n담당: 주말은 수요에 따라 검토합니다.\n"
                "의장: 수고하셨습니다. 다음은 김 위원님 질의하시겠습니다.\n"
                "김: 안전 교육은 언제입니까?\n의장: 다음은 이 위원님 질의하시겠습니다.")
        excerpts = agenda_excerpts(text, 720)
        self.assertLessEqual(len(excerpts), 720)
        self.assertEqual(excerpts.count("[구간 "), 3)
        self.assertIn(f"[구간 1]\n{opening}\n[구간 2]\n{switch}", excerpts)
        self.assertIn("주말은 수요에 따라 검토합니다.", excerpts.split("[구간 3]")[0])
        self.assertIn("안전 교육", excerpts.split("[구간 3]")[1])

    def test_focus_does_not_exclude_later_revisions(self):
        discussion = "\n".join(f"팀장: {i}번 도면을 봅시다." for i in range(50))
        text = (f"사회자: 임대료는 500만 원입니다.\n{discussion}\n팀장: 다음 안건은 공사입니다.\n"
                f"{discussion}\n사회자: 앞서 정한 금액은 취소합니다.\n사회자: 최종 300만 원으로 확정합니다.")
        excerpts = agenda_excerpts(text, 680, "임대료")
        self.assertLessEqual(len(excerpts), 680)
        self.assertLess(excerpts.index("500만 원"), excerpts.index("취소합니다"))
        self.assertLess(excerpts.index("취소합니다"), excerpts.index("300만 원"))

    def test_handoff_does_not_displace_the_question_for_a_short_answer(self):
        exchange = "위원: 지하철 승강기 수리는 언제 끝납니까?\n담당: 내달입니다."
        details = "\n".join(f"담당: 정비 대상 {i}번 현장의 세부 자료를 살펴봅시다." for i in range(150))
        for opening in ("다음은 김 위원님 질의하시겠습니다.", "수고하셨습니다. 다음은 김 위원님 질의하시겠습니다.",
                        "다음 안건입니다."):
            with self.subTest(opening=opening):
                text = f"위원: 노선도는 내일 나옵니다.\n의장: {opening}\n{exchange}\n{details}"
                excerpts = agenda_excerpts(text, 800)
                self.assertIn(exchange, excerpts.split("[구간 2]")[1])

    def test_fallback_does_not_infer_changes_from_names_quotes_or_long_lists(self):
        single = '가: "다음 안건은 회계"라고 적었습니다.\n나: 예산입니다.\n가: 다음 회의는 월요일입니다.'
        for text, limit in [(single, 900), (single + "\n가: 다음 안건은 임대료입니다.", 200),
                            ("\n".join(f"가: 다음 안건은 {i}입니다." for i in range(8)), 2000)]:
            self.assertIsNone(agenda_excerpts(text, limit))
        facts = MeetingFacts(single, {"topics": ["예산"]})
        self.assertEqual(facts.inputs("", local_file=False, topics=True), facts.inputs("", local_file=False))

    def test_local_file_excerpt_cap_includes_agenda_labels(self):
        text = "A: draft\nB: 다음 안건은 UI입니다.\n" + "\n".join(
            f"A: {i} " + "z" * 150 for i in range(200))
        _, source = MeetingFacts(text, {}).inputs("", local_file=True, topics=True)
        self.assertIn("[구간 2]", source)
        self.assertLessEqual(len(source), 12000)

    def test_topic_prompts_only_and_evidence_remains_verbatim(self):
        segments = [{"speaker": "가", "text": "접수는 내일입니다."},
                    {"speaker": "가", "text": "다음 주제는 가격입니다."}]
        saved = {"topics": ["이전 주제 목록"]}
        response = [{"topic": "가격", "summary": "가격 논의", "evidence": ["[구간 2]", "다음 주제는 가격입니다."]}]
        with patch("pipeline.summarize._generate_json_once", return_value=response) as model:
            sections = generate_topic_sections(segments, saved)
            focused = generate_topic_section_for_title(segments, saved, "가격")
        self.assertEqual(model.call_count, 2)
        for call in model.call_args_list:
            self.assertIn("[구간 2]\n가: 다음 주제는 가격입니다.", call.args[1])
            self.assertNotIn("이전 주제 목록", call.args[1])
        self.assertEqual(sections[0]["evidence"], ["다음 주제는 가격입니다."])
        self.assertEqual(focused["evidence"], sections[0]["evidence"])
        facts = MeetingFacts("가: 접수는 내일입니다.\n가: 다음 주제는 가격입니다.", saved)
        for participants in (True, False):
            notes, source = facts.inputs("", local_file=False, participants=participants)
            self.assertIn("이전 주제 목록", notes)
            self.assertNotIn("[구간", source)


class MeetingFactsTest(unittest.TestCase):
    def test_retired_acceptance_agrees_in_summary_topics_and_report(self):
        transcript = "팀장: 자료 공유를 부탁드립니다.\n김민수: 네, 그렇게 하겠습니다."
        saved = DecisionHistory(transcript).reconcile({"overview": "자료 공유"})
        action, = saved["actions"]
        topics = [{"topic": "자료 공유", "summary": "자료 공유를 논의했습니다.",
                   "evidence": [], "actions": [action, "별도 안내문 작성"]}]
        for outcome, keep in (("자료 공유는 취소합니다.", False), ("자료 공유는 완료됐어요.", False),
                              ("자료 공유는 취소하겠습니다.", False), ("자료 공유는 철회하겠습니다.", False),
                              ("자료 공유를 완료하겠습니다.", True),
                              ("자료 공유는 완료 예정입니다.", True), ("일정 공유를 취소합니다.", True)):
            with self.subTest(outcome=outcome):
                facts = MeetingFacts(transcript + "\n팀장: " + outcome, saved, topics=topics)
                generated = _ground_topics([dict(topics[0])], facts)
                self.assertEqual(facts.notes["actions"], [action] if keep else [])
                for section in (facts.topics[0], generated[0]):
                    self.assertEqual(section["actions"], ([action] if keep else []) + ["별도 안내문 작성"])
                report = "\n".join(s["content"] for s in facts.report_sections(self.template))
                self.assertIn("자료 공유", report)
                self.assertEqual(action in report, keep)
        self.assertEqual(saved["actions"], [action])
        self.assertEqual(topics[0]["actions"], [action, "별도 안내문 작성"])

    def test_standard_report_uses_final_budget_and_keeps_planned_work(self):
        first = "예산은 100만 원으로 확정합니다."
        final = "예산은 200만 원으로 최종 확정했어요."
        task = "김민수님 금요일까지 자료를 공유해 주세요."
        segments = [{"speaker": "진행", "text": line}
                    for line in (first, task, final, "자료 공유는 완료 예정입니다.")]
        summary = {"overview": "예산과 자료 공유", "decisions": [first], "actions": [task]}
        topics = [{"topic": "예산", "summary": "예산과 자료 공유 일정을 논의했습니다."}]
        with patch("pipeline.summarize._generate_json_once", side_effect=AssertionError("unexpected model call")):
            report = generate_meeting_report(segments, summary, topics, report_template=self.template)
        self.assertNotIn("100만", report["content"])
        self.assertIn(final, report["content"])
        self.assertIn(task, report["content"])

    template = {"id": "standard-minutes", "builtIn": True, "tone": "report", "detailLevel": "standard",
                "sections": ["보고 개요", "주요 논의", "결정사항", "후속 조치", "확인 필요"]}
    segments = [{"speaker": "사회자", "text": "김하늘 씨는 금요일까지 안내문을 작성해 주세요."}]
    base = {"overview": "현장 안내 논의", "decisions": ["야간 입장 보류"], "actions": [],
            "generation_status": {"summary": "completed", "topic_sections": "completed"}}
    topics = [{"topic": "안내문", "summary": "김하늘 씨의 안내문 작성 기한은 명시되지 않음."}]

    def test_reuses_current_outcomes_without_inference_or_mutation(self):
        before = json.dumps([self.base, self.topics])
        with patch("pipeline.summarize._generate_json_once", side_effect=AssertionError("unexpected model call")):
            report = generate_meeting_report(self.segments, self.base, self.topics, report_template=self.template)
            self.assertNotIn("명시되지", report["content"])
            self.assertIn("금요일까지", report["content"])
            self.assertEqual([s["title"] for s in report["sections"]], self.template["sections"][:4])
            second = generate_meeting_report([{"text": "점검"}], {**self.base, "decisions": []},
                                             [{"topic": "수리", "summary": "장비 점검"}], report_template=self.template)
            self.assertNotIn("금요일", second["content"])
            self.assertNotIn("야간", second["content"])
        self.assertEqual(before, json.dumps([self.base, self.topics]))

    def test_request_and_proposal_are_not_approved_outcomes(self):
        request, offer = "안전 관리를 요청했습니다.", "배치도를 보자는 제안이 있었습니다."
        accepted = "증설을 제안했습니다. 이후 승인했습니다."
        base = {"decisions": [request, accepted], "actions": [offer], "needs_check": ["장소"]}
        notes = MeetingFacts("현장 회의", base).notes
        self.assertEqual(notes["decisions"], [accepted])
        self.assertEqual(notes["actions"], [])
        self.assertEqual(notes["needs_check"], ["장소", request, offer])
        self.assertEqual(MeetingFacts("현장 회의", notes).notes, notes)

    def test_nonstandard_or_incomplete_inputs_keep_the_model_path(self):
        for template, base, topics in (
                ({**self.template, "id": "custom"}, self.base, self.topics),
                ({**self.template, "builtIn": False}, self.base, self.topics),
                (self.template, self.base, []),
                (self.template, {**self.base, "generation_status": {"topic_sections": "failed"}}, self.topics),
                (self.template, self.base, [{"topic": "미완성", "summary": ""}]),
                (self.template, self.base, [{"topic": "점검", "summary": "비용 500만 원 확정"}])):
            with patch("pipeline.summarize._generate_json_once", return_value={"sections": [
                    {"title": "보고 개요", "content": "모델 작성"}]}) as generate:
                report = generate_meeting_report(self.segments, base, topics, report_template=template)
                self.assertIn("모델 작성", report["content"])
                generate.assert_called_once()

    def test_report_keeps_unresolved_requests_even_without_topic_sections(self):
        requests = ["예산 승인을 요청했습니다.", "야간 개방 취소를 제안했습니다."]
        with patch("pipeline.summarize._generate_json_once", return_value={"sections": [
                {"title": "보고 개요", "content": "예산 회의"}, {"title": "확인 필요", "content": "추가 자료"}]}):
            report = generate_meeting_report(self.segments, {**self.base, "decisions": requests},
                                             report_template=self.template)
        self.assertNotIn("결정사항", report["content"])
        self.assertEqual(report["sections"][-1]["content"].splitlines(), ["추가 자료", *requests])

    def test_fixing_deadline_preserves_the_rest_of_the_discussion(self):
        section = {"topic": "안내", "summary": "안내문은 두 언어로 만들되 김하늘 씨의 작성 기한은 명시되지 않았습니다."}
        facts = MeetingFacts(self.segments[0]["text"], self.base, topics=[section])
        self.assertEqual(facts.topics[0]["summary"], "안내문은 두 언어로 만들되 김하늘 씨의 작성 기한은 금요일까지입니다.")

    def test_dated_excerpts_require_an_unambiguous_source_and_no_revision(self):
        text = ("사회자: 결과는 언제쯤으로 예상하시나요?\n위원: 연말까지요.\n사회자: 연말 예정이신가요?\n"
                "위원: 네, 그렇습니다.\n사회자: 다음 회의는 목요일 오전 10시입니다.")
        def discussion(source):
            return MeetingFacts(source, self.base, topics=self.topics).report_sections(self.template)[1]["content"]
        self.assertIn("연말 예정이신가요?", discussion(text))
        self.assertIn("다음 회의는 목요일 오전 10시입니다.", discussion(text))
        self.assertNotIn("연말", discussion(text + "\n위원: 일정을 변경합니다."))
        self.assertNotIn("목요일", discussion(text + "\n사회자: 일정을 취소했습니다."))
        self.assertNotIn("연말", discussion(text + "\n위원: 잘못 말씀드렸습니다. 내년 3월로 미뤄졌습니다."))
        self.assertNotIn("목요일", discussion("위원: 작년 안내문을 읽어 보겠습니다. 다음 회의는 목요일 오전 10시입니다."))


class RevisitingTopicsTest(unittest.TestCase):
    segments = [
        {"speaker": "진행", "text": "인쇄비는 500만 원으로 확정합니다."},
        *[{"speaker": "연구", "text": f"관람객의 이동 경로와 전시물 배치 의견 {i}입니다."} for i in range(250)],
        {"speaker": "진행", "text": "앞서 정한 인쇄비 500만 원은 취소합니다."},
        {"speaker": "기획", "text": "야간 입장은 보류합니다."},
        *[{"speaker": "연구", "text": f"행사 당일 안내판 위치와 문구 검토 {i}입니다."} for i in range(250)],
        {"speaker": "진행", "text": "최종 인쇄비는 300만 원으로 확정합니다."},
    ]

    def test_explicit_acceptance_preserves_the_condition_without_a_deadline(self):
        request = "결과물이 나오면 위원님들께 공유를 부탁드리겠습니다."
        text = f"위원: {request}\n담당자: 네, 그렇게 하겠습니다."
        history = DecisionHistory(text)
        summary = history.reconcile({})
        self.assertEqual(summary["actions"], [f"담당자 수락 · “{request}”"])
        self.assertEqual(history.reconcile(summary), summary)
        self.assertFalse(summary["decisions"])
        for variant in (text.replace("담당자:", "위원:"), text.replace("그렇게 하겠습니다.", "검토하겠습니다."),
                        text + "\n위원: 방금 요청은 취소합니다.", text.replace("담당자:", "UNKNOWN:")):
            self.assertEqual(DecisionHistory(variant).reconcile({})["actions"], [])

    def test_distinct_accepted_requests_survive_an_unrelated_cancellation(self):
        regional = "팀장: 서울 조사 자료 공유를 부탁드립니다.\n이주임: 네, 그렇게 하겠습니다."
        for region, remaining in (("서울", 0), ("부산", 1)):
            transcript = regional + f"\n팀장: {region} 조사 자료 공유는 완료했습니다."
            self.assertEqual(len(DecisionHistory(transcript).accepted), remaining)
        text = ("팀장: 예산표 공유를 부탁드립니다.\n김주임: 네, 그렇게 하겠습니다.\n"
                "팀장: 일정표 공유를 부탁드립니다.\n이주임: 예, 그렇게 하겠습니다.\n"
                "총무: 회의실 예약은 취소합니다.")
        actions = DecisionHistory(text).reconcile({})["actions"]
        self.assertEqual(len(actions), 2)
        self.assertIn("김주임", actions[0])
        self.assertIn("이주임", actions[1])
        remaining = DecisionHistory(text + "\n팀장: 예산표 공유는 취소합니다.").reconcile({})
        self.assertEqual(remaining["actions"], actions[1:])

    def test_short_speaker_names_match_only_unique_title_pairs(self):
        labels = ["김도현 위원", "교육정책국장 윤서진", "이지민 위원", "이지민 대표"]
        segments = [{"speaker": label, "text": f"{i}번 안건을 논의합니다."} for i, label in enumerate(labels)]
        data = {"speaker_context_summaries": [{"speaker": name, "summary": "논의 내용 정리"}
                for name in ("김도현", "윤서진 국장", "이지민", "교육정책국장", "국장", "김도현 위원", "교육정책 국장 윤서진")]}
        with patch("pipeline.summarize._generate_json_once", return_value=data):
            items = generate_speaker_context_summaries(segments, {})
        self.assertCountEqual([item["speaker"] for item in items], labels)
        for item in items:
            if "이지민" in item["speaker"]:
                self.assertTrue(item["needs_check"])
            else:
                self.assertEqual(item["summary"], "논의 내용 정리")

        conflict = {"speaker_context_summaries": [
            {"speaker": "김도현 위원", "display_name": "윤서진", "summary": "엉뚱한 발언"}]}
        with patch("pipeline.summarize._generate_json_once", return_value=conflict):
            items = generate_speaker_context_summaries(segments, {})
        self.assertNotIn("엉뚱한 발언", str(items))
        self.assertCountEqual([item["speaker"] for item in items], labels)

    def test_report_retries_when_an_estimate_becomes_a_confirmed_deadline(self):
        segments = [{"speaker": "위원", "text": "연말 예정이신가요?"}, {"speaker": "담당자", "text": "네."}]
        with patch("pipeline.summarize._generate_json_once", side_effect=[
            {"content": "연말까지 최종 결과를 확정하고 제출합니다."},
            {"content": "결과는 연말로 예상합니다."},
        ]) as generate:
            result = generate_meeting_report(segments, {})
        self.assertEqual(generate.call_count, 2)
        self.assertIn("예상", result["content"])
        with patch("pipeline.summarize._generate_json_once", side_effect=[
            {"content": "연말로 확정됐습니다."}, {"content": "연말로 확정되지 않았습니다."},
        ]):
            result = generate_meeting_report(segments, {})
        self.assertIn("않았습니다", result["content"])

    def test_standard_report_uses_only_supplied_minutes_outcomes(self):
        template = {"id": "standard-minutes", "sections": ["보고 개요", "결정사항", "후속 조치"]}
        segments = [{"text": "운영 시간을 검토했습니다."}]
        data = {"content": "주말 개방 확정", "sections": [
            {"title": "보고 개요", "content": "운영 시간 논의"},
            {"title": "결정사항", "content": "주말 개방 확정"},
            {"title": "결정 사항", "content": "주말 개방 확정"},
            {"title": "결정사항", "content": "주말 개방 확정"}]}
        with patch("pipeline.summarize._generate_json_once", return_value=data):
            result = generate_meeting_report(segments, {"decisions": [], "actions": []}, report_template=template)
            self.assertNotIn("확정", str(result))
            self.assertIn("운영 시간 논의", result["content"])
            result = generate_meeting_report(segments, {"decisions": ["평일 유지"], "actions": ["설문 실시"]},
                                             report_template=template)
            self.assertEqual([s["content"] for s in result["sections"]], ["운영 시간 논의", "평일 유지", "설문 실시"])
            self.assertNotIn("확정", result["content"])
            for base, key in (({}, "standard-minutes"), ({"decisions": []}, "custom")):
                result = generate_meeting_report(segments, base, report_template={**template, "id": key})
                self.assertIn("확정", result["content"])

    def test_retraction_preserves_distinct_scopes_and_proposals(self):
        text = "부산 인쇄비는 500만 원으로 확정합니다. 서울 인쇄비 500만 원은 취소합니다. 부산 인쇄비 500만 원은 취소할까요?"
        history = DecisionHistory(text)
        self.assertEqual(history.reconcile({"decisions": ["부산 인쇄비 500만 원", "서울 인쇄비 5,000,000원"]})["decisions"],
                         ["부산 인쇄비 500만 원", "서울 인쇄비 500만 원은 취소합니다."])

    def test_amountless_cancel_and_later_reinstatement(self):
        text = "최종 인쇄비는 300만 원으로 확정합니다. 인쇄비는 취소합니다."
        self.assertEqual(DecisionHistory(text).reconcile({"decisions": ["인쇄비 300만 원"]})["decisions"],
                         ["인쇄비는 취소합니다."])
        text += " 최종 인쇄비는 300만 원으로 다시 확정합니다."
        self.assertFalse(DecisionHistory(text).outdated("인쇄비 300만 원"))

    def test_topics_keep_estimates_tentative_across_generation_modes(self):
        segments = [{"speaker": "위원", "text": "결과는 연말 예정이신가요?"},
                    {"speaker": "담당자", "text": "네, 그렇습니다."}]
        correct = {"topic": "공공앱 결과", "summary": "결과는 연말로 예상합니다.", "actions": []}
        wrong = "사업의 최종 결과가 연말까지 확정되고 제출되는 것을 약속했습니다."
        for field in ("summary", "topic", "actions"):
            bad = {**correct, field: [wrong] if field == "actions" else wrong}
            with patch("pipeline.summarize._generate_json_once", side_effect=[
                    {"topic_sections": [bad]}, {"topic_sections": [correct]}]) as generate:
                topics = generate_topic_sections(segments, {})
            self.assertEqual(generate.call_count, 2)
            self.assertIn("연말", generate.call_args.args[1])
            self.assertEqual(topics[0]["summary"], correct["summary"])
        with patch("pipeline.summarize._generate_json_once", return_value={
                "topic_sections": [{**correct, "summary": wrong}]}) as generate:
            self.assertEqual(generate_topic_section_for_title(segments, {}, correct["topic"]), {})
            self.assertEqual(generate.call_count, 2)
        for valid in ("연말로 확정되지 않았습니다.", "연말까지 확정하고 제출할 예정입니다.",
                      "연말로 확정됐는지 확인이 필요합니다.", "연말까지 확정하고 제출할 계획입니다."):
            with patch("pipeline.summarize._generate_json_once", return_value={
                    "topic_sections": [{**correct, "summary": valid}]}) as generate:
                self.assertEqual(generate_topic_sections(segments, {})[0]["summary"], valid)
                self.assertEqual(generate.call_count, 1)
        with patch("pipeline.summarize._generate_json_once", side_effect=[
                {"topic_sections": [{**correct, "summary": "연말로 확정됐습니다."}]},
                {"topic_sections": [correct]}]):
            tentative = [{"text": "연말로 예상하지만 아직 확정되지 않았습니다."}]
            self.assertEqual(generate_topic_sections(tentative, {})[0]["summary"], correct["summary"])
        with patch("pipeline.summarize._generate_json_once", return_value={
                "topic_sections": [{**correct, "summary": "연말로 확정됐습니다."}]}) as generate:
            confirmed = [*segments, {"speaker": "담당자", "text": "최종 기한은 연말로 확정합니다."}]
            self.assertEqual(generate_topic_sections(confirmed, {})[0]["summary"], "연말로 확정됐습니다.")
            self.assertEqual(generate.call_count, 1)

    def test_estimate_uses_a_linked_exchange_instead_of_rewriting_a_promise(self):
        segments = [
            {"speaker": "위원", "text": "시범사업 자료집 배포 시점은 언제입니까?"},
            {"speaker": "담당자", "text": "연말까지요."},
            {"speaker": "위원", "text": "연말 예정이신가요?"},
            {"speaker": "담당자", "text": "네, 그렇습니다."},
            {"speaker": "위원", "text": "공유를 부탁드립니다."},
            {"speaker": "담당자", "text": "네, 그렇게 하겠습니다."},
            {"speaker": "다른 분", "text": "네, 그렇게 하겠습니다."},
        ]
        topic = {"topic": "시범사업 자료집 배포", "summary": "연말까지 확정되고 제출되는 것을 약속했습니다.",
                 "evidence": ["네, 그렇게 하겠습니다."]}
        with patch("pipeline.summarize._generate_json_once", return_value={"topic_sections": [topic]}) as generate:
            result = generate_topic_sections(segments, {})
            self.assertEqual(result[0]["summary"], "위원: 연말 예정이신가요?\n담당자: 네, 그렇습니다.")
            self.assertEqual(result[0]["evidence"], [])
            self.assertEqual(generate.call_count, 1)
        with patch("pipeline.summarize._generate_json_once", return_value={
                "topic_sections": [{**topic, "topic": "다른 사업"}]}):
            self.assertEqual(generate_topic_sections(segments, {}), [])
        other = "체육관 착공 일정은 아직 정해지지 않았습니다."
        with patch("pipeline.summarize._generate_json_once", return_value={
                "topic_sections": [{**topic, "topic": "체육관 착공 일정", "evidence": [other]}]}):
            self.assertEqual(generate_topic_sections([*segments[:4], {"speaker": "담당자", "text": other}], {}), [])

    def test_topic_does_not_turn_postponement_into_cancellation(self):
        wrong = {"topic": "야간 입장", "summary": "야간 입장이 취소됨."}
        correct = {"topic": "야간 입장", "summary": "야간 입장 보류"}
        with patch("pipeline.summarize._generate_json_once", side_effect=[[wrong], [correct]]):
            self.assertEqual(generate_topic_sections(self.segments, {}, "test")[0]["summary"], "야간 입장 보류")

    def test_change_does_not_invent_a_decision_on_conditional_evidence(self):
        self.assertFalse(DecisionHistory("가능하면 최종 인쇄비는 300만 원으로 확정합니다.").current)
        changed = "인쇄비는 500만 원에서 300만 원으로 변경합니다."
        self.assertEqual(DecisionHistory(changed).reconcile({"decisions": ["인쇄비 500만원"]})["decisions"], [changed])

    def test_distributed_excerpts_keep_reversal_and_last_decision(self):
        text = "\n".join(item["text"] for item in self.segments)
        result = select_excerpts(text, 1200)
        self.assertLessEqual(len(result), 1200)
        self.assertLess(result.index("취소합니다"), result.index("보류합니다"))
        self.assertLess(result.index("보류합니다"), result.index("300만 원"))
        self.assertNotIn("완료", select_excerpts("안내문 작성이 완료되지 않았습니다.", 10))

    def test_report_retry_and_topic_use_middle_source_and_omit_stale_context(self):
        prompts = []
        def generate(_model, prompt):
            prompts.append(prompt)
            if "topic_sections" in prompt:
                return {"topic_sections": [{"topic": "야간 입장", "summary": "보류",
                    "evidence": ["야간 입장은 보류합니다.", "취소했습니다."], "actions": [None]}]}
            return {"sections": [{"title": "결정사항", "content": "인쇄비 500만 원 확정" if len(prompts) == 1 else "인쇄비 300만 원 확정"}]}
        summary = {"topics": ["주제" * 8000], "topic_sections": [{"summary": "이전 정리"}]}
        with patch("pipeline.summarize._generate_json_once", side_effect=generate):
            report = generate_meeting_report(self.segments, summary, model_name_or_path="test")
            sections = generate_topic_sections(self.segments, summary, "test")
        self.assertIn("300만 원", report["content"])
        self.assertEqual(sections[0]["evidence"], ["야간 입장은 보류합니다."])
        self.assertEqual(sections[0]["actions"], [])
        self.assertEqual(sections[1]["topic"], "인쇄비")
        self.assertIn("최종 인쇄비는 300만 원으로 확정합니다.", sections[1]["evidence"])
        self.assertIn("앞서 정한 인쇄비 500만 원은 취소합니다.", sections[1]["evidence"])
        self.assertEqual(len(prompts), 3)
        for prompt in prompts:
            self.assertNotIn("이전 정리", prompt)
            self.assertIn("기획: 야간 입장은 보류합니다.", prompt)
            self.assertLess(len(prompt), 6000)

    def test_requested_topic_matches_or_fails_without_renaming(self):
        wrong = {"topic": "무관한 주제", "summary": "무관한 답변"}
        right = {"topic": "야간 입장", "summary": "보류"}
        with patch("pipeline.summarize._generate_json_once", side_effect=[[wrong], [wrong, right], [wrong], [wrong]]):
            self.assertEqual(generate_topic_section_for_title(self.segments, {}, "야간 입장")["summary"], "보류")
            self.assertEqual(generate_topic_section_for_title(self.segments, {}, "야간 입장"), {})

    def test_missing_final_amount_is_restored_in_the_matching_topic_only(self):
        response = [{"topic": "인쇄비 조정", "summary": "금액 조정 논의"}]
        with patch("pipeline.summarize._generate_json_once", return_value=response):
            result = generate_topic_sections(self.segments, {}, "test")
        self.assertEqual(len(result), 1)
        self.assertIn("300만 원", result[0]["summary"])

    def test_internal_evidence_ids_do_not_leak_into_generated_prose(self):
        from pipeline.summary_evidence import validate_notes
        note = dict(text="추가 검토 u3:s10, s22", topic="논의", evidence_ids=["s1"],
                    kind="discussion", problems=[], goals=[], opposing=[], conditions=[])
        data = {"notes": [note], "needs_check": []}
        self.assertEqual(validate_notes(data, "추가 검토", "u3")["notes"][0]["text"], "추가 검토")
        self.assertEqual(validate_notes(data, note["text"], "u3")["notes"][0]["text"], note["text"])

    def test_weekday_only_cannot_acquire_a_date_from_another_event(self):
        segments = [{"text": "전시는 12월 18일 오전 10시입니다. 다음 회의는 목요일 오전 10시입니다."}]
        for date in ("12월 18일 목요일", "12월 18일 10시", "12월 18일 오전 10시"):
            with patch("pipeline.summarize.generate_ollama_text", side_effect=map(json.dumps, [
                {"overview": f"다음 회의는 {date}입니다."}, {"overview": "다음 회의는 목요일입니다."},
            ])):
                self.assertEqual(summarize_meeting(segments, "test")["overview"], "다음 회의는 목요일입니다.")

    def test_spurious_absolute_deadline_is_not_a_topic_action(self):
        payload = [{"topic": "안내", "summary": "안내문 작성 요청",
                    "actions": ["12월 14일 (금요일)까지 안내문 작성", "금요일까지 안내문 작성"]}]
        with patch("pipeline.summarize._generate_json_once", return_value=payload):
            result = generate_topic_sections([{"text": "금요일까지 안내문을 작성해 주세요."}], {})
        self.assertEqual(result[0]["actions"], ["금요일까지 안내문 작성"])

    def test_speakers_whose_excerpt_did_not_fit_keep_identified_source(self):
        segments = [{"speaker": f"참석자{i:02}", "text": f"{i}번 전시관의 안전 운영 규정을 다시 확인하고 "
                     + "시설 관리 내역을 " * 6 + "담당자에게 전달해 주세요."} for i in range(15)]
        data = {"speaker_context_summaries": [{"speaker": s["speaker"], "summary": "결과"} for s in segments]}
        with patch("pipeline.summarize._generate_json_once", return_value=data) as generate:
            items = generate_speaker_context_summaries(segments, {}, model_name_or_path="test")
        self.assertEqual(len(items), len(segments))
        expected = {s["speaker"]: s["text"] for s in segments}
        for item in items:
            text = expected[item["speaker"]]
            if text not in generate.call_args.args[1]:
                self.assertEqual(item["summary"], text)
                self.assertTrue(item["needs_check"])
        data["speaker_context_summaries"] = data["speaker_context_summaries"][:1]
        with patch("pipeline.summarize._generate_json_once", return_value=data):
            partial = generate_speaker_context_summaries(segments, {}, model_name_or_path="test")
        self.assertEqual({item["speaker"] for item in partial}, set(expected))
        for item in partial:
            if item["speaker"] != segments[0]["speaker"]:
                self.assertEqual(item["summary"], expected[item["speaker"]])

    def test_neutral_mention_of_postponed_topic_is_allowed(self):
        history = DecisionHistory("야간 입장은 보류합니다.")
        self.assertFalse(history.conflicts("야간 입장의 경우 통로 안전을 검토했습니다."))
        self.assertTrue(history.conflicts("야간 입장 확정"))

    def test_conflated_statuses_are_replaced_by_the_actual_statements(self):
        original = ["인쇄비 500만 원은 취소합니다.", "야간 입장은 보류합니다.", "최종 인쇄비는 300만 원으로 확정합니다."]
        history = DecisionHistory(" ".join(original))
        self.assertEqual(history.reconcile({"decisions": ["야간 입안 계획을 취소합니다."]})["decisions"], original)

    def test_template_echo_is_not_the_report_body(self):
        for echo in ({"id": "standard-minutes"}, '{"id":"standard-minutes"}'):
            payload = {"content": echo, "sections": [{"title": "개요", "content": "예산을 논의했습니다."}]}
            with patch("pipeline.summarize._generate_json_once", return_value=payload):
                report = generate_meeting_report(self.segments, {}, model_name_or_path="test")
            self.assertEqual(report["content"], "개요\n예산을 논의했습니다.")

    def test_keep_explicit_assignment_when_summary_only_mentions_a_meeting(self):
        request = "김하늘 씨는 금요일까지 안내문을 작성해 주세요."
        history = DecisionHistory("진행: " + request)
        self.assertEqual(history.reconcile({"actions": []})["actions"], [request])
        action = "김하늘: 금요일까지 안내문 작성"
        self.assertEqual(history.reconcile({"actions": [action]})["actions"], [action])
        cancelled = DecisionHistory(request + "\n진행: 안내문 작성은 취소합니다.")
        self.assertEqual(cancelled.reconcile({})["actions"], [])
        for update in ("그 업무는 취소합니다.", "그 일은 이미 완료했습니다."):
            self.assertEqual(DecisionHistory(request + " " + update).reconcile({})["actions"], [])

    def test_related_decision_and_other_clauses_survive_postponement(self):
        history = DecisionHistory("야간 입장은 보류합니다. 야간 입장 안내판은 제작하기로 합의했습니다.")
        lines = ["야간 입장 안내판 제작 확정", "야간 입장 보류 및 주말 운영 진행"]
        self.assertEqual(history.reconcile({"decisions": lines})["decisions"], lines)

    def test_large_glossary_prefers_matching_term(self):
        entries = [{"canonical": f"명칭{i}", "description": "설명" * 40} for i in range(79)]
        entries.append({"canonical": "야간 입장", "description": "가장 관련 있는 항목"})
        with patch("pipeline.summarize._generate_json_once", return_value={"content": "결과"}) as generate:
            generate_meeting_report(self.segments, {}, model_name_or_path="test",
                                    meeting_context={"term_glossaries": [{"entries": entries}]})
            prompt = generate.call_args.args[1]
        self.assertIn("가장 관련 있는 항목", prompt)
        self.assertLess(len(prompt.encode("utf-8")) // 3, 3500)

    def test_direct_summary_rejects_unmentioned_amount(self):
        with patch("pipeline.summarize.generate_ollama_text", return_value=json.dumps({"decisions": ["인쇄비 900만원"]})):
            result = summarize_meeting([{"text": "최종 인쇄비는 300만 원으로 확정합니다."}], "test")
        self.assertEqual(result.get("generation_error_detail"), "summary_content_conflict")


class ScheduleGroundingTest(unittest.TestCase):
    segments = [{"speaker": "SPEAKER_00", "text": "다음 대면 검토 회의는 12월 21일 오전 10시로 확정하겠습니다."}]

    def test_summary_retries_a_conflicting_time_even_in_needs_check(self):
        conflicting = {
            "overview": "다음 회의 일정을 잡았습니다.",
            "decisions": [],
            "needs_check": ["12 월 21 일 오후 10 시가 맞는지 확인합니다."],
        }
        grounded = {"overview": "검토 회의 일정을 확정했습니다.", "decisions": ["다음 회의는 12월 21일 10:00입니다."]}
        with patch("pipeline.summarize.generate_ollama_text", side_effect=map(json.dumps, [conflicting, grounded])) as generate:
            summary = summarize_meeting(self.segments, "local-test")
        self.assertEqual(generate.call_count, 2)
        self.assertEqual(summary["decisions"], grounded["decisions"])
        self.assertEqual(summary["needs_check"], [])

    def test_summary_retries_when_it_omits_an_explicitly_confirmed_time(self):
        missing = {"overview": "다음 회의를 확정했습니다."}
        grounded = {**missing, "decisions": ["검토 회의는 12월 21일 오전 10시입니다."]}
        with patch("pipeline.summarize.generate_ollama_text", side_effect=map(json.dumps, [missing, grounded])) as generate:
            summary = summarize_meeting(self.segments, "local-test")
        self.assertEqual(generate.call_count, 2)
        self.assertEqual(summary["decisions"], grounded["decisions"])

    def test_report_retries_when_sections_disagree_with_the_transcript(self):
        template = {"sections": ["주요 논의", "결정사항"]}
        sections = [
            {"title": "주요 논의", "content": "다음 회의는 12월 21일 22:00에 엽니다."},
            {"title": "결정사항", "content": "12월 21일 오전 10시로 확정했습니다."},
        ]
        wrong = {"content": "검토 회의 일정입니다.", "sections": sections}
        correct = {**wrong, "sections": [{**sections[0], "content": "검토 회의를 열기로 했습니다."}, sections[1]]}
        with patch("pipeline.summarize._generate_json_once", side_effect=[wrong, correct]) as generate:
            result = generate_meeting_report(self.segments, {}, report_template=template)
        self.assertEqual(generate.call_count, 2)
        self.assertEqual(result["sections"], correct["sections"])

    def test_report_rejects_a_persistent_conflict_in_the_exported_intro(self):
        report = {
            "content": "12월 21일 오후 10시에 회의합니다.",
            "sections": [{"title": "결정사항", "content": "12월 21일 오전 10시에 회의합니다."}],
        }
        with patch("pipeline.summarize._generate_json_once", return_value=report) as generate:
            with self.assertRaises(GenerationFailure):
                generate_meeting_report(self.segments, {})
        self.assertEqual(generate.call_count, 2)

    def test_summary_rejects_another_day_a_different_clock_and_denial(self):
        incorrect_overviews = (
            "다음 회의는 12월 22일 오전 10시입니다.",
            "다음 회의는 12월 21일\n밤 10시입니다.",
            "다음 회의는 12월 21일 10:00 PM입니다.",
            "12월 21일 오전 10시로 확정하지 않았습니다.",
        )
        for overview in incorrect_overviews:
            with self.subTest(overview=overview):
                payload = {"overview": overview, "decisions": ["12월 21일 오전 10시에 회의합니다."]}
                with patch("pipeline.summarize.generate_ollama_text", return_value=json.dumps(payload)) as generate:
                    summary = summarize_meeting(self.segments, "local-test")
                self.assertEqual(generate.call_count, 2)
                self.assertEqual(summary["generation_error_detail"], "summary_content_conflict")

    def test_summary_keeps_the_confirmed_time_after_a_rejected_proposal(self):
        segments = [
            {"text": "다음 회의는 12월 21일 오후 10시는 어렵습니다."},
            *self.segments,
            {"text": "다음으로 예산 담당자 변경을 논의합니다."},
        ]
        wrong = {"decisions": ["다음 회의는 12월 21일 22:00로 확정"]}
        correct = {
            "overview": "12월 21일 오후 10시는 어려운 후보였습니다.",
            "decisions": ["다음 회의는 12월 21일 오전 10시로 확정"],
        }
        with patch("pipeline.summarize.generate_ollama_text", side_effect=map(json.dumps, [wrong, correct])) as generate:
            summary = summarize_meeting(segments, "local-test")
        self.assertEqual(generate.call_count, 2)
        self.assertEqual(summary["decisions"], correct["decisions"])

    def test_report_respects_a_template_without_a_decisions_section(self):
        report = {
            "content": "다음 회의는 12월 21일 오전 10시로 확정했습니다.",
            "sections": [{"title": "확인 필요", "content": "장소를 확인합니다."}],
        }
        with patch("pipeline.summarize._generate_json_once", return_value=report) as generate:
            result = generate_meeting_report(self.segments, {}, report_template={"sections": ["확인 필요"]})
        self.assertEqual(generate.call_count, 1)
        self.assertEqual(result, report)

    def test_conditional_confirmation_does_not_require_a_decision(self):
        source = [{"text": "장소가 가능하면 다음 회의는 12월 21일 오전 10시로 확정하겠습니다."}]
        payload = {"overview": "장소 확인 뒤 일정을 결정할 예정입니다.", "decisions": []}
        with patch("pipeline.summarize.generate_ollama_text", return_value=json.dumps(payload)) as generate:
            summary = summarize_meeting(source, "local-test")
        self.assertEqual(generate.call_count, 1)
        self.assertEqual(summary["overview"], payload["overview"])

    def test_an_unrelated_action_can_join_its_date_and_time_from_separate_sentences(self):
        source = [*self.segments, {"text": "자료 제출 날짜는 12월 22일입니다. 시간은 오전 11시입니다."}]
        payload = {
            "overview": "회의와 자료 제출 일정을 기록합니다.",
            "decisions": ["다음 회의는 12월 21일 오전 10시입니다."],
            "actions": ["자료 제출: 12월 22일 오전 11시"],
        }
        with patch("pipeline.summarize.generate_ollama_text", return_value=json.dumps(payload)) as generate:
            summary = summarize_meeting(source, "local-test")
        self.assertEqual(generate.call_count, 1)
        self.assertEqual(summary["actions"], payload["actions"])


class SummaryAttributionTest(unittest.TestCase):
    def assert_attribution_rules(self, prompt: str) -> None:
        self.assertIn("Speaker labels identify who spoke, not who a remark describes", prompt)
        self.assertIn("A nearby name, adjacent remark or shared speaker is not enough", prompt)
        self.assertIn("keep the remark separate using neutral wording without assigning a name", prompt)
        self.assertIn("explain the unresolved subject in needs_check", prompt)
        self.assertIn("Preserve explicitly named or otherwise unambiguous subjects", prompt)

    def test_ollama_receives_uncertainty_rules_and_keeps_separate_subjects(self):
        segments = [
            {"speaker": "SPEAKER_00", "text": "서연의 발표는 구성이 명확했어요."},
            {"speaker": "SPEAKER_01", "text": "옆 부서에 그런 사람이 있는데 태도가 불친절해요."},
        ]
        generated = {
            "title": "발표와 태도에 대한 의견",
            "overview": "발표 구성에 대한 칭찬과 대상이 불명확한 태도 평가가 나왔다.",
            "topics": ["서연의 발표 구성", "대상이 불명확한 태도 평가"],
            "decisions": [],
            "actions": [],
            "needs_check": ["태도 평가의 대상이 대화에서 명확하지 않음."],
        }
        with patch("pipeline.summarize.generate_ollama_text", return_value=json.dumps(generated, ensure_ascii=False)) as generate:
            result = summarize_meeting(segments, "gemma-test")

        self.assertEqual(generate.call_count, 1, "A short summary must not add another inference request")
        model, prompt = generate.call_args.args
        self.assertEqual(model, "gemma-test")
        self.assert_attribution_rules(prompt)
        for segment in segments:
            self.assertIn(segment["text"], prompt)
        self.assertEqual(result["topics"], generated["topics"])
        self.assertEqual(result["needs_check"], generated["needs_check"])
        self.assertEqual(result["decisions"], [])
        self.assertEqual(result["actions"], [])

    def test_explicit_named_subject_is_preserved_without_blanket_name_removal(self):
        generated = {
            "overview": "윤재가 일정 변경을 승인했다.",
            "topics": ["윤재의 일정 변경 승인"],
            "decisions": ["일정 변경 승인"],
            "needs_check": [],
        }
        with patch("pipeline.summarize.generate_ollama_text", return_value=json.dumps(generated, ensure_ascii=False)) as generate:
            result = summarize_meeting(
                [{"speaker": "SPEAKER_00", "text": "윤재가 일정 변경을 승인했다고 명확하게 말했습니다."}],
                "gemma-test",
            )

        self.assert_attribution_rules(generate.call_args.args[1])
        self.assertEqual(result["overview"], generated["overview"])
        self.assertEqual(result["topics"], generated["topics"])
        self.assertEqual(result["decisions"], generated["decisions"])
        self.assertEqual(result["needs_check"], [])

    def test_partial_summary_uncertainties_survive_merge(self):
        uncertainty = "태도 평가가 어느 사람에 관한 것인지 확인 필요"
        other_uncertainty = "인용한 의견의 발언자 확인 필요"
        segments = [
            {"speaker": "SPEAKER_00", "text": "검토자 가의 발표 자료가 명확했다는 평가가 나왔습니다."},
            {"speaker": "SPEAKER_01", "text": "다른 부서의 누군가가 불친절하다는 의견이 있었습니다."},
        ]
        partials = [
            {"notes": [{"kind": "discussion", "topic": "발표 평가", "text": "발표 자료에 대한 평가",
                        "evidence_ids": ["s1"], "problems": [], "goals": [],
                        "opposing": [], "conditions": []}],
             "needs_check": [uncertainty, uncertainty]},
            {"notes": [{"kind": "discussion", "topic": "대상 미확인 의견", "text": "대상이 불명확한 의견",
                        "evidence_ids": ["s1"], "problems": [], "goals": [],
                        "opposing": [], "conditions": []}],
             "needs_check": [other_uncertainty]},
        ]
        for final in (
            {"title": "평가 회의", "overview": "발표 평가와 대상이 불명확한 의견을 분리해 정리함.",
             "groups": [{"topic": "서로 다른 평가", "ids": ["u1-n1", "u2-n1"]}], "needs_check": [other_uncertainty]},
            {"title": "평가 회의", "overview": "발표 평가와 별도 의견을 정리했지만 확인 사항은 누락됨.",
             "groups": [{"topic": "서로 다른 평가", "ids": ["u1-n1", "u2-n1"]}]},
        ):
            with self.subTest(final=final), patch("pipeline.summarize.MAX_DIRECT_SUMMARY_CHARS", 40), \
                    patch("pipeline.summarize._split_text_for_summary", return_value=[segment["text"] for segment in segments]), \
                    patch("pipeline.summarize.generate_ollama_text", side_effect=[
                        json.dumps(value, ensure_ascii=False) for value in [*partials, final]
                    ]) as generate:
                result = summarize_meeting(segments, "gemma-test")

            self.assertEqual(generate.call_count, 3, "Use the existing two partial calls and one merge only")
            for call in generate.call_args_list:
                self.assert_attribution_rules(call.args[1])
            merge_prompt = generate.call_args_list[-1].args[1]
            # Uncertainties are carried independently, so even a grouping plan
            # that omits them cannot discard them or attach them to a person.
            self.assertIn("u1-n1", merge_prompt)
            self.assertIn("u2-n1", merge_prompt)
            self.assertEqual(result["needs_check"].count(uncertainty), 1)
            self.assertEqual(result["needs_check"].count(other_uncertainty), 1)
            self.assertIn("대상이 불명확한 의견", " ".join(result["topics"]))
            self.assertNotIn("검토자 가", " ".join(result["topics"]))

        with patch("pipeline.summarize.generate_ollama_text", return_value='{"overview":"새 회의 요약"}'):
            next_meeting = summarize_meeting(
                [{"speaker": "SPEAKER_00", "text": "다른 회의에서 일정만 논의했습니다."}],
                "gemma-test",
            )
        self.assertEqual(next_meeting["needs_check"], [], "Partial uncertainties must not leak to another meeting")

    def test_local_model_receives_the_same_attribution_contract(self):
        generated = {
            "overview": "대상이 확인되지 않은 평가를 분리해 정리함.",
            "topics": ["대상 미확인 평가"],
            "needs_check": ["평가 대상 확인 필요"],
        }
        llama = Mock(return_value={"choices": [{"text": json.dumps(generated, ensure_ascii=False)}]})
        factory = Mock(return_value=llama)
        module = types.ModuleType("llama_cpp")
        module.Llama = factory
        with tempfile.TemporaryDirectory() as tmp, patch.dict(sys.modules, {"llama_cpp": module}):
            model_path = Path(tmp) / "summary.gguf"
            model_path.write_bytes(b"test fixture; no inference")
            result = summarize_meeting(
                [{"speaker": "SPEAKER_00", "text": "누군가에 대한 평가인데 그 대상은 확인되지 않았습니다."}],
                str(model_path),
            )

        factory.assert_called_once()
        llama.assert_called_once()
        self.assert_attribution_rules(llama.call_args.args[0])
        self.assertEqual(result["overview"], generated["overview"])
        self.assertEqual(result["needs_check"], generated["needs_check"])


class SummarizeFollowupTest(unittest.TestCase):
    def test_missing_local_model_uses_model_missing_recovery_contract(self):
        with tempfile.TemporaryDirectory() as tmp:
            for filename in ("missing-summary-model.gguf", "missing-summary-model.GGUF", "missing-summary-model"):
                missing_model = Path(tmp) / filename
                with self.subTest(filename=filename):
                    with self.assertRaises(GenerationFailure) as raised:
                        _generate_json_once(str(missing_model), "prompt")

                    self.assertEqual(raised.exception.code, "model_missing")
                    self.assertEqual(raised.exception.user_action, "open_settings")
                    self.assertNotIn(str(missing_model), raised.exception.user_message)

    def test_topic_generation_accepts_top_level_array(self):
        with patch(
            "pipeline.summarize._generate_json_once",
            return_value=[{"topic": "예산", "summary": "예산 논의"}],
        ):
            sections = generate_topic_sections(
                [{"speaker": "SPEAKER_00", "text": "예산을 논의했습니다."}],
                {"overview": "예산 논의"},
                "gemma-test",
            )

        self.assertEqual(sections, [{"topic": "예산", "summary": "예산 논의", "evidence": [], "actions": []}])

    def test_topic_generation_accepts_section_aliases(self):
        with patch(
            "pipeline.summarize._generate_json_once",
            return_value={"sections": [{"title": "일정", "content": "다음 일정을 확인했습니다."}]},
        ):
            sections = generate_topic_sections(
                [{"speaker": "SPEAKER_00", "text": "다음 일정을 확인했습니다."}],
                {"overview": "일정 논의"},
                "gemma-test",
            )

        self.assertEqual(
            sections,
            [{"topic": "일정", "summary": "다음 일정을 확인했습니다.", "evidence": [], "actions": []}],
        )

    def test_topic_generation_retries_when_model_returns_summary_keywords(self):
        with patch(
            "pipeline.summarize._generate_json_once",
            side_effect=[
                {"summary": "Broad summary", "keywords": ["LLM", "business"]},
                {"topic_sections": [{"topic": "LLM update", "summary": "Model updates were discussed."}]},
            ],
        ):
            sections = generate_topic_sections(
                [{"speaker": "SPEAKER_00", "text": "Model updates were discussed."}],
                {"overview": "Model updates"},
                "gemma-test",
            )

        self.assertEqual(
            sections,
            [{"topic": "LLM update", "summary": "Model updates were discussed.", "evidence": [], "actions": []}],
        )

    def test_topic_generation_falls_back_from_summary_keywords(self):
        with patch(
            "pipeline.summarize._generate_json_once",
            return_value={"summary": "Broad summary", "keywords": ["LLM", "business", "cost"]},
        ):
            sections = generate_topic_sections(
                [{"speaker": "SPEAKER_00", "text": "Model updates were discussed."}],
                {"overview": "Model updates"},
                "gemma-test",
            )

        self.assertEqual(
            sections,
            [{
                "topic": "LLM / business / cost",
                "summary": "Broad summary",
                "evidence": [],
                "actions": [],
            }],
        )

    def test_speaker_context_retries_when_model_returns_general_text(self):
        with patch(
            "pipeline.summarize._generate_json_once",
            side_effect=[
                {"text": "General meeting summary."},
                {
                    "speaker_context_summaries": [
                        {"speaker": "SPEAKER_00", "display_name": "Speaker 00", "summary": "Opened the discussion."}
                    ]
                },
            ],
        ):
            summaries = generate_speaker_context_summaries(
                [{"speaker": "SPEAKER_00", "text": "Opened the discussion."}],
                {"overview": "Meeting overview"},
                [{"topic": "Opening", "summary": "Opening discussion"}],
                "gemma-test",
            )

        self.assertEqual(summaries[0]["speaker"], "SPEAKER_00")
        self.assertEqual(summaries[0]["summary"], "Opened the discussion.")

    def test_speaker_context_falls_back_to_transcript_by_speaker(self):
        with patch("pipeline.summarize._generate_json_once", return_value={"text": "General meeting summary."}):
            summaries = generate_speaker_context_summaries(
                [
                    {"speaker": "SPEAKER_00", "speaker_name": "Speaker 00", "text": "Opened the discussion."},
                    {"speaker": "SPEAKER_01", "speaker_name": "Speaker 01", "text": "Shared a concern."},
                ],
                {"overview": "Meeting overview"},
                [{"topic": "Opening", "summary": "Opening discussion"}],
                "gemma-test",
            )

        self.assertEqual([item["speaker"] for item in summaries], ["SPEAKER_00", "SPEAKER_01"])
        self.assertIn("Opened the discussion.", summaries[0]["summary"])
        self.assertTrue(summaries[0]["needs_check"])

    def test_meeting_report_applies_custom_template_section_order(self):
        template = {
            "id": "custom-report",
            "name": "위원회 보고 양식",
            "purpose": "위원회 보고에 맞춰 쟁점과 조치를 분리한다.",
            "instructions": "간결한 보고 문체로 작성한다.",
            "sections": ["검토 배경", "결론 및 조치"],
        }
        captured_prompts: list[str] = []

        def fake_generate_json(_model, prompt):
            captured_prompts.append(prompt)
            return {
                "content": "보고서 전체 본문입니다.",
                "sections": [
                    {"title": "결론 및 조치", "content": "조치 본문"},
                    {"title": "검토 배경", "content": "배경 본문"},
                    {"title": "추가 제목", "content": "참고로 남을 본문"},
                ],
            }

        with patch("pipeline.summarize._generate_json_once", side_effect=fake_generate_json):
            report = generate_meeting_report(
                [{"speaker": "SPEAKER_00", "text": "위원회 보고 배경과 조치를 논의했습니다."}],
                {"overview": "위원회 보고 배경과 조치 논의"},
                [{"topic": "보고", "summary": "보고 배경과 후속 조치"}],
                [],
                template,
                "gemma-test",
                meeting_context={
                    "title": "보고 양식 검증 회의",
                    "meeting_purpose": "보고서 템플릿 적용 확인",
                    "report_template": template,
                },
            )

        self.assertEqual([section["title"] for section in report["sections"]], ["검토 배경", "결론 및 조치", "참고"])
        self.assertEqual(report["sections"][0]["content"], "배경 본문")
        self.assertEqual(report["sections"][1]["content"], "조치 본문")
        self.assertIn("추가 제목", report["sections"][2]["content"])
        self.assertIn("참고로 남을 본문", report["sections"][2]["content"])
        self.assertEqual(len(captured_prompts), 1)
        prompt = captured_prompts[0]
        self.assertIn("위원회 보고 양식", prompt)
        self.assertIn("위원회 보고에 맞춰 쟁점과 조치를 분리한다.", prompt)
        self.assertIn('"검토 배경", "결론 및 조치"', prompt)
        self.assertIn("Use these section titles as the final report section titles", prompt)

    def test_meeting_report_uses_first_template_section_for_plain_content_response(self):
        template = {"sections": ["검토 배경", "결론 및 조치"]}
        with patch(
            "pipeline.summarize._generate_json_once",
            return_value={"content": "섹션 없이 돌아온 보고서 본문입니다."},
        ):
            report = generate_meeting_report(
                [{"speaker": "SPEAKER_00", "text": "검토 배경을 논의했습니다."}],
                {"overview": "검토 배경 논의"},
                report_template=template,
                model_name_or_path="gemma-test",
            )

        self.assertEqual(
            report["sections"],
            [{"title": "검토 배경", "content": "섹션 없이 돌아온 보고서 본문입니다."}],
        )

    def test_meeting_report_does_not_relabel_exact_later_section_to_missing_first_section(self):
        template = {"sections": ["검토 배경", "결론 및 조치"]}
        with patch(
            "pipeline.summarize._generate_json_once",
            return_value={
                "content": "결론 및 조치만 반환된 보고서입니다.",
                "sections": [{"title": "결론 및 조치", "content": "조치 본문"}],
            },
        ):
            report = generate_meeting_report(
                [{"speaker": "SPEAKER_00", "text": "후속 조치를 결정했습니다."}],
                {"overview": "후속 조치 결정"},
                report_template=template,
                model_name_or_path="gemma-test",
            )

        self.assertEqual(report["sections"], [{"title": "결론 및 조치", "content": "조치 본문"}])

    def test_meeting_report_retries_when_sections_do_not_match_template(self):
        template = {"sections": ["검토 배경", "결론 및 조치"]}
        with patch(
            "pipeline.summarize._generate_json_once",
            side_effect=[
                {
                    "content": "처음 보고서입니다.",
                    "sections": [{"title": "무관한 섹션", "content": "재시도 대상 본문"}],
                },
                {
                    "content": "재시도 보고서입니다.",
                    "sections": [{"title": "검토 배경", "content": "재시도 배경 본문"}],
                },
            ],
        ) as generate_json:
            report = generate_meeting_report(
                [{"speaker": "SPEAKER_00", "text": "검토 배경을 논의했습니다."}],
                {"overview": "검토 배경 논의"},
                report_template=template,
                model_name_or_path="gemma-test",
            )

        self.assertEqual(generate_json.call_count, 2)
        self.assertEqual(report["sections"], [{"title": "검토 배경", "content": "재시도 배경 본문"}])

    def test_meeting_report_keeps_unmatched_retry_sections_as_reference(self):
        template = {"sections": ["검토 배경", "결론 및 조치"]}
        with patch(
            "pipeline.summarize._generate_json_once",
            side_effect=[
                {
                    "content": "처음 보고서입니다.",
                    "sections": [{"title": "무관한 섹션", "content": "처음 본문"}],
                },
                {
                    "content": "재시도 보고서입니다.",
                    "sections": [{"title": "여전히 무관한 섹션", "content": "보존할 본문"}],
                },
            ],
        ):
            report = generate_meeting_report(
                [{"speaker": "SPEAKER_00", "text": "검토 배경을 논의했습니다."}],
                {"overview": "검토 배경 논의"},
                report_template=template,
                model_name_or_path="gemma-test",
            )

        self.assertEqual(report["sections"], [{"title": "참고", "content": "여전히 무관한 섹션\n보존할 본문"}])


if __name__ == "__main__":
    unittest.main()
