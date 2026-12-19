"""Private intermediate notes for long summaries; public summary fields stay strings.

Anchors and ID coverage are structural checks, not a semantic quality score.
Only the caller's explicit diagnostic callback may persist these intermediate data.
"""

import copy
import json
import re

from generation_gateway import StructuredOutputLimit, failure_for_code
from pipeline import summary_prompts as prompts


SOURCE_UNIT_CHARS = 2000
MAX_NOTES_PER_UNIT = 12
MAX_TEXT_CHARS = 600
MAX_QUOTE_CHARS = 500
MAX_GROUPING_ITEMS = 12
_INLINE_SOURCE_IDS = re.compile(r"\bu\d+:s\d+(?:,\s*s\d+)*\b")


def _object(properties):
    return {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}


def _array(items):
    return {"type": "array", "items": items}


STRING = {"type": "string"}
ANCHORED_SCHEMA = _object({"text": STRING, "evidence_ids": _array(STRING)})
CATEGORY_SCHEMA = {**_array(ANCHORED_SCHEMA), "maxItems": MAX_NOTES_PER_UNIT}
NOTES_SCHEMA = _object({
    "notes": {
        "type": "array", "maxItems": MAX_NOTES_PER_UNIT,
        "items": _object({
            "kind": {"type": "string", "enum": ["discussion", "decision", "action"]},
            "topic": STRING, "text": STRING, "evidence_ids": _array(STRING),
            "problems": CATEGORY_SCHEMA, "goals": CATEGORY_SCHEMA,
            "opposing": CATEGORY_SCHEMA, "conditions": CATEGORY_SCHEMA,
        }),
    },
    "needs_check": _array(STRING),
})
PLAN_SCHEMA = _object({
    "title": STRING, "overview": STRING,
    "groups": _array(_object({"topic": STRING, "ids": _array(STRING)})),
})


class InvalidNotes(ValueError):
    pass


def _notes_schema(spans):
    # Constrain decoding without sharing the previous meeting's references.
    # The validator remains mandatory for providers that ignore the schema.
    schema = copy.deepcopy(NOTES_SCHEMA)
    notes = schema["properties"]["notes"]
    notes["minItems"] = 1
    fields = notes["items"]["properties"]
    refs = {"type": "array", "minItems": 1,
            "items": {"type": "string", "enum": [span["id"] for span in spans]}}
    fields["evidence_ids"] = refs
    for category in ("problems", "goals", "opposing", "conditions"):
        fields[category]["items"]["properties"]["evidence_ids"] = refs
    return schema


def _plan_schema(nodes):
    schema = copy.deepcopy(PLAN_SCHEMA)
    groups = schema["properties"]["groups"]
    groups["minItems"] = 1
    groups["items"]["properties"]["ids"] = {
        "type": "array", "minItems": 1,
        "items": {"type": "string", "enum": [node["id"] for node in nodes]},
    }
    return schema


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _text(value, limit=MAX_TEXT_CHARS, *, empty=False):
    if not isinstance(value, str) or len(value) > limit or (not empty and not value.strip()):
        raise InvalidNotes("invalid_text")
    return value.strip()


def source_spans(source):
    parts = []
    for line in re.split(r"(?<=[.!?])\s+|\n+", source):
        remaining = line.strip()
        while len(remaining) > 350:
            end = remaining.rfind(" ", 0, 350)
            if end < 175:
                end = 350
            parts.append(remaining[:end])
            remaining = remaining[end:].strip()
        if remaining:
            parts.append(remaining)
    return [{"id": f"s{index}", "quote": part} for index, part in enumerate(parts, 1)]


