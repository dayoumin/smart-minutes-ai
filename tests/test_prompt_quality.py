"""Prompt content checks are independent from frozen assembly equivalence."""

import json
import unittest

from tests import test_prompt_comparison as fixtures
from tests.compare_prompt_inputs import check_content_change, collect, compare
from tests.prompt_quality import TOPIC_RETRY, quality_assembly


def capture_pair(route, segments=fixtures.SEGMENTS, context=fixtures.CONTEXT):
    def run():
        return fixtures.capture(route, fixtures.MODELS[-1], True, segments, context)

    baseline = run()
    with quality_assembly(segments, context):
        candidate = run()
    return baseline, candidate


class PromptQualityTest(unittest.TestCase):
    def test_content_and_equivalence_are_separate(self):
        original = collect(fixtures.summarize)
        candidate = collect(fixtures.summarize, quality=True)
        compare(original, candidate, quality=True)
        with self.assertRaisesRegex(AssertionError, "request mismatch"):
            compare(original, candidate)
        compare(original, collect(fixtures.summarize))
        for name, (_, trace, _, _) in candidate.items():
            for index, (stage, raw, _) in enumerate(trace):
                kind = stage.split("-")[0]
                old = original[name][1][index][1]
                body = json.loads(raw)
                prompt = body["prompt"]
                with self.subTest(case=name, stage=stage, attempt=index):
                    if kind == "merge":
                        self.assertNotIn("needs_check", prompt)
                        self.assertIn("preserve their uncertainties", prompt)
                        self.assertIn("결과 미정", candidate[name][2]["needs_check"])
                    elif kind == "partial":
                        allowed = body["format"]["properties"]["notes"]["items"]["properties"]["evidence_ids"]["items"]["enum"]
                        example = prompt.split("반환 형식(모든 키 필수):\n")[1]
                        note = json.JSONDecoder().raw_decode(example)[0]["notes"][0]
                        for item in [note] + [note[key][0] for key in ("problems", "goals", "opposing", "conditions")]:
                            self.assertTrue(set(item["evidence_ids"]) <= set(allowed))
                        self.assertEqual(raw == old, len(allowed) >= 3)
                    elif kind == "topics" and index:
                        self.assertIn(TOPIC_RETRY, prompt)
                        self.assertNotIn("model details", prompt)
                    elif kind == "speakers":
                        self.assertNotIn("Participant-focused excerpts:", prompt)
                        self.assertIn(fixtures.summary_prompts.SPEAKER_NAME_RULES, prompt)
                        self.assertIn("김하늘", prompt)
                    elif kind == "report":
                        self.assertEqual(prompt.count("논의 안건"), 1)
                        self.assertIn(json.dumps(fixtures.TEMPLATE["sections"], ensure_ascii=False), prompt)
                    else:
                        self.assertEqual(raw, old)

    def test_preserve_repeated_speech_and_turn_order(self):
        segments = [{"speaker": name, "text": "동의합니다."} for name in ("가", "나", "가")]
        _, (_, rows) = capture_pair("speakers", segments)
        for _, body in rows:
            self.assertEqual(body["prompt"].count("동의합니다."), 3)
            self.assertIn("가: 동의합니다.\n나: 동의합니다.\n가: 동의합니다.", body["prompt"])

    def test_keep_focused_evidence_when_transcript_is_sampled(self):
        segments = fixtures.SEGMENTS * 100 + [{"speaker": "참석자02", "text": "추가 점검이 필요합니다."}]
        (_, before), (_, after) = capture_pair("speakers", segments)
        self.assertEqual(before, after)
        for _, body in after:
            self.assertIn("Participant-focused excerpts:", body["prompt"])
            self.assertIn("참석자02\n- 추가 점검이 필요합니다.", body["prompt"])

    def test_preserve_report_metadata_and_literal_instructions(self):
        template = {**fixtures.TEMPLATE, "purpose": "비용 검토", "tone": "formal", "detailLevel": "brief"}
        context = {**fixtures.CONTEXT, "report_template": template, "meeting_purpose": "- 선호 섹션: 그대로"}
        _, (_, rows) = capture_pair("report", context=context)
        for _, body in rows:
            prompt = body["prompt"]
            self.assertIn("- 선호 섹션: 그대로", prompt)
            self.assertIn('["논의 안건", "조치 사항"]', prompt)
            self.assertEqual(json.JSONDecoder().raw_decode(prompt.split("Report template:\n")[1])[0],
                             {k: v for k, v in template.items() if k != "sections"})

    def test_merge_does_not_rewrite_user_data(self):
        literal = fixtures.summary_prompts.ATTRIBUTION_RULES
        with quality_assembly([], {}):
            prompt = fixtures.summary_prompts.merge("needs_check", literal + literal, "")
        self.assertEqual(prompt.count(literal), 1)
        self.assertTrue(prompt.endswith("Notes:\nneeds_check\n"))

    def test_template_only_keeps_default_order_and_no_empty_context(self):
        context = {"report_template": {"name": "검토", "sections": []}}
        (_, before), (_, after) = capture_pair("report", context=context)
        for (_, old), (_, new) in zip(before, after, strict=True):
            check_content_change("report", old, new, "defaults", {"context": context})
            self.assertIn('["회의 개요", "주요 내용", "결정사항", "후속 조치"]', new["prompt"])
            self.assertNotIn("Meeting context for orientation only:", new["prompt"])

    def test_two_span_example_does_not_invent_a_third_reference(self):
        data = json.dumps({"spans": [{"id": "s1"}, {"id": "s2"}]})
        with quality_assembly([], {}):
            text = fixtures.summary_prompts.extract(data, "u1", "", max_notes=5, max_chars=200)
        self.assertIn('"evidence_ids":["s2"]', text)
        self.assertNotIn('"s3"', text)

    def test_report_uses_original_excerpt_budget(self):
        segments = [{"speaker": "P1", "text": str(i) + "가" * 3 + fixtures.SOURCE} for i in range(100)]
        (_, before), (_, after) = capture_pair("report", segments)
        for (_, old), (_, new) in zip(before, after, strict=True):
            self.assertNotIn(fixtures.summarize._segments_to_transcript(segments), old["prompt"])
            check_content_change("report", old, new, "long report", {"context": fixtures.CONTEXT})
            self.assertEqual(old["prompt"].split("Organized summary:\n")[1],
                             new["prompt"].split("Organized summary:\n")[1])

    def test_reject_missing_context_notes_and_source_or_changed_options(self):
        (_, before), (_, after) = capture_pair("speakers")
        for (_, old), (_, new) in zip(before, after, strict=True):
            source = {"segments": fixtures.SEGMENTS}
            for part in ("시범 사업 검토", "Basic summary:", "Topic sections:\n[]", fixtures.SOURCE):
                with self.subTest(part=part):
                    self.assertIn(part, new["prompt"])
                    damaged = {**new, "prompt": new["prompt"].replace(part, "")}
                    with self.assertRaisesRegex(AssertionError, "Unexpected request change"):
                        check_content_change("speakers", old, damaged, "negative control", source)
            with self.assertRaisesRegex(AssertionError, "Unexpected request change"):
                check_content_change("speakers", old, {**new, "model": "changed"}, "options", source)
