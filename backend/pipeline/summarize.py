import json
import copy
import logging
import os
import re
from collections.abc import Callable
from config_normalization import is_local_summary_model_path
from generation_gateway import (StructuredOutputLimit, classify_generation_exception, failure_for_code,
                                generate_ollama_text, generation_response_schema)
from pipeline import summary_prompts as prompts
from pipeline.summary_evidence import InvalidNotes, summarize_with_evidence
from pipeline.meeting_facts import MeetingFacts
from pipeline.summary_context import select_excerpts, source_budget
from pipeline.summary_decisions import DecisionHistory, closing_decision_check
from pipeline.summary_schedule import ScheduleEvidence
from pipeline.summary_title import resolve_title
from pipeline.summary_status import align_topic_status, align_work_status


EMPTY_SUMMARY = {
    "title": "회의록",
    "overview": "",
    "topics": [],
    "topic_sections": [],
    "participant_summaries": [],
    "decisions": [],
    "actions": [],
    "needs_check": [],
}

MAX_DIRECT_SUMMARY_CHARS = 8000
SUMMARY_CHUNK_CHARS = 6000
# Hard ceilings. The direct path also accounts for language and prompt size.
SUMMARY_MERGE_CHARS = SUMMARY_CHUNK_CHARS
SUMMARY_MAX_REDUCTION_ROUNDS = 8
SUMMARY_MAX_GENERATION_CALLS = 128  # Includes the one allowed empty-shape retry.
GENERIC_SINGLE_TOPIC_TITLES = {"핵심 주제", "주요 주제", "전체 요약", "회의 요약", "전체 대화"}
MAX_CONTEXT_GLOSSARY_ENTRIES = 80
# Optional writer inputs: the frontend sends key terms as this reserved glossary so existing
# result JSON, record sync and regeneration paths carry them without a new field.
MEETING_KEY_TERMS_GLOSSARY_ID = "meeting-key-terms"
MAX_CONTEXT_KEY_TERMS = 30
MAX_CONTEXT_KEY_TERM_CHARS = 40
MAX_CONTEXT_PARTICIPANTS_CHARS = 300
# Typed participant names are reference only. A name the transcript never says cannot be a
# verified speaker name or action owner, so it goes back to the speaker label or this owner.
UNCONFIRMED_ACTION_OWNER = "담당자 미정"
UNKNOWN_SPEAKER_LABEL = "참석자"
UNKNOWN_SPEAKER_NOTE = "참석자 이름을 대화록에서 확인하지 못해 자동 라벨로 바꿨습니다. 누구의 발언인지 대화록에서 확인해 주세요."
PARTICIPANT_INPUT_SPLIT_RE = re.compile(r"[,\n;，、]")
ACTION_OWNER_RE = re.compile(r"^\s*([^:：\n]{1,40}?)\s*[:：]\s*(\S.*)$", re.DOTALL)
# "김수산·이자원" lists owners; " · " joins a long summary's qualifiers ("… · 조건: …") and is not split.
ACTION_OWNER_SPLIT_RE = re.compile(r"\s*[,/、]\s*|(?<=\S)·(?=\S)|\s+및\s+")
MAX_ACTION_OWNER_WORDS = 2  # A name with a title ("김수산 팀장"); anything longer is the task itself.


def _summary_diagnostic(callback, event: str, **data) -> None:
    # Explicit opt-in only. Never send source text or model responses to app logs.
    if callback is not None:
        callback(copy.deepcopy({"event": event, **data}))


def _reject_generic_single_topic(sections: list[dict]) -> list[dict]:
    if len(sections) != 1:
        return sections
    topic = str(sections[0].get("topic") or "").strip()
    return [] if topic in GENERIC_SINGLE_TOPIC_TITLES else sections


def _parse_llm_json(result_text: str) -> dict | list:
    text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", result_text).strip()
    if text.startswith("```json"):
        text = text[7:].strip()
    elif text.startswith("```"):
        text = text[3:].strip()
    if text.endswith("```"):
        text = text[:-3].strip()

    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass

    decoder = json.JSONDecoder()
    for index, char in enumerate(text):
        if char not in "{[":
            continue
        try:
            parsed, _end = decoder.raw_decode(text[index:])
            if isinstance(parsed, (dict, list)):
                return parsed
        except json.JSONDecodeError:
            continue
    raise json.JSONDecodeError("No JSON object or array found in LLM response", text, 0)


def _normalize_summary(data: dict) -> dict:
    summary = dict(EMPTY_SUMMARY)
    if isinstance(data, dict):
        summary.update({key: data.get(key, summary[key]) for key in summary})
    for key in ("topics", "decisions", "actions", "needs_check"):
        if not isinstance(summary[key], list):
            summary[key] = [str(summary[key])] if summary[key] else []
    if not isinstance(summary["topic_sections"], list):
        summary["topic_sections"] = []
    summary["topic_sections"] = [
        {
            "topic": str(item.get("topic", "")).strip(),
            "summary": str(item.get("summary", "")).strip(),
            "evidence": item.get("evidence", []) if isinstance(item.get("evidence", []), list) else [],
            "actions": item.get("actions", []) if isinstance(item.get("actions", []), list) else [],
        }
        for item in summary["topic_sections"]
        if isinstance(item, dict) and str(item.get("topic", "")).strip()
    ]
    if not isinstance(summary["participant_summaries"], list):
        summary["participant_summaries"] = []
    summary["participant_summaries"] = [
        {
            "participant": str(item.get("participant", "")).strip(),
            "summary": str(item.get("summary", "")).strip(),
            "key_points": item.get("key_points", []) if isinstance(item.get("key_points", []), list) else [],
            "actions": item.get("actions", []) if isinstance(item.get("actions", []), list) else [],
        }
        for item in summary["participant_summaries"]
        if isinstance(item, dict) and str(item.get("participant", "")).strip()
    ]
    return summary


def _context_lines_from_report_template(template: dict) -> list[str]:
    if not isinstance(template, dict):
        return []
    lines = []
    name = str(template.get("name") or "").strip()
    purpose = str(template.get("purpose") or "").strip()
    sections = template.get("sections") if isinstance(template.get("sections"), list) else []
    tone = str(template.get("tone") or "").strip()
    detail_level = str(template.get("detailLevel") or template.get("detail_level") or "").strip()
    if name:
        lines.append(f"- 보고서 양식: {name}")
    if purpose:
        lines.append(f"- 양식 목적: {purpose}")
    if sections:
        section_text = ", ".join(str(section).strip() for section in sections if str(section).strip())
        if section_text:
            lines.append(f"- 선호 섹션: {section_text}")
    if tone:
        lines.append(f"- 문체 기준: {tone}")
    if detail_level:
        lines.append(f"- 상세도: {detail_level}")
    return lines


def _context_lines_from_context_template(template: dict) -> list[str]:
    if not isinstance(template, dict):
        return []
    lines = []
    name = str(template.get("name") or "").strip()
    purpose = str(template.get("purpose") or "").strip()
    prompt = str(template.get("prompt") or "").strip()
    focus = template.get("focus") if isinstance(template.get("focus"), list) else []
    if name and str(template.get("id") or "").strip() != "general":
        lines.append(f"- 정리 맥락 제목: {name}")
    if prompt:
        lines.append(f"- 정리 맥락 지시: {prompt}")
    elif purpose and str(template.get("id") or "").strip() != "general":
        lines.append(f"- 정리 맥락 설명: {purpose}")
    focus_text = ", ".join(str(item).strip() for item in focus if str(item).strip())
    if focus_text and str(template.get("id") or "").strip() != "general":
        lines.append(f"- 정리 초점: {focus_text}")
    return lines


