"""Offline alternatives for inspecting prompt content. Never installed by the app."""

import json
from contextlib import contextmanager
from unittest.mock import patch

from tests.test_prompt_comparison import summarize, summary_prompts as prompts


TOPIC_RETRY = "Use one specific title for a single subject. Split only when the discussion covers distinct subjects."
CHANGES = {
    "merge": "장문 병합 · 출력할 수 없는 needs_check 지시 제외",
    "partial": "근거 추출 · 예시 ID를 현재 구간의 허용 목록으로 제한",
    "speakers": "참석자 · 전체 대화록이 들어갈 때만 화자별 중복 발췌 제외",
    "report": "보고서 · 양식 정보와 필수 섹션 순서를 한 번씩 전달",
    "topics": "주제 재시도 · 단일 안건 허용, 무관한 분할 기준 제외",
}


@contextmanager
def quality_assembly(segments, context):
    """Swap only assembly inputs in a single-threaded synthetic run, before serialization."""
    extract, merge = prompts.extract, prompts.merge
    report, speakers = prompts.report, prompts.speakers
    transcript = summarize._segments_to_transcript(segments)

    def grounded_example(source_json, unit_id, context, **limits):
        ids = [span["id"] for span in json.loads(source_json)["spans"]]
        if not ids:
            raise ValueError("No source ID for the example")
        example = (ids[0], ids[min(1, len(ids) - 1)], ids[min(2, len(ids) - 1)])
        return extract(source_json, unit_id, context, example_ids=example, **limits)

    def group_notes(body, context, final_context):
        # Change the fixed rules only. A literal 'needs_check' in data is legitimate.
        rules = prompts.ATTRIBUTION_RULES
        if not context.startswith(rules):
            raise ValueError("Missing merge rule boundary")
        selected = rules.replace(", and explain the unresolved subject in needs_check", "")
        selected = selected.replace("their needs_check uncertainties", "their uncertainties")
        if "needs_check" in selected:
            raise ValueError("Unexpected merge instruction")
        return merge(body, selected + context[len(rules):], final_context)

    def participant_notes(**parts):
        if parts["excerpts"] == transcript:
            parts["speaker_focused_text"] = None
        return speakers(**parts)

    def ordered_report(**parts):
        # order_json already carries the normalized section titles, including defaults.
        template = json.loads(parts["template_json"])
        template.pop("sections", None)
        # Keep the original context for budgeting. Only omit duplicate metadata
        # after the baseline notes and excerpts have been selected.
        parts["context_block"] = summarize._meeting_context_block(context, transcript=transcript)
        parts["template_json"] = json.dumps(template, ensure_ascii=False)
        return report(**parts)

    with patch.multiple(prompts, extract=grounded_example, merge=group_notes, speakers=participant_notes,
                        report=ordered_report, TOPIC_RETRY_SCOPE=TOPIC_RETRY):
        yield


def expected_content(kind, original, source):
    """Independent whitelist for the synthetic corpus. Never sent to a model."""
    text = original["prompt"]

    def edit(old, new):
        nonlocal text
        if not old or text.count(old) != 1:
            raise AssertionError(f"Ambiguous {kind} reference edit")
        text = text.replace(old, new, 1)

    if kind == "merge":
        edit("without assigning a name, and explain the unresolved subject in needs_check.",
             "without assigning a name.")
        edit("preserve their needs_check uncertainties", "preserve their uncertainties")
    elif kind == "partial":
        ids = original["format"]["properties"]["notes"]["items"]["properties"]["evidence_ids"]["items"]["enum"]
        if len(ids) < 3:
            start = text.index("반환 형식(모든 키 필수):\n") + len("반환 형식(모든 키 필수):\n")
            _, end = json.JSONDecoder().raw_decode(text, start)
            example = text[start:end]
            valid = example
            for ref in ("s2", "s3"):
                if ref not in ids:
                    valid = valid.replace(f'["{ref}"]', f'["{ids[-1]}"]')
            edit(example, valid)
    elif kind == "topics" and text.startswith("Return only valid JSON"):
        edit(prompts.TOPIC_RETRY_SCOPE, TOPIC_RETRY)
    elif kind == "speakers":
        segments = source["segments"]
        transcript = summarize._segments_to_transcript(segments)
        if text.endswith("Transcript context:\n" + transcript + "\n"):
            focus = summarize._speaker_focused_transcript(segments, max_total_chars=1200)
            edit(f"Participant-focused excerpts:\n{focus}\n\n", "")
            if text.startswith(prompts.MINUTES_ROLE):
                edit("Use the participant-focused excerpts and transcript context", "Use the transcript context")
    elif kind == "report":
        template = source["context"]["report_template"]
        fields = summarize._context_lines_from_report_template(template)
        if fields:
            block = "\n".join(fields) + "\n"
            # With no other context the orientation header/footer also disappear.
            only_template = summarize._meeting_context_block(
                {"report_template": template}, include_report_template=True)
            edit(only_template if only_template in text else block, "")
        metadata = {key: value for key, value in template.items() if key != "sections"}
        edit("Report template:\n" + json.dumps(template, ensure_ascii=False),
             "Report template:\n" + json.dumps(metadata, ensure_ascii=False))
    return text
