"""One request-local view of the saved minutes. No cross-meeting cache."""

import re

from pipeline.summary_context import agenda_excerpts, compact_notes, related_notes, select_excerpts, source_budget
from pipeline.summary_decisions import DecisionHistory


_CONFIRMED = re.compile(r"(?:확정|승인|의결|가결|합의|채택|수락|철회|취소|보류|지시|배정)(?:했|됐|되었|하고|함|합니)|하기로|맡겠|하겠습니다")
_REQUEST = re.compile(r"(?:요청|당부|권고|제안|질의)(?:했습니다|하였습니다|했다|함|하셨습니다)[.!。]?$")
_PROPOSAL = re.compile(r"(?:제안|의견)(?:이|도)\s*(?:있었습니다|나왔습니다|제기됐습니다|있었다|나왔다)[.!。]?$")
_NO_DEADLINE = re.compile(
    r"(?:마감\s*기한|마감일|기한|마감)(?:은|는|이|가)?\s*(?:(?:명시|정해)되지\s*않|정해지지\s*않|없|미정|미지정)"
    r"(?:았|었)?(?:음|다|습니다|입니다)?(?=[.!?。]?$)"
)
_STANDARD = ["보고 개요", "주요 논의", "결정사항", "후속 조치", "확인 필요"]
_CORRECTION = re.compile(r"정정|취소|연기|변경|철회|잘못\s*(?:말|전달|안내)|미루|미뤄|앞당|번복|오류|수정|아니라|말고")
_QUOTED = re.compile(r"작년|지난|당시|과거|이전|예시|예를 들어|인용|읽어|읽겠|가정|만약|[“”‘’\"]")


def _unconfirmed(text: str, field: str) -> bool:
    # Check the main statement, not a goal appended by the extraction stage.
    claim = text.split(" · ", 1)[0].strip()
    if _CONFIRMED.search(claim) or " 수락 · " in text:
        return False
    if field == "decisions" and _REQUEST.search(claim):
        return True
    return any(_PROPOSAL.search(sentence) for sentence in re.split(r"(?<=[.!?。])\s+", claim))


def _lines(items):
    if not isinstance(items, list):
        return []
    return list(dict.fromkeys(s.strip() for s in items if isinstance(s, str) and s.strip()))


