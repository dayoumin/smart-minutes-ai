"""Bounded, chronological source excerpts for local meeting generation."""

import json
import re


_BOUNDARY = re.compile(r"(?<=[.!?。])\s+")
_REVISION = re.compile(r"취소|철회|번복|부결|보류|폐기|정정|대신|최종|변경|다시\s*확정")
_RESULT = re.compile(r"확정|결정|합의|승인|미정|마감|까지|맡아|주세요|담당|하기로|완료|다음\s*회의")
_WORD = re.compile(r"[가-힣A-Za-z0-9]{2,}")
_NEW_SUBJECT = re.compile(
    r"^(?:(?:자|그리고|그럼|그러면|이제)[, ]+)*"
    r"(?:(?:다음|두\s*번째|세\s*번째|다른|새로운)\s*(?:안건|주제|질문|질의)(?:은|는|으로|로|입니다|[ :,.]|$)"
    r"|또\s*한\s*가지는)"
)
_HANDOFF = re.compile(r"(?:^|[.?!]\s*)다음은\s+.{1,60}질의하시겠")
_DISCUSSION = re.compile(r"예상|예정|검토|준비|개발|우려|계획|부탁|요청|확대|수요|당부|걱정|[0-9]+시")
_MIN_BLOCK = 160


def _body(line: str) -> str:
    return re.sub(r"^.{1,40}?: ", "", line).strip()


def _opening(lines: list[str]) -> int:
    """Skip procedural hand-offs and bare headings before the actual subject."""
    for i, line in enumerate(lines):
        body = _body(line)
        if _HANDOFF.search(body) or _NEW_SUBJECT.fullmatch(body.rstrip(" .!?")):
            continue
        return i
    return 0


def source_budget(text: str, *, local_file: bool, overhead: int = 0) -> int:
    # Estimate only. The file backend opens 8192 tokens. Ollama's active window
    # varies by machine; leave space for instructions and output on a 4K runner.
    density = len(text.encode("utf-8")) / max(1, len(text))
    available = max(1000, (5600 if local_file else 2600) - overhead)
    return int(available * 3 / max(1, density))


def _utterances(text: str, limit: int):
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if len(line) <= limit:
            yield line
            continue
        speaker = re.match(r"^.{1,40}?: ", line)
        prefix = speaker[0] if speaker else ""
        for sentence in _BOUNDARY.split(line[len(prefix):]):
            # Avoid cutting a normal sentence; hard split only an oversized turn.
            size = limit - len(prefix)
            for start in range(0, len(sentence), size):
                yield prefix + sentence[start:start + size]


def select_excerpts(text: str, limit: int, focus: str = "", *, agenda=False) -> str:
    """Keep related changes, then sample the whole meeting, in original order."""
    if len(text) <= limit:
        return text
    if limit < 80:
        lines = [s for s in _BOUNDARY.split(text) if len(s) <= limit]
    else:
        size = min(350, max(72, limit // (2 if agenda else 6)))
        lines = list(_utterances(text, size))
    if not lines:
        return ""
    words = set(_WORD.findall(focus.lower()))
    scores = []
    for line in lines:
        hit = any(word in line.lower() for word in words)
        score = 8 * hit + 4 * bool(_REVISION.search(line)) + 2 * bool(_RESULT.search(line))
        if agenda:
            score += min(3, len(_DISCUSSION.findall(line)))
        scores.append(score)

    chosen = set()
    seen = set()
    remaining = limit

    def take(i):
        nonlocal remaining
        if i < 0 or i >= len(lines) or lines[i] in seen:
            return
        cost = len(lines[i]) + (5 if chosen else 0)
        if cost <= remaining:
            chosen.add(i)
            seen.add(lines[i])
            remaining -= cost

    if agenda:
        first = _opening(lines)
        take(first)
        if (first + 1 < len(lines) and _body(lines[first]).endswith(("?", "까요", "나요"))
                and len(lines[first + 1]) <= min(100, limit // 4)):
            take(first + 1)
    ranked = sorted(range(len(lines)), key=lambda i: (-scores[i], -i))
    # Don't let a long block of repeated decisions displace all other subjects.
    for i in ranked:
        if scores[i] < (3 if agenda else 4) or remaining < limit // 2:
            break
        take(i)
    bins = min(len(lines), max(3, min(16, limit // 180)))
    for b in range(bins):
        start, end = b * len(lines) // bins, (b + 1) * len(lines) // bins
        take(max(range(start, end), key=lambda i: (scores[i], -abs(i - (start + end - 1) / 2))))
    for i in sorted(chosen):
        if scores[i] >= 4:
            take(i - 1)
            take(i + 1)
    for i in ranked:
        if remaining < 6:
            break
        take(i)
    parts = []
    previous = -1
    for i in sorted(chosen):
        if parts and previous + 1 != i:
            parts.append("...")
        parts.append(lines[i])
        previous = i
    return "\n".join(parts)


def agenda_excerpts(text: str, limit: int, focus: str = "") -> str | None:
    """Keep explicit agenda changes visible without extra model calls."""
    lines = [line for line in text.splitlines() if line.strip()]
    blocks = [[]]
    for index, line in enumerate(lines):
        body = _body(line)
        handoff = index + 1 < len(lines) and _HANDOFF.search(body)
        if blocks[-1] and (_NEW_SUBJECT.match(body) or handoff):
            blocks.append([])
        blocks[-1].append(line)
    if not 2 <= len(blocks) <= 7:
        return None

    sources = ["\n".join(block) for block in blocks]
    labels = [f"[구간 {i + 1}]\n" for i in range(len(sources))]
    available = limit - sum(map(len, labels)) - len(labels) + 1
    if available < _MIN_BLOCK * len(sources):
        return None

    # Keep a minimum even for an unrelated block: it may contain a revision.
    parts = [""] * len(sources)
    words = set(_WORD.findall(focus.lower()))
    weights = [len(block) * (2 if any(word in block.lower() for word in words) else 1)
               for block in sources]
    remaining = sum(weights)
    for count, i in enumerate(sorted(range(len(sources)), key=lambda i: len(sources[i]))):
        left = len(sources) - count
        spare = available - _MIN_BLOCK * left
        budget = _MIN_BLOCK + spare * weights[i] // remaining
        if len(sources[i]) <= available // left:
            budget = len(sources[i])
        excerpt = select_excerpts(sources[i], budget, focus, agenda=True)
        parts[i] = labels[i] + excerpt
        available -= len(excerpt)
        remaining -= weights[i]
    return "\n".join(parts)


def compact_notes(summary: dict, limit: int) -> str:
    """Avoid recursively passing previous reports, topic and participant payloads."""
    notes = {}
    for key, share in (("decisions", 3), ("actions", 3), ("overview", 2), ("topics", 3), ("needs_check", 1)):
        value = summary.get(key)
        if isinstance(value, list):
            value = "\n".join(item for item in value if isinstance(item, str))
        if isinstance(value, str) and value.strip():
            notes[key] = select_excerpts(value, limit * share // 12)
    return json.dumps(notes, ensure_ascii=False)


def related_notes(items: list[dict] | None, label: str, limit: int) -> str:
    lines = [f"{item.get(label) or item.get('speaker') or ''}: {item.get('summary') or ''}"
             for item in items or [] if isinstance(item, dict)]
    return select_excerpts("\n".join(lines), limit) or "[]"
