"""Check status claims in newly generated topics against Korean source turns."""

import re


_START = re.compile(
    r"(?:네[, ]+)?(?:이제\s*)?(?:곧\s*)?(?:진행|착수|시작)(?:을)?\s*"
    r"(?:할\s*(?:겁니다|예정입니다|계획입니다|것입니다)|예정입니다)[.!。]?"
)
_ACTIVE = re.compile(r"(?:진행|추진|개발|수집)\s*중|(?:진행|착수|시작|완료)(?:했|됐|하였|되었|함|됨|입니다|[.!。]?$)")
_DECIDED = re.compile(r"(?<!미)(?:선택|채택|확정|결정|승인)(?:되었|됐|했|하였|합|함|됨|한다|이다|입니다|[.!。]?$)|하기로\s*했")
_CLAIM = re.compile(
    r"(?P<subject>\b[가-힣A-Za-z0-9]{2,32})\s+"
    r"(?:(?:진행|추진)\s*중(?=이(?:며|고|다)|입니다|임\b|[.,。]?$)"
    r"|(?:완료|착수|시작)(?:됐습니다|되었습니다|했습니다|됐다|했다|됨|함)(?=[.!。]?$))"
)
_TENTATIVE = re.compile(r"[?？]|여부|가정|만약|경우|했는지|됐는지|인지|아니|않|예정|계획|예상|라고\s*하면")
_OPTION = re.compile(r"([가-힣]{2,20})는\s*(?:방법|방식|방안)")
_UNDER_REVIEW = re.compile(r"([가-힣]{2,20}?)(?:은|는|이|가)\s*(?:아직\s*)?(?:검토\s*단계|미정)")
_SENTENCE = re.compile(r"(?<=[.!?。])\s+|\n+")
_WORDS = re.compile(r"[가-힣a-zA-Z0-9]{2,}")
_RESULT_REF = re.compile(r"^(?:(?:혹시|그러면|그럼|보통|나중에|이|그|해당)\s+)*결과(?:물)?(?:은|는|이|가|를|을|\s)")
_GENERIC = {"진행", "사업", "추진", "현황", "상황", "확인", "예정", "관련", "결과", "계획", "문의", "질의",
            "방식", "방법", "방안", "검토", "논의", "단계", "아직", "의견", "안건", "선택", "결정", "확정"}


def _terms(text):
    words = {re.sub(r"(?<=[가-힣]{2})[은는이가을를]$", "", w) for w in _WORDS.findall(text)}
    return words - _GENERIC


def _start_exchange(turns, title):
    """A question about ongoing work isn't an assertion. Require a direct answer."""
    terms = _terms(title)
    head = next((w for w in _WORDS.findall(title) if _terms(w)), "")
    matches = []
    for i, (speaker, question) in enumerate(turns[:-1]):
        respondent, answer = turns[i + 1]
        if (speaker == respondent or {speaker, respondent} & {"", "UNKNOWN", "참석자"}
                or not _START.fullmatch(answer) or not re.search(r"진행\s*중|시작했|착수했|완료됐", question)
                or not re.search(r"[?？]|궁금합니다", question)):
            continue
        shared = terms & _terms(question)
        if len(shared) < 2 or not shared.intersection(_terms(head)):
            continue
        matches.append((i, shared))
    if len(matches) != 1:
        return None
    start, shared = matches[0]
    # A conflicting statement is enough to abstain, even if the same turn
    # also mentions a planned next step.
    for index, (_, body) in enumerate(turns):
        if index == start:
            continue
        for line in _SENTENCE.split(body):
            if not (_ACTIVE.search(line) or re.search(r"취소|철회|보류|정정", line)):
                continue
            overlap = shared & _terms(line)
            if overlap == {"조사"} and "사업" in line and len(shared) >= 3:
                continue
            if overlap or (index > start and re.search(r"방금|앞서|그\s*건|해당\s*사업|정정", line)):
                return None
    return start, shared


def _followup(turns, start, estimates, accepted):
    """Only a continuous exchange about the expected result and its delivery."""
    asker, owner = turns[start][0], turns[start + 1][0]
    pairs = []
    for i in range(start + 2, min(start + 10, len(turns) - 1), 2):
        if turns[i][0] != asker or turns[i + 1][0] != owner:
            break
        pairs.append((turns[i][1], turns[i + 1][1]))
    if pairs and re.match(r"^(?:이제\s*)?할\s*예정", pairs[0][0]) and pairs[0][1].startswith(("네", "예")):
        pairs.pop(0)
    if len(pairs) < 2 or not _RESULT_REF.match(pairs[0][0]):
        return None
    question, answer = pairs[1]
    period = next((p for p in estimates if p in pairs[0][1] and re.fullmatch(
        re.escape(p) + r"(?:까지|쯤|로|에)?\s*예정이신가요[?？]", question)), None)
    if not period or not re.fullmatch(r"(?:네|예)[, ]*(?:그렇습니다|맞습니다)[.!。]?", answer):
        return None
    action = ""
    if len(pairs) >= 3:
        request, reply = pairs[2]
        if (_RESULT_REF.match(request) and (owner, "공유", request) in accepted
                and re.fullmatch(r"(?:네|예)[,，]?\s*그렇게\s*하겠습니다[.!。]?", reply)):
            action = f"{owner} 수락 · “{request}”"
    return period, question, answer, action