def _context_lines_from_glossaries(glossaries: list, transcript: str = "") -> list[str]:
    if not isinstance(glossaries, list):
        return []
    lines = []
    for glossary in glossaries:
        if not isinstance(glossary, dict):
            continue
        glossary_name = str(glossary.get("name") or glossary.get("category") or "").strip()
        for entry in glossary.get("entries", []) or []:
            if not isinstance(entry, dict) or entry.get("active") is False:
                continue
            canonical = str(entry.get("canonical") or "").strip()
            if not canonical:
                continue
            variants = entry.get("variants") if isinstance(entry.get("variants"), list) else []
            variant_text = ", ".join(str(variant).strip() for variant in variants if str(variant).strip())
            description = str(entry.get("description") or "").strip()
            prefix = f"{glossary_name}: " if glossary_name else ""
            line = f"- {prefix}{canonical}"
            if variant_text:
                line += f" (오인식/변형 후보: {variant_text})"
            if description:
                line += f" - {description}"
            relevant = any(term and term in transcript for term in (canonical, *map(str, variants)))
            lines.append((relevant, line))
    lines.sort(key=lambda item: not item[0])
    chosen = []
    remaining = 1200
    for _, line in lines[:MAX_CONTEXT_GLOSSARY_ENTRIES]:
        size = len(line.encode("utf-8")) + 1
        if size <= remaining:
            chosen.append(line)
            remaining -= size
    return chosen


def _meeting_key_terms(glossaries: list) -> list[str]:
    """Terms the user typed on the writer, carried as the reserved per-meeting glossary."""
    if not isinstance(glossaries, list):
        return []
    terms: list[str] = []
    for glossary in glossaries:
        if not isinstance(glossary, dict) or glossary.get("id") != MEETING_KEY_TERMS_GLOSSARY_ID:
            continue
        for entry in glossary.get("entries", []) or []:
            if not isinstance(entry, dict) or entry.get("active") is False:
                continue
            term = " ".join(str(entry.get("canonical") or "").split())[:MAX_CONTEXT_KEY_TERM_CHARS]
            if term and term not in terms:
                terms.append(term)
            if len(terms) >= MAX_CONTEXT_KEY_TERMS:
                return terms
    return terms


def _meeting_context_block(meeting_context: dict | None, *, include_report_template: bool = False, transcript: str = "") -> str:
    context_lines = []
    if meeting_context:
        title = str(meeting_context.get("title") or "").strip()
        date = str(meeting_context.get("date") or "").strip()
        purpose = str(meeting_context.get("meeting_purpose") or meeting_context.get("purpose") or "").strip()
        if title:
            context_lines.append(f"- 회의 제목: {title}")
        if date:
            context_lines.append(f"- 회의 일시: {date}")
        if purpose:
            context_lines.append(f"- 회의 목적: {purpose}")
        participant_names = [" ".join(line.split()) for line in str(meeting_context.get("participants") or "").splitlines()]
        participants = ", ".join(name for name in participant_names if name)[:MAX_CONTEXT_PARTICIPANTS_CHARS]
        if participants:
            context_lines.append(f"- 참석자(사용자 입력): {participants}")
            context_lines.append("- 참석자 이름은 표기 참고용이며, 대화록의 발언자를 짐작해 이 이름을 붙이지 않습니다.")
            context_lines.append(f"- 할 일 담당자도 이 목록에서 고르지 않습니다. 대화록에 나온 이름이나 화자 라벨만 쓰고, 확인되지 않으면 `{UNCONFIRMED_ACTION_OWNER}`으로 씁니다.")
        glossaries = meeting_context.get("term_glossaries") or []
        key_terms = _meeting_key_terms(glossaries)
        if key_terms:
            context_lines.append(f"- 주요 용어(사용자 입력, 표기 참고용): {', '.join(key_terms)}")
        context_lines.extend(_context_lines_from_context_template(meeting_context.get("context_template") or {}))
        if include_report_template:
            context_lines.extend(_context_lines_from_report_template(meeting_context.get("report_template") or {}))
        glossary_lines = _context_lines_from_glossaries([
            glossary for glossary in glossaries
            if not (isinstance(glossary, dict) and glossary.get("id") == MEETING_KEY_TERMS_GLOSSARY_ID)
        ] if isinstance(glossaries, list) else [], transcript)
        if glossary_lines:
            context_lines.append("- 선택 분야별 용어: 아래 용어는 회의 목적/정리 맥락과 함께 표기와 의미 참고용으로 사용하며, 실제 논의 여부는 대화록으로 판단합니다.")
            context_lines.extend(glossary_lines)
    if not context_lines:
        return ""
    return (
        "Meeting context for orientation only:\n"
        + "\n".join(context_lines)
        + "\nUse this context to choose what to emphasize, but if it conflicts with the transcript, trust the transcript. "
        "Do not state context-only information as a confirmed discussion result.\n\n"
    )


def _build_prompt(
    transcript_text: str,
    partial: bool = False,
    meeting_context: dict | None = None,
    *,
    merging_partials: bool = False,
    compact: bool = False,
    schedule_prompt: str = "",
    has_requests: bool = False,
) -> str:
    return prompts.direct(
        transcript_text, _meeting_context_block(meeting_context, transcript=transcript_text),
        partial=partial, merging_partials=merging_partials, compact=compact,
        schedule_prompt=schedule_prompt, has_requests=has_requests,
    )


def _summary_has_content(summary: dict) -> bool:
    def has_text(value) -> bool:
        return isinstance(value, str) and bool(value.strip())

    if has_text(summary.get("overview")):
        return True
    for key in ("topics", "decisions", "actions"):
        values = summary.get(key)
        if isinstance(values, list) and any(has_text(value) for value in values):
            return True
    for key in ("topic_sections", "participant_summaries"):
        values = summary.get(key)
        if isinstance(values, list) and any(
            isinstance(value, dict) and has_text(value.get("summary")) for value in values
        ):
            return True
    return False


def _summary_schedule_conflict(summary: dict, schedule: ScheduleEvidence) -> bool:
    return schedule.contradicts(
        summary.get("title", ""), summary.get("overview", ""),
        *summary.get("topics", []), *summary.get("decisions", []),
        *summary.get("actions", []), *summary.get("needs_check", []),
    )


def _empty_summary_response(parsed: object) -> bool:
    """Only classify well-typed, empty summary fields as missing content."""
    if not isinstance(parsed, dict) or not parsed.keys() <= EMPTY_SUMMARY.keys():
        return False
    for key, value in parsed.items():
        if key in {"title", "overview"}:
            if not isinstance(value, str) or (key == "overview" and value.strip()):
                return False
        elif not isinstance(value, list) or any(not isinstance(item, str) for item in value):
            return False
        elif key != "needs_check" and any(item.strip() for item in value):
            return False
    return True