class MeetingFacts:
    """Rebuild from the current transcript and existing summary on each operation.

    The same fields survive browser sync and export. Never read a previous
    report back as input, and never mutate saved or caller-owned data.
    """

    def __init__(self, transcript, summary, *, history=None, topics=None, speakers=None):
        self.transcript = transcript
        self.history = history or DecisionHistory(transcript)
        source = summary if isinstance(summary, dict) else {}
        self.supplied = {key for key in ("decisions", "actions")
                         if isinstance(source.get(key), list) and all(isinstance(s, str) for s in source[key])}
        manual = source.get("summary_edited") is True
        self.notes = ({key: list(source.get(key) or []) for key in ("decisions", "actions")}
                      if manual else self.history.reconcile({key: source[key] for key in self.supplied}))
        for key in ("overview", "topics", "needs_check"):
            if key in source:
                self.notes[key] = source[key]
        pending = []
        for key in ("decisions", "actions"):
            kept = []
            for line in self.notes[key]:
                if not manual and _unconfirmed(line, key):
                    pending.append(line)
                else:
                    kept.append(line)
            self.notes[key] = kept
        if pending or self.history.current:
            checks = _lines(source.get("needs_check"))
            if self.history.current:
                checks = [s for s in checks if not re.match(
                    r"^회의(?:의|에서)?\s*(?:구체적(?:인)?\s*)?(?:결론|결정사항)(?:이나 확정된 향후 일정)?이 없", s)]
            self.notes["needs_check"] = _lines([*checks, *pending])
        self.topics = self.align_topics(topics or [])
        self.speakers = speakers or []
        self.status = source.get("generation_status") or {}

    def align_topics(self, sections):
        """A named task with an explicit weekday outranks a missing-deadline claim."""
        aligned = []
        for item in sections:
            if not isinstance(item, dict) or not isinstance(item.get("summary"), str):
                aligned.append(item)
                continue
            title = item.get("topic") or ""
            quotes = item.get("evidence") or []
            required = [a for a in self.history.requests if a.mentions(title)
                        or (a.quote in quotes and a.work and a.work in title)]
            parts = re.split(r"(?<=[.!?。])\s+", item["summary"])
            changed = False
            for i, line in enumerate(parts):
                # Only repair a reassignment when source quotes identify both
                # the old and new instruction for the same task.
                revised = [task for task in required if task.quote in quotes
                           and task.subject in line.replace("의 ", " ") and any(
                    old.quote in quotes and old.owner in line
                    and (old.subject, old.work) == (task.subject, task.work)
                    and old.owner != task.owner for old in self.history.retired_requests)]
                if (len(revised) == 1 and revised[0].owner not in line
                        and re.search(r"이전되|넘어갔|변경되|담당하게", line)):
                    parts[i] = revised[0].quote
                    changed = True
                    continue
                if not _NO_DEADLINE.search(line):
                    continue
                matches = [task.deadline for task in self.history.requests
                           if task.owner in line and task.mentions(line)]
                if len(matches) == 1:
                    parts[i] = _NO_DEADLINE.sub(f"기한은 {matches[0]}까지입니다", line)
                    changed = True
            aligned_item = {**item, "summary": " ".join(parts)} if changed else item
            if required or isinstance(item.get("actions"), list):
                actions = self.history.align_actions(item.get("actions") or [], required)
                aligned_item = {**aligned_item, "actions": actions}
            aligned.append(aligned_item)
        return aligned

    def inputs(self, context, *, local_file, focus="", participants=False, topics=False):
        budget = source_budget(self.transcript, local_file=local_file, overhead=len(context.encode("utf-8")) // 3)
        limit = min(12000, budget // 3 if participants else budget * 2 // 3)
        if topics:
            # Spend the previous topic list's share on first-hand evidence.
            extra = budget // 12
            excerpts = agenda_excerpts(self.transcript, min(12000, limit + extra), focus)
            if excerpts:
                notes = {k: v for k, v in self.notes.items() if k != "topics"}
                return compact_notes(notes, budget // 4 - extra), excerpts
        return compact_notes(self.notes, budget // 4), select_excerpts(self.transcript, limit, focus)

    def topic_notes(self):
        return related_notes(self.topics, "topic", 400)

    def speaker_notes(self):
        return related_notes(self.speakers, "display_name", 300)

    def outcomes(self, template):
        if template.get("id") != "standard-minutes" or template.get("builtIn") is False:
            return {}
        return {title: "\n".join(_lines(self.notes[key]))
                for title, key in (("결정사항", "decisions"), ("후속 조치", "actions"))
                if key in self.supplied and title in (template.get("sections") or [])}

    def report_sections(self, template):
        """Only the built-in report can be assembled without model prose."""
        overview = self.notes.get("overview")
        if (template.get("id") != "standard-minutes" or template.get("builtIn") is not True
                or template.get("sections") != _STANDARD or template.get("tone") != "report"
                or template.get("detailLevel") != "standard"
                or not isinstance(overview, str) or not overview.strip()
                or len(self.supplied) != 2 or not self.topics
                or not isinstance(self.status, dict)
                or any(self.status.get(key, "completed") != "completed" for key in ("summary", "topic_sections"))):
            return []
        discussion = []
        for item in self.topics:
            if not isinstance(item, dict):
                return []
            title, body = item.get("topic"), item.get("summary")
            if not all(isinstance(v, str) and v.strip() for v in (title, body)):
                return []
            discussion.append(f"{title.strip()}\n{body.strip()}")
        discussion.extend(self._missing_dates("\n".join([overview, *discussion, *self.outcomes(template).values()])))
        values = {"보고 개요": overview.strip(), "주요 논의": "\n\n".join(_lines(discussion)),
                  **self.outcomes(template), "확인 필요": "\n".join(_lines(self.notes.get("needs_check") or []))}
        return [{"title": title, "content": values[title]} for title in _STANDARD if values[title]]

    def _missing_dates(self, existing):
        # Retain short, unambiguous source turns verbatim. A second mention
        # or subsequent revision is not resolved by this excerpt rule.
        turns = [line.partition(": ") for line in self.transcript.splitlines()]
        if "다음 회의" not in existing and self.transcript.count("다음 회의") == 1:
            match = re.search(r"(?:^|[.!?。]\s+|: )(다음 회의[는가]?\s*[월화수목금토일]요일\s*"
                              r"(?:오전|오후)\s*\d{1,2}시(?:\s*\d{1,2}분)?입니다[.。]?)\s*$", self.transcript)
            if match and not _QUOTED.search("\n".join(t[2] for t in turns[-2:])):
                yield match[1]
        for i in range(2, len(turns) - 1):
            speaker, _, question = turns[i]
            period = re.fullmatch(r"(연말|연초|월말|월초|상반기|하반기)\s*예정이신가요[?？]", question)
            if not period or period[1] in existing or self.transcript.count(period[1]) != 2:
                continue
            respondent, _, reply = turns[i + 1]
            if (speaker == respondent or speaker != turns[i - 2][0] or respondent != turns[i - 1][0]
                    or period[1] not in turns[i - 1][2]
                    or not re.fullmatch(r"(?:네|예)[, ]*(?:그렇습니다|맞습니다)[.!。]?", reply)
                    or not re.fullmatch(r"[^.?!]{2,100}예상하시나요[?？]", turns[i - 2][2])
                    or _QUOTED.search("\n".join(t[2] for t in turns[i - 2:i + 2]))
                    or _CORRECTION.search("\n".join(t[2] for t in turns[i + 2:]))):
                continue
            yield "예상 시점에 관한 발언\n" + "\n".join(
                f"{name}: {text}" for name, _, text in turns[i - 2:i + 2])