def _align_start(section, turns, estimates, accepted):
    match = _start_exchange(turns, section["topic"])
    if not match:
        return
    start, shared = match
    answer = turns[start + 1][1]
    sentences = _SENTENCE.split(section["summary"])
    changed = False
    for i, sentence in enumerate(sentences):
        claim = _CLAIM.search(sentence)
        if (not claim or not shared.intersection(_terms(claim["subject"]))
                or re.search(r"[?？]|여부|인지|아니|않|당시|과거|기존|면\s|라면|질문|질의|했는지", sentence)):
            continue
        # Preserve other clauses, including delivery dates, in the same sentence.
        suffix = "진행 예정" if claim[0].endswith("중") else "착수 예정입니다"
        sentences[i] = sentence[:claim.end("subject")] + " " + suffix + sentence[claim.end():]
        changed = True
    if changed:
        section["summary"] = " ".join(sentences)
    if changed or not re.search(r"착수|진행\s*예정|시작", section["summary"]):
        section["evidence"].append(answer)
    followup = _followup(turns, start, estimates, accepted)
    if followup:
        period, question, reply, action = followup
        if period not in section["summary"]:
            section["summary"] = (section["summary"] + f" 결과물은 {period}로 예상합니다.").strip()
            section["evidence"].extend([question, reply])
        if action and not any("공유" in item for item in section["actions"]):
            section["actions"].append(action)
    section["evidence"] = list(dict.fromkeys(section["evidence"]))


def _align_proposals(section, bodies):
    """Drop an invented choice only when its option is quoted as still open."""
    options = {}
    pending = {}
    for quote in section["evidence"]:
        if re.search(r"논의해|검토해|제안합|어떨까요", quote):
            options.update(dict.fromkeys(_OPTION.findall(quote), quote))
        pending.update(dict.fromkeys(_UNDER_REVIEW.findall(quote), quote))
    if not options and not pending:
        return

    def conflicting_quote(sentence):
        if (_TENTATIVE.search(sentence) or len(_DECIDED.findall(sentence)) != 1
                or re.search(r"했지만|했으며|했고|반면|[;]", sentence)):
            return None
        linked = (options.keys() & set(_OPTION.findall(sentence))) | (pending.keys() & _terms(sentence))
        if len(linked) != 1:
            return None
        word = next(iter(linked))
        for line in bodies:
            if re.search(re.escape(word) + r"기로\s*(?:했|하였|합)", line):
                return None
            if _DECIDED.search(line) and (word in line or re.search(r"(?:그|이|해당)\s*(?:방식|방법|방안|안)", line)):
                return None
        return options.get(word) or pending.get(word)

    sentences = _SENTENCE.split(section["summary"])
    quotes = [conflicting_quote(s) for s in sentences]
    if any(quotes):
        kept = [s for s, quote in zip(sentences, quotes) if not quote]
        section["summary"] = " ".join(kept).strip() or next(q for q in quotes if q)
    section["actions"] = [s for s in section["actions"] if not conflicting_quote(s)]


def align_work_status(text, transcript):
    """Keep a parent project's status while checking a named work item."""
    if not re.search(r"진행\s*중", text):
        return text
    turns = [(speaker, body) for speaker, _, body in (line.partition(": ") for line in transcript.splitlines())]
    for index, (_, question) in enumerate(turns[:-1]):
        if not _START.fullmatch(turns[index + 1][1]):
            continue
        subject = re.fullmatch(
            r"([가-힣A-Za-z0-9]+(?:\s+[가-힣A-Za-z0-9]+){1,4})(?:은|는|이|가)\s*"
            r"(?:(?:지금|현재)\s*)?진행\s*중(?:인가요|입니까|이신가요)[?？]", _SENTENCE.split(question)[-1])
        if not subject:
            continue
        task = subject[1]
        exchange = _start_exchange(turns, task)
        if not exchange or exchange[0] != index:
            continue
        label = re.escape(task)
        if task.endswith(" 조사") and len(task.split()) >= 3:
            label = re.escape(task[:-3]) + r"(?:\s+조사)?"
        if re.search(r"과거|당시|지난|이전|종료|마쳤|완료|[?？]", text):
            continue
        boundary = r"(^|[.!。,\n]\s*(?:그리고\s+)?)"
        text = re.sub(boundary + r"(?:현재\s+)?진행\s*중인\s+(" + label + r")(?=에|을|를|[,.。]|$)",
                      r"\1착수 예정인 \2", text)
        text = re.sub(boundary + r"(" + re.escape(task) + r"[은는이가]\s+)(?:현재\s+)?진행\s*중(?=입니다|이며|이다|임\b)",
                      r"\1\2착수 예정", text)
    return text


def align_topic_status(sections, transcript, estimates, accepted):
    turns = [(speaker, body) for speaker, _, body in (line.partition(": ") for line in transcript.splitlines())]
    bodies = [body for _, body in turns]
    for section in sections:
        _align_start(section, turns, estimates, accepted)
        _align_proposals(section, bodies)