def _generate_summary_once(
    model_name: str,
    prompt: str,
    *,
    retry_prompt: str,
    stage: str,
    generate_text,
    schedule: ScheduleEvidence,
    diagnostic_callback=None,
) -> dict:
    attempt_uncertainties: list[str] = []
    failure_code = "invalid_model_response"
    for attempt, current_prompt in enumerate((prompt, retry_prompt), start=1):
        logging.info(
            "Summary request stage=%s attempt=%s input_chars=%s",
            stage, attempt, len(current_prompt),
        )
        _summary_diagnostic(diagnostic_callback, "request", stage=stage, attempt=attempt, prompt=current_prompt)
        response_text = generate_text(model_name, current_prompt)
        # Emit before parsing, including malformed JSON that cannot be adopted.
        _summary_diagnostic(diagnostic_callback, "raw_response", stage=stage, attempt=attempt, response=response_text)
        parsed = _parse_llm_json(response_text)
        normalized = {}
        if isinstance(parsed, dict):
            # A malformed sibling field must not leak a non-string overview or
            # non-text list entries into the saved MeetingRecord contract.
            cleaned = dict(parsed)
            for key in ("title", "overview"):
                value = cleaned.get(key)
                if isinstance(value, list) and value and all(isinstance(item, str) for item in value):
                    cleaned[key] = " ".join(item.strip() for item in value if item.strip())
                if not isinstance(cleaned.get(key), str):
                    cleaned.pop(key, None)
            for key in ("topics", "decisions", "actions", "needs_check"):
                values = cleaned.get(key)
                cleaned[key] = (
                    [value for value in values if isinstance(value, str) and value.strip()]
                    if isinstance(values, list) else []
                )
            normalized = _normalize_summary(cleaned)
        valid = isinstance(parsed, dict) and _summary_has_content(normalized)
        if valid and not normalized["overview"].strip():
            # Keep a readable overview even if the model returned only lists.
            for field in ("topics", "decisions", "actions"):
                if normalized[field]:
                    normalized["overview"] = " · ".join(normalized[field][:4])
                    break
            valid = bool(normalized["overview"].strip())
        if _summary_schedule_conflict(normalized, schedule):
            failure_code = "summary_content_conflict"
            _summary_diagnostic(diagnostic_callback, "rejected", stage=stage, attempt=attempt, reason="schedule_conflict")
            continue
        if valid and schedule.omits_confirmation(*normalized["decisions"]):
            failure_code = "summary_content_conflict"
            _summary_diagnostic(diagnostic_callback, "rejected", stage=stage, attempt=attempt, reason="confirmed_schedule_missing")
            continue
        for value in normalized.get("needs_check", []):
            if value.strip() not in attempt_uncertainties:
                attempt_uncertainties.append(value.strip())
        logging.info(
            "Summary response stage=%s attempt=%s response_chars=%s root_type=%s has_content=%s",
            stage, attempt, len(response_text), type(parsed).__name__, valid,
        )
        if valid:
            for concern in attempt_uncertainties:
                if concern not in normalized["needs_check"]:
                    normalized["needs_check"].append(concern)
            _summary_diagnostic(diagnostic_callback, "accepted", stage=stage, attempt=attempt, summary=normalized)
            return normalized
        failure_code = "summary_content_empty" if _empty_summary_response(parsed) else "invalid_model_response"
    raise failure_for_code(failure_code)


def _generate_json_once(model_name_or_path: str, prompt: str) -> dict | list:
    if not os.path.exists(model_name_or_path) and not is_local_summary_model_path(model_name_or_path):
        return _parse_llm_json(generate_ollama_text(model_name_or_path, prompt))

    if not os.path.exists(model_name_or_path):
        raise failure_for_code("model_missing")

    from llama_cpp import Llama

    llm = Llama(model_path=model_name_or_path, n_ctx=8192, n_gpu_layers=-1, verbose=False)
    response = llm(prompt, max_tokens=2048, stop=["```"], echo=False)
    return _parse_llm_json(response["choices"][0]["text"].strip())


def _segments_to_transcript(transcript_segments: list[dict]) -> str:
    lines = []
    for segment in transcript_segments:
        speaker = segment.get("speaker_name") or segment.get("speaker") or "UNKNOWN"
        text = str(segment.get("text", "")).strip()
        if text:
            lines.append(f"{speaker}: {text}")
    return "\n".join(lines)


def _participant_input_names(value) -> list[str]:
    names: list[str] = []
    for part in PARTICIPANT_INPUT_SPLIT_RE.split(str(value or "")):
        name = " ".join(part.split())
        if name and name not in names:
            names.append(name)
    return names


def _name_key(value) -> str:
    return "".join(str(value or "").split()).casefold()


def _typed_only_name_check(meeting_context: dict | None, transcript_segments: list[dict]):
    """Return a lookup of the typed participant names a value stands for that the transcript never says.

    None when no participants were typed, so callers leave model output untouched.
    """
    typed = [(name, _name_key(name)) for name in _participant_input_names((meeting_context or {}).get("participants"))]
    if not typed:
        return None
    # Speaker ids can hide behind speaker_name in the transcript text; a user label stays visible there.
    sources = [_segments_to_transcript(transcript_segments)]
    sources += [str(segment.get("speaker") or "") for segment in transcript_segments if isinstance(segment, dict)]
    # Whitespace is kept so 이자원 does not match "이 자원조사".
    transcript = " ".join(" ".join(sources).split()).casefold()

    def stated(text) -> bool:
        phrase = " ".join(str(text or "").split()).casefold()
        return bool(phrase) and phrase in transcript

    def typed_only_names(value) -> list[str]:
        key = _name_key(value)
        if not key or stated(value):
            return []
        return [
            name for name, name_key in typed
            if (key == name_key or (min(len(key), len(name_key)) >= 2 and (name_key in key or key in name_key)))
            and not stated(name)
        ]

    return typed_only_names


def _without_typed_action_owners(actions, typed_only_names):
    if not isinstance(actions, list):
        return actions
    cleaned = []
    for action in actions:
        match = ACTION_OWNER_RE.match(action) if isinstance(action, str) else None
        if not match:
            cleaned.append(action)
            continue
        owners = [owner for owner in ACTION_OWNER_SPLIT_RE.split(match.group(1).strip()) if owner]
        kept = [owner for owner in owners if not typed_only_names(owner)]
        if len(kept) == len(owners) or any(len(owner.split()) > MAX_ACTION_OWNER_WORDS for owner in owners):
            cleaned.append(action)
            continue
        cleaned.append(f"{', '.join(kept) or UNCONFIRMED_ACTION_OWNER}: {match.group(2).strip()}")
    return cleaned


def _replace_name_text(value, name: str, label: str):
    if isinstance(value, str):
        return value.replace(name, label)
    if isinstance(value, list):
        return [_replace_name_text(item, name, label) for item in value]
    return value