def _anchored(value, spans):
    if not isinstance(value, dict):
        raise InvalidNotes("missing_evidence")
    text = _text(value.get("text"))
    refs = value.get("evidence_ids")
    by_id = {span["id"]: span["quote"] for span in spans}
    if _INLINE_SOURCE_IDS.search(text):
        # Some small models also copy internal references into the prose.
        # Preserve literal product codes when they are in the original speech.
        text = _text(_INLINE_SOURCE_IDS.sub(
            lambda m: m[0] if any(m[0] in quote for quote in by_id.values()) else "", text
        ).strip(" ;,"))
    if not isinstance(refs, list) or not refs or any(not isinstance(ref, str) for ref in refs):
        raise InvalidNotes("missing_evidence_ids")
    if len(set(refs)) != len(refs) or any(ref not in by_id for ref in refs):
        raise InvalidNotes("invalid_evidence_ids")
    # The model selects references, never rewrites quotations. Every anchor is
    # copied from a known source span, without fuzzy correction or inference.
    return {"text": text, "evidence": [{"id": ref, "quote": by_id[ref]} for ref in refs]}


_DECISION_LANGUAGE = re.compile(r"확정|결정|가결|부결|폐기|의결|합의|승인|약속|채택|수락|수용|하기로|취소|보류|철회")
_TRANSITION = re.compile(
    r"[^.!?。]{0,100}(?:논의|토론|질의)\s*(?:종료\s*후|를?\s*마치고)\s*"
    r"다음(?:\s*(?:순서|주제|안건))?(?:으)?로\s*(?:이동|넘어갑니다|넘어가겠습니다|진행)(?:합니다)?[.!。]?"
)


def validate_notes(data, source, unit_id, spans=None):
    spans = source_spans(source) if spans is None else spans
    if not isinstance(data, dict) or not isinstance(data.get("notes"), list):
        raise InvalidNotes("missing_notes")
    if not 1 <= len(data["notes"]) <= MAX_NOTES_PER_UNIT:
        raise InvalidNotes("note_count")
    concerns = data.get("needs_check")
    if not isinstance(concerns, list):
        raise InvalidNotes("missing_needs_check")
    concerns = [_text(item) for item in concerns]
    notes = []
    for index, value in enumerate(data["notes"], 1):
        anchored = _anchored(value, spans)
        kind = value.get("kind")
        if kind not in ("discussion", "decision", "action"):
            raise InvalidNotes("invalid_kind")
        topic = _text(value.get("topic"), 100)
        if kind == "decision":
            text = anchored["text"]
            quotes = [item["quote"] for item in anchored["evidence"]]
            if _TRANSITION.fullmatch(text) and not _DECISION_LANGUAGE.search(text):
                kind = "discussion"
            elif (re.search(r"초대|초청|제안|권유", text)
                  and re.search(r"(?:시죠|실까요|할까요|주시겠어요)[.?!？]?$", quotes[-1])
                  and not any(_DECISION_LANGUAGE.search(quote) for quote in quotes)):
                # An invitation alone does not establish that anyone accepted.
                kind = "discussion"
                anchored["text"] = quotes[-1]
                if _DECISION_LANGUAGE.search(topic):
                    topic = "제안"
        note = {"id": f"{unit_id}-n{index}", "unit_id": unit_id, "kind": kind,
                "topic": topic, **anchored}
        for field in ("problems", "goals", "opposing", "conditions"):
            values = value.get(field)
            if not isinstance(values, list) or len(values) > MAX_NOTES_PER_UNIT:
                raise InvalidNotes("missing_or_oversized_qualifiers")
            note[field] = [_anchored(item, spans) for item in values]
        notes.append(note)
    return {"notes": notes, "needs_check": concerns}


def _render(note):
    parts = [note["text"]]
    if note["problems"]:
        parts.append("문제: " + " / ".join(item["text"] for item in note["problems"]))
    if note["goals"]:
        parts.append("목표: " + " / ".join(item["text"] for item in note["goals"]))
    if note["opposing"]:
        parts.append("반대 근거: " + " / ".join(item["text"] for item in note["opposing"]))
    if note["conditions"]:
        parts.append("조건: " + " / ".join(item["text"] for item in note["conditions"]))
    return " · ".join(parts)


