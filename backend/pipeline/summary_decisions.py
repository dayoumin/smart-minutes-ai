"""Resolve explicit Korean revisions in transcript order, across chunk boundaries."""

import re
from dataclasses import dataclass

_MONEY = re.compile(r"(?<![\d,.])(\d{1,16}(?:,\d{3}){0,5})\s*(억|천만|백만|만|천)?\s*원(?!인|칙)")
_SCALE = {"억": 100000000, "천만": 10000000, "백만": 1000000, "만": 10000, "천": 1000, None: 1}
_SUBJECT = re.compile(r"([가-힣A-Za-z0-9 ]{2,32}?)(?:은|는|을|를|이|가)?\s*[:：]?$")
_BUDGET = re.compile(r"(?:비용|비|예산|금액|단가|가격)$")
_MODIFIER = re.compile(r"^(?:(?:앞서 정한|앞서|최종|기존|종전|처음|최초|다시|이전에 정한|당초)\s+)+")
_STATED = r"(?:합니다|했습니다|하였습니다|됐습니다|되었습니다|했어요|됐어요|했다|됐다)"
_END = re.compile(r"(취소|철회|폐기|부결|보류|확정|결정|승인|변경)(?:" + _STATED + r"|하겠습니다)[.!。]?$")
_PAST = re.compile(r"취소|철회|폐기|부결|보류|변경 전|제안|대신|에서.+(?:변경|조정|줄|낮)")
_UNSURE = re.compile(r"만약|경우|여부|조건|가정|[가-힣]면\s|[?？]")
_TASK_OUTCOME = re.compile(
    r"(?P<status>취소|보류|철회|완료|변경)(?:" + _STATED + r"|입니다|됨|함)?"
    r"[.!。]?$|마쳤(?:습니다|어요|다)[.!。]?$"
)


def _task_outcome(sentence):
    """Only a stated outcome can retire work. Plans and possibilities stay open."""
    if _UNSURE.search(sentence) or re.search(r"제안|검토\s*중|(?:취소|보류|철회|변경|완료)\s*하지", sentence):
        return None
    match = _TASK_OUTCOME.search(sentence)
    if match:
        return None if sentence[:match.start()].endswith("미") else match["status"] or "완료"
    # A commitment to cancel withdraws the request. A commitment to
    # complete it still leaves the work outstanding.
    decision = _END.search(sentence)
    if decision and decision[1] in ("취소", "철회", "보류"):
        return decision[1]
    if re.search(r"하지\s*마(?:세요|십시오)?[.!。]?$|없던\s*일로\s*합시다[.!。]?$|"
                 r"필요\s*없습니다[.!。]?$|하지\s*않겠습니다[.!。]?$|안\s*해도\s*됩니다[.!。]?$", sentence):
        return "취소"
    return None


_SENTENCES = re.compile(r"(?<=[.!?。])\s+|\n+")
_STATUS = re.compile(r"취소|철회|보류|부결|폐기")
_REQUEST = re.compile(
    r"(?P<name>[가-힣]{2,4}?)\s*(?:씨|님|팀장님|과장님)(?:은|는|께서는|,)?\s+"
    r"(?P<deadline>[월화수목금토일]요일)까지\s+(?P<task>.{2,70}?)\s*주세요[.!。]?$"
)


def _amount(match):
    return int(match[1].replace(",", "")) * _SCALE[match[2]]


def _compact(text):
    return re.sub(r"\s", "", text)


_STATED_OUTCOME = re.compile(r"(?:기로|것으로)\s*(?:결정|합의|의결|결의|확정)" + _STATED + r"[.!。]?$")


def closing_decision_check(segments, decisions, checks):
    """Offer one verbatim cross-check, never infer a decision from a suggestion."""
    tail = "\n".join(s.get("text") or "" for s in segments[-8:])
    sentences = re.split(r"(?<=[.!?。])(?=\s|\()|\n+", tail)
    recorded = [_compact(line) for line in [*decisions, *checks] if isinstance(line, str)]
    for sentence in reversed(sentences):
        sentence = sentence.strip()
        if re.search(r"정정|번복|철회|취소|보류|바뀌|변경|아니라", sentence):
            return None
        outcome = _STATED_OUTCOME.search(sentence)
        if not outcome:
            continue
        if (not 10 <= len(sentence) <= 200
                or re.search(r'지난|당시|예시|인용|만약|어제|이전|[“”‘’「」"]', sentence)):
            return None
        body = _compact(sentence[:outcome.start()])
        if len(body) < 4 or any(body in line for line in recorded):
            return None
        return f"결정사항과 대조할 원문 “{sentence}”"
    return None