def _guard_typed_participant_names(summaries: list[dict], transcript_segments: list[dict], meeting_context: dict | None) -> list[dict]:
    """Put speaker labels back where the model used a typed participant name the transcript never says."""
    typed_only_names = _typed_only_name_check(meeting_context, transcript_segments)
    if typed_only_names is None:
        return summaries
    labels: list[str] = []
    label_for: dict[str, str] = {}
    for segment in transcript_segments:
        if not isinstance(segment, dict):
            continue
        speaker_id = str(segment.get("speaker") or "").strip()
        label = str(segment.get("speaker_name") or speaker_id).strip()
        if not label:
            continue
        if label not in labels:
            labels.append(label)
        label_for.setdefault(label, label)
        if speaker_id:
            label_for.setdefault(speaker_id, label)
    claimed = {label_for[item["speaker"]] for item in summaries if item["speaker"] in label_for}

    # A reverted name, and the typed name inside it ("김수산" in "김수산 팀장"), stands for that label
    # in every item's text. A name two items claim for different labels is left alone.
    replacements: dict[str, str] = {}
    conflicting: set[str] = set()

    def replace_later(names: list[str], label: str) -> None:
        for name in names:
            name = name.strip()
            if len(name) < 2 or name in conflicting:
                continue
            if replacements.setdefault(name, label) != label:
                conflicting.add(name)
                del replacements[name]

    guarded = []
    for index, item in enumerate(summaries):
        item = dict(item)
        speaker_names = typed_only_names(item["speaker"]) if item["speaker"] not in label_for else []
        if speaker_names:
            # The model renamed the speaker itself. Excerpts are listed in transcript order, so the
            # same position (or the only label left) is the best remaining guess, flagged as a guess.
            recovered = label_for.get(item["display_name"])
            if recovered is None or recovered in claimed:
                free = [label for label in labels if label not in claimed]
                position_label = labels[index] if index < len(labels) else ""
                recovered = position_label if position_label in free else free[0] if len(free) == 1 else UNKNOWN_SPEAKER_LABEL
                item["needs_check"] = [*item["needs_check"], UNKNOWN_SPEAKER_NOTE]
            claimed.add(recovered)
            replace_later([item["speaker"], *speaker_names], recovered)
            item["speaker"] = recovered
        label = label_for.get(item["speaker"], item["speaker"])
        display_names = typed_only_names(item["display_name"])
        if display_names:
            replace_later([item["display_name"], *display_names], label)
            item["display_name"] = label
        elif speaker_names and item["display_name"] in label_for:
            # Another speaker's label would show this card under that speaker's name.
            item["display_name"] = label
        guarded.append(item)

    ordered = sorted(replacements.items(), key=lambda pair: len(pair[0]), reverse=True)
    for item in guarded:
        # needs_check keeps the name: "참석자01이 김수산인지 확인" is the doubt it records.
        for key in ("role_in_meeting", "summary", "key_points", "actions"):
            for name, label in ordered:
                item[key] = _replace_name_text(item[key], name, label)
        item["actions"] = _without_typed_action_owners(item["actions"], typed_only_names)
    return guarded


def _speaker_focused_transcript(
    transcript_segments: list[dict],
    max_chars_per_speaker: int = 3500,
    max_total_chars: int = 12000,
) -> str:
    grouped: dict[str, list[str]] = {}
    for segment in transcript_segments:
        speaker = str(segment.get("speaker_name") or segment.get("speaker") or "UNKNOWN").strip() or "UNKNOWN"
        text = str(segment.get("text", "")).strip()
        if not text:
            continue
        grouped.setdefault(speaker, []).append(text)

    blocks = []
    per_speaker_budget = min(max_chars_per_speaker, max_total_chars // max(1, len(grouped)))
    for speaker, utterances in grouped.items():
        speaker_text = "\n".join(f"- {text}" for text in utterances)
        space = per_speaker_budget - len(speaker) - 2
        if space > 0:
            blocks.append(f"{speaker}\n{select_excerpts(speaker_text, space)}")
    return "\n\n".join(blocks)


def _normalize_topic_sections(items) -> list[dict]:
    if not isinstance(items, list):
        return []
    sections = []
    for item in items:
        if not isinstance(item, dict):
            continue
        topic = str(item.get("topic") or item.get("title") or item.get("name") or "").strip()
        if not topic:
            continue
        evidence = item.get("evidence", [])
        if isinstance(evidence, str):
            evidence = [evidence]
        actions = item.get("actions", [])
        if isinstance(actions, str):
            actions = [actions]
        sections.append({
            "topic": topic,
            "summary": str(item.get("summary") or item.get("content") or item.get("description") or "").strip(),
            "evidence": evidence if isinstance(evidence, list) else [],
            "actions": actions if isinstance(actions, list) else [],
        })
    return sections


def _topic_sections_from_response(data) -> list[dict]:
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        items = data.get("topic_sections") or data.get("topicSections") or data.get("sections") or data.get("topics")
    else:
        items = []
    return _normalize_topic_sections(items)


def _fallback_topic_sections_from_response(data) -> list[dict]:
    if not isinstance(data, dict):
        return []

    summary = str(
        data.get("summary")
        or data.get("overview")
        or data.get("content")
        or data.get("description")
        or ""
    ).strip()
    raw_topics = (
        data.get("keywords")
        or data.get("key_topics")
        or data.get("keyTopics")
        or data.get("topics")
        or []
    )
    topic_names = []
    if isinstance(raw_topics, list):
        topic_names = [str(item).strip() for item in raw_topics if not isinstance(item, dict) and str(item).strip()]
    elif isinstance(raw_topics, str) and raw_topics.strip():
        topic_names = [raw_topics.strip()]

    if summary:
        topic = " / ".join(topic_names[:3]) if topic_names else "핵심 주제"
        return [{
            "topic": topic,
            "summary": summary,
            "evidence": [],
            "actions": [],
        }]

    return [
        {
            "topic": topic,
            "summary": "",
            "evidence": [],
            "actions": [],
        }
        for topic in topic_names
    ]


def _normalize_speaker_context_summaries(items) -> list[dict]:
    if not isinstance(items, list):
        return []
    summaries = []
    for item in items:
        if not isinstance(item, dict):
            continue
        speaker = str(item.get("speaker") or item.get("participant") or "").strip()
        if not speaker:
            continue
        summaries.append({
            "speaker": speaker,
            "display_name": str(item.get("display_name") or item.get("displayName") or speaker).strip(),
            "role_in_meeting": str(item.get("role_in_meeting") or item.get("roleInMeeting") or "").strip(),
            "summary": str(item.get("summary", "")).strip(),
            "key_points": item.get("key_points", []) if isinstance(item.get("key_points", []), list) else [],
            "actions": item.get("actions", []) if isinstance(item.get("actions", []), list) else [],
            "needs_check": item.get("needs_check", []) if isinstance(item.get("needs_check", []), list) else [],
        })
    return summaries


def _speaker_context_summaries_from_response(data) -> list[dict]:
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        items = data.get("speaker_context_summaries") or data.get("speakerContextSummaries") or data.get("speakers")
    else:
        items = []
    return _normalize_speaker_context_summaries(items)


def _text_items(value) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(item).strip() for item in value if str(item or "").strip()]


def _report_template_section_names(template: dict | None) -> list[str]:
    template_sections = template.get("sections") if isinstance(template, dict) else []
    if not isinstance(template_sections, list):
        return []
    return [str(section).strip() for section in template_sections if str(section or "").strip()]


def _report_section_key(title: str) -> str:
    return re.sub(r"\s+", " ", title).strip().casefold()


def _reference_report_section(unmatched_sections: list[dict]) -> dict | None:
    lines: list[str] = []
    for section in unmatched_sections:
        title = str(section.get("title") or "").strip()
        content = str(section.get("content") or "").strip()
        if not content:
            continue
        if title:
            lines.append(f"{title}\n{content}")
        else:
            lines.append(content)
    if not lines:
        return None
    return {"title": "참고", "content": "\n\n".join(lines)}


def _report_needs_template_retry(report: dict, template: dict | None = None) -> bool:
    if not _report_template_section_names(template):
        return False
    sections = report.get("sections") if isinstance(report, dict) else []
    if not isinstance(sections, list) or not sections:
        return True
    return all(_report_section_key(str(section.get("title") or "")) == _report_section_key("참고") for section in sections if isinstance(section, dict))