def _validate_plan(data, nodes):
    if not isinstance(data, dict):
        raise InvalidNotes("missing_plan")
    title = _text(data.get("title"), 100)
    overview = _text(data.get("overview"), 1200)
    groups = data.get("groups")
    if not isinstance(groups, list) or not groups:
        raise InvalidNotes("missing_groups")
    expected = {node["id"] for node in nodes}
    used = []
    normalized = []
    for group in groups:
        if not isinstance(group, dict):
            raise InvalidNotes("invalid_group")
        topic = _text(group.get("topic"), 100)
        refs = group.get("ids")
        if not isinstance(refs, list) or not refs or any(not isinstance(ref, str) for ref in refs):
            raise InvalidNotes("missing_ids")
        used.extend(refs)
        normalized.append({"topic": topic, "ids": refs})
    if len(used) != len(set(used)) or set(used) != expected:
        raise InvalidNotes("coverage_mismatch")
    return {"title": title, "overview": overview, "groups": normalized}


def _representative(items, count):
    if len(items) <= count:
        return items
    return [items[round(i * (len(items) - 1) / (count - 1))] for i in range(count)]


def _topic_preview(records, limit):
    topics = list(dict.fromkeys(note["topic"] for note in records))
    selected = []
    for topic in _representative(topics, 4):
        if len(" · ".join([*selected, topic])) <= limit:
            selected.append(topic)
    return " · ".join(selected)


def _evidence_title(records, proposed=None):
    # Agreement between two model outputs is not independent evidence.
    # A substring could drop a negation or the rest of a condition.
    labels = list(dict.fromkeys(note["topic"] for note in records if any(
        note["topic"] == ref["quote"] for ref in note["evidence"])))
    if proposed in labels:
        return proposed
    return labels[0] if len(labels) == 1 else "회의록"


def _batch_preview(records, groups):
    # Never promote an intermediate model headline into evidence. Use only
    # original note labels and complete source excerpts, in transcript order.
    # Use validated membership, not the model's group order. Avoid letting
    # one repeated subject occupy every excerpt when distinct groups exist.
    membership = {ref: i for i, group in enumerate(groups) for ref in group["leaves"]}
    heads = {}
    for note in records:
        heads.setdefault(membership[note["id"]], note)
    samples = _representative(list(heads.values()), 4)
    if len(samples) < 4:
        for note in reversed(_representative(records, 4)):
            if note not in samples:
                samples.append(note)
            if len(samples) == 4:
                break
    excerpts = []
    for note in records:
        if note not in samples:
            continue
        for ref in note["evidence"]:
            quote = ref["quote"]
            if quote not in excerpts and len("\n".join([*excerpts, quote])) <= MAX_TEXT_CHARS:
                excerpts.append(quote)
                break
    return _topic_preview(records, 100), "\n".join(excerpts)


def _separate_plan(nodes, by_note):
    # A rejected plan supplies no prose, even when its strings are well formed.
    records = [by_note[leaf] for node in nodes for leaf in node["leaves"]]
    return {"title": _evidence_title(records), "overview": _topic_preview(records, 1200),
            "groups": [{"topic": node["topic"], "ids": [node["id"]]} for node in nodes],
            "needs_check": ["주제를 합쳐 정리하지 못한 부분은 개별 논의와 후속 항목을 유지했습니다."]}


def _meeting_overview(overview, notes, source):
    # Some models describe their grouping instructions in place of a summary.
    meta = re.compile(r"그룹화|원문 (?:텍스트|그대로)|입력 id|근거 노트|JSON 형식", re.I)
    if not meta.search(overview) or meta.search(source):
        return overview
    sentences = [s for s in re.split(r"(?<=[.!?。])\s+", overview) if not meta.search(s)]
    if sentences:
        return " ".join(sentences)
    topics = list(dict.fromkeys(note["topic"] for note in notes if note["topic"] != "제안"))
    return " · ".join(_representative(topics, 4)) or notes[0]["text"]


def evidence_units(chunks, call_limit):
    """Allow an extraction, a merge and one retry of each per unit."""
    units = []
    for chunk in chunks:
        turns = chunk.splitlines()
        if len(set(turns)) <= MAX_NOTES_PER_UNIT:
            units.append(chunk)
            continue
        count = (len(turns) + MAX_NOTES_PER_UNIT - 1) // MAX_NOTES_PER_UNIT
        if len(units) + count > call_limit // 4:
            return chunks
        # Keep the same call count but give a trailing acknowledgement context.
        size, remainder = divmod(len(turns), count)
        start = 0
        for index in range(count):
            end = start + size + int(index < remainder)
            units.append("\n".join(turns[start:end]))
            start = end
    return units if len(units) <= call_limit // 4 else chunks