_OPERATIONS = re.compile(r"공유|전달|제출|발송|회신|검토")


def _accepted_action(speaker, request):
    return f"{speaker} 수락 · “{request}”"


def _addresses_request(sentence, item):
    owner, operation, request = item
    # Keep scope words together: 부산 조사 자료 and 서울 조사 자료
    # must not match merely because both contain 자료.
    verb = _OPERATIONS.search(sentence)
    if verb and verb[0] != operation:
        return False
    subject = sentence[:verb.start()] if verb else re.split(
        r"취소|보류|완료|변경|철회|마쳤|하지|없던|필요|안\s*해도", sentence, maxsplit=1)[0]
    subject = re.sub(r"^(?:(?:앞서|방금|이미|해당)\s+)+", "", subject)
    subject = re.sub(r"^" + re.escape(owner) + r"(?:님|씨)?(?:이|가|은|는|의|,)?\s+", "", subject)
    subject = re.sub(r"(?:\s*요청|\s*부탁)?[은는을를이가]?\s*$", "", subject).strip()
    return len(subject) >= 2 and re.search(r"(?<!\w)" + re.escape(subject) + r"(?=[을를이가은는]?\s|$)", request)


def _accepted_requests(text):
    """Keep short, directly accepted requests in the speaker's own wording."""
    previous = None
    pending = []
    retired = set()
    for line in text.splitlines():
        speaker, sep, body = line.partition(": ")
        for sentence in _SENTENCES.split(body if sep else line):
            if not pending or not _task_outcome(sentence):
                continue
            # Neither the same speaker nor the same verb identifies a task.
            matched = [item for item in pending if _addresses_request(sentence, item)]
            owners = [item for item in matched if item[0] in sentence]
            if owners:
                matched = owners
            if re.match(r"^(?:(?:앞서|방금)\s*)?(?:그|이|해당)?\s*(?:건|요청|부탁|업무)[은는을를]?\s+"
                        r"(?:이미\s*)?(?:취소|철회|변경|보류|완료|마쳤)", sentence):
                matched = pending[-1:]
            if len(matched) == 1:
                pending.remove(matched[0])
                retired.add(matched[0])
        if (not sep or not speaker or speaker in {"UNKNOWN", "참석자"} or len(speaker) > 50):
            previous = None
            continue
        if (previous and previous[0] != speaker
                and re.fullmatch(r"(?:네|예)[,，]?\s*그렇게\s*하겠습니다[.!。]?", body)):
            pending.append((speaker, previous[1], previous[2]))
        request = re.fullmatch(
            r"[^.!?。]{2,120}?(공유|전달|제출|발송|회신|검토)(?:를|을)?\s*부탁드(?:리겠습니다|립니다)[.!。]?", body)
        previous = (speaker, request[1], body) if request else None
    return pending, retired.difference(pending)


_WEEKDAY = re.compile(r"[월화수목금토일]요일")


@dataclass(frozen=True)
class Assignment:
    subject: str
    work: str
    owner: str
    deadline: str
    quote: str

    def mentions(self, text):
        return bool(re.search(r"(?<!\w)" + re.escape(self.subject), text)) and self.work in text

    def matches_action(self, text):
        """Allow only the assignment itself, without additional qualifiers."""
        body = re.sub(r"^[가-힣]{2,4}\s*(?:[:·]|(?:씨|님|팀장님|과장님)(?:은|는|께서는|,)?)\s*", "", text)
        body = re.sub(r"[월화수목금토일]요일까지\s*", "", body).strip()
        return bool(re.fullmatch(re.escape(self.subject) + r"[을를]?\s*" + re.escape(self.work)
                                 + r"(?:해\s*주세요|하기)?[.!。]?", body))