def _report_sections_from_response(data, template: dict | None = None, *, outcomes=None) -> list[dict]:
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        items = (
            data.get("sections")
            or data.get("report_sections")
            or data.get("reportSections")
            or data.get("meeting_report")
            or data.get("meetingReport")
            or []
        )
        if isinstance(items, dict):
            items = items.get("sections") or []
    else:
        items = []

    template_section_names = _report_template_section_names(template)
    sections: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or item.get("section") or item.get("heading") or "").strip()
        raw_content = item.get("content") or item.get("body") or item.get("summary") or ""
        if isinstance(raw_content, list):
            content = "\n".join(_text_items(raw_content)).strip()
        else:
            content = str(raw_content or "").strip()
        if title and content:
            sections.append({"title": title, "content": content})

    if outcomes:
        # Filter before grouping unmatched/duplicate headings into 참고.
        if not sections:
            return []
        keys = {title.replace(" ", "") for title in outcomes}
        sections = [s for s in sections if re.sub(r"\s+", "", s["title"]) not in keys]
        if not sections:
            return []
        sections.extend({"title": title, "content": body} for title, body in outcomes.items() if body)

    if sections:
        if template_section_names:
            template_index_by_key = {
                _report_section_key(title): index
                for index, title in enumerate(template_section_names)
            }
            ordered_slots: list[dict | None] = [None] * len(template_section_names)
            unmatched_sections: list[dict] = []
            for section in sections:
                template_index = template_index_by_key.get(_report_section_key(section["title"]))
                if template_index is not None and ordered_slots[template_index] is None:
                    ordered_slots[template_index] = {
                        "title": template_section_names[template_index],
                        "content": section["content"],
                    }
                else:
                    unmatched_sections.append(section)

            ordered_sections = [section for section in ordered_slots if section is not None]
            reference_section = _reference_report_section(unmatched_sections)
            if reference_section:
                ordered_sections.append(reference_section)
            if ordered_sections:
                return ordered_sections
            if reference_section:
                return [reference_section]
        return sections

    summary_content = ""
    if isinstance(data, dict):
        value = data.get("content") or data.get("summary") or data.get("report")
        if isinstance(value, str) and not value.lstrip().startswith("{"):
            summary_content = value.strip()
    if summary_content and template_section_names:
        return [
            {"title": template_section_names[0], "content": summary_content}
        ]
    return []


def _meeting_report_from_response(data, template: dict | None = None, *, outcomes=None) -> dict:
    source = data
    if isinstance(data, dict):
        nested = data.get("meeting_report") or data.get("meetingReport")
        if isinstance(nested, dict):
            source = nested
    sections = _report_sections_from_response(source, template, outcomes=outcomes)
    content = ""
    if not outcomes and isinstance(source, dict):
        value = source.get("content") or source.get("report") or source.get("summary")
        if isinstance(value, str) and not value.lstrip().startswith("{"):
            content = value.strip()
    if sections and not content:
        content = "\n\n".join(f"{section['title']}\n{section['content']}" for section in sections)
    if not sections and content:
        sections = [{"title": "보고서", "content": content}]
    return {"content": content, "sections": sections}


def _report_matches_schedule(report: dict, schedule: ScheduleEvidence) -> bool:
    sections = report["sections"]
    decision_sections = [item for item in sections if _report_section_key(item["title"]) == "결정사항"]
    main_sections = decision_sections or [
        item for item in sections if _report_section_key(item["title"]) not in {"확인 필요", "참고"}
    ]
    required_text = [item["content"] for item in main_sections] or [report["content"]]
    return not schedule.contradicts(
        report["content"], *(text for item in sections for text in (item["title"], item["content"]))
    ) and not schedule.omits_confirmation(*required_text)


_ROLE_TOKEN = re.compile(r".*(?:위원장|위원|의원|이사장|사장|국장|실장|과장|부장|팀장|대표|교수|차장|주임|장관|감독|대리|연구원|선생님)")


def _resolve_speaker_aliases(summaries: list[dict], fallback: list[dict]) -> list[dict]:
    """Resolve only unique names paired with a title in the transcript."""
    known = {_name_key(label): item for item in fallback for label in (item["speaker"], item["display_name"])}
    aliases = {}
    roles = set()
    for entry in fallback:
        tokens = entry["display_name"].split()
        if len(tokens) != 2:
            continue
        for name, role in (tokens, tokens[::-1]):
            if (_ROLE_TOKEN.fullmatch(role) and re.fullmatch(r"[가-힣]{2,4}", name)
                    and not _ROLE_TOKEN.fullmatch(name)):
                titles = {role, *(role[-i:] for i in (2, 3) if _ROLE_TOKEN.fullmatch(role[-i:]))}
                roles.update(_name_key(title) for title in titles)
                aliases.setdefault(name, []).append(entry)
                for title in titles:
                    for alias in (f"{name} {title}", f"{title} {name}"):
                        aliases.setdefault(_name_key(alias), []).append(entry)

    if not aliases:
        return summaries
    claimed = set()
    resolved = []
    for item in sorted(summaries, key=lambda item: _name_key(item["speaker"]) not in known):
        name = _name_key(item["speaker"])
        if name not in known and name not in aliases and name not in roles:
            resolved.append(item)
            continue
        matches = [known[name]] if name in known else aliases.get(name, [])
        if len(matches) == 1:
            source = matches[0]
            display = _name_key(item["display_name"])
            candidates = [known[display]] if display in known else aliases.get(display, [])
            if candidates and source not in candidates:
                continue
            if source["speaker"] not in claimed:
                resolved.append({**item, "speaker": source["speaker"], "display_name": source["display_name"]})
                claimed.add(source["speaker"])
        # Ambiguous names and titles alone fall back to labelled excerpts.
    return resolved


def _fallback_speaker_context_from_segments(transcript_segments: list[dict]) -> list[dict]:
    by_speaker: dict[str, dict] = {}
    for segment in transcript_segments:
        speaker = str(segment.get("speaker") or segment.get("speaker_name") or "UNKNOWN").strip() or "UNKNOWN"
        display_name = str(segment.get("speaker_name") or speaker).strip() or speaker
        text = str(segment.get("text", "")).strip()
        if not text:
            continue
        entry = by_speaker.setdefault(speaker, {"display_name": display_name, "texts": []})
        entry["texts"].append(text)

    summaries = []
    for speaker, entry in by_speaker.items():
        texts = entry["texts"]
        combined = " ".join(texts)
        summary = combined[:700] + ("..." if len(combined) > 700 else "")
        key_points = [text[:180] + ("..." if len(text) > 180 else "") for text in texts[:3]]
        summaries.append({
            "speaker": speaker,
            "display_name": entry["display_name"],
            "role_in_meeting": "",
            "summary": summary,
            "key_points": key_points,
            "actions": [],
            "needs_check": ["자동 참석자별 정리가 충분하지 않아 원문 발언 기준으로 임시 정리했습니다."],
        })
    return summaries


def _timing_guidance(transcript: str) -> tuple[str, list[str]]:
    estimates = []
    for period in ("연말", "연초", "월말", "월초", "분기 말", "상반기", "하반기"):
        mentions = [line for line in transcript.splitlines() if period in line]
        if (any(re.search(period + r"(?:까지|쯤|로|에)?\s*(?:예정|예상|전망)", line) for line in mentions)
                and not any(re.search(r"(?<!미)(?:확정|결정|마감|하기로|약속)", re.sub(
                    r"(?:확정|결정)(?:되지|하지|된 것은|된 건)\s*(?:않|아니)", "", line)) for line in mentions)):
            estimates.append(period)
    if not estimates:
        return "", []
    return f"대화록에서 {', '.join(estimates)}은 예상 시점입니다. 확정 기한으로 쓰지 마세요.\n", estimates


def _confirms_estimate(estimates: list[str], *texts: str) -> bool:
    """Reject an explicit commitment when the source gives only an estimate."""
    for period in estimates:
        for text in texts:
            for sentence in re.split(r"[.!?。\n,]", text):
                if not re.search(period + r"(?:까지|에|로)\s*.{0,24}(?<!미)확정"
                                 r"(?:하고|했|합|됐|되었|됩|되고|되어|돼|한다|$)", sentence.strip()):
                    continue
                if not re.search(r"확정(?:됐는지|했는지|되었는지|됐나요|했나요|.{0,16}(?:예정|예상|전망|계획|미정|않|아니))", sentence):
                    return True
    return False