# Only explicit item labels justify rewriting the overview. "2번 했습니다."
# describes a count and must not be appended as a missing agenda item either.
_NUMBERED_ITEM = re.compile(
    r"^(?P<speaker>[^:\n]+):\s*(?P<number>\d+)\s*번\s*"
    r"(?P<label>안건|사업|의안|항목|과제|의제)[.。:]\s*(?P<body>.+)$"
)


def preserve_numbered_items(source, topics, overview):
    """Retain explicit agenda references even when extraction collapsed similar turns."""
    lines = [line for line in source.splitlines() if line.strip()]
    items = [match for line in lines if (match := _NUMBERED_ITEM.fullmatch(line))]
    if not items:
        return topics, overview

    # A homogeneous roll call has a lossless compact representation. Never
    # infer a continuous range or combine different speakers or conditions.
    first = items[0]
    numbers = [item["number"] for item in items]
    label = first["label"]
    if (len(items) == len(lines) and len(items) > 1 and len(set(numbers)) == len(items)
            and all((item["speaker"], item["label"], item["body"]) ==
                    (first["speaker"], label, first["body"]) for item in items)):
        grouped = []
        for start in range(0, len(numbers), MAX_NOTES_PER_UNIT):
            ids = ", ".join(f"{number}번" for number in numbers[start:start + MAX_NOTES_PER_UNIT])
            grouped.append(f"{label} ({ids}): {first['body']}")
        return grouped, f"{label} {len(numbers)}건 · {first['body']}"

    # In mixed meetings keep the generated structure and supplement missing
    # identifiers from the transcript. A reference to 21 must not match 1.
    # Match the entire label, allowing a grammatical particle only at its end.
    # Retain the exact token too, since a label can itself end in a particle.
    mentioned = set()
    for number, token in re.findall(r"(\d+)[ \t]*번[ \t]*([가-힣A-Za-z]+)(?!\w)", "\n".join(topics)):
        mentioned.add((number, token))
        mentioned.add((number, re.sub(r"(?:으로|에서|에게|은|는|이|가|을|를|의|에|로|도|만|과|와)$", "", token)))
    extra = [f"원문 · {item[0]}" for item in items if (item["number"], item["label"]) not in mentioned]
    return topics + list(dict.fromkeys(extra)), overview