def _requests(text):
    """Track the full object and operation, including parallel assignments."""
    pending = []
    retired = []
    for line in text.splitlines():
        for sentence in _SENTENCES.split(re.sub(r"^[^:]{1,50}: ", "", line)):
            match = _REQUEST.fullmatch(sentence)
            if match and not _UNSURE.search(sentence):
                parts = re.fullmatch(r"(.+?)[을를]\s+(\S+?)해", match["task"])
                subject, work = parts.groups() if parts else (match["task"], "")
                if len(subject) < 2:
                    continue
                item = Assignment(subject, work, match["name"], match["deadline"], sentence)
                if item not in pending:
                    pending.append(item)
            elif _task_outcome(sentence):
                matches = [a for a in pending if a.mentions(sentence)]
                if not matches and re.fullmatch(
                        r"(?:(?:앞서|방금)\s*)?(?:그|이|해당|앞의)\s*(?:건|일|업무|요청|작업|지시)[은는을를]?\s*"
                        r"(?:이미\s*)?(?:취소|보류|철회|완료|마쳤|변경)(?:했|합|됐|되었)?(?:습니다|니다|다)[.!。]?", sentence):
                    matches = pending[-1:]
                owners = [a for a in matches if a.owner in sentence]
                if len(owners or matches) == 1:
                    previous = (owners or matches)[0]
                    pending.remove(previous)
                    retired.append(previous)
    return pending, retired


@dataclass(frozen=True)
class _Event:
    subject: str
    value: int | None
    quote: str
    status: str

    @property
    def cancelled(self):
        return self.status in ("취소", "철회", "폐기", "부결", "보류")


def _events(text):
    for line in text.splitlines():
        for sentence in _SENTENCES.split(re.sub(r"^[^:]{1,50}: ", "", line)):
            sentence = sentence.strip()
            end = _END.search(sentence)
            if not end or len(sentence) > 140 or _UNSURE.search(sentence):
                continue
            body = sentence[:end.start()].strip()
            matches = list(_MONEY.finditer(body))
            prefix = body[:matches[0].start()].strip() if matches else body
            subject = _SUBJECT.fullmatch(_MODIFIER.sub("", prefix))
            if not subject:
                continue
            # Keep scope words (부산 인쇄비 and 서울 인쇄비 are independent).
            name = _compact(subject[1])
            if not matches:
                if re.search(r"(은|는|을|를|이|가)$", prefix):
                    yield _Event(name, None, sentence, end[1])
                continue
            if not _BUDGET.search(name) or not re.fullmatch(r"(?:으로|로|은|는|을|를|이|가)?\s*(?:다시|최종)?", body[matches[-1].end():].strip()):
                continue
            if len(matches) > 1:
                if len(matches) != 2 or body[matches[0].end():matches[1].start()].strip() != "에서":
                    continue
                yield _Event(name, _amount(matches[0]), sentence, "변경 전")
            yield _Event(name, _amount(matches[-1]), sentence, end[1])