def _estimate_exchange(transcript: str, estimates: list[str], section: dict) -> list[str]:
    """Use only a unique, explicit Q&A close to this topic's source excerpt."""
    lines = transcript.splitlines()
    matches = []
    for i, line in enumerate(lines[:-1]):
        speaker, _, question = line.partition(": ")
        respondent, _, reply = lines[i + 1].partition(": ")
        if speaker == respondent or not re.fullmatch(r"(?:네|예)[, ]*(?:그렇습니다|맞습니다)[.!。]?", reply):
            continue
        if not any(period in section["summary"] and re.fullmatch(
                period + r"(?:까지|쯤|로|에)?\s*예정이신가요[?？]", question) for period in estimates):
            continue
        # Even a unique nearby reply may be about the next topic. Require
        # the same pair of speakers and a separate link to the subject.
        pair = {speaker, respondent}
        nearby = "\n".join(turn for turn in lines[max(0, i - 2):i + 4] if turn.partition(": ")[0] in pair)
        previous = [turn for turn in lines[max(0, i - 6):i] if turn.startswith(speaker + ": ")]
        subject = set(re.findall(r"[가-힣A-Za-z0-9]{3,}", section["topic"]))
        linked = any(sum(word in turn for word in subject) >= 2 for turn in previous)
        if linked and any(isinstance(quote, str) and len(quote) >= 8 and quote in nearby
                          for quote in section["evidence"]):
            matches.append([line, lines[i + 1]])
    return matches[0] if len(matches) == 1 else []


def generate_meeting_report(
    transcript_segments: list[dict],
    base_summary: dict,
    topic_sections: list[dict] | None = None,
    speaker_context_summaries: list[dict] | None = None,
    report_template: dict | None = None,
    model_name_or_path: str = "./models/llm/gemma.gguf",
    meeting_context: dict | None = None,
) -> dict:
    transcript_text = _segments_to_transcript(transcript_segments)
    if not transcript_text.strip():
        return {}

    schedule = ScheduleEvidence(transcript_text, str((meeting_context or {}).get("date") or ""))
    template = report_template if isinstance(report_template, dict) else {}
    section_names = _report_template_section_names(template)
    if not section_names:
        section_names = ["회의 개요", "주요 내용", "결정사항", "후속 조치"]

    facts = MeetingFacts(transcript_text, base_summary, topics=topic_sections, speakers=speaker_context_summaries)
    history = facts.history
    timing, estimates = _timing_guidance(transcript_text)

    def matches_source(report):
        if _confirms_estimate(estimates, report["content"], *(item["content"] for item in report["sections"])):
            return False
        return (_report_matches_schedule(report, schedule)
                and not history.conflicts(report["content"])
                and all(not history.conflicts(item["content"]) for item in report["sections"]))

    sections = facts.report_sections(template)
    if sections:
        assembled = _meeting_report_from_response({"sections": sections}, template)
        if matches_source(assembled):
            return assembled

    context_block = _meeting_context_block(meeting_context, include_report_template=True, transcript=transcript_text)
    notes, excerpts = facts.inputs(context_block, local_file=is_local_summary_model_path(model_name_or_path))
    topic_notes = facts.topic_notes()
    speaker_notes = facts.speaker_notes()

    def report_prompt(*, retry=False):
        return prompts.report(
            context_block=context_block, timing=timing,
            decisions=history.prompt + schedule.prompt + schedule.confirmation_prompt,
            template_json=json.dumps(template or {}, ensure_ascii=False),
            order_json=json.dumps(section_names, ensure_ascii=False),
            notes=notes, topic_notes=topic_notes, speaker_notes=speaker_notes, excerpts=excerpts,
            retry=retry,
        )

    prompt = report_prompt()
    outcomes = facts.outcomes(template)

    def render_report(data):
        report = _meeting_report_from_response(data, template, outcomes=outcomes)
        if (outcomes and "확인 필요" in section_names and report["sections"]
                and isinstance(facts.notes.get("needs_check"), list)):
            pending = [line.strip() for line in facts.notes["needs_check"]
                       if isinstance(line, str) and line.strip() and line.strip() not in report["content"]]
            if pending:
                checks = next((s for s in report["sections"] if s["title"] == "확인 필요"), None)
                if checks is None:
                    checks = {"title": "확인 필요", "content": ""}
                    report["sections"].append(checks)
                checks["content"] = "\n".join([checks["content"], *pending]).strip()
                report["content"] = "\n\n".join(f"{s['title']}\n{s['content']}" for s in report["sections"])
        return report

    report = render_report(_generate_json_once(model_name_or_path, prompt))
    if (
        report["content"] and report["sections"]
        and not _report_needs_template_retry(report, template)
        and matches_source(report)
    ):
        return report

    retry_prompt = report_prompt(retry=True)
    report = render_report(_generate_json_once(model_name_or_path, retry_prompt))
    if not report["content"] or not matches_source(report):
        raise failure_for_code("invalid_model_response")
    return report


def _ground_topics(sections, facts, *, single=False):
    # Keep an actual source substring, never a model's paraphrase as a quote.
    history, transcript = facts.history, facts.transcript
    schedule = ScheduleEvidence(transcript)
    _, estimates = _timing_guidance(transcript)
    for section in sections:
        if _confirms_estimate(estimates, section["topic"],
                              *(action for action in section["actions"] if isinstance(action, str))):
            return []
        if _confirms_estimate(estimates, section["summary"]):
            exchange = _estimate_exchange(transcript, estimates, section)
            if not exchange:
                return []
            section["summary"] = "\n".join(exchange)
            section["evidence"] = []
        if history.conflicts(section["summary"]) or schedule.contradicts(section["summary"]):
            return []
        evidence = []
        for item in section["evidence"]:
            if not isinstance(item, str):
                continue
            quote = str(item).strip(' "“”')
            if quote and quote in transcript and quote not in evidence:
                evidence.append(quote)
        section["evidence"] = evidence
        section["actions"] = [item for item in section["actions"]
                              if isinstance(item, str) and item.strip() and not history.conflicts(item)
                              and not schedule.contradicts(item)]
    align_topic_status(sections, transcript, estimates, history.accepted)
    if sections and not single:
        history.include_revisions(sections)
    return facts.align_topics(sections)


def generate_topic_sections(
    transcript_segments: list[dict],
    base_summary: dict,
    model_name_or_path: str = "./models/llm/gemma.gguf",
    meeting_context: dict | None = None,
) -> list[dict]:
    transcript_text = _segments_to_transcript(transcript_segments)
    if not transcript_text.strip():
        return []

    context_block = _meeting_context_block(meeting_context, transcript=transcript_text)
    facts = MeetingFacts(transcript_text, base_summary)
    notes, excerpts = facts.inputs(context_block, local_file=is_local_summary_model_path(model_name_or_path), topics=True)
    context_block = prompts.topic_context(context_block, facts.history.prompt,
                                           _timing_guidance(transcript_text)[0], excerpts=excerpts)
    prompt = prompts.topics(context_block, notes, excerpts)
    data = _generate_json_once(model_name_or_path, prompt)
    sections = _ground_topics(_reject_generic_single_topic(_topic_sections_from_response(data)), facts)
    if sections:
        return sections

    retry_prompt = prompts.topics(context_block, notes, excerpts, retry=True)
    retry_data = _generate_json_once(model_name_or_path, retry_prompt)
    sections = _ground_topics(_reject_generic_single_topic(_topic_sections_from_response(retry_data)), facts)
    if sections:
        return sections
    fallback_sections = _fallback_topic_sections_from_response(retry_data) or _fallback_topic_sections_from_response(data)
    return _ground_topics(_reject_generic_single_topic(fallback_sections), facts)