def summarize_with_evidence(source, *, split_text, request, context, merge_chars, max_rounds, diagnostic,
                            final_context="", call_limit=128):
    """Extract grounded records, then group references without rewriting the records."""
    notes = []
    concerns = []
    chunks = list(split_text(source, max_chars=SOURCE_UNIT_CHARS))
    index = 0

    def extract(unit):
        nonlocal index
        index += 1
        unit_id = f"u{index}"
        spans = source_spans(unit)
        partial = request(
            prompts.extract(_json({"spans": spans}), unit_id, context,
                            max_notes=MAX_NOTES_PER_UNIT, max_chars=MAX_TEXT_CHARS),
            stage=f"partial-{index}", source=unit, schema=_notes_schema(spans),
            validate=lambda data: validate_notes(data, unit, unit_id, spans),
        )
        notes.extend(partial["notes"])
        for concern in partial["needs_check"]:
            if concern not in concerns:
                concerns.append(concern)

    for unit in evidence_units(chunks, call_limit):
        try:
            extract(unit)
        except StructuredOutputLimit:
            # Only retry the affected unit, once, at an existing line break.
            cuts = [m.start() for m in re.finditer("\n", unit)
                    if unit[:m.start()].strip() and unit[m.end():].strip()]
            if not cuts:
                raise
            cut = min(cuts, key=lambda pos: abs(2 * pos - len(unit)))
            diagnostic("output_limit_split", stage=f"partial-{index}", offset=cut)
            extract(unit[:cut])
            extract(unit[cut + 1:])
    by_note = {note["id"]: note for note in notes}
    nodes = [{"id": note["id"], "topic": note["topic"], "text": _render(note),
              "leaves": [note["id"]]} for note in notes]
    title = nodes[0]["topic"]
    overview = nodes[0]["text"]
    for round_index in range(max_rounds):
        if len(nodes) == 1:
            break
        def pack(*, titles_only):
            batches = []
            for node in nodes:
                # These are grouping previews; full records always remain in
                # memory. Even an individually large note is never truncated.
                item = {key: node[key] for key in ("id", "topic")}
                if not titles_only:
                    item["text"] = node["text"]
                if len(_json([item])) > merge_chars:
                    return []
                if not batches or len(batches[-1]) >= MAX_GROUPING_ITEMS or len(_json([*batches[-1], item])) > merge_chars:
                    batches.append([item])
                else:
                    batches[-1].append(item)
            return batches

        batches = pack(titles_only=False)
        if not batches or len(batches) >= len(nodes):
            batches = pack(titles_only=True)
            diagnostic("grouping_preview", round=round_index + 1, mode="titles_only")
        if not batches:
            raise failure_for_code("invalid_model_response")
        if len(batches) >= len(nodes):
            raise failure_for_code("invalid_model_response")
        by_id = {node["id"]: node for node in nodes}
        reduced = []
        for batch_index, batch in enumerate(batches, 1):
            if len(batch) == 1:
                reduced.append(by_id[batch[0]["id"]])
                continue
            body = _json(batch)
            prompt = prompts.merge(body, context, final_context if len(batches) == 1 else "")
            def validate_merge(data, batch=batch):
                plan = _validate_plan(data, batch)
                if round_index > 0 and len(batches) == 1:
                    plan["title"] = _evidence_title(notes, plan["title"])
                return plan

            plan = request(prompt, stage=f"merge-{round_index + 1}-{batch_index}", source=body, schema=_plan_schema(batch),
                           validate=validate_merge,
                           recover=lambda _data, batch=batch: _separate_plan(
                               [by_id[item["id"]] for item in batch], by_note))
            for concern in plan.get("needs_check", []):
                if concern not in concerns:
                    concerns.append(concern)
            title, overview = plan["title"], plan["overview"]
            planned = []
            for group_index, group in enumerate(plan["groups"], 1):
                leaf_set = {leaf for ref in group["ids"] for leaf in by_id[ref]["leaves"]}
                # Keep source chronology, independent of model-returned ID order.
                leaves = [note["id"] for note in notes if note["id"] in leaf_set]
                planned.append({"id": f"r{round_index + 1}b{batch_index}g{group_index}",
                                "topic": group["topic"], "text": group["topic"], "leaves": leaves})
            if len(batches) == 1:
                reduced.extend(planned)
            else:
                # One bounded parent per batch guarantees progress even when
                # the model correctly keeps every child topic separate.
                batch_leaves = {leaf for child in planned for leaf in child["leaves"]}
                records = [note for note in notes if note["id"] in batch_leaves]
                label, excerpts = _batch_preview(records, planned)
                reduced.append({"id": f"r{round_index + 1}b{batch_index}",
                                "topic": label, "text": excerpts,
                                "leaves": [note["id"] for note in records],
                                "children": planned})
        nodes = reduced
        # A single batch is a complete plan, including multiple final topics.
        if len(batches) == 1:
            break
    else:
        raise failure_for_code("invalid_model_response")
    topics = []
    for node in nodes:
        records = [by_note[ref] for ref in node["leaves"]]
        body = " / ".join(_render(note) for note in records)
        if len(body) > MAX_TEXT_CHARS and len(records) > 1:
            # A broad final grouping can hide an entire debate under one
            # heading. Restore the original topics without cutting evidence.
            topics.extend(f"{note['topic']}: {_render(note)}" for note in records)
        else:
            topics.append(f"{node['topic']}: {body}")
    topics, overview = preserve_numbered_items(source, topics, overview)
    result = {"title": title, "overview": _meeting_overview(overview, notes, source), "topics": topics,
              "decisions": list(dict.fromkeys(_render(note) for note in notes if note["kind"] == "decision")),
              "actions": list(dict.fromkeys(_render(note) for note in notes if note["kind"] == "action")),
              "needs_check": concerns}
    diagnostic("evidence_coverage", notes=notes, groups=nodes)
    return result