class DecisionHistory:
    """A subsequent mention alone never supersedes a decision."""

    def __init__(self, text):
        self.requests, self.retired_requests = _requests(text)
        self.accepted, retired_accepted = _accepted_requests(text)
        self.retired_actions = {_accepted_action(speaker, request) for speaker, _, request in retired_accepted}
        self.amounts = {_amount(m) for m in _MONEY.finditer(text)}
        self.events = list(_events(text))
        # Only substitute source statements when every occurrence of that
        # status is an explicit, parsed decision. Leave ambiguous prose alone.
        self.explicit = {status for status in set(_STATUS.findall(text))
                         if text.count(status) == sum(e.status == status for e in self.events)}
        self.latest = {}
        self.retired = {}
        confirmed = {}
        for event in self.events:
            key = (event.subject, event.value)
            if event.cancelled or event.status == "변경 전":
                self.retired[key] = event
            else:
                if event.value is not None:
                    # A final amount supersedes earlier approvals for this exact
                    # scope, even when the speaker never said "취소".
                    amounts = confirmed.setdefault(event.subject, {})
                    if "최종" in event.quote:
                        for value, previous in amounts.items():
                            self.retired.setdefault((event.subject, value), previous)
                    amounts[event.value] = event
                self.retired.pop(key, None)
                self.retired.pop((event.subject, None), None)
            self.latest[event.subject] = event
        self.current = [
            event for event in self.latest.values()
            if event.value is not None and not event.cancelled
            and ("최종" in event.quote or any(name == event.subject for name, _ in self.retired))
        ]

    @property
    def prompt(self):
        if not self.retired and not self.current:
            return ""
        selected = set(self.current) | set(self.retired.values())
        lines = list(dict.fromkeys(e.quote for e in self.events if e in selected))
        return "변경 관련 원문입니다. 보류와 취소를 구분하고 최종 결정만 현재 결정으로 쓰세요.\n" + "\n".join(lines[-8:]) + "\n"

    def _matches(self, line, event):
        compact = _compact(line)
        if event.subject not in compact:
            return False
        if any(event.subject in name and name != event.subject and name in compact for name in self.latest):
            return False
        return event.value is None or any(_amount(m) == event.value for m in _MONEY.finditer(line))

    def outdated(self, line, *, decision=False):
        if _PAST.search(line) and not re.search(r"(?:최종|다시)\s*확정", line):
            return False
        for event in self.retired.values():
            if not self._matches(line, event):
                continue
            if event.value is not None:
                return True
            if decision and _BUDGET.search(event.subject) and _MONEY.search(line):
                return True
            # Merely discussing a deferred subject (e.g. safety around night
            # entry) does not assert that it was approved.
            if re.search(re.escape(event.subject) + r"(?:은|는|이|가|을|를|:)?(?:확정|승인|시행|진행하기로)", _compact(line)):
                return True
        return False

    def wrong_status(self, line):
        for event in self.latest.values():
            if not event.cancelled or event.value is not None:
                continue
            # A stand-alone postponement must not turn into a cancellation
            # when the model joins two agenda items in a single sentence.
            other = "취소|철회|폐기|부결" if event.status == "보류" else "보류"
            if re.search(re.escape(event.subject) + r"(?:은|는|이|가|을|를|:)?(?:" + other + ")", _compact(line)):
                return True
        return False

    def conflicts(self, text):
        for line in _SENTENCES.split(text):
            if self.wrong_status(line) or self.outdated(line) or any(_amount(m) not in self.amounts for m in _MONEY.finditer(line)):
                return True
        return False

    def include_revisions(self, sections):
        """Attach exact change evidence even when the topic model omits the outcome."""
        for event in self.current:
            changes = [e.quote for e in self.retired.values() if e.subject == event.subject]
            if not changes:
                continue
            quotes = list(dict.fromkeys([*changes, event.quote]))
            match = next((section for section in sections if event.subject in _compact(section["topic"])), None)
            if match is None:
                match = next((section for section in sections if event.subject in _compact(section["summary"])), None)
            if match is None:
                sections.append({"topic": event.subject, "summary": event.quote, "evidence": quotes, "actions": []})
                continue
            if not self._matches(match["summary"], event):
                match["summary"] = (match["summary"] + " " + event.quote).strip()
            for quote in quotes:
                if not any(quote in cited for cited in match["evidence"]):
                    match["evidence"].append(quote)

    def align_actions(self, actions, required):
        """Apply the same retirements to summary and topics, adding only relevant tasks."""
        result = []
        known = self.requests + self.retired_requests
        for line in actions:
            if not isinstance(line, str) or line.strip() in self.retired_actions:
                continue
            matches = [a for a in self.requests if a.matches_action(line)]
            if len(matches) == 1 and len(_WEEKDAY.findall(line)) <= 1:
                task = matches[0]
                owners = {a.owner for a in known if a.owner in line}
                days = _WEEKDAY.findall(line)
                if len(owners) <= 1 and ((days and task.deadline not in days)
                                         or (owners and task.owner not in owners)):
                    line = task.quote
            elif not matches and any(a.matches_action(line) and a.owner in line and a.deadline in line
                                     for a in self.retired_requests):
                continue
            if line not in result:
                result.append(line)
        for task in required:
            if not any(task.owner in line and task.deadline in line and task.mentions(line) for line in result):
                result.append(task.quote)
        return result

    def reconcile(self, summary):
        decisions = []
        for line in summary.get("decisions", []):
            if not isinstance(line, str):
                continue
            parts = []
            sentences = _SENTENCES.split(line)
            for sentence in sentences:
                if self.outdated(sentence, decision=True):
                    continue
                statuses = set(_STATUS.findall(sentence))
                if (statuses and statuses <= self.explicit and _END.search(sentence)
                        and not re.search(r"확정|승인|합의|및|그리고|하되|결정|진행|[,;]", sentence)):
                    # Preserve the actual object and status instead of a merged
                    # model claim like "A and B were both cancelled".
                    continue
                parts.append(sentence)
            if parts:
                decisions.append(line if len(parts) == len(sentences) else " ".join(parts))
        for event in self.retired.values():
            if (event.cancelled and not any(
                    self._matches(line, event) and event.status in line for line in decisions)):
                decisions.append(event.quote)
        for event in self.current:
            if not any(self._matches(line, event) for line in decisions):
                decisions.append(event.quote)
        actions = self.align_actions(summary.get("actions", []), self.requests)
        for speaker, task, request in self.accepted:
            if not any(request in line or (speaker in line and task in line and "수락 ·" not in line)
                       for line in actions):
                actions.append(_accepted_action(speaker, request))
        return {**summary, "decisions": list(dict.fromkeys(decisions)), "actions": actions}