def generate_topic_section_for_title(
    transcript_segments: list[dict],
    base_summary: dict,
    topic_title: str,
    model_name_or_path: str = "./models/llm/gemma.gguf",
    meeting_context: dict | None = None,
) -> dict:
    topic_title = str(topic_title or "").strip()
    if not topic_title:
        return {}

    transcript_text = _segments_to_transcript(transcript_segments)
    if not transcript_text.strip():
        return {}

    context_block = _meeting_context_block(meeting_context, transcript=transcript_text)
    facts = MeetingFacts(transcript_text, base_summary)
    notes, excerpts = facts.inputs(context_block, local_file=is_local_summary_model_path(model_name_or_path),
                                   focus=topic_title, topics=True)
    context_block = prompts.topic_context(context_block, facts.history.prompt, _timing_guidance(transcript_text)[0])
    for attempt in prompts.focused_topic(context_block, notes, excerpts, topic_title):
        data = _generate_json_once(model_name_or_path, attempt)
        sections = _topic_sections_from_response(data) or _fallback_topic_sections_from_response(data)
        for section in sections:
            if section["topic"].strip().casefold() == topic_title.casefold():
                section["topic"] = topic_title
                checked = _ground_topics([section], facts, single=True)
                if checked:
                    return checked[0]
    return {}


def generate_speaker_context_summaries(
    transcript_segments: list[dict],
    base_summary: dict,
    topic_sections: list[dict] | None = None,
    model_name_or_path: str = "./models/llm/gemma.gguf",
    meeting_context: dict | None = None,
) -> list[dict]:
    transcript_text = _segments_to_transcript(transcript_segments)
    if not transcript_text.strip():
        return []
    context_block = _meeting_context_block(meeting_context, transcript=transcript_text)
    facts = MeetingFacts(transcript_text, base_summary, topics=topic_sections)
    notes, excerpts = facts.inputs(context_block, local_file=is_local_summary_model_path(model_name_or_path), participants=True)
    topic_notes = facts.topic_notes()
    speaker_focused_text = _speaker_focused_transcript(transcript_segments, max_total_chars=1200)
    fallback = _fallback_speaker_context_from_segments(transcript_segments)

    def complete_participants(summaries):
        guarded = _guard_typed_participant_names(summaries, transcript_segments, meeting_context)
        # Use marked source excerpts if the model lacks room for a speaker.
        # Don't attach an unsupported claim to a name shown without speech.
        guarded = _resolve_speaker_aliases(guarded, fallback)
        labels = {item["speaker"] for item in guarded}
        missing = [item for item in fallback
                   if (item["display_name"] not in labels and item["speaker"] not in labels)
                   or (f"{item['display_name']}\n- " not in speaker_focused_text
                       and f"{item['display_name']}: " not in excerpts)]
        absent = {label for item in missing for label in (item["speaker"], item["display_name"])}
        return [item for item in guarded if item["speaker"] not in absent] + missing

    def speaker_prompt(*, retry=False):
        return prompts.speakers(
            context_block=context_block, history=facts.history.prompt, notes=notes,
            topic_notes=topic_notes, speaker_focused_text=speaker_focused_text,
            excerpts=excerpts, retry=retry,
        )

    prompt = speaker_prompt()
    data = _generate_json_once(model_name_or_path, prompt)
    summaries = _speaker_context_summaries_from_response(data)
    if summaries:
        return complete_participants(summaries)

    retry_prompt = speaker_prompt(retry=True)
    retry_data = _generate_json_once(model_name_or_path, retry_prompt)
    summaries = _speaker_context_summaries_from_response(retry_data)
    if summaries:
        return complete_participants(summaries)
    return fallback


def _split_text_for_summary(transcript_text: str, max_chars: int = SUMMARY_CHUNK_CHARS) -> list[str]:
    def split_long_line(line: str) -> list[str]:
        if len(line) <= max_chars:
            return [line]
        parts = []
        remaining = line.strip()
        while len(remaining) > max_chars:
            split_at = remaining.rfind(" ", 0, max_chars)
            if split_at < max_chars // 2:
                split_at = max_chars
            parts.append(remaining[:split_at].strip())
            remaining = remaining[split_at:].strip()
        if remaining:
            parts.append(remaining)
        return [part for part in parts if part]

    lines = [line for line in transcript_text.splitlines() if line.strip()]
    chunks: list[str] = []
    current: list[str] = []
    current_len = 0

    for raw_line in lines:
        for line in split_long_line(raw_line):
            line_len = len(line) + 1
            if current and current_len + line_len > max_chars:
                chunks.append("\n".join(current))
                current = []
                current_len = 0
            current.append(line)
            current_len += line_len

    if current:
        chunks.append("\n".join(current))
    return chunks or [transcript_text]

def _error_summary(
    title: str,
    overview: str,
    status: str = "failed",
    error_code: str = "generation_internal_error",
) -> dict:
    summary = {
        "title": title,
        "overview": overview,
        "topics": [],
        "topic_sections": [],
        "participant_summaries": [],
        "decisions": [],
        "actions": [],
        "needs_check": [],
        "generation_status": {
            "summary": status,
            "topic_sections": "not_started",
            "speaker_context_summaries": "not_started",
        },
    }
    if status == "failed":
        failure = failure_for_code(error_code)
        summary["generation_error_detail"] = failure.code
        summary["generation_error"] = failure.as_detail("summary")
    return summary


def _generation_failure_summary(error: BaseException) -> dict:
    failure = classify_generation_exception(error)
    return _error_summary(
        "회의록 (생성 실패)",
        failure.user_message,
        error_code=failure.code,
    )


def summarize_meeting(
    transcript_segments: list[dict],
    model_name_or_path: str = "./models/llm/gemma.gguf",
    mode: str = "meeting_minutes",
    api_url: str = "",
    meeting_context: dict | None = None,
    *,
    diagnostic_callback: Callable[[dict], None] | None = None,
) -> dict:
    transcript_text = ""
    single_line_turns = True
    for segment in transcript_segments:
        speaker = segment.get("speaker_name") or segment.get("speaker") or "UNKNOWN"
        text = segment.get("text", "")
        if text:
            turn = f"{speaker}: {text}"
            single_line_turns &= turn.splitlines() == [turn]
            transcript_text += turn + "\n"

    if not transcript_text.strip():
        return _error_summary("회의록", "요약할 transcript가 없습니다.")

    schedule = ScheduleEvidence(transcript_text, str((meeting_context or {}).get("date") or ""))
    history = DecisionHistory(transcript_text)
    local_model = os.path.exists(model_name_or_path) or is_local_summary_model_path(model_name_or_path)
    if local_model and not os.path.exists(model_name_or_path):
        failure = failure_for_code("model_missing")
        return _error_summary(
            "회의록 (생성 실패)",
            failure.user_message,
            error_code=failure.code,
        )

    try:
        provider = generate_ollama_text
        if local_model:
            from llama_cpp import Llama

            llm = Llama(model_path=model_name_or_path, n_ctx=8192, n_gpu_layers=-1, verbose=False)

            def provider(_model: str, prompt: str) -> str:
                response = llm(prompt, max_tokens=2048, stop=["```"], echo=False)
                return response["choices"][0]["text"].strip()

        calls = 0

        def bounded_generate(model: str, prompt: str) -> str:
            nonlocal calls
            if calls >= SUMMARY_MAX_GENERATION_CALLS:
                logging.info("Summary generation rejected reason=call_limit calls=%s", calls)
                raise failure_for_code("invalid_model_response")
            calls += 1
            return provider(model, prompt)

        def generate_summary(source: str, *, stage: str, partial: bool = False, merging_partials: bool = False) -> dict:
            arguments = {
                "partial": partial,
                "meeting_context": meeting_context,
                "merging_partials": merging_partials,
                "schedule_prompt": history.prompt + schedule.prompt + schedule.confirmation_prompt,
                "has_requests": bool(history.requests or history.retired_requests or history.accepted),
            }
            _summary_diagnostic(diagnostic_callback, "stage_input", stage=stage, source=source)
            return _generate_summary_once(
                model_name_or_path,
                _build_prompt(source, **arguments),
                retry_prompt=_build_prompt(source, **arguments, compact=True),
                stage=stage,
                generate_text=bounded_generate,
                schedule=schedule,
                diagnostic_callback=diagnostic_callback,
            )

        context = _meeting_context_block(meeting_context, transcript=transcript_text)
        direct_budget = source_budget(transcript_text, local_file=local_model, overhead=len(context.encode("utf-8")) // 3)
        if len(transcript_text) > min(MAX_DIRECT_SUMMARY_CHARS, direct_budget):
            def split_for_evidence(source, max_chars):
                units = _split_text_for_summary(source, max_chars=max_chars)
                if schedule.confirmation_span is None or any(schedule.has_confirmation(unit) for unit in units):
                    return units
                start, end = schedule.confirmation_span
                return [
                    *_split_text_for_summary(source[:start], max_chars=max_chars),
                    source[start:end],
                    *_split_text_for_summary(source[end:], max_chars=max_chars),
                ]

            def structured_request(prompt, *, stage, source, schema, validate, recover=None):
                _summary_diagnostic(diagnostic_callback, "stage_input", stage=stage, source=source)
                needs_confirmation = stage.startswith("partial-") and schedule.has_confirmation(source)
                if needs_confirmation:
                    prompt += "\n" + schedule.confirmation_prompt
                current_prompt = prompt
                attempt_concerns = []

                def keep_concerns(adopted):
                    if attempt_concerns:
                        values = adopted.setdefault("needs_check", [])
                        for concern in attempt_concerns:
                            if concern not in values:
                                values.append(concern)
                    return adopted

                def check_schedule(adopted):
                    notes = adopted.get("notes", [])
                    text = [adopted.get("title", ""), adopted.get("overview", ""), *adopted.get("needs_check", [])]
                    text.extend(group["topic"] for group in adopted.get("groups", []))
                    for note in notes:
                        text.extend((note["topic"], note["text"]))
                        for key in ("problems", "goals", "opposing", "conditions"):
                            text.extend(item["text"] for item in note[key])
                    if schedule.contradicts(*text):
                        raise InvalidNotes("schedule_conflict")
                    if needs_confirmation and schedule.omits_confirmation(
                        *(note["text"] for note in notes if note["kind"] == "decision")
                    ):
                        raise InvalidNotes("confirmed_schedule_missing")
                    return adopted

                for attempt in (1, 2):
                    logging.info("Summary request stage=%s attempt=%s input_chars=%s", stage, attempt, len(current_prompt))
                    _summary_diagnostic(diagnostic_callback, "request", stage=stage, attempt=attempt, prompt=current_prompt, response_schema=schema)
                    try:
                        with generation_response_schema(schema):
                            raw = bounded_generate(model_name_or_path, current_prompt)
                    except StructuredOutputLimit as exc:
                        # Never separate a confirmed schedule or discard a previous
                        # validation attempt and its unresolved concerns.
                        if not single_line_turns or needs_confirmation or attempt > 1:
                            raise failure_for_code(exc.code) from exc
                        raise
                    _summary_diagnostic(diagnostic_callback, "raw_response", stage=stage, attempt=attempt, response=raw)
                    parsed = _parse_llm_json(raw)
                    # Only extraction has a needs_check field. A merge must
                    # never smuggle model prose through the recovery path.
                    if (stage.startswith("partial-") and isinstance(parsed, dict)
                            and isinstance(parsed.get("needs_check"), list)):
                        for concern in parsed["needs_check"]:
                            if (isinstance(concern, str) and concern.strip() and len(concern) <= 600
                                    and concern.strip() not in attempt_concerns and not schedule.contradicts(concern)):
                                attempt_concerns.append(concern.strip())
                    try:
                        adopted = check_schedule(keep_concerns(validate(parsed)))
                    except InvalidNotes as exc:
                        reason = str(exc)
                        # Reasons are fixed validator codes, never model/source text.
                        logging.info("Summary response stage=%s attempt=%s invalid_contract=%s", stage, attempt, reason)
                        _summary_diagnostic(diagnostic_callback, "rejected", stage=stage, attempt=attempt, reason=reason)
                        if attempt == 2 and reason == "coverage_mismatch" and recover is not None:
                            adopted = check_schedule(keep_concerns(recover(parsed)))
                            _summary_diagnostic(diagnostic_callback, "deterministic_grouping", stage=stage, summary=adopted)
                            _summary_diagnostic(diagnostic_callback, "accepted", stage=stage, attempt=attempt, summary=adopted, origin="deterministic_grouping")
                            return adopted
                        current_prompt = prompts.retry_evidence(prompt, reason)
                        continue
                    _summary_diagnostic(diagnostic_callback, "accepted", stage=stage, attempt=attempt, summary=adopted)
                    return adopted
                raise failure_for_code("invalid_model_response")

            result = _normalize_summary(summarize_with_evidence(
                transcript_text, split_text=split_for_evidence, request=structured_request,
                context=prompts.ATTRIBUTION_RULES + schedule.prompt + context,
                final_context=history.prompt,
                call_limit=SUMMARY_MAX_GENERATION_CALLS,
                merge_chars=SUMMARY_MERGE_CHARS, max_rounds=SUMMARY_MAX_REDUCTION_ROUNDS,
                diagnostic=lambda event, **data: _summary_diagnostic(diagnostic_callback, event, **data),
            ))
        else:
            result = generate_summary(transcript_text, stage="direct")
        result.update(MeetingFacts(transcript_text, result, history=history).notes)
        result["overview"] = align_work_status(result["overview"], transcript_text)
        if not _summary_has_content(result):
            raise failure_for_code("summary_content_empty")
        if any(history.conflicts(line) for line in [result["overview"], *result["decisions"]]):
            raise failure_for_code("summary_content_conflict")
        if _summary_schedule_conflict(result, schedule) or schedule.omits_confirmation(*result["decisions"]):
            raise failure_for_code("summary_content_conflict")
        typed_only_names = _typed_only_name_check(meeting_context, transcript_segments)
        if typed_only_names is not None:
            result["actions"] = _without_typed_action_owners(result["actions"], typed_only_names)
        check = closing_decision_check(transcript_segments, result["decisions"], result["needs_check"])
        if check:
            result["needs_check"] = [*result["needs_check"], check]
        result["title"] = resolve_title(
            result.get("title"), meeting_context or {}, transcript_segments,
            (lambda prompt: bounded_generate(model_name_or_path, prompt))
            if not local_model and calls < SUMMARY_MAX_GENERATION_CALLS else None,
            lambda event, **data: _summary_diagnostic(diagnostic_callback, event, **data),
        )
        _summary_diagnostic(diagnostic_callback, "final", summary=result)
        return result
    except Exception as exc:
        return _generation_failure_summary(exc)
